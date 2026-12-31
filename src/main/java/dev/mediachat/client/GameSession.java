package dev.mediachat.client;

import com.google.gson.JsonObject;
import dev.mediachat.game.GameApi;
import dev.mediachat.game.GamePayloads;
import dev.mediachat.game.GamePolicy;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.function.Consumer;
import java.util.function.Supplier;

final class GameSession {
    private static GameSessionCache.Session session;
    private static boolean cacheLoaded;
    private static boolean automaticEnabled = true;
    private static CompletableFuture<JsonObject> automaticLogin;
    private static volatile net.minecraft.network.Connection trustedConnection;
    private static volatile long generation;

    static synchronized CompletableFuture<JsonObject> login(Consumer<URI> open) {
        return loginInBrowser(open);
    }

    static synchronized CompletableFuture<JsonObject> loginAutomatically() {
        if (!automaticEnabled) return CompletableFuture.completedFuture(null);
        if (automaticLogin != null && !automaticLogin.isDone()) return automaticLogin;
        String current = accessToken();
        long attempt = generation;
        if (current == null) {
            automaticLogin = loginWithBroker(attempt);
        } else {
            automaticLogin = readAccount(current).exceptionallyCompose(error -> {
                if (ChatNetwork.statusCode(error) != 401) return CompletableFuture.failedFuture(error);
                synchronized (GameSession.class) {
                    if (generation != attempt || !Objects.equals(current, accessToken())) {
                        return CompletableFuture.completedFuture(null);
                    }
                    clearSession();
                    return loginWithBroker(generation);
                }
            });
        }
        return automaticLogin;
    }

    private static CompletableFuture<JsonObject> loginWithBroker(long attempt) {
        if (!BrokerBridge.configured()) return CompletableFuture.completedFuture(null);
        return BrokerBridge.requestMenuSession().thenCompose(issued ->
                readAccount(issued.token()).thenApply(user -> installBrokerToken(issued, attempt) ? user : null));
    }

    private static CompletableFuture<JsonObject> readAccount(String token) {
        return GameApi.get("/api/me", token);
    }

    private static synchronized CompletableFuture<JsonObject> loginInBrowser(Consumer<URI> open) {
        long attempt = ++generation;
        return CompletableFuture.supplyAsync(() -> {
            try {
                JsonObject device = new JsonObject();
                device.addProperty("kind", "game");
                JsonObject start = GameApi.post("/api/device/start", device, null).join();
                URI base = GameApi.origin();
                URI verification = base.resolve(start.get("verificationUrl").getAsString());
                if (!Objects.equals(base.getScheme(), verification.getScheme())
                        || !Objects.equals(base.getAuthority(), verification.getAuthority())) {
                    throw new IllegalStateException("Invalid verification URL");
                }
                open.accept(verification);
                long deadline = System.nanoTime() + Duration.ofSeconds(Math.min(300, start.get("expiresIn").getAsLong())).toNanos();
                JsonObject request = new JsonObject();
                request.addProperty("secret", start.get("secret").getAsString());
                while (System.nanoTime() < deadline && generation == attempt) {
                    Thread.sleep(2000);
                    if (generation != attempt) throw new IllegalStateException("Cancelled");
                    JsonObject result = GameApi.post("/api/device/poll", request, null).join();
                    if (result.has("token")) {
                        JsonObject user = result.getAsJsonObject("user");
                        synchronized (GameSession.class) {
                            if (generation != attempt) throw new IllegalStateException("Cancelled");
                            installSession(GameSessionCache.issued(GameApi.string(result.get("token")),
                                    GameSessionCache.DAY_SECONDS));
                            automaticEnabled = true;
                        }
                        WaterMediaBridge.refreshAfterLogin();
                        return user;
                    }
                }
                throw new IllegalStateException("Expired or cancelled");
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new CompletionException(e);
            }
        });
    }

    static synchronized void logout() {
        String old = accessToken();
        automaticEnabled = false;
        clearSession();
        if (old != null) GameApi.post("/api/logout", new JsonObject(), old);
    }

    private static void clearSession() {
        generation++;
        session = null;
        GameSessionCache.clear(GameSessionCache.path());
        var previous = trustedConnection;
        trustedConnection = null;
        ChatConnectionStatus.resetIfMatches(previous);
        WaterMediaBridge.clear();
        net.minecraft.client.Minecraft.getInstance().execute(ChatImageCache::ensureSession);
    }

    static synchronized CompletableFuture<IssuedTicket> requestTicket(String nonce) {
        String token = accessToken();
        if (token == null) return CompletableFuture.failedFuture(new IllegalStateException("Not signed in"));
        long attempt = generation;
        JsonObject body = new JsonObject();
        body.addProperty("nonce", nonce);
        return GameApi.post("/api/game/ticket", body, token).thenApply(result -> {
            String value = GameApi.string(result.get("ticket"));
            if (value.isBlank() || value.length() > GamePayloads.MAX_TICKET_LENGTH) {
                throw new IllegalArgumentException("Invalid ticket");
            }
            return new IssuedTicket(value, attempt);
        });
    }

    static synchronized boolean sendIfCurrent(IssuedTicket ticket, Consumer<String> send) {
        if (accessToken() == null || generation != ticket.generation()) return false;
        send.accept(ticket.value());
        return true;
    }

    static synchronized CompletableFuture<ClaimedNonce> claim(String nonce) {
        String token = accessToken();
        if (token == null) return CompletableFuture.failedFuture(new IllegalStateException("Not signed in"));
        long attempt = generation;
        JsonObject body = new JsonObject();
        body.addProperty("nonce", nonce);
        return GameApi.post(GamePolicy.CLAIM_PATH, body, token).thenApply(result -> {
            var ok = result.get("ok");
            if (ok == null || !ok.isJsonPrimitive() || !ok.getAsJsonPrimitive().isBoolean() || !ok.getAsBoolean()) {
                throw new IllegalStateException("Claim rejected");
            }
            return new ClaimedNonce(attempt);
        });
    }

    static synchronized boolean isClaimCurrent(ClaimedNonce claimed) {
        return accessToken() != null && claimed != null && generation == claimed.generation();
    }

    private static synchronized boolean installBrokerToken(GameSessionCache.Session issued, long attempt) {
        if (generation != attempt || !automaticEnabled) return false;
        installSession(issued);
        WaterMediaBridge.refreshAfterLogin();
        return true;
    }

    private static void installSession(GameSessionCache.Session issued) {
        cacheLoaded = true;
        session = issued;
        generation++;
        var previous = trustedConnection;
        trustedConnection = null;
        if (previous != null) ChatConnectionStatus.resetIfMatches(previous);
        GameSessionCache.save(GameSessionCache.path(), GameApi.origin().toString(), issued);
    }

    static synchronized <T> CompletableFuture<T> withBrokerSession(String server, String nonce,
                                                                    Supplier<CompletableFuture<T>> action) {
        String current = accessToken();
        if (current == null) return brokerThen(server, nonce, action);
        long attempt = generation;
        return action.get().exceptionallyCompose(error -> {
            if (ChatNetwork.statusCode(error) != 401) return CompletableFuture.failedFuture(error);
            synchronized (GameSession.class) {
                if (generation != attempt || !Objects.equals(current, accessToken())) {
                    return CompletableFuture.failedFuture(error);
                }
                clearSession();
                return brokerThen(server, nonce, action);
            }
        });
    }

    private static <T> CompletableFuture<T> brokerThen(String server, String nonce, Supplier<CompletableFuture<T>> action) {
        if (!automaticEnabled) return CompletableFuture.failedFuture(new IllegalStateException("Not signed in"));
        long attempt = generation;
        return BrokerBridge.requestSession(server, nonce).thenCompose(issued -> {
            synchronized (GameSession.class) {
                if (!installBrokerToken(issued, attempt) && accessToken() == null) {
                    return CompletableFuture.failedFuture(new IllegalStateException("Account changed during sign-in"));
                }
                return action.get();
            }
        });
    }

    static synchronized boolean hasGameSession() {
        return accessToken() != null;
    }

    public static synchronized String accessToken() {
        if (!cacheLoaded) {
            cacheLoaded = true;
            var path = GameSessionCache.path();
            if (Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    session = GameSessionCache.read(path, GameApi.origin().toString(), System.currentTimeMillis());
                } catch (IllegalArgumentException ignored) {
                }
            }
        }
        if (session != null && session.expiresAt() <= System.currentTimeMillis()) clearSession();
        return session == null ? null : session.token();
    }

    public static boolean connectedToNetwork() {
        var listener = net.minecraft.client.Minecraft.getInstance().getConnection();
        return listener != null && isTrustedConnection(listener.getConnection());
    }

    static boolean isTrustedConnection(net.minecraft.network.Connection connection) {
        return connection != null && connection == trustedConnection && connection.isConnected() && hasGameSession();
    }

    static synchronized void markTrustedConnection(net.minecraft.network.Connection connection) {
        trustedConnection = hasGameSession() ? connection : null;
    }

    static synchronized void setConnectedToNetwork(boolean connected) {
        if (!connected) {
            var previous = trustedConnection;
            trustedConnection = null;
            if (previous != null) ChatConnectionStatus.resetIfMatches(previous);
        }
    }

    static synchronized CompletableFuture<WaterMediaBridge.Credential> requestWaterMediaCredential() {
        String token = accessToken();
        if (token == null) return CompletableFuture.failedFuture(new IllegalStateException("Not signed in"));
        String gameToken = token;
        long attempt = generation;
        return GameApi.post("/api/game/watermedia/token", new JsonObject(), gameToken).thenApply(result -> {
            String scopedToken = GameApi.string(result.get("token"));
            long expiresIn = result.get("expiresIn").getAsLong();
            if (scopedToken.isBlank() || scopedToken.length() > 512 || expiresIn < 1 || expiresIn > 3600) {
                throw new IllegalArgumentException("Invalid WaterMedia upload credential");
            }
            synchronized (GameSession.class) {
                if (!gameToken.equals(accessToken()) || generation != attempt) {
                    throw new IllegalStateException("Account changed during WaterMedia authorization");
                }
            }
            return new WaterMediaBridge.Credential(
                    scopedToken, System.currentTimeMillis() + expiresIn * 1000, attempt);
        });
    }

    static synchronized boolean isWaterMediaCredentialCurrent(WaterMediaBridge.Credential credential) {
        return credential != null && accessToken() != null && generation == credential.generation();
    }

    record IssuedTicket(String value, long generation) {
    }

    record ClaimedNonce(long generation) {
    }
}
