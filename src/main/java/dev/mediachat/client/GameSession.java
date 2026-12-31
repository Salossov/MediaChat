package dev.mediachat.client;

import com.google.gson.JsonObject;
import dev.mediachat.game.GameApi;
import dev.mediachat.game.GamePayloads;
import dev.mediachat.game.GamePolicy;
import java.net.URI;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.function.Consumer;

final class GameSession {
    private static String token;
    private static volatile net.minecraft.network.Connection trustedConnection;
    private static volatile long generation;

    static synchronized CompletableFuture<JsonObject> login(Consumer<URI> open) {
        return loginInBrowser(open);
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
                            token = GameApi.string(result.get("token"));
                            generation++;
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
        generation++;
        String old = token;
        token = null;
        var previous = trustedConnection;
        trustedConnection = null;
        ChatConnectionStatus.resetIfMatches(previous);
        WaterMediaBridge.clear();
        net.minecraft.client.Minecraft.getInstance().execute(ChatImageCache::ensureSession);
        if (old != null) GameApi.post("/api/logout", new JsonObject(), old);
    }

    static synchronized CompletableFuture<IssuedTicket> requestTicket(String nonce) {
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
        if (token == null || generation != ticket.generation()) return false;
        send.accept(ticket.value());
        return true;
    }

    static synchronized CompletableFuture<ClaimedNonce> claim(String nonce) {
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
        return token != null && claimed != null && generation == claimed.generation();
    }

    static synchronized void installBrokerToken(String value) {
        if (value == null || value.isBlank() || value.length() > 256) throw new IllegalArgumentException("Invalid broker game token");
        token = value;
        generation++;
        var previous = trustedConnection;
        trustedConnection = null;
        if (previous != null) ChatConnectionStatus.resetIfMatches(previous);
        WaterMediaBridge.refreshAfterLogin();
    }

    static synchronized boolean hasGameSession() {
        return token != null && !token.isBlank();
    }

    public static synchronized String accessToken() {
        return token;
    }

    public static boolean connectedToNetwork() {
        var listener = net.minecraft.client.Minecraft.getInstance().getConnection();
        return listener != null && isTrustedConnection(listener.getConnection());
    }

    static boolean isTrustedConnection(net.minecraft.network.Connection connection) {
        return connection != null && connection == trustedConnection && connection.isConnected();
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
                if (!gameToken.equals(token) || generation != attempt) {
                    throw new IllegalStateException("Account changed during WaterMedia authorization");
                }
            }
            return new WaterMediaBridge.Credential(
                    scopedToken, System.currentTimeMillis() + expiresIn * 1000, attempt);
        });
    }

    static synchronized boolean isWaterMediaCredentialCurrent(WaterMediaBridge.Credential credential) {
        return credential != null && token != null && generation == credential.generation();
    }

    record IssuedTicket(String value, long generation) {
    }

    record ClaimedNonce(long generation) {
    }
}
