package dev.mediachat.game;

import com.google.common.net.InetAddresses;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

public final class GameApi {
    private static final String BASE = configuredOrigin();

    private static String configuredOrigin() {
        String explicit = System.getenv("MEDIA_CHAT_URL");
        if (explicit != null && !explicit.isBlank()) return explicit;
        if (net.neoforged.fml.loading.FMLEnvironment.dist.isClient()) {
            var file = net.neoforged.fml.loading.FMLPaths.CONFIGDIR.get().resolve("mediachat-broker.json");
            if (java.nio.file.Files.isRegularFile(file)) {
                try {
                    if (java.nio.file.Files.size(file) > 65536) throw new IllegalArgumentException("Invalid broker config");
                    var config = JsonParser.parseString(java.nio.file.Files.readString(file)).getAsJsonObject();
                    if (config.get("version").getAsInt() == 1) return string(config.get("api"));
                } catch (java.io.IOException | RuntimeException ignored) {
                }
            }
        }
        return "http://127.0.0.1:3210";
    }
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(10);
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();

    private GameApi() {
    }

    public static URI origin() {
        URI uri = URI.create(BASE);
        String path = uri.getRawPath();
        if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                || uri.getRawFragment() != null || (path != null && !path.matches("/*"))) {
            throw new IllegalArgumentException("Invalid MEDIA_CHAT_URL origin");
        }
        if ("https".equalsIgnoreCase(uri.getScheme())) return uri;
        if ("http".equalsIgnoreCase(uri.getScheme())
                && InetAddresses.isUriInetAddress(uri.getHost())
                && InetAddresses.forUriString(uri.getHost()).isLoopbackAddress()) {
            return uri;
        }
        throw new IllegalArgumentException("MEDIA_CHAT_URL requires HTTPS or a loopback address");
    }

    public static CompletableFuture<JsonObject> post(String path, JsonObject body, String bearer) {
        return request(path, HttpRequest.BodyPublishers.ofString(body.toString()), bearer);
    }

    public static CompletableFuture<JsonObject> get(String path, String bearer) {
        return request(path, null, bearer);
    }

    public static CompletableFuture<HttpResponse<InputStream>> openEventStream(
            String path, String bearer, String cursor) {
        try {
            URI base = origin();
            URI resolved = base.resolve(path);
            if (!Objects.equals(base.getScheme(), resolved.getScheme())
                    || !Objects.equals(base.getAuthority(), resolved.getAuthority())) {
                throw new IllegalArgumentException("Unexpected MediaChat origin");
            }
            HttpRequest.Builder request = HttpRequest.newBuilder(resolved)
                    .header("Accept", "text/event-stream")
                    .header("Cache-Control", "no-cache")
                    .GET();
            if (bearer != null) request.header("Authorization", "Bearer " + bearer);
            if (cursor != null && !cursor.isBlank()) request.header("Last-Event-ID", cursor);
            return HTTP.sendAsync(request.build(), HttpResponse.BodyHandlers.ofInputStream());
        } catch (RuntimeException e) {
            return CompletableFuture.failedFuture(e);
        }
    }

    static CompletableFuture<WebSocket> openMetricsSocket(String bearer, WebSocket.Listener listener) {
        try {
            URI origin = origin();
            URI endpoint = new URI("https".equalsIgnoreCase(origin.getScheme()) ? "wss" : "ws",
                    null, origin.getHost(), origin.getPort(), "/api/metrics/socket", null, null);
            return HTTP.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(5))
                    .header("Authorization", "Bearer " + bearer)
                    .buildAsync(endpoint, listener);
        } catch (RuntimeException | URISyntaxException e) {
            return CompletableFuture.failedFuture(e);
        }
    }

    public static String string(JsonElement value) {
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
            throw new IllegalArgumentException("Expected a JSON string");
        }
        return value.getAsString();
    }

    private static CompletableFuture<JsonObject> request(
            String path, HttpRequest.BodyPublisher body, String bearer) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(origin().resolve(path)).timeout(REQUEST_TIMEOUT);
            if (bearer != null) request.header("Authorization", "Bearer " + bearer);
            if (body != null) request.header("Content-Type", "application/json").POST(body);
            return HTTP.sendAsync(request.build(), HttpResponse.BodyHandlers.ofString())
                    .orTimeout(REQUEST_TIMEOUT.toSeconds(), java.util.concurrent.TimeUnit.SECONDS)
                    .thenApply(response -> {
                        if (response.statusCode() != 200) {
                            throw new IllegalStateException("MediaChat HTTP " + response.statusCode());
                        }
                        return JsonParser.parseString(response.body()).getAsJsonObject();
                    });
        } catch (RuntimeException e) {
            return CompletableFuture.failedFuture(e);
        }
    }
}
