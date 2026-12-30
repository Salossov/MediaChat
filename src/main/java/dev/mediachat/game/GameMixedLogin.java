package dev.mediachat.game;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import com.mojang.authlib.properties.Property;
import io.netty.util.AttributeKey;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.stream.Collectors;
import net.minecraft.network.Connection;
import net.minecraft.network.PacketListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.login.ClientboundCustomQueryPacket;
import net.minecraft.network.protocol.login.custom.DiscardedQueryPayload;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class GameMixedLogin {
    private static final Logger LOGGER = LoggerFactory.getLogger(GameMixedLogin.class);
    private static final String SERVER_KEY = System.getenv("MEDIA_CHAT_SERVER_KEY");
    private static final String MIXED_FLAG = System.getenv("MEDIA_CHAT_MIXED");
    private static final long LOGIN_TIMEOUT_SECONDS = 25;
    private static final AtomicInteger NEXT_TX_ID = new AtomicInteger(1);
    private static final AttributeKey<MixedSession> MIXED_SESSION = AttributeKey.valueOf("mediachat:mixed_session");
    private static final Component TIMED_OUT = Component.literal("MediaChat: время проверки входа истекло.");
    public static final Component KEY_MISSING = Component.literal("MediaChat: не задан MEDIA_CHAT_SERVER_KEY.");
    private static final Component BEGIN_FAILED = Component.literal("MediaChat: не удалось начать вход.");
    private static final Component RESOLVE_FAILED = Component.literal("MediaChat: проверка входа не удалась.");
    private static final Component JOIN_DENIED = Component.literal("MediaChat: требуется право game.join.");
    private static final Component UNEXPECTED_QUERY =
            Component.translatable("multiplayer.disconnect.unexpected_query_response");

    private GameMixedLogin() {
    }

    public static boolean shouldIntercept(MinecraftServer server, Connection connection) {
        return !connection.isMemoryConnection() && isMixedModeRequested(server);
    }

    static boolean isMixedModeRequested(MinecraftServer server) {
        return GamePolicy.isMixedModeRequested(server.isDedicatedServer(), server.usesAuthentication(), MIXED_FLAG);
    }

    public static boolean hasServerKey() {
        return SERVER_KEY != null && !SERVER_KEY.isBlank();
    }

    static MixedSession mixedSession(Connection connection) {
        return connection.channel().attr(MIXED_SESSION).get();
    }

    public static State createState() {
        int txId = NEXT_TX_ID.getAndUpdate(v -> v == Integer.MAX_VALUE ? 1 : v + 1);
        return new State(txId);
    }

    public static void begin(
            MinecraftServer server,
            Connection connection,
            PacketListener listener,
            State state,
            Consumer<Component> disconnect) {
        ScheduledFuture<?> timeout = connection.channel().eventLoop().schedule(() -> server.execute(() -> {
            if (isCurrent(connection, listener) && state.failIfPending()) {
                disconnect.accept(TIMED_OUT);
            }
        }), LOGIN_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        state.setTimeout(timeout);
        connection.channel().closeFuture().addListener(ignored -> state.cancelTimeout());

        GameApi.post(GamePolicy.BEGIN_PATH, new JsonObject(), SERVER_KEY).whenComplete((result, error) ->
                server.execute(() -> {
                    if (!isCurrent(connection, listener)) {
                        state.cancelTimeout();
                        return;
                    }
                    if (!state.isStarting()) return;
                    if (state.isExpired()) {
                        state.failIfPending();
                        disconnect.accept(TIMED_OUT);
                        return;
                    }
                    if (error != null) {
                        state.failIfPending();
                        LOGGER.warn("MediaChat: /api/game/begin failed ({}).", safeError(error));
                        disconnect.accept(BEGIN_FAILED);
                        return;
                    }
                    String nonce;
                    try {
                        nonce = GameApi.string(result.get("nonce"));
                    } catch (RuntimeException e) {
                        state.failIfPending();
                        LOGGER.warn("MediaChat: invalid response from /api/game/begin.");
                        disconnect.accept(BEGIN_FAILED);
                        return;
                    }
                    if (!GamePolicy.isValidNonce(nonce) || !state.markWaitingAnswer(nonce)) {
                        state.failIfPending();
                        LOGGER.warn("MediaChat: invalid nonce from /api/game/begin.");
                        disconnect.accept(BEGIN_FAILED);
                        return;
                    }
                    ResourceLocation channel = ResourceLocation.fromNamespaceAndPath(
                            GamePolicy.LOGIN_NAMESPACE, GamePolicy.LOGIN_CHANNEL_PREFIX + nonce);
                    connection.send(new ClientboundCustomQueryPacket(
                            state.transactionId(), new DiscardedQueryPayload(channel)));
                }));
    }

    public static void handleAnswer(
            MinecraftServer server,
            Connection connection,
            PacketListener listener,
            State state,
            Consumer<GameProfile> setProfile,
            Consumer<Component> disconnect) {
        server.execute(() -> {
            if (!isCurrent(connection, listener)) {
                state.cancelTimeout();
                return;
            }
            if (state.isExpired()) {
                state.failIfPending();
                disconnect.accept(TIMED_OUT);
                return;
            }
            if (!state.beginResolve()) {
                state.failIfPending();
                disconnect.accept(UNEXPECTED_QUERY);
                return;
            }
            JsonObject request = new JsonObject();
            request.addProperty("nonce", state.nonce());
            GameApi.post(GamePolicy.RESOLVE_PATH, request, SERVER_KEY)
                    .thenApply(ResolvedProfile::parse)
                    .whenComplete((resolved, error) -> server.execute(() -> {
                        if (!isCurrent(connection, listener)) {
                            state.cancelTimeout();
                            return;
                        }
                        if (!state.isResolving()) return;
                        if (state.isExpired()) {
                            state.failIfPending();
                            disconnect.accept(TIMED_OUT);
                            return;
                        }
                        if (error != null) {
                            state.failIfPending();
                            LOGGER.warn("MediaChat: /api/game/resolve failed ({}).", safeError(error));
                            disconnect.accept(RESOLVE_FAILED);
                            return;
                        }
                        if (!resolved.permissions().contains("game.join")) {
                            state.failIfPending();
                            disconnect.accept(JOIN_DENIED);
                            return;
                        }
                        GameProfile profile = new GameProfile(resolved.profileId(), resolved.name());
                        if (resolved.officialTextures() != null) {
                            profile.getProperties().put("textures", resolved.officialTextures());
                        }
                        if (!state.markVerified(profile)) return;
                        connection.channel().attr(MIXED_SESSION)
                                .set(new MixedSession(resolved.id(), resolved.profileId()));
                        setProfile.accept(profile);
                    }));
        });
    }

    public static Component timedOutMessage() {
        return TIMED_OUT;
    }

    private static boolean isCurrent(Connection connection, PacketListener listener) {
        return connection.isConnected() && connection.getPacketListener() == listener;
    }

    private static String safeError(Throwable error) {
        Throwable cause = error.getCause() != null ? error.getCause() : error;
        return cause.getClass().getSimpleName();
    }

    record MixedSession(UUID accountId, UUID profileId) {
    }

    private record ResolvedProfile(
            UUID id,
            String name,
            UUID profileId,
            Set<String> permissions,
            Set<String> roleIds,
            Property officialTextures) {
        static ResolvedProfile parse(JsonObject result) {
            UUID id = GamePolicy.parseCanonicalUuid(GameApi.string(result.get("id")));
            UUID profileId = GamePolicy.parseCanonicalUuid(GameApi.string(result.get("profileId")));
            String name = result.has("minecraftName") && !result.get("minecraftName").isJsonNull()
                    ? GameApi.string(result.get("minecraftName"))
                    : GameApi.string(result.get("name"));
            if (!GamePolicy.isValidGameProfileName(name)) {
                throw new IllegalArgumentException("Invalid Minecraft profile name");
            }
            Set<String> permissions = readStrings(result, "permissions");
            Set<String> roleIds = readStrings(result, "roleIds");
            Property officialTextures = parseOfficialProperty(result.get("official"), profileId);
            return new ResolvedProfile(id, name, profileId, permissions, roleIds, officialTextures);
        }

        private static Property parseOfficialProperty(JsonElement element, UUID profileId) {
            if (element == null || element.isJsonNull() || !element.isJsonObject()) return null;
            JsonObject obj = element.getAsJsonObject();
            try {
                String value = GameApi.string(obj.get("value"));
                String signature = GameApi.string(obj.get("signature"));
                if (!GamePolicy.isValidOfficialTextures(value, signature, profileId)) {
                    LOGGER.warn("MediaChat: ignored invalid official textures payload from /api/game/resolve.");
                    return null;
                }
                return new Property("textures", value, signature);
            } catch (RuntimeException ignored) {
                LOGGER.warn("MediaChat: ignored malformed official textures payload from /api/game/resolve.");
                return null;
            }
        }

        private static Set<String> readStrings(JsonObject result, String field) {
            return result.getAsJsonArray(field).asList().stream()
                    .map(GameApi::string)
                    .collect(Collectors.toUnmodifiableSet());
        }
    }

    public static final class State {
        private enum Phase {
            STARTING,
            WAITING_ANSWER,
            RESOLVING,
            VERIFIED,
            FAILED
        }

        private final int transactionId;
        private final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(LOGIN_TIMEOUT_SECONDS);
        private final AtomicReference<ScheduledFuture<?>> timeout = new AtomicReference<>();
        private Phase phase = Phase.STARTING;
        private String nonce;
        private GameProfile verifiedProfile;

        State(int transactionId) {
            this.transactionId = transactionId;
        }

        public int transactionId() {
            return transactionId;
        }

        public boolean isExpired() {
            return System.nanoTime() - deadline >= 0;
        }

        public boolean isVerified() {
            return phase == Phase.VERIFIED;
        }

        public boolean matchesProfile(GameProfile profile) {
            return verifiedProfile != null
                    && profile != null
                    && Objects.equals(verifiedProfile.getId(), profile.getId())
                    && Objects.equals(verifiedProfile.getName(), profile.getName());
        }

        boolean isStarting() {
            return phase == Phase.STARTING;
        }

        boolean isResolving() {
            return phase == Phase.RESOLVING;
        }

        String nonce() {
            return nonce;
        }

        void setTimeout(ScheduledFuture<?> future) {
            timeout.set(future);
            if (phase == Phase.VERIFIED || phase == Phase.FAILED) {
                cancelTimeout();
            }
        }

        void cancelTimeout() {
            ScheduledFuture<?> future = timeout.getAndSet(null);
            if (future != null) future.cancel(false);
        }

        boolean markWaitingAnswer(String nonce) {
            if (phase != Phase.STARTING) return false;
            this.nonce = nonce;
            this.phase = Phase.WAITING_ANSWER;
            return true;
        }

        boolean beginResolve() {
            if (phase != Phase.WAITING_ANSWER || nonce == null) return false;
            this.phase = Phase.RESOLVING;
            return true;
        }

        boolean markVerified(GameProfile profile) {
            if (phase != Phase.RESOLVING) return false;
            this.verifiedProfile = profile;
            this.phase = Phase.VERIFIED;
            cancelTimeout();
            return true;
        }

        public boolean failIfPending() {
            cancelTimeout();
            if (phase == Phase.FAILED || phase == Phase.VERIFIED) return false;
            this.phase = Phase.FAILED;
            return true;
        }
    }
}
