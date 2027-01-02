package dev.mediachat.game;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.brigadier.context.CommandContext;
import com.mojang.brigadier.context.CommandContextBuilder;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import com.mojang.brigadier.tree.ArgumentCommandNode;
import dev.mediachat.client.SseParser;
import io.netty.util.AttributeKey;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLEncoder;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.commands.arguments.EntityArgument;
import net.minecraft.commands.arguments.MessageArgument;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ConfigurationTask;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.CommandEvent;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.ServerChatEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import net.neoforged.neoforge.network.configuration.ICustomConfigurationTask;
import net.neoforged.neoforge.network.event.RegisterConfigurationTasksEvent;
import net.neoforged.neoforge.network.handling.IPayloadContext;
import net.neoforged.neoforge.server.permission.PermissionAPI;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@EventBusSubscriber(modid = "mediachat")
public final class GameAccess {
    private static final Logger LOGGER = LoggerFactory.getLogger(GameAccess.class);
    private static final String SERVER_KEY = System.getenv("MEDIA_CHAT_SERVER_KEY");
    private static final ConfigurationTask.Type TASK =
            new ConfigurationTask.Type(ResourceLocation.fromNamespaceAndPath("mediachat", "verify_account"));
    private static final AttributeKey<Pending> PENDING = AttributeKey.valueOf("mediachat:pending");
    private static final AttributeKey<Session> SESSION = AttributeKey.valueOf("mediachat:session");
    private static final ConcurrentLinkedQueue<PendingArchive> PENDING_ARCHIVES = new ConcurrentLinkedQueue<>();
    private static final AtomicInteger PENDING_ARCHIVE_COUNT = new AtomicInteger();
    private static final long REFRESH_INTERVAL = Duration.ofSeconds(15).toNanos();
    private static final long PERMISSION_LIFETIME = Duration.ofSeconds(30).toNanos();
    private static final long CONFIGURATION_TIMEOUT_SECONDS = 25;
    private static final String CHAT_SEND = "chat.send";
    private static final String CHAT_MODERATE = "chat.moderate";
    private static final String DM_PATH = "/api/game/dm";
    private static final String SERVER_EVENTS_PATH = "/api/game/server-events";
    private static final Pattern CURSOR_PATTERN = Pattern.compile("^[0-9a-f]{16}:\\d{1,16}$");
    private static final long EVENTS_MIN_RECONNECT_MS = 2_000L;
    private static final long EVENTS_MAX_RECONNECT_MS = 30_000L;
    private static final long EVENTS_AUTH_BACKOFF_MS = 30_000L;
    private static final long EVENTS_LIMIT_BACKOFF_MS = 10_000L;
    private static final long EVENTS_STALE_STREAM_MS = 60_000L;
    private static final ExecutorService SERVER_EVENTS_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "mediachat-server-events");
        thread.setDaemon(true);
        return thread;
    });
    private static final AtomicReference<CompletableFuture<Void>> EVENTS_REQUEST = new AtomicReference<>();
    private static final AtomicReference<InputStream> EVENTS_STREAM = new AtomicReference<>();
    private static final int MAX_DM_TARGETS = 50;
    private static final Set<String> PRIVATE_MESSAGE_COMMANDS = Set.of(
            "msg", "tell", "w", "minecraft:msg", "minecraft:tell", "minecraft:w");
    private static final Component CHAT_DENIED = Component.literal("MediaChat: требуется право chat.send.");
    private static final Component TIMED_OUT = Component.literal("MediaChat: время проверки истекло.");
    private static MinecraftServer catalogueServer;
    private static long nextCatalogueAttempt = System.nanoTime();
    private static MinecraftServer eventsServer;
    private static volatile long eventsEpoch;
    private static volatile boolean eventsConnected;
    private static volatile boolean eventsConnecting;
    private static volatile boolean eventsHadConnection;
    private static volatile String eventsCursor;
    private static volatile long eventsLastActivityMs;
    private static volatile long eventsRetryHintMs = EVENTS_MIN_RECONNECT_MS;
    private static long eventsNextConnectMs;
    private static long eventsBackoffMs;

    private GameAccess() {
    }

    @SubscribeEvent
    public static void onServerStopping(ServerStoppingEvent event) {
        drainPendingArchives(event.getServer(), false);
        if (catalogueServer == event.getServer()) catalogueServer = null;
        nextCatalogueAttempt = System.nanoTime();
        if (eventsServer == event.getServer()) {
            resetServerEvents(null);
        }
    }

    static void configure(RegisterConfigurationTasksEvent event) {
        var listener = event.getListener();
        if (!(listener.getMainThreadEventLoop() instanceof MinecraftServer server) || !isEnabled(server)) return;
        Connection connection = listener.getConnection();
        event.register(new ICustomConfigurationTask() {
            @Override
            public Type type() {
                return TASK;
            }

            @Override
            public void run(Consumer<CustomPacketPayload> send) {
                if (!server.usesAuthentication() && !GameMixedLogin.isMixedModeRequested(server)) {
                    listener.disconnect(Component.literal("MediaChat: на сервере отключена онлайн-проверка и не настроен смешанный вход."));
                    return;
                }
                if (!listener.hasChannel(GamePayloads.Challenge.TYPE) || !listener.hasChannel(GamePayloads.Ticket.TYPE)) {
                    listener.disconnect(Component.literal("Для входа нужен мод MediaChat."));
                    return;
                }
                Pending pending = new Pending(UUID.randomUUID().toString().replace("-", ""));
                pending.timeout = connection.channel().eventLoop().schedule(() -> server.execute(() -> {
                    if (connection.channel().attr(PENDING).compareAndSet(pending, null)
                            && connection.isConnected() && connection.getPacketListener() == listener) {
                        listener.disconnect(TIMED_OUT);
                    }
                }), CONFIGURATION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
                connection.channel().attr(PENDING).set(pending);
                connection.channel().closeFuture().addListener(ignored -> pending.timeout.cancel(false));
                send.accept(new GamePayloads.Challenge(pending.nonce));
            }
        });
    }

    static void verifyTicket(GamePayloads.Ticket ticket, IPayloadContext context) {
        Connection connection = context.connection();
        var pendingAttribute = connection.channel().attr(PENDING);
        Pending pending = pendingAttribute.get();
        if (pending == null || pending.verifying || !isCurrent(context)) return;
        pending.verifying = true;
        if (pending.isExpired() || ticket.value().isBlank()) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(pending.isExpired() ? TIMED_OUT : Component.literal("MediaChat: пустой билет."));
            return;
        }

        JsonObject request = new JsonObject();
        request.addProperty("ticket", ticket.value());
        request.addProperty("nonce", pending.nonce);
        UUID profileId = currentProfileId(context);
        if (profileId == null) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(Component.literal("MediaChat: UUID профиля Minecraft недоступен."));
            return;
        }
        MinecraftServer server = (MinecraftServer) context.listener().getMainThreadEventLoop();
        boolean mixedRequested = GameMixedLogin.isMixedModeRequested(server);
        GameMixedLogin.MixedSession mixedSession = mixedRequested ? GameMixedLogin.mixedSession(connection) : null;
        if (mixedRequested && (mixedSession == null || !mixedSession.profileId().equals(profileId))) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(Component.literal("MediaChat: отсутствует ранний вход."));
            return;
        }
        request.addProperty("profileId", profileId.toString());
        request.addProperty("onlineMode", server.usesAuthentication());
        GameApi.post("/api/game/verify", request, SERVER_KEY).thenApply(VerifiedAccount::parse)
                .whenComplete((verified, error) -> context.enqueueWork(() -> {
                    if (!pendingAttribute.compareAndSet(pending, null)) return;
                    pending.timeout.cancel(false);
                    if (!isCurrent(context)) return;
                    if (pending.isExpired()) {
                        context.disconnect(TIMED_OUT);
                    } else if (error != null) {
                        context.disconnect(Component.literal("MediaChat: проверка билета не удалась."));
                    } else if (!GamePolicy.matchesMinecraftProfile(profileId, verified.profileId())) {
                        context.disconnect(Component.literal("MediaChat: профиль Minecraft не совпал с привязкой."));
                    } else if (mixedSession != null && !mixedSession.accountId().equals(verified.account().id())) {
                        context.disconnect(Component.literal("MediaChat: аккаунт не совпал с ранним входом."));
                    } else if (!verified.account().permissions().contains("game.join")) {
                        context.disconnect(Component.literal("MediaChat: требуется право game.join."));
                    } else {
                        connection.channel().attr(SESSION).set(new Session(verified.account(), verified.connectionId()));
                        context.finishCurrentTask(TASK);
                    }
                }));
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onChat(ServerChatEvent event) {
        ServerPlayer player = event.getPlayer();
        if (!isEnabled(player.server)) return;
        if (blocksChat(player)) {
            event.setCanceled(true);
            return;
        }
        Session session = session(player);
        if (session == null || event.isCanceled()) return;
        if (PENDING_ARCHIVE_COUNT.getAndIncrement() < GamePolicy.MAX_PENDING_ARCHIVES) {
            PENDING_ARCHIVES.offer(new PendingArchive(player.server, event, session.account.id(), UUID.randomUUID()));
        } else {
            PENDING_ARCHIVE_COUNT.decrementAndGet();
            LOGGER.warn("MediaChat: очередь архива чата переполнена, сообщение пропущено.");
        }
    }

    @SubscribeEvent
    public static void onNameFormat(PlayerEvent.NameFormat event) {
        String displayName = backendDisplayName(event.getEntity());
        if (!displayName.isEmpty()) {
            event.setDisplayname(Component.literal(displayName));
        }
    }

    @SubscribeEvent
    public static void onTabListNameFormat(PlayerEvent.TabListNameFormat event) {
        String tabName = backendTabDisplayName(event.getEntity());
        if (!tabName.isEmpty()) {
            event.setDisplayName(Component.literal(tabName));
        }
    }

    static boolean isPrivateMessageCommand(String literalName, String redirectTargetName) {
        if (literalName != null && PRIVATE_MESSAGE_COMMANDS.contains(literalName)) return true;
        return redirectTargetName != null && "msg".equals(redirectTargetName);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onCommand(CommandEvent event) {
        if (event.isCanceled()) return;
        var parseResults = event.getParseResults();
        var context = parseResults.getContext();
        ServerPlayer player = context.getSource().getPlayer();
        if (player == null || !isEnabled(player.server)) return;
        boolean matchedPrivateMessage = false;
        CommandContextBuilder<CommandSourceStack> dmContext = null;
        boolean requiresChatPermission = false;
        for (var part = context; part != null; part = part.getChild()) {
            for (var parsed : part.getNodes()) {
                var node = parsed.getNode();
                String redirectName = node.getRedirect() == null ? null : node.getRedirect().getName();
                if (isPrivateMessageCommand(node.getName(), redirectName)) {
                    matchedPrivateMessage = true;
                    requiresChatPermission = true;
                }
                if ((node instanceof ArgumentCommandNode<?, ?> argument && argument.getType() instanceof MessageArgument)
                        || node.getName().equals("tellraw") || node.getName().equals("minecraft:tellraw")) {
                    requiresChatPermission = true;
                }
            }
            if (matchedPrivateMessage && part.getArguments().containsKey("targets") && part.getArguments().containsKey("message")) {
                dmContext = part;
            }
        }
        if (!requiresChatPermission) return;
        if (blocksChat(player)) {
            event.setCanceled(true);
            return;
        }
        if (dmContext != null) {
            routePrivateMessage(event, parseResults.getReader().getString(), dmContext);
        }
    }

    private static void routePrivateMessage(CommandEvent event, String input,
                                            CommandContextBuilder<CommandSourceStack> dmContext) {
        CommandContext<CommandSourceStack> cmdContext = dmContext.build(input);
        ServerPlayer sender = cmdContext.getSource().getPlayer();
        if (sender == null) return;
        Session senderSession = session(sender);
        if (senderSession == null || !senderSession.isFresh()) {
            event.setCanceled(true);
            sender.sendSystemMessage(Component.literal("MediaChat: нет актуального сеанса."));
            return;
        }
        Collection<ServerPlayer> rawTargets;
        String text;
        try {
            rawTargets = EntityArgument.getPlayers(cmdContext, "targets");
            text = MessageArgument.getMessage(cmdContext, "message").getString();
        } catch (CommandSyntaxException ignored) {
            // Let vanilla report selector/syntax errors (e.g. player not found or selector permission denied).
            return;
        }
        if (rawTargets.isEmpty()) return;
        event.setCanceled(true);
        if (text == null || text.isBlank()) {
            sender.sendSystemMessage(Component.literal("MediaChat: пустое сообщение."));
            return;
        }
        Set<ServerPlayer> targets = new LinkedHashSet<>(rawTargets);
        int sentCount = 0;
        boolean sawSelf = false;
        for (ServerPlayer target : targets) {
            if (target.getUUID().equals(sender.getUUID())) {
                sawSelf = true;
                continue;
            }
            if (sentCount >= MAX_DM_TARGETS) {
                sender.sendSystemMessage(Component.literal("MediaChat: достигнут лимит получателей за одну команду."));
                break;
            }
            Session targetSession = session(target);
            String targetName = target.getScoreboardName();
            if (targetSession == null || !targetSession.isFresh()) {
                sender.sendSystemMessage(Component.literal("MediaChat: у игрока " + targetName + " нет активного сеанса."));
                continue;
            }
            sentCount++;
            UUID senderAccountId = senderSession.account.id();
            UUID recipientAccountId = targetSession.account.id();
            String clientId = UUID.randomUUID().toString();
            JsonObject payload = new JsonObject();
            payload.addProperty("senderId", senderAccountId.toString());
            payload.addProperty("recipientId", recipientAccountId.toString());
            payload.addProperty("clientId", clientId);
            payload.addProperty("text", text);
            MinecraftServer server = sender.server;
            UUID senderUuid = sender.getUUID();
            GameApi.post(DM_PATH, payload, SERVER_KEY).whenComplete((result, error) -> server.execute(() -> {
                ServerPlayer onlineSender = server.getPlayerList().getPlayer(senderUuid);
                if (onlineSender == null) return;
                if (error != null) {
                    LOGGER.warn("MediaChat: failed to route DM from {} to {}", senderAccountId, recipientAccountId, error);
                    onlineSender.sendSystemMessage(Component.literal("MediaChat: не удалось отправить личное сообщение для " + targetName + "."));
                    return;
                }
                onlineSender.sendSystemMessage(Component.literal("MediaChat: сообщение для " + targetName + " отправлено в переписку."));
            }));
        }
        if (sentCount == 0 && sawSelf) {
            sender.sendSystemMessage(Component.literal("MediaChat: нельзя отправить личное сообщение самому себе."));
        }
    }

    @SubscribeEvent
    public static void refreshPermissions(ServerTickEvent.Post event) {
        MinecraftServer server = event.getServer();
        if (!isEnabled(server)) return;
        drainPendingArchives(server, true);
        if (server.getTickCount() % 20 != 0) return;
        maintainServerEvents(server);
        long now = System.nanoTime();
        if (MinecraftPermissions.active() && catalogueServer != server && now - nextCatalogueAttempt >= 0) {
            nextCatalogueAttempt = now + TimeUnit.SECONDS.toNanos(30);
            GameApi.post("/api/game/permissions/nodes", MinecraftPermissions.catalogue(), SERVER_KEY)
                    .whenComplete((result, error) -> server.execute(() -> {
                        if (error == null) catalogueServer = server;
                        else LOGGER.warn("MediaChat: каталог прав NeoForge пока не отправлен.", error);
                    }));
        }
        // Periodic refresh preserves permissions/session liveness; profile/avatar updates arrive via SSE.
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            Session session = session(player);
            if (session == null || session.refreshing || now - session.nextRefresh < 0) continue;
            triggerPlayerRefresh(server, player, session, false);
        }
    }

    private static void maintainServerEvents(MinecraftServer server) {
        if (eventsServer != server) {
            resetServerEvents(server);
        }
        long nowMs = System.currentTimeMillis();
        if (eventsConnected && nowMs - eventsLastActivityMs > EVENTS_STALE_STREAM_MS) {
            cancelServerEventsStream();
            eventsConnected = false;
            eventsConnecting = false;
            scheduleServerEventsReconnect(eventsBackoffMs == 0L ? EVENTS_MIN_RECONNECT_MS : eventsBackoffMs);
            return;
        }
        if (!eventsConnected && !eventsConnecting && nowMs >= eventsNextConnectMs) {
            connectServerEvents(server, eventsEpoch, eventsCursor);
        }
    }

    private static void resetServerEvents(MinecraftServer nextServer) {
        eventsEpoch++;
        eventsServer = nextServer;
        eventsConnected = false;
        eventsConnecting = false;
        eventsHadConnection = false;
        eventsCursor = null;
        eventsLastActivityMs = 0L;
        eventsNextConnectMs = 0L;
        eventsBackoffMs = 0L;
        eventsRetryHintMs = EVENTS_MIN_RECONNECT_MS;
        cancelServerEventsStream();
    }

    private static void cancelServerEventsStream() {
        InputStream stream = EVENTS_STREAM.getAndSet(null);
        if (stream != null) {
            try {
                stream.close();
            } catch (IOException ignored) {
            }
        }
        CompletableFuture<Void> future = EVENTS_REQUEST.getAndSet(null);
        if (future != null) {
            future.cancel(true);
        }
    }

    private static void connectServerEvents(MinecraftServer server, long runEpoch, String cursor) {
        eventsConnecting = true;
        boolean validCursor = cursor != null && CURSOR_PATTERN.matcher(cursor).matches();
        String path = validCursor
                ? SERVER_EVENTS_PATH + "?since=" + URLEncoder.encode(cursor, StandardCharsets.UTF_8)
                : SERVER_EVENTS_PATH;
        CompletableFuture<Void> pipeline = GameApi.openEventStream(path, SERVER_KEY, validCursor ? cursor : null)
                .thenAcceptAsync(response -> readServerEventStream(server, runEpoch, response), SERVER_EVENTS_EXECUTOR)
                .whenComplete((ignored, failure) -> server.execute(() -> {
                    if (runEpoch != eventsEpoch || eventsServer != server) return;
                    EVENTS_REQUEST.set(null);
                    EVENTS_STREAM.set(null);
                    eventsConnected = false;
                    eventsConnecting = false;
                    if (failure != null) {
                        scheduleServerEventsFailure(failure);
                    } else {
                        eventsBackoffMs = 0L;
                        scheduleServerEventsReconnect(eventsRetryHintMs);
                    }
                }));
        EVENTS_REQUEST.set(pipeline);
    }

    private static void readServerEventStream(
            MinecraftServer server, long runEpoch, HttpResponse<InputStream> response) {
        InputStream in = response.body();
        if (runEpoch != eventsEpoch || eventsServer != server) {
            closeQuietly(in);
            return;
        }
        int status = response.statusCode();
        if (status != 200) {
            closeQuietly(in);
            throw new ServerStreamStatusException(status);
        }
        EVENTS_STREAM.set(in);
        eventsLastActivityMs = System.currentTimeMillis();
        SseParser parser = new SseParser(
                event -> dispatchServerEvent(server, runEpoch, event),
                () -> eventsLastActivityMs = System.currentTimeMillis(),
                retry -> eventsRetryHintMs = retry);
        try {
            ByteArrayOutputStream lineBuf = new ByteArrayOutputStream(256);
            boolean overflowingLine = false;
            int value;
            while (runEpoch == eventsEpoch && eventsServer == server && (value = in.read()) != -1) {
                eventsLastActivityMs = System.currentTimeMillis();
                if (value == '\r') continue;
                if (value == '\n') {
                    if (!overflowingLine) {
                        parser.feedLine(lineBuf.toString(StandardCharsets.UTF_8));
                    }
                    lineBuf.reset();
                    overflowingLine = false;
                    continue;
                }
                if (overflowingLine) continue;
                if (lineBuf.size() >= SseParser.MAX_LINE_BYTES) {
                    lineBuf.reset();
                    overflowingLine = true;
                    continue;
                }
                lineBuf.write(value);
            }
        } catch (IOException error) {
            if (runEpoch == eventsEpoch && eventsServer == server) {
                throw new IllegalStateException("Server event stream read failed", error);
            }
        } finally {
            EVENTS_STREAM.compareAndSet(in, null);
            closeQuietly(in);
        }
    }

    private static void dispatchServerEvent(MinecraftServer server, long runEpoch, SseParser.SseEvent event) {
        server.execute(() -> {
            if (runEpoch != eventsEpoch || eventsServer != server) return;
            if (event.id() != null && CURSOR_PATTERN.matcher(event.id()).matches()) {
                eventsCursor = event.id();
            }
            JsonObject payload;
            try {
                payload = JsonParser.parseString(event.data()).getAsJsonObject();
            } catch (RuntimeException ignored) {
                return;
            }
            switch (event.event()) {
                case "ready" -> {
                    boolean reconnect = eventsHadConnection;
                    eventsConnected = true;
                    eventsConnecting = false;
                    eventsHadConnection = true;
                    eventsBackoffMs = 0L;
                    eventsLastActivityMs = System.currentTimeMillis();
                    boolean resync = payload.has("resync")
                            && payload.get("resync").isJsonPrimitive()
                            && payload.get("resync").getAsBoolean();
                    if (resync || reconnect) {
                        refreshAllActivePlayers(server);
                    }
                }
                case "profile" -> {
                    JsonElement rawUserId = payload.get("userId");
                    if (rawUserId != null && rawUserId.isJsonPrimitive() && rawUserId.getAsJsonPrimitive().isString()) {
                        try {
                            UUID userId = GamePolicy.parseCanonicalUuid(rawUserId.getAsString());
                            refreshPlayerByAccountId(server, userId);
                        } catch (IllegalArgumentException ignored) {
                        }
                    }
                }
                default -> {
                }
            }
        });
    }

    private static void refreshAllActivePlayers(MinecraftServer server) {
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            Session session = session(player);
            if (session != null) {
                triggerPlayerRefresh(server, player, session, true);
            }
        }
    }

    private static void refreshPlayerByAccountId(MinecraftServer server, UUID accountId) {
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            Session session = session(player);
            if (session != null && accountId.equals(session.account.id())) {
                triggerPlayerRefresh(server, player, session, true);
            }
        }
    }

    private static void triggerPlayerRefresh(
            MinecraftServer server, ServerPlayer player, Session session, boolean forced) {
        if (session.refreshing) {
            if (forced) session.refreshQueued = true;
            return;
        }
        session.refreshing = true;
        session.refreshQueued = false;
        session.nextRefresh = System.nanoTime() + REFRESH_INTERVAL;
        UUID id = session.account.id();
        JsonObject refresh = new JsonObject();
        refresh.addProperty("id", id.toString());
        refresh.addProperty("connectionId", session.connectionId);
        GameApi.post("/api/game/refresh", refresh, SERVER_KEY).thenApply(Account::parse)
                .whenComplete((account, error) -> server.execute(() -> {
                    session.refreshing = false;
                    if (server.getPlayerList().getPlayer(player.getUUID()) != player) {
                        session.refreshQueued = false;
                        return;
                    }
                    if (error == null && id.equals(account.id())) {
                        if (!account.permissions().contains("game.join")) {
                            session.refreshQueued = false;
                            player.connection.disconnect(Component.literal("MediaChat: доступ закрыт или сеанс завершен."));
                            return;
                        }
                        String previousDisplayName = session.account.preferredName();
                        String previousTabName = session.account.tabDisplayName();
                        boolean commandPermissionsChanged = !session.account.minecraftPermissions().equals(account.minecraftPermissions());
                        session.update(account, System.nanoTime());
                        if (commandPermissionsChanged && MinecraftPermissions.active()) server.getCommands().sendCommands(player);
                        if ((!previousDisplayName.equals(account.preferredName())
                                || !previousTabName.equals(account.tabDisplayName()))
                                && server.getPlayerList().getPlayer(player.getUUID()) == player) {
                            player.refreshDisplayName();
                            player.refreshTabListName();
                        }
                    } else {
                        session.expires = System.nanoTime();
                    }
                    if (session.refreshQueued) {
                        triggerPlayerRefresh(server, player, session, false);
                    }
                }));
    }

    private static void scheduleServerEventsFailure(Throwable failure) {
        ServerStreamStatusException statusEx = findServerStreamStatus(failure);
        if (statusEx != null) {
            if (statusEx.statusCode == 401 || statusEx.statusCode == 403 || statusEx.statusCode == 404) {
                eventsBackoffMs = EVENTS_AUTH_BACKOFF_MS;
                scheduleServerEventsReconnect(eventsBackoffMs);
                return;
            }
            if (statusEx.statusCode == 429 || statusEx.statusCode == 503) {
                eventsBackoffMs = eventsBackoffMs == 0L
                        ? EVENTS_LIMIT_BACKOFF_MS
                        : Math.min(EVENTS_MAX_RECONNECT_MS, eventsBackoffMs * 2L);
                scheduleServerEventsReconnect(eventsBackoffMs);
                return;
            }
        }
        eventsBackoffMs = eventsBackoffMs == 0L
                ? EVENTS_MIN_RECONNECT_MS
                : Math.min(EVENTS_MAX_RECONNECT_MS, eventsBackoffMs * 2L);
        scheduleServerEventsReconnect(eventsBackoffMs);
    }

    private static void scheduleServerEventsReconnect(long baseDelayMs) {
        long jitter = ThreadLocalRandom.current().nextLong(0L, 400L);
        eventsNextConnectMs = System.currentTimeMillis() + Math.max(SseParser.MIN_RETRY_MS, baseDelayMs) + jitter;
    }

    private static ServerStreamStatusException findServerStreamStatus(Throwable failure) {
        Throwable cursor = failure;
        while (cursor != null) {
            if (cursor instanceof ServerStreamStatusException status) return status;
            cursor = cursor.getCause();
        }
        return null;
    }

    private static void closeQuietly(InputStream in) {
        if (in == null) return;
        try {
            in.close();
        } catch (IOException ignored) {
        }
    }

    private static final class ServerStreamStatusException extends RuntimeException {
        final int statusCode;

        ServerStreamStatusException(int statusCode) {
            super("Server event stream HTTP " + statusCode);
            this.statusCode = statusCode;
        }
    }

    @SubscribeEvent
    public static void registerCommands(RegisterCommandsEvent event) {
        if (event.getCommandSelection() != Commands.CommandSelection.DEDICATED || !hasServerKey()) return;
        event.getDispatcher().register(Commands.literal("mediachat")
                .requires(source -> source.getPlayer() != null)
                .then(Commands.literal("check").executes(context -> checkModeration(context.getSource().getPlayerOrException()))));
    }

    private static void drainPendingArchives(MinecraftServer server, boolean submit) {
        int remaining = PENDING_ARCHIVE_COUNT.get();
        for (int i = 0; i < remaining; i++) {
            PendingArchive item = PENDING_ARCHIVES.poll();
            if (item == null) break;
            PENDING_ARCHIVE_COUNT.decrementAndGet();
            if (item.server() != server) continue;
            if (submit) {
                archiveIfAllowed(item);
            }
        }
    }

    private static void archiveIfAllowed(PendingArchive item) {
        String raw = item.event().getRawText();
        String text = WaypointText.isShare(raw) ? raw : item.event().getMessage().getString();
        if (!GamePolicy.shouldArchiveChatEvent(
                isEnabled(item.server()), item.event().isCanceled(), item.accountId(), true, text)) {
            return;
        }
        GamePolicy.createChatArchiveEntry(item.accountId(), text, item.messageId()).ifPresent(entry -> {
            JsonObject payload = new JsonObject();
            payload.addProperty("id", entry.id().toString());
            payload.addProperty("serverId", ServerStats.serverId());
            payload.addProperty("text", entry.text());
            payload.addProperty("messageId", entry.messageId().toString());
            GameApi.post(GamePolicy.MESSAGES_PATH, payload, SERVER_KEY).whenComplete((ignored, error) -> {
                if (error != null) {
                    LOGGER.warn("MediaChat: не удалось сохранить сообщение {} в архив.", entry.messageId());
                }
            });
        });
    }

    private static String backendDisplayName(net.minecraft.world.entity.player.Player entity) {
        if (!(entity instanceof ServerPlayer player) || player.connection == null || !isEnabled(player.server)) {
            return "";
        }
        Session session = session(player);
        return session == null ? "" : session.account.preferredName();
    }

    private static String backendTabDisplayName(net.minecraft.world.entity.player.Player entity) {
        if (!(entity instanceof ServerPlayer player) || player.connection == null || !isEnabled(player.server)) {
            return "";
        }
        Session session = session(player);
        return session == null ? "" : session.account.tabDisplayName();
    }

    /**
     * Read-only snapshot of the cached MediaChat identity for a connected player on the dedicated server.
     * Stores names, style, and avatar/skin URLs + revisions only (never image bytes).
     */
    public record PlayerCacheEntry(UUID accountId, String displayName, String minecraftName, String handle,
                                   String chatNameStyle, String avatarUrl, int avatarRevision,
                                   String skinUrl, int skinRevision) {}

    public static PlayerCacheEntry cachedPlayer(ServerPlayer player) {
        if (player == null || player.connection == null || !isEnabled(player.server)) return null;
        Session session = session(player);
        if (session == null) return null;
        Account a = session.account;
        return new PlayerCacheEntry(a.id(), a.displayName(), a.minecraftName(), a.handle(),
                a.chatNameStyle(), a.avatarUrl(), a.avatarRevision(), a.skinUrl(), a.skinRevision());
    }

    private static int checkModeration(ServerPlayer player) {
        Session session = session(player);
        if (session == null || !session.isFresh()) {
            player.sendSystemMessage(Component.literal("MediaChat: нет актуального сеанса."));
            return 0;
        }
        if (MinecraftPermissions.active() && !PermissionAPI.getPermission(player, MinecraftPermissions.CHECK_COMMAND)) {
            player.sendSystemMessage(Component.literal("MediaChat: требуется право mediachat.command.check."));
            return 0;
        }
        long now = System.nanoTime();
        if (session.checking || now - session.nextCheck < 0) return 0;
        session.checking = true;
        session.nextCheck = now + TimeUnit.SECONDS.toNanos(2);
        JsonObject request = new JsonObject();
        request.addProperty("id", session.account.id().toString());
        request.addProperty("permission", CHAT_MODERATE);
        GameApi.post("/api/game/check", request, SERVER_KEY).whenComplete((result, error) -> player.server.execute(() -> {
            session.checking = false;
            if (player.server.getPlayerList().getPlayer(player.getUUID()) != player) return;
            var allowed = error == null ? result.get("allowed") : null;
            if (allowed == null || !allowed.isJsonPrimitive() || !allowed.getAsJsonPrimitive().isBoolean()) {
                player.sendSystemMessage(Component.literal("MediaChat: право chat.moderate не удалось проверить."));
                return;
            }
            player.sendSystemMessage(Component.literal(allowed.getAsBoolean()
                    ? "MediaChat: право chat.moderate есть."
                    : "MediaChat: право chat.moderate отсутствует."));
        }));
        return 1;
    }

    private static boolean isCurrent(IPayloadContext context) {
        return context.connection().isConnected() && context.connection().getPacketListener() == context.listener();
    }

    private static UUID currentProfileId(IPayloadContext context) {
        if (!(context.listener() instanceof net.minecraft.server.network.ServerConfigurationPacketListenerImpl listener)) {
            return null;
        }
        return listener.playerProfile().getId();
    }

    private static boolean hasServerKey() {
        return SERVER_KEY != null && !SERVER_KEY.isBlank();
    }

    static boolean isEnabled(MinecraftServer server) {
        return GamePolicy.isServerIntegrationEnabled(server.isDedicatedServer(), SERVER_KEY);
    }

    private static Session session(ServerPlayer player) {
        return player.connection.getConnection().channel().attr(SESSION).get();
    }

    static Boolean minecraftPermission(ServerPlayer player, String node) {
        if (!isEnabled(player.server)) return null;
        Session session = player.connection == null ? null : session(player);
        if (session == null || !session.isFresh()) return false;
        return session.account.minecraftPermissions().get(node);
    }

    private static boolean blocksChat(ServerPlayer player) {
        if (!isEnabled(player.server)) return false;
        Session session = session(player);
        if (session != null && session.isFresh() && session.account.permissions().contains(CHAT_SEND)) return false;
        player.sendSystemMessage(CHAT_DENIED);
        return true;
    }

    private record PendingArchive(MinecraftServer server, ServerChatEvent event, UUID accountId, UUID messageId) {
    }

    private static final class Pending {
        final String nonce;
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(CONFIGURATION_TIMEOUT_SECONDS);
        boolean verifying;
        ScheduledFuture<?> timeout;

        Pending(String nonce) {
            this.nonce = nonce;
        }

        boolean isExpired() {
            return System.nanoTime() - deadline >= 0;
        }
    }

    private static final class Session {
        final String connectionId;
        volatile Account account;
        volatile long expires;
        long nextRefresh;
        long nextCheck;
        boolean refreshing;
        boolean refreshQueued;
        boolean checking;

        Session(Account account, String connectionId) {
            this.connectionId = connectionId;
            long now = System.nanoTime();
            nextRefresh = now + REFRESH_INTERVAL;
            nextCheck = now;
            update(account, now);
        }

        void update(Account account, long now) {
            this.account = account;
            expires = now + PERMISSION_LIFETIME;
        }

        boolean isFresh() {
            return System.nanoTime() - expires < 0;
        }
    }

    private record Account(UUID id, String displayName, String minecraftName, String handle,
                           String chatNameStyle, String avatarUrl, int avatarRevision,
                           String skinUrl, int skinRevision,
                           Set<String> permissions, Set<String> roleIds,
                           Map<String, Boolean> minecraftPermissions) {
        String preferredName() {
            if ("display".equals(chatNameStyle)) {
                return !displayName.isEmpty() ? displayName : minecraftName;
            }
            return !minecraftName.isEmpty() ? minecraftName : displayName;
        }

        String tabDisplayName() {
            String base = preferredName();
            if (handle.isEmpty()) return base;
            if (containsHandleToken(base, handle)) return base;
            return base.isEmpty() ? "@" + handle : base + " @" + handle;
        }

        private static boolean containsHandleToken(String text, String handle) {
            if (text == null || text.isEmpty() || handle.isEmpty()) return false;
            String needle = "@" + handle.toLowerCase(java.util.Locale.ROOT);
            String haystack = text.toLowerCase(java.util.Locale.ROOT);
            int from = 0;
            while (from < haystack.length()) {
                int idx = haystack.indexOf(needle, from);
                if (idx < 0) return false;
                boolean leftOk = idx == 0 || !isHandleChar(haystack.charAt(idx - 1));
                int end = idx + needle.length();
                boolean rightOk = end >= haystack.length() || !isHandleChar(haystack.charAt(end));
                if (leftOk && rightOk) return true;
                from = idx + 1;
            }
            return false;
        }

        private static boolean isHandleChar(char c) {
            return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
        }

        static Account parse(JsonObject result) {
            UUID uuid = GamePolicy.parseCanonicalUuid(GameApi.string(result.get("id")));
            String displayName = GamePolicy.sanitizeDisplayName(GameApi.string(result.get("name")));
            String rawMc = optionalString(result, "minecraftName");
            String minecraftName = rawMc.isEmpty() ? displayName : GamePolicy.sanitizeDisplayName(rawMc);
            String handle = optionalString(result, "handle").strip();
            while (handle.startsWith("@")) handle = handle.substring(1);
            String rawStyle = optionalString(result, "chatNameStyle").strip();
            String chatNameStyle = "display".equalsIgnoreCase(rawStyle) ? "display" : "minecraft";
            String avatarUrl = optionalString(result, "avatarUrl").strip();
            JsonObject look = result.get("effectiveLook") instanceof JsonObject effective ? effective
                    : result.get("look") instanceof JsonObject custom ? custom : null;
            String skinUrl = optionalString(look, "skin").strip();
            return new Account(uuid, displayName, minecraftName, handle, chatNameStyle,
                    avatarUrl, parseUrlRevision(avatarUrl), skinUrl, parseUrlRevision(skinUrl),
                    readStrings(result, "permissions"), readStrings(result, "roleIds"), readMinecraftPermissions(result));
        }

        private static String optionalString(JsonObject obj, String field) {
            if (obj == null || !obj.has(field) || obj.get(field).isJsonNull()) return "";
            var value = obj.get(field);
            return value.isJsonPrimitive() && value.getAsJsonPrimitive().isString() ? value.getAsString() : "";
        }

        private static int parseUrlRevision(String url) {
            if (url == null || url.isEmpty()) return 0;
            int idx = url.indexOf("?v=");
            if (idx < 0) idx = url.indexOf("&v=");
            if (idx < 0) return 0;
            int start = idx + 3;
            int end = start;
            while (end < url.length() && Character.isDigit(url.charAt(end))) end++;
            if (end == start) return 0;
            try {
                return Integer.parseInt(url.substring(start, end));
            } catch (NumberFormatException ignored) {
                return 0;
            }
        }

        private static Map<String, Boolean> readMinecraftPermissions(JsonObject result) {
            var permissions = result.getAsJsonObject("minecraftPermissions");
            if (permissions == null) return Map.of();
            Map<String, Boolean> decisions = new HashMap<>();
            permissions.entrySet().forEach(entry -> {
                var value = entry.getValue();
                if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isBoolean()) {
                    decisions.put(entry.getKey(), value.getAsBoolean());
                }
            });
            return Map.copyOf(decisions);
        }

        private static Set<String> readStrings(JsonObject result, String field) {
            return result.getAsJsonArray(field).asList().stream()
                    .map(GameApi::string)
                    .collect(Collectors.toUnmodifiableSet());
        }
    }

    private record VerifiedAccount(UUID profileId, Account account, String connectionId) {
        static VerifiedAccount parse(JsonObject result) {
            return new VerifiedAccount(
                    GamePolicy.parseCanonicalUuid(GameApi.string(result.get("profileId"))),
                    Account.parse(result), GameApi.string(result.get("connectionId")));
        }
    }
}
