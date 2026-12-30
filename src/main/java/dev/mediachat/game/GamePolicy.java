package dev.mediachat.game;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;

public final class GamePolicy {
    public static final String LOGIN_NAMESPACE = "mediachat";
    public static final String LOGIN_CHANNEL_PREFIX = "login/";
    public static final String BEGIN_PATH = "/api/game/begin";
    public static final String CLAIM_PATH = "/api/game/claim";
    public static final String RESOLVE_PATH = "/api/game/resolve";
    static final String MESSAGES_PATH = "/api/game/messages";
    static final int MAX_DISPLAY_NAME_LENGTH = 64;
    static final int MAX_PENDING_ARCHIVES = 1024;
    static final int MAX_GAME_PROFILE_NAME_LENGTH = 16;
    public static final int MAX_OFFICIAL_TEXTURE_FIELD_LENGTH = 8192;
    private static final Pattern BASE64_PATTERN = Pattern.compile("^[A-Za-z0-9+/]+={0,2}$");
    private static final Pattern OFFICIAL_TEXTURE_PATH = Pattern.compile("^/texture/[0-9a-fA-F]{1,128}$");

    private GamePolicy() {
    }

    record ChatArchiveEntry(UUID id, String text, UUID messageId) {
    }

    static boolean isServerIntegrationEnabled(boolean dedicatedServer, String serverKey) {
        return dedicatedServer && serverKey != null && !serverKey.isBlank();
    }

    static boolean isMixedModeRequested(boolean dedicatedServer, boolean usesAuthentication, String mixedFlag) {
        return dedicatedServer && !usesAuthentication && "true".equals(mixedFlag);
    }

    static boolean isMixedLoginEnabled(
            boolean dedicatedServer, boolean usesAuthentication, String serverKey, String mixedFlag) {
        return isMixedModeRequested(dedicatedServer, usesAuthentication, mixedFlag)
                && serverKey != null && !serverKey.isBlank();
    }

    public static boolean isLoginChannel(String namespace, String path) {
        return LOGIN_NAMESPACE.equals(namespace) && path != null && path.startsWith(LOGIN_CHANNEL_PREFIX);
    }

    public static Optional<String> parseLoginNonce(String namespace, String path) {
        if (!isLoginChannel(namespace, path)) return Optional.empty();
        String nonce = path.substring(LOGIN_CHANNEL_PREFIX.length());
        return isValidNonce(nonce) ? Optional.of(nonce) : Optional.empty();
    }

    public static boolean isValidNonce(String raw) {
        if (raw == null || raw.length() != 32) return false;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) return false;
        }
        return true;
    }

    static boolean isValidGameProfileName(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_GAME_PROFILE_NAME_LENGTH) return false;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c <= 32 || c >= 127) return false;
        }
        return true;
    }

    static UUID parseCanonicalUuid(String raw) {
        if (raw == null) throw new IllegalArgumentException("Missing UUID");
        UUID uuid = UUID.fromString(raw);
        if (!uuid.toString().equals(raw)) {
            throw new IllegalArgumentException("Invalid canonical UUID");
        }
        return uuid;
    }

    static boolean matchesMinecraftProfile(UUID serverProfileId, UUID verifiedProfileId) {
        return serverProfileId != null && serverProfileId.equals(verifiedProfileId);
    }

    public static boolean isAllowedOfficialTextureUrl(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 256) return false;
        URI uri;
        try {
            uri = URI.create(raw);
        } catch (IllegalArgumentException ignored) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String path = uri.getRawPath();
        if (scheme == null || host == null || path == null) return false;
        boolean http = "http".equalsIgnoreCase(scheme);
        boolean https = "https".equalsIgnoreCase(scheme);
        if (!http && !https) return false;
        if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) return false;
        int port = uri.getPort();
        if (port != -1 && !(http && port == 80) && !(https && port == 443)) return false;
        if (!"textures.minecraft.net".equalsIgnoreCase(host)) return false;
        return OFFICIAL_TEXTURE_PATH.matcher(path).matches();
    }

    public static boolean isValidOfficialTextures(String value, String signature, UUID expectedProfileId) {
        if (expectedProfileId == null || !isValidBase64Field(value) || !isValidBase64Field(signature)) {
            return false;
        }
        JsonObject decoded;
        try {
            byte[] bytes = Base64.getDecoder().decode(value);
            JsonElement parsed = JsonParser.parseString(new String(bytes, StandardCharsets.UTF_8));
            if (!parsed.isJsonObject()) return false;
            decoded = parsed.getAsJsonObject();
        } catch (RuntimeException ignored) {
            return false;
        }
        if (decoded.has("profileId") && !decoded.get("profileId").isJsonNull()) {
            JsonElement pidEl = decoded.get("profileId");
            if (!pidEl.isJsonPrimitive() || !pidEl.getAsJsonPrimitive().isString()) return false;
            String actual = pidEl.getAsString().replace("-", "").toLowerCase(java.util.Locale.ROOT);
            String expected = expectedProfileId.toString().replace("-", "").toLowerCase(java.util.Locale.ROOT);
            if (!expected.equals(actual)) return false;
        }
        if (!decoded.has("textures") || !decoded.get("textures").isJsonObject()) return false;
        JsonObject textures = decoded.getAsJsonObject("textures");
        for (String key : new String[]{"SKIN", "CAPE", "ELYTRA"}) {
            if (!textures.has(key)) continue;
            JsonElement entryEl = textures.get(key);
            if (!entryEl.isJsonObject()) return false;
            JsonObject entry = entryEl.getAsJsonObject();
            if (entry.has("url")) {
                JsonElement urlEl = entry.get("url");
                if (!urlEl.isJsonPrimitive() || !urlEl.getAsJsonPrimitive().isString()) return false;
                if (!isAllowedOfficialTextureUrl(urlEl.getAsString())) return false;
            }
            if ("SKIN".equals(key) && entry.has("metadata")) {
                JsonElement metaEl = entry.get("metadata");
                if (!metaEl.isJsonObject()) return false;
                JsonObject meta = metaEl.getAsJsonObject();
                if (meta.has("model")) {
                    JsonElement modelEl = meta.get("model");
                    if (!modelEl.isJsonPrimitive() || !modelEl.getAsJsonPrimitive().isString()) return false;
                    String model = modelEl.getAsString();
                    if (!"slim".equals(model) && !"default".equals(model)) return false;
                }
            }
        }
        return true;
    }

    private static boolean isValidBase64Field(String raw) {
        return raw != null
                && !raw.isEmpty()
                && raw.length() <= MAX_OFFICIAL_TEXTURE_FIELD_LENGTH
                && raw.length() % 4 == 0
                && BASE64_PATTERN.matcher(raw).matches();
    }

    static String sanitizeDisplayName(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        StringBuilder cleaned = new StringBuilder(Math.min(raw.length(), MAX_DISPLAY_NAME_LENGTH));
        int codePoints = 0;
        for (int i = 0; i < raw.length() && codePoints < MAX_DISPLAY_NAME_LENGTH; ) {
            int cp = raw.codePointAt(i);
            i += Character.charCount(cp);
            if (Character.isISOControl(cp) || cp == '\u00A7' || Character.getType(cp) == Character.FORMAT) {
                continue;
            }
            cleaned.appendCodePoint(cp);
            codePoints++;
        }
        return cleaned.toString().strip();
    }

    static boolean shouldArchiveChatEvent(
            boolean integrationEnabled,
            boolean eventCanceled,
            UUID mediaChatId,
            boolean chatAllowed,
            String text) {
        return integrationEnabled
                && !eventCanceled
                && mediaChatId != null
                && chatAllowed
                && text != null
                && !text.isBlank();
    }

    static Optional<ChatArchiveEntry> createChatArchiveEntry(UUID mediaChatId, String text, UUID messageId) {
        if (mediaChatId == null || messageId == null || text == null || text.isBlank()) {
            return Optional.empty();
        }
        return Optional.of(new ChatArchiveEntry(mediaChatId, text, messageId));
    }
}
