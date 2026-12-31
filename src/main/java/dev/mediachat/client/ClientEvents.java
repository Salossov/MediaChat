package dev.mediachat.client;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.mediachat.game.GameApi;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientChatReceivedEvent;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.client.event.RenderGuiLayerEvent;
import net.neoforged.neoforge.client.gui.VanillaGuiLayers;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class ClientEvents {
    interface ChatListener {
        void onChatInvalidated(String channelId, String action);
        void onResync();
    }

    private static final String EVENTS_PATH = "/api/game/events";
    private static final Pattern CURSOR_PATTERN = Pattern.compile("^[0-9a-f]{16}:\\d{1,16}$");
    private static final long MIN_RECONNECT_MS = 2_000L;
    private static final long MAX_RECONNECT_MS = 30_000L;
    private static final long AUTH_BACKOFF_MS = 30_000L;
    private static final long LIMIT_BACKOFF_MS = 10_000L;
    private static final long STALE_STREAM_MS = 60_000L;
    private static final int MAX_ID_LENGTH = 128;

    private static final ExecutorService IO_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "mediachat-events");
        thread.setDaemon(true);
        return thread;
    });

    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();

    private static final AtomicReference<CompletableFuture<Void>> ACTIVE_REQUEST = new AtomicReference<>();
    private static final AtomicReference<InputStream> ACTIVE_STREAM = new AtomicReference<>();

    private static volatile boolean active;
    private static volatile boolean connected;
    private static volatile boolean connecting;
    private static volatile long epoch;
    private static volatile String activeToken;
    private static volatile String lastCursor;
    private static volatile long lastActivityAtMs;
    private static volatile long retryHintMs = MIN_RECONNECT_MS;
    private static volatile ChatListener chatListener;

    private static ClientPacketListener activeConnection;
    private static long nextConnectAtMs;
    private static long errorBackoffMs;

    private ClientEvents() {
    }

    public static boolean isConnected() {
        return active && connected && GameSession.connectedToNetwork();
    }

    static void setChatListener(ChatListener listener) {
        chatListener = listener;
    }

    static void clearChatListener(ChatListener listener) {
        if (chatListener == listener) {
            chatListener = null;
        }
    }

    @SubscribeEvent
    public static void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut event) {
        resetSession(null, null);
        ChatConnectionStatus.reset();
        ChatVanillaBridge.clear();
        Minecraft.getInstance().execute(ChatImageCache::clear);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onSystemChat(ClientChatReceivedEvent.System event) {
        ChatVanillaBridge.onSystemChat(event);
        if (!event.isOverlay()) ChatHud.onVanillaMessage(Minecraft.getInstance());
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onPlayerChat(ClientChatReceivedEvent.Player event) {
        ChatHud.onVanillaMessage(Minecraft.getInstance());
    }

    @SubscribeEvent
    public static void onChatHud(RenderGuiLayerEvent.Pre event) {
        var screen = Minecraft.getInstance().screen;
        if (VanillaGuiLayers.CHAT.equals(event.getName())
                && (screen instanceof ChatPreview || screen instanceof ChatSettingsScreen)) {
            event.setCanceled(true);
        }
    }

    @SubscribeEvent
    public static void renderChatHud(RenderGuiLayerEvent.Post event) {
        if (VanillaGuiLayers.CHAT.equals(event.getName())) {
            Minecraft mc = Minecraft.getInstance();
            ChatHud.render(mc, event.getGuiGraphics());
            ChatHud.renderHudNotifications(mc, event.getGuiGraphics());
        }
    }

    @SubscribeEvent
    public static void onClientTick(ClientTickEvent.Post event) {
        Minecraft mc = Minecraft.getInstance();
        ClientPacketListener connection = mc.getConnection();
        ChatVanillaBridge.syncConnection(connection);
        String token = GameSession.accessToken();
        boolean eligible = connection != null
                && mc.level != null
                && GameSession.connectedToNetwork()
                && token != null
                && !token.isBlank();
        if (!eligible) {
            if (active || activeConnection != null || activeToken != null || connected || connecting) {
                resetSession(null, null);
            }
            return;
        }
        if (!active || connection != activeConnection || !Objects.equals(token, activeToken)) {
            resetSession(connection, token);
            active = true;
            nextConnectAtMs = 0L;
        }

        long now = System.currentTimeMillis();
        if (connected && now - lastActivityAtMs > STALE_STREAM_MS) {
            cancelActiveStream();
            connected = false;
            connecting = false;
            scheduleReconnect(errorBackoffMs == 0L ? MIN_RECONNECT_MS : errorBackoffMs);
            return;
        }
        if (!connected && !connecting && now >= nextConnectAtMs) {
            connect(mc, token, epoch, lastCursor);
        }
    }

    private static void resetSession(ClientPacketListener connection, String token) {
        ChatHud.clear();
        active = false;
        connected = false;
        connecting = false;
        epoch++;
        activeConnection = connection;
        activeToken = token;
        lastCursor = null;
        lastActivityAtMs = 0L;
        nextConnectAtMs = 0L;
        errorBackoffMs = 0L;
        retryHintMs = MIN_RECONNECT_MS;
        cancelActiveStream();
    }

    private static void cancelActiveStream() {
        InputStream stream = ACTIVE_STREAM.getAndSet(null);
        if (stream != null) {
            try {
                stream.close();
            } catch (IOException ignored) {
            }
        }
        CompletableFuture<Void> future = ACTIVE_REQUEST.getAndSet(null);
        if (future != null) {
            future.cancel(true);
        }
    }

    private static void connect(Minecraft mc, String token, long runEpoch, String cursor) {
        connecting = true;
        String path = cursor != null && CURSOR_PATTERN.matcher(cursor).matches()
                ? EVENTS_PATH + "?since=" + URLEncoder.encode(cursor, StandardCharsets.UTF_8)
                : EVENTS_PATH;
        URI uri;
        try {
            uri = resolveChecked(path);
        } catch (IllegalArgumentException error) {
            connecting = false;
            scheduleBackoff(AUTH_BACKOFF_MS);
            return;
        }
        HttpRequest.Builder builder = HttpRequest.newBuilder(uri)
                .header("Authorization", "Bearer " + token)
                .header("Accept", "text/event-stream")
                .header("Cache-Control", "no-cache")
                .GET();
        if (cursor != null && CURSOR_PATTERN.matcher(cursor).matches()) {
            builder.header("Last-Event-ID", cursor);
        }
        HttpRequest request = builder.build();
        CompletableFuture<Void> pipeline = HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
                .thenAcceptAsync(response -> readStream(mc, token, runEpoch, response), IO_EXECUTOR)
                .whenComplete((ignored, failure) -> mc.execute(() -> {
                    if (runEpoch != epoch || !active || !Objects.equals(token, activeToken)) {
                        return;
                    }
                    ACTIVE_REQUEST.set(null);
                    ACTIVE_STREAM.set(null);
                    connected = false;
                    connecting = false;
                    if (failure != null) {
                        scheduleFailureBackoff(failure);
                    } else {
                        errorBackoffMs = 0L;
                        scheduleReconnect(retryHintMs);
                    }
                }));
        ACTIVE_REQUEST.set(pipeline);
    }

    private static void readStream(
            Minecraft mc, String token, long runEpoch, HttpResponse<InputStream> response) {
        InputStream in = response.body();
        if (runEpoch != epoch || !active || !Objects.equals(token, activeToken)) {
            closeQuietly(in);
            return;
        }
        int status = response.statusCode();
        if (status != 200) {
            closeQuietly(in);
            throw new StreamStatusException(status);
        }
        ACTIVE_STREAM.set(in);
        lastActivityAtMs = System.currentTimeMillis();
        SseParser parser = new SseParser(
                event -> dispatchEvent(mc, token, runEpoch, event),
                () -> lastActivityAtMs = System.currentTimeMillis(),
                retry -> retryHintMs = retry);
        try {
            ByteArrayOutputStream lineBuf = new ByteArrayOutputStream(256);
            boolean overflowingLine = false;
            int value;
            while (runEpoch == epoch && active && Objects.equals(token, activeToken)
                    && (value = in.read()) != -1) {
                lastActivityAtMs = System.currentTimeMillis();
                if (value == '\r') {
                    continue;
                }
                if (value == '\n') {
                    if (!overflowingLine) {
                        parser.feedLine(lineBuf.toString(StandardCharsets.UTF_8));
                    }
                    lineBuf.reset();
                    overflowingLine = false;
                    continue;
                }
                if (overflowingLine) {
                    continue;
                }
                if (lineBuf.size() >= SseParser.MAX_LINE_BYTES) {
                    lineBuf.reset();
                    overflowingLine = true;
                    continue;
                }
                lineBuf.write(value);
            }
        } catch (IOException error) {
            if (runEpoch == epoch && active && Objects.equals(token, activeToken)) {
                throw new IllegalStateException("Event stream read failed", error);
            }
        } finally {
            ACTIVE_STREAM.compareAndSet(in, null);
            closeQuietly(in);
        }
    }

    private static void dispatchEvent(Minecraft mc, String token, long runEpoch, SseParser.SseEvent event) {
        mc.execute(() -> {
            if (runEpoch != epoch || !active || !Objects.equals(token, activeToken)
                    || !GameSession.connectedToNetwork()) {
                return;
            }
            if (event.id() != null && CURSOR_PATTERN.matcher(event.id()).matches()) {
                lastCursor = event.id();
            }
            JsonObject payload;
            try {
                payload = JsonParser.parseString(event.data()).getAsJsonObject();
            } catch (RuntimeException ignored) {
                return;
            }
            switch (event.event()) {
                case "ready" -> {
                    connected = true;
                    connecting = false;
                    errorBackoffMs = 0L;
                    lastActivityAtMs = System.currentTimeMillis();
                    boolean resync = payload.has("resync")
                            && payload.get("resync").isJsonPrimitive()
                            && payload.get("resync").getAsBoolean();
                    if (resync) {
                        LooksSync.onEventsResync();
                        ChatListener listener = chatListener;
                        if (listener != null) listener.onResync();
                    }
                }
                case "look" -> handleLook(payload);
                case "chat" -> handleChat(payload);
                default -> {
                }
            }
        });
    }

    private static void handleLook(JsonObject payload) {
        int revision = 0;
        if (payload.has("revision") && payload.get("revision").isJsonPrimitive()) {
            try {
                revision = payload.get("revision").getAsInt();
            } catch (RuntimeException ignored) {
                return;
            }
        }
        UUID profileId = null;
        JsonElement profileEl = payload.get("profileId");
        if (profileEl != null && !profileEl.isJsonNull()) {
            try {
                profileId = UUID.fromString(GameApi.string(profileEl));
            } catch (RuntimeException ignored) {
                return;
            }
        }
        boolean self = payload.has("self")
                && payload.get("self").isJsonPrimitive()
                && payload.get("self").getAsBoolean();
        LooksSync.onLookInvalidated(profileId, revision, self);
    }

    private static void handleChat(JsonObject payload) {
        String channelId = optionalBoundedString(payload.get("channelId"), MAX_ID_LENGTH);
        String action = optionalBoundedString(payload.get("action"), 32);
        String channelKind = optionalBoundedString(payload.get("channelKind"), 16);
        if (channelId == null) return;
        ChatListener listener = chatListener;
        if (listener != null) {
            listener.onChatInvalidated(channelId, action == null ? "message" : action);
        } else if (action == null || action.equals("message")) {
            ChatHud.fetchRecent(Minecraft.getInstance(), channelId, channelKind == null ? "" : channelKind);
        }
    }

    private static String optionalBoundedString(JsonElement element, int maxLength) {
        if (element == null || element.isJsonNull() || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isString()) {
            return null;
        }
        String value = element.getAsString();
        if (value.isEmpty() || value.length() > maxLength) return null;
        return value;
    }

    private static void scheduleFailureBackoff(Throwable failure) {
        StreamStatusException statusEx = findStatusException(failure);
        if (statusEx != null) {
            if (statusEx.statusCode == 401 || statusEx.statusCode == 403 || statusEx.statusCode == 404) {
                scheduleBackoff(AUTH_BACKOFF_MS);
                return;
            }
            if (statusEx.statusCode == 429 || statusEx.statusCode == 503) {
                errorBackoffMs = errorBackoffMs == 0L
                        ? LIMIT_BACKOFF_MS
                        : Math.min(MAX_RECONNECT_MS, errorBackoffMs * 2L);
                scheduleReconnect(errorBackoffMs);
                return;
            }
        }
        errorBackoffMs = errorBackoffMs == 0L
                ? MIN_RECONNECT_MS
                : Math.min(MAX_RECONNECT_MS, errorBackoffMs * 2L);
        scheduleReconnect(errorBackoffMs);
    }

    private static void scheduleBackoff(long delayMs) {
        errorBackoffMs = delayMs;
        scheduleReconnect(delayMs);
    }

    private static void scheduleReconnect(long baseDelayMs) {
        long jitter = ThreadLocalRandom.current().nextLong(0L, 400L);
        nextConnectAtMs = System.currentTimeMillis() + Math.max(SseParser.MIN_RETRY_MS, baseDelayMs) + jitter;
    }

    private static StreamStatusException findStatusException(Throwable failure) {
        Throwable cursor = failure;
        while (cursor != null) {
            if (cursor instanceof StreamStatusException status) return status;
            cursor = cursor.getCause();
        }
        return null;
    }

    private static URI resolveChecked(String path) {
        URI origin = GameApi.origin();
        URI resolved = origin.resolve(path);
        if (!Objects.equals(origin.getScheme(), resolved.getScheme())
                || !Objects.equals(origin.getAuthority(), resolved.getAuthority())) {
            throw new IllegalArgumentException("Unexpected MediaChat origin");
        }
        return resolved;
    }

    private static void closeQuietly(InputStream in) {
        if (in == null) return;
        try {
            in.close();
        } catch (IOException ignored) {
        }
    }

    private static final class StreamStatusException extends RuntimeException {
        final int statusCode;

        StreamStatusException(int statusCode) {
            super("Event stream HTTP " + statusCode);
            this.statusCode = statusCode;
        }
    }
}
