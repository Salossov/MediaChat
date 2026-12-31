package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.mediachat.game.GameApi;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ChatNetwork {
    private static final int MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
    private static final Pattern HTTP_STATUS = Pattern.compile("\\bHTTP (\\d{3})\\b");
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();

    record SessionStamp(String token, Object connection) {
        boolean valid() {
            return token != null && !token.isBlank() && connection != null;
        }
    }

    static final class HttpStatusException extends RuntimeException {
        final int statusCode;

        HttpStatusException(int statusCode, String message) {
            super(message);
            this.statusCode = statusCode;
        }
    }

    private ChatNetwork() {}

    static SessionStamp sessionStamp() {
        if (!GameSession.connectedToNetwork()) return new SessionStamp(null, null);
        String token = GameSession.accessToken();
        if (token == null || token.isBlank()) return new SessionStamp(null, null);
        var listener = net.minecraft.client.Minecraft.getInstance().getConnection();
        if (listener == null) return new SessionStamp(null, null);
        return new SessionStamp(token, listener.getConnection());
    }

    static int statusCode(Throwable failure) {
        Throwable cause = failure;
        while (cause != null) {
            if (cause instanceof HttpStatusException http) return http.statusCode;
            String message = cause.getMessage();
            if (message != null) {
                Matcher matcher = HTTP_STATUS.matcher(message);
                if (matcher.find()) {
                    try {
                        return Integer.parseInt(matcher.group(1));
                    } catch (NumberFormatException ignored) {}
                }
            }
            cause = cause.getCause();
        }
        return 0;
    }

    static boolean isClientError(Throwable failure) {
        int code = statusCode(failure);
        return code >= 400 && code < 500;
    }

    static boolean available() {
        String token = GameSession.accessToken();
        return GameSession.connectedToNetwork() && token != null && !token.isBlank();
    }

    static CompletableFuture<JsonObject> list() {
        return post("/api/chat/snapshot", new JsonObject());
    }

    static CompletableFuture<JsonObject> players() {
        return post("/api/chat/players", new JsonObject());
    }

    static CompletableFuture<JsonObject> playerRoster() {
        JsonObject query = new JsonObject();
        query.addProperty("roster", true);
        return post("/api/chat/players", query);
    }

    static CompletableFuture<JsonObject> players(String handle) {
        JsonObject query = new JsonObject();
        query.addProperty("handle", handle);
        return post("/api/chat/players", query);
    }

    static CompletableFuture<JsonObject> searchPlayers(String query) {
        JsonObject body = new JsonObject();
        body.addProperty("query", query == null ? "" : query.strip());
        return post("/api/chat/players", body);
    }

    static CompletableFuture<JsonObject> packs() {
        return get("/api/chat/packs");
    }

    static CompletableFuture<JsonObject> collectPack(String packId, boolean added) {
        JsonObject body = new JsonObject();
        body.addProperty("added", added);
        return post("/api/chat/packs/" + encodePathSegment(packId) + "/collect", body);
    }

    static CompletableFuture<JsonObject> editPackItem(String packId, String itemId, String action, String targetPackId) {
        JsonObject body = new JsonObject();
        body.addProperty("action", action);
        if (targetPackId != null) body.addProperty("targetPackId", targetPackId);
        return post("/api/chat/packs/" + encodePathSegment(packId) + "/items/" + encodePathSegment(itemId) + "/action", body);
    }

    static CompletableFuture<JsonObject> history(String channelId, String before) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        if (before != null && !before.isBlank()) body.addProperty("before", before);
        return post("/api/chat/history", body);
    }

    static CompletableFuture<JsonObject> historyAround(String channelId, String around) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        body.addProperty("around", around);
        return post("/api/chat/history", body);
    }

    static CompletableFuture<JsonObject> historyAfter(String channelId, String after) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        body.addProperty("after", after);
        return post("/api/chat/history", body);
    }

    static CompletableFuture<JsonObject> read(String channelId, String messageId) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        body.addProperty("messageId", messageId);
        return post("/api/chat/read", body);
    }

    static CompletableFuture<JsonObject> player(String userId) {
        return get("/api/chat/player?userId=" + URLEncoder.encode(userId == null ? "" : userId, StandardCharsets.UTF_8));
    }

    static CompletableFuture<JsonObject> me() {
        return get("/api/me");
    }

    static CompletableFuture<JsonObject> getNamePreference() {
        return get("/api/chat/name-preference");
    }

    static CompletableFuture<JsonObject> setNamePreference(String nameStyle) {
        JsonObject body = new JsonObject();
        body.addProperty("nameStyle", ChatNameStyle.normalize(nameStyle));
        return post("/api/chat/name-preference", body);
    }

    static CompletableFuture<JsonObject> send(String channelId, String text, JsonObject media) {
        return send(channelId, UUID.randomUUID().toString(), text, media, null);
    }

    static CompletableFuture<JsonObject> send(String channelId, String clientId, String text, JsonObject media) {
        return send(channelId, clientId, text, media, null);
    }

    static CompletableFuture<JsonObject> send(String channelId, String clientId, String text, JsonObject media,
                                              String replyToId) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        body.addProperty("clientId", clientId);
        body.addProperty("text", text);
        if (media != null) body.add("media", media);
        if (replyToId != null && !replyToId.isBlank()) body.addProperty("replyToId", replyToId);
        return post("/api/chat/send", body);
    }

    static CompletableFuture<JsonObject> group(String title, String access, boolean fullHistory, JsonArray members) {
        JsonObject body = new JsonObject();
        body.addProperty("title", title);
        body.addProperty("access", access);
        body.addProperty("fullHistory", fullHistory);
        body.add("members", members);
        return post("/api/chat/group", body);
    }

    static CompletableFuture<JsonObject> groups() {
        return get("/api/chat/groups");
    }

    static CompletableFuture<JsonObject> groupDetails(String channelId) {
        return get("/api/chat/groups/" + encodePathSegment(channelId));
    }

    static CompletableFuture<JsonObject> joinGroup(String channelId) {
        JsonObject body = new JsonObject();
        body.addProperty("channelId", channelId);
        return post("/api/chat/join", body);
    }

    static CompletableFuture<JsonObject> updateGroup(String channelId, String title, String access, boolean fullHistory) {
        JsonObject body = new JsonObject();
        body.addProperty("title", title);
        body.addProperty("access", access);
        body.addProperty("fullHistory", fullHistory);
        return post("/api/chat/groups/" + encodePathSegment(channelId) + "/update", body);
    }

    static CompletableFuture<JsonObject> inviteToGroup(String channelId, JsonArray members) {
        JsonObject body = new JsonObject();
        body.add("members", members);
        return post("/api/chat/groups/" + encodePathSegment(channelId) + "/invite", body);
    }

    static CompletableFuture<JsonObject> approveGroupRequest(String channelId, String userId) {
        return post("/api/chat/groups/" + encodePathSegment(channelId)
                + "/requests/" + encodePathSegment(userId) + "/approve", new JsonObject());
    }

    static CompletableFuture<JsonObject> rejectGroupRequest(String channelId, String userId) {
        return post("/api/chat/groups/" + encodePathSegment(channelId)
                + "/requests/" + encodePathSegment(userId) + "/reject", new JsonObject());
    }

    static CompletableFuture<JsonObject> removeGroupMember(String channelId, String userId) {
        return post("/api/chat/groups/" + encodePathSegment(channelId)
                + "/members/" + encodePathSegment(userId) + "/remove", new JsonObject());
    }

    static CompletableFuture<JsonObject> leaveGroup(String channelId) {
        return post("/api/chat/groups/" + encodePathSegment(channelId) + "/leave", new JsonObject());
    }

    static CompletableFuture<JsonObject> direct(String userId) {
        JsonObject body = new JsonObject();
        body.addProperty("userId", userId);
        return post("/api/chat/dm", body);
    }

    static CompletableFuture<JsonObject> react(String messageId, String emoji) {
        JsonObject body = new JsonObject();
        body.addProperty("messageId", messageId);
        body.addProperty("emoji", emoji);
        return post("/api/chat/react", body);
    }

    static CompletableFuture<JsonObject> uploadImage(String channelId, String fileName, byte[] bytes) {
        try {
            if (bytes == null || bytes.length == 0) {
                return CompletableFuture.failedFuture(new IllegalArgumentException("Файл изображения пуст"));
            }
            int limit = ChatMediaInput.maxImageBytes();
            if (bytes.length > limit) {
                return CompletableFuture.failedFuture(new IllegalArgumentException(
                        "Файл превышает лимит " + ChatMediaInput.formatLimit(ChatMediaInput.effectiveMaxImageBytes())));
            }
            String bearer = token();
            URI target = GameApi.origin().resolve("/api/chat/media/upload");
            String safeName = (fileName == null || fileName.isBlank()) ? "image.png" : fileName;
            HttpRequest request = HttpRequest.newBuilder(target)
                    .timeout(Duration.ofSeconds(30))
                    .header("Authorization", "Bearer " + bearer)
                    .header("X-Chat-Channel", channelId)
                    .header("X-File-Name", URLEncoder.encode(safeName, StandardCharsets.UTF_8))
                    .header("Content-Type", "application/octet-stream")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(bytes))
                    .build();
            return HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
                    .orTimeout(30, TimeUnit.SECONDS)
                    .thenApply(response -> {
                        if (response.statusCode() != 200) {
                            throw new HttpStatusException(response.statusCode(),
                                    extractError(response.body(), "Не удалось загрузить изображение (" + response.statusCode() + ")"));
                        }
                        return JsonParser.parseString(response.body()).getAsJsonObject();
                    });
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    static CompletableFuture<JsonObject> deleteMedia(String mediaId) {
        return post("/api/chat/media/" + encodePathSegment(mediaId) + "/delete", new JsonObject());
    }

    record ImageFetchResult(int statusCode, byte[] bytes, String etag, String lastModified,
                            String cacheControl, String contentType, String vary) {
        boolean notModified() { return statusCode == 304; }
    }

    static boolean requestsAnimatedFrames(String relativePath) {
        return relativePath != null && relativePath.startsWith("/api/chat/pack-items/");
    }

    static CompletableFuture<byte[]> downloadImageBytes(String relativePath) {
        return fetchImage(relativePath, null, null).thenApply(ImageFetchResult::bytes);
    }

    static CompletableFuture<ImageFetchResult> fetchImage(String relativePath,
                                                          String ifNoneMatch,
                                                          String ifModifiedSince) {
        try {
            String bearer = token();
            URI base = GameApi.origin();
            String canonicalOrigin = ChatMediaDiskCache.normalizeOrigin(base);
            return fetchImage(relativePath, canonicalOrigin, bearer, ifNoneMatch, ifModifiedSince);
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    static final String FRAMES_MODE_MCAN = "1";
    static final String FRAMES_MODE_ORIGINAL = "original";
    static final String FRAMES_MODE_VIDEO = "video";

    static boolean isAllowedFramesMode(String framesMode) {
        return FRAMES_MODE_MCAN.equals(framesMode)
                || FRAMES_MODE_ORIGINAL.equals(framesMode)
                || FRAMES_MODE_VIDEO.equals(framesMode);
    }

    static CompletableFuture<ImageFetchResult> fetchImage(String relativePath,
                                                          String expectedOrigin,
                                                          String bearer,
                                                          String ifNoneMatch,
                                                          String ifModifiedSince) {
        return fetchImage(relativePath, expectedOrigin, bearer, ifNoneMatch, ifModifiedSince,
                requestsAnimatedFrames(relativePath) ? FRAMES_MODE_MCAN : null);
    }

    static CompletableFuture<ImageFetchResult> fetchImage(String relativePath,
                                                          String expectedOrigin,
                                                          String bearer,
                                                          String ifNoneMatch,
                                                          String ifModifiedSince,
                                                          String framesMode) {
        try {
            if (!ChatMediaDiskCache.isSafeRelativeMediaPath(relativePath)) {
                return CompletableFuture.failedFuture(new IllegalArgumentException("Недопустимый адрес медиа"));
            }
            if (bearer == null || bearer.isBlank()) {
                return CompletableFuture.failedFuture(new IllegalStateException("Chat is available on the trusted network only"));
            }
            URI base = GameApi.origin();
            String canonicalOrigin = ChatMediaDiskCache.normalizeOrigin(base);
            if (expectedOrigin != null && !canonicalOrigin.equals(expectedOrigin)) {
                return CompletableFuture.failedFuture(new IllegalStateException("Media origin changed"));
            }
            URI target = base.resolve(relativePath);
            if (!base.getScheme().equalsIgnoreCase(target.getScheme())
                    || !base.getAuthority().equalsIgnoreCase(target.getAuthority())) {
                return CompletableFuture.failedFuture(new IllegalArgumentException("Недопустимый адрес медиа"));
            }
            HttpRequest.Builder requestBuilder = HttpRequest.newBuilder(target)
                    .timeout(Duration.ofSeconds(20))
                    .header("Authorization", "Bearer " + bearer);
            if (requestsAnimatedFrames(relativePath) && isAllowedFramesMode(framesMode)) {
                requestBuilder.header("X-MediaChat-Frames", framesMode);
            }
            if (isSafeConditionalHeader(ifNoneMatch)) {
                requestBuilder.header("If-None-Match", ifNoneMatch.trim());
            }
            if (isSafeConditionalHeader(ifModifiedSince)) {
                requestBuilder.header("If-Modified-Since", ifModifiedSince.trim());
            }
            HttpRequest request = requestBuilder.GET().build();
            return HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
                    .orTimeout(20, TimeUnit.SECONDS)
                    .thenApply(response -> {
                        try (InputStream in = response.body()) {
                            int status = response.statusCode();
                            String etag = response.headers().firstValue("ETag").orElse(null);
                            String lastModified = response.headers().firstValue("Last-Modified").orElse(null);
                            String cacheControl = response.headers().firstValue("Cache-Control").orElse(null);
                            String contentType = response.headers().firstValue("Content-Type").orElse(null);
                            String vary = response.headers().firstValue("Vary").orElse(null);
                            if (status == 304) {
                                return new ImageFetchResult(304, new byte[0], etag, lastModified,
                                        cacheControl, contentType, vary);
                            }
                            if (status != 200) {
                                throw new HttpStatusException(status, "Media HTTP " + status);
                            }
                            return new ImageFetchResult(200, readBounded(in, MAX_DOWNLOAD_BYTES),
                                    etag, lastModified, cacheControl, contentType, vary);
                        } catch (IOException error) {
                            throw new IllegalStateException("Ошибка чтения изображения", error);
                        }
                    });
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    private static boolean isSafeConditionalHeader(String value) {
        return value != null && !value.isBlank() && value.length() <= 256
                && value.indexOf('\r') < 0 && value.indexOf('\n') < 0 && value.indexOf('\0') < 0;
    }

    private static byte[] readBounded(InputStream in, int maxBytes) throws IOException {
        byte[] buffer = new byte[8192];
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > maxBytes) throw new IOException("Изображение слишком большое");
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static String extractError(String body, String fallback) {
        if (body == null || body.isBlank()) return fallback;
        try {
            JsonObject json = JsonParser.parseString(body).getAsJsonObject();
            if (json.has("error") && json.get("error").isJsonPrimitive()) {
                String msg = json.get("error").getAsString();
                if (!msg.isBlank() && msg.length() <= 140) return msg;
            }
        } catch (RuntimeException ignored) {}
        return fallback;
    }

    private static String encodePathSegment(String value) {
        return URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static CompletableFuture<JsonObject> post(String path, JsonObject body) {
        try {
            return GameApi.post(path, body, token());
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    private static CompletableFuture<JsonObject> get(String path) {
        try {
            return GameApi.get(path, token());
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    private static String token() {
        String token = GameSession.accessToken();
        if (!GameSession.connectedToNetwork() || token == null || token.isBlank()) {
            throw new IllegalStateException("Chat is available on the trusted network only");
        }
        return token;
    }
}
