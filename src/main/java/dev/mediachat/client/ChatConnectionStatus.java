package dev.mediachat.client;

import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ChatConnectionStatus {
    enum State {
        DISCONNECTED("нет подключения", "Подключитесь к серверу MediaChat.", 0xFFADC2CF),
        SINGLEPLAYER("одиночная игра",
                "Чат MediaChat доступен на сервере этой сети. В одиночной игре используется обычный чат.", 0xFFADC2CF),
        READY("подключено", "Чат MediaChat готов к работе.", 0xFF7BE088),
        PENDING("проверка…", "Выполняется проверка подключения к сети MediaChat…", 0xFFFFCF76),
        UNTRUSTED("недоверенный сервер",
                "Этот сервер не входит в список доверенных серверов MediaChat. Проверьте настройки брокера/лаунчера.", 0xFFFF8F8F),
        NO_SESSION("нужен вход",
                "Войдите в MediaChat из главного меню и подключитесь к серверу заново.", 0xFFFFCF76),
        AUTH_FAILED("ошибка входа",
                "Не удалось подтвердить сеанс MediaChat. Войдите заново и переподключитесь к серверу.", 0xFFFF8F8F),
        NO_CHALLENGE("обычный сервер",
                "Этот сервер не использует интеграцию MediaChat.", 0xFFADC2CF);

        private final String shortLabel;
        private final String message;
        private final int color;

        State(String shortLabel, String message, int color) {
            this.shortLabel = shortLabel;
            this.message = message;
            this.color = color;
        }

        String shortLabel() {
            return shortLabel;
        }

        String message() {
            return message;
        }

        int color() {
            return color;
        }
    }

    record Snapshot(Object connection, State state, String detail) {
        static final Snapshot NONE = new Snapshot(null, State.DISCONNECTED, "");
    }

    record StatusInfo(State state, String detail) {
        String shortLabel() {
            return state.shortLabel();
        }

        String message() {
            return state.message();
        }

        String diagnosticLine() {
            return detail.isEmpty() ? state.name() : state.name() + " (" + detail + ")";
        }
    }

    private static final Pattern HTTP_ERROR = Pattern.compile("\\bMediaChat HTTP \\d{3}\\b");
    private static final Set<String> SAFE_ERROR_MESSAGES = Set.of(
            "Not signed in",
            "Local broker did not respond",
            "Local broker rejected the game request",
            "Game server is not part of the configured MediaChat network",
            "Broker network configuration does not match this game API",
            "Invalid game instance binding",
            "Invalid local broker name",
            "Invalid broker game token",
            "Invalid ticket",
            "Claim rejected",
            "Choose a trusted MediaChat server first",
            "invalid challenge nonce",
            "missing ticket channel",
            "session changed during verification"
    );
    private static final int MAX_LOGGED_KEYS = 64;
    private static final Set<String> LOGGED_KEYS = ConcurrentHashMap.newKeySet();

    private static volatile Snapshot currentSnapshot = Snapshot.NONE;

    private ChatConnectionStatus() {
    }

    static synchronized void markPending(Object connection) {
        if (connection == null) return;
        currentSnapshot = new Snapshot(connection, State.PENDING, "");
    }

    static synchronized void markReady(Object connection) {
        if (connection == null) return;
        currentSnapshot = new Snapshot(connection, State.READY, "");
    }

    static synchronized void markUntrusted(Object connection, String detail) {
        if (connection == null) return;
        currentSnapshot = new Snapshot(connection, State.UNTRUSTED, sanitizeDetail(detail));
    }

    static synchronized void markAuthFailed(Object connection, String detail) {
        if (connection == null) return;
        currentSnapshot = new Snapshot(connection, State.AUTH_FAILED, sanitizeDetail(detail));
    }

    static synchronized void reset() {
        currentSnapshot = Snapshot.NONE;
        LOGGED_KEYS.clear();
    }

    static synchronized void resetIfMatches(Object connection) {
        if (connection == null || currentSnapshot.connection() == connection) {
            currentSnapshot = Snapshot.NONE;
        }
    }

    static StatusInfo current() {
        var client = net.minecraft.client.Minecraft.getInstance();
        var listener = client.getConnection();
        Object connection = listener != null ? listener.getConnection() : null;
        boolean hasWorld = client.level != null && client.player != null;
        boolean singleplayer = client.hasSingleplayerServer();
        boolean available = ChatNetwork.available();
        boolean hasSession = GameSession.hasGameSession();
        boolean brokerConfigured = BrokerBridge.configured();
        String envServer = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
        boolean envConfigured = envServer != null && !envServer.isBlank();
        return resolve(hasWorld, singleplayer, available, hasSession, connection,
                brokerConfigured, envConfigured, currentSnapshot);
    }

    static StatusInfo resolve(
            boolean hasWorld,
            boolean singleplayer,
            boolean available,
            boolean hasGameSession,
            Object currentConnection,
            boolean brokerConfigured,
            boolean envServerConfigured,
            Snapshot snapshot) {
        if (!hasWorld || currentConnection == null) {
            return new StatusInfo(State.DISCONNECTED, "");
        }
        if (singleplayer) {
            return new StatusInfo(State.SINGLEPLAYER, "");
        }
        if (available) {
            return new StatusInfo(State.READY, "");
        }
        if (snapshot != null && snapshot.connection() == currentConnection) {
            if (snapshot.state() == State.PENDING) {
                return new StatusInfo(State.PENDING, snapshot.detail());
            }
            if (snapshot.state() == State.UNTRUSTED) {
                return new StatusInfo(State.UNTRUSTED, snapshot.detail());
            }
            if (snapshot.state() == State.AUTH_FAILED) {
                return new StatusInfo(State.AUTH_FAILED, snapshot.detail());
            }
        }
        if (!hasGameSession && !brokerConfigured && !envServerConfigured) {
            return new StatusInfo(State.NO_SESSION, "no local session or broker config");
        }
        if (!hasGameSession) {
            return new StatusInfo(State.NO_CHALLENGE, "no MediaChat challenge received (not signed in)");
        }
        return new StatusInfo(State.NO_CHALLENGE, "no MediaChat challenge received");
    }

    static boolean markLoggedOnce(String key) {
        if (key == null || key.isEmpty()) return false;
        if (LOGGED_KEYS.size() >= MAX_LOGGED_KEYS) {
            LOGGED_KEYS.clear();
        }
        return LOGGED_KEYS.add(key);
    }

    static String safeErrorSummary(Throwable failure) {
        if (failure == null) return "unknown";
        Throwable cursor = failure;
        while (cursor != null) {
            String message = cursor.getMessage();
            if (message != null && !message.isBlank()) {
                Matcher http = HTTP_ERROR.matcher(message);
                if (http.find()) return http.group();
                if (SAFE_ERROR_MESSAGES.contains(message)) return message;
            }
            cursor = cursor.getCause();
        }
        Throwable root = failure;
        while (root.getCause() != null) {
            root = root.getCause();
        }
        return root.getClass().getSimpleName();
    }

    static String sanitizeDetail(String detail) {
        if (detail == null || detail.isBlank()) return "";
        String cleaned = detail.replaceAll("[\\r\\n\\t]+", " ").strip();
        return cleaned.length() > 160 ? cleaned.substring(0, 160) : cleaned;
    }

    enum ChatOpenDecision {
        IGNORE,
        VANILLA_IN_BED,
        VANILLA_UNAVAILABLE,
        VANILLA_PREFILLED,
        VANILLA_COMMAND_KEY,
        VANILLA_KEY_FALLBACK,
        CANCEL_DUPLICATE,
        OPEN_MEDIACHAT
    }

    static final long KEY_RECENT_WINDOW_NANOS = 250_000_000L;

    static boolean isKeyRecent(long lastPressNanos, long nowNanos) {
        return lastPressNanos != 0L && nowNanos - lastPressNanos <= KEY_RECENT_WINDOW_NANOS;
    }

    static ChatOpenDecision evaluateChatOpen(
            boolean hasLevelAndPlayer,
            boolean chatAvailable,
            boolean isChatScreen,
            boolean isExactChatScreen,
            boolean isInBedChatScreen,
            String initialText,
            boolean chatKeyActive,
            boolean commandKeyActive,
            boolean currentIsChatPreview,
            boolean currentIsNull) {
        if (!hasLevelAndPlayer || !isChatScreen) return ChatOpenDecision.IGNORE;
        if (isInBedChatScreen) return ChatOpenDecision.VANILLA_IN_BED;
        if (!chatAvailable) return ChatOpenDecision.VANILLA_UNAVAILABLE;
        if (initialText != null) {
            if (!initialText.isEmpty()) return ChatOpenDecision.VANILLA_PREFILLED;
            if (!isExactChatScreen && commandKeyActive) return ChatOpenDecision.VANILLA_COMMAND_KEY;
        } else if (!chatKeyActive || commandKeyActive) {
            return ChatOpenDecision.VANILLA_KEY_FALLBACK;
        }
        if (currentIsChatPreview) return ChatOpenDecision.CANCEL_DUPLICATE;
        if (currentIsNull) return ChatOpenDecision.OPEN_MEDIACHAT;
        return ChatOpenDecision.IGNORE;
    }

    static String formatLogKey(Object connection, StatusInfo info, String extra) {
        int connId = connection == null ? 0 : System.identityHashCode(connection);
        return connId + ":" + info.state().name() + ":" + Objects.toString(extra, "");
    }
}
