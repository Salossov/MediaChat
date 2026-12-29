package dev.mediachat.game;

import java.util.Optional;
import java.util.UUID;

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
