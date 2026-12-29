package dev.mediachat.client;

import dev.mediachat.game.GameApi;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientTickEvent;

import java.lang.reflect.Field;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class WaterMediaBridge {
    private static final String WATERMEDIA_CLASS = "org.watermedia.WaterMedia";
    private static final String WATERMEDIA_PLAYER_API = "org.watermedia.api.player.PlayerAPI";
    private static final String WATERMEDIA_CONFIG = "org.watermedia.WaterMediaConfig";
    private static final String PLAYBACK_IMPL = "dev.mediachat.client.WaterMediaPlayback";
    private static final String TOKEN_HEADER = "X-WaterMedia-Token";
    private static final String STORAGE_PATH = "/watermedia";
    private static final String UPLOAD_PATH = "/watermedia/upload";
    private static final Pattern REMOTE_ID = Pattern.compile("[A-Za-z0-9]{1,64}");
    private static final Pattern REMOTE_LINK_IN_TEXT = Pattern.compile(
            "(?<![A-Za-z0-9+.-])(water://remote/[A-Za-z0-9]{1,64})(?![A-Za-z0-9/_\\-?%#]|\\.[A-Za-z0-9])",
            Pattern.CASE_INSENSITIVE);
    private static final long REFRESH_MARGIN_MILLIS = 120_000L;
    private static final long RETRY_DELAY_MILLIS = 30_000L;
    private static final AtomicBoolean REFRESHING = new AtomicBoolean();
    private static volatile Credential credential;
    private static volatile long retryAfter;

    private WaterMediaBridge() {
    }

    static void refreshAfterLogin() {
        refreshIfConfigured();
    }

    static void clear() {
        credential = null;
        retryAfter = 0;
    }

    public static boolean isAvailable() {
        try {
            ClassLoader cl = WaterMediaBridge.class.getClassLoader();
            Class.forName(WATERMEDIA_CLASS, false, cl);
            Class.forName(WATERMEDIA_PLAYER_API, false, cl);
            return true;
        } catch (ClassNotFoundException | LinkageError ignored) {
            return false;
        }
    }

    public static String normalizeRemoteUri(String raw) {
        if (raw == null) return null;
        String trimmed = raw.strip();
        if (trimmed.isEmpty() || trimmed.length() > 80) return null;
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
        if (!"water".equalsIgnoreCase(uri.getScheme())
                || !"remote".equalsIgnoreCase(uri.getHost())
                || uri.getPort() != -1
                || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null
                || uri.getRawFragment() != null) {
            return null;
        }
        String path = uri.getRawPath();
        if (path == null || path.length() < 2 || path.charAt(0) != '/') return null;
        String id = path.substring(1);
        if (!REMOTE_ID.matcher(id).matches()) return null;
        return "water://remote/" + id;
    }

    public static String extractRemoteUri(String text) {
        if (text == null || text.isEmpty()) return null;
        Matcher matcher = REMOTE_LINK_IN_TEXT.matcher(text);
        return matcher.find() ? normalizeRemoteUri(matcher.group(1)) : null;
    }

    static Playback openPlayback(String rawUri) {
        String normalized = normalizeRemoteUri(rawUri);
        if (normalized == null) {
            return StaticPlayback.error("Укажите ссылку вида water://remote/<id>");
        }
        if (!isAvailable()) {
            return StaticPlayback.error("WaterMedia 3.0.3 не установлен");
        }
        try {
            Class<?> implClass = Class.forName(PLAYBACK_IMPL, true, WaterMediaBridge.class.getClassLoader());
            return (Playback) implClass.getMethod("open", String.class).invoke(null, normalized);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException failure) {
            return StaticPlayback.error("Не удалось запустить плеер WaterMedia");
        }
    }

    public static boolean targetsMediaChatUpload(URL requestUrl) {
        if (requestUrl == null) return false;
        try {
            return matchesEndpoint(requestUrl.toURI(), UPLOAD_PATH);
        } catch (URISyntaxException | IllegalArgumentException failure) {
            return false;
        }
    }

    public static String uploadToken(URL requestUrl, String header, String fallback) {
        if (!TOKEN_HEADER.equalsIgnoreCase(header) || !targetsMediaChatUpload(requestUrl)) {
            return fallback;
        }
        Credential active = credential;
        long now = System.currentTimeMillis();
        if (active == null || !GameSession.isWaterMediaCredentialCurrent(active)
                || active.expiresAtMillis() <= now) {
            refreshIfConfigured();
            return "";
        }
        if (active.expiresAtMillis() - now <= REFRESH_MARGIN_MILLIS) refreshIfConfigured();
        return active.token();
    }

    @SubscribeEvent
    public static void onClientTick(ClientTickEvent.Post event) {
        Credential active = credential;
        long now = System.currentTimeMillis();
        if (now >= retryAfter && ((active == null && retryAfter > 0)
                || (active != null && active.expiresAtMillis() - now <= REFRESH_MARGIN_MILLIS))) {
            refreshIfConfigured();
        }
    }

    private static void refreshIfConfigured() {
        if (System.currentTimeMillis() < retryAfter || REFRESHING.get()) return;
        if (!GameSession.hasGameSession() || !targetsMediaChatStorage()) {
            retryAfter = 0;
            credential = null;
            return;
        }
        if (!REFRESHING.compareAndSet(false, true)) return;

        GameSession.requestWaterMediaCredential().whenComplete((next, failure) -> {
            try {
                if (failure == null && GameSession.isWaterMediaCredentialCurrent(next)) {
                    credential = next;
                    retryAfter = 0;
                } else {
                    retryAfter = System.currentTimeMillis() + RETRY_DELAY_MILLIS;
                }
            } finally {
                REFRESHING.set(false);
            }
        });
    }

    private static boolean targetsMediaChatStorage() {
        try {
            Class<?> configClass = Class.forName(WATERMEDIA_CONFIG, false,
                    WaterMediaBridge.class.getClassLoader());
            Object network = configClass.getField("network").get(null);
            Field remoteUrl = network.getClass().getField("remoteUrl");
            Object value = remoteUrl.get(network);
            if (!(value instanceof String configured)) return false;
            String trimmed = configured.endsWith("/")
                    ? configured.substring(0, configured.length() - 1) : configured;
            URI actual = URI.create(trimmed);
            return matchesEndpoint(actual, STORAGE_PATH);
        } catch (ReflectiveOperationException | IllegalArgumentException | LinkageError failure) {
            return false;
        }
    }

    static boolean matchesEndpoint(URI actual, String expectedPath) {
        if (actual == null || !actual.isAbsolute()
                || actual.getHost() == null
                || actual.getRawUserInfo() != null
                || actual.getRawQuery() != null
                || actual.getRawFragment() != null) {
            return false;
        }
        URI expected;
        try {
            expected = GameApi.origin().resolve(expectedPath);
        } catch (IllegalArgumentException failure) {
            return false;
        }
        String actualScheme = actual.getScheme();
        String expectedScheme = expected.getScheme();
        if (actualScheme == null || expectedScheme == null
                || !actualScheme.toLowerCase(Locale.ROOT).equals(expectedScheme.toLowerCase(Locale.ROOT))) {
            return false;
        }
        if (effectivePort(actual) != effectivePort(expected)) return false;
        if (!actual.getHost().equalsIgnoreCase(expected.getHost())) return false;
        String rawPath = actual.getRawPath();
        String normalizedPath = actual.normalize().getRawPath();
        return expectedPath.equals(rawPath) && expectedPath.equals(normalizedPath);
    }

    private static int effectivePort(URI uri) {
        int port = uri.getPort();
        if (port != -1) return port;
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    record Credential(String token, long expiresAtMillis, long generation) {
    }

    interface Playback extends AutoCloseable {
        void tick();
        void togglePlay();
        void toggleMute();
        void stop();
        PlaybackState state();

        @Override
        void close();
    }

    record PlaybackState(
            String statusText,
            boolean failed,
            boolean hasPlayer,
            boolean paused,
            boolean muted,
            long textureId,
            int width,
            int height,
            long timeMs,
            long durationMs,
            boolean isImage) {
    }

    private static final class StaticPlayback implements Playback {
        private final PlaybackState state;

        private StaticPlayback(PlaybackState state) {
            this.state = state;
        }

        static Playback error(String message) {
            return new StaticPlayback(new PlaybackState(
                    message, true, false, false, false, 0L, 0, 0, 0L, 0L, false));
        }

        @Override
        public void tick() {}

        @Override
        public void togglePlay() {}

        @Override
        public void toggleMute() {}

        @Override
        public void stop() {}

        @Override
        public PlaybackState state() {
            return state;
        }

        @Override
        public void close() {}
    }
}
