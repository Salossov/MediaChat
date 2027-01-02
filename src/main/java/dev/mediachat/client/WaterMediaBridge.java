package dev.mediachat.client;

import dev.mediachat.game.GameApi;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientTickEvent;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class WaterMediaBridge {
    private static final String WATERMEDIA_CLASS = "org.watermedia.WaterMedia";
    private static final String WATERMEDIA_PLAYER_API = "org.watermedia.api.player.PlayerAPI";
    private static final String WATERMEDIA_CODECS_API = "org.watermedia.api.codecs.CodecsAPI";
    private static final String WATERMEDIA_IMAGE_READER = "org.watermedia.api.codecs.ImageReader";
    private static final String WATERMEDIA_PIXEL_FORMAT = "org.watermedia.api.util.PixelFormat";
    private static final String WATERMEDIA_CONFIG = "org.watermedia.WaterMediaConfig";
    private static final String PLAYBACK_IMPL = "dev.mediachat.client.WaterMediaPlayback";
    private static final String IMAGE_DECODER_IMPL = "dev.mediachat.client.WaterMediaImageDecoder";
    private static final String VIDEO_DECODER_IMPL = "dev.mediachat.client.WaterMediaVideoDecoder";
    private static final String FFMPEG_AVFORMAT = "org.bytedeco.ffmpeg.global.avformat";
    private static final String FFMPEG_AVCODEC = "org.bytedeco.ffmpeg.global.avcodec";
    private static final String FFMPEG_AVUTIL = "org.bytedeco.ffmpeg.global.avutil";
    private static final String FFMPEG_SWSCALE = "org.bytedeco.ffmpeg.global.swscale";
    static final int MAX_IMAGE_SOURCE_BYTES = 16 * 1024 * 1024;
    static final int MAX_VIDEO_SOURCE_BYTES = 4 * 1024 * 1024;
    static final int MAX_VIDEO_FRAME_SIDE = 512;
    static final long MAX_VIDEO_DURATION_MS = 30_000L;
    static final long MAX_VIDEO_DECODE_TIME_MS = 3_000L;
    private static final String TOKEN_HEADER = "X-WaterMedia-Token";
    private static final String STORAGE_PATH = "/watermedia";
    private static final String UPLOAD_PATH = "/watermedia/upload";
    private static final String DEFAULT_STORAGE = "http://localhost:25572";
    private static final Pattern REMOTE_ID = Pattern.compile("[A-Za-z0-9]{1,64}");
    private static final Pattern PLAYLIST_PATH = Pattern.compile("/watermedia/playlists/[A-Za-z0-9_-]{43}/index\\.m3u8");
    private static final Pattern REMOTE_LINK_IN_TEXT = Pattern.compile(
            "(?<![A-Za-z0-9+.-])(water://remote/[A-Za-z0-9]{1,64})(?![A-Za-z0-9/_\\-?%#]|\\.[A-Za-z0-9])",
            Pattern.CASE_INSENSITIVE);
    private static final long REFRESH_MARGIN_MILLIS = 120_000L;
    private static final long RETRY_DELAY_MILLIS = 30_000L;
    private static CompletableFuture<Credential> pendingCredential;
    private static volatile Credential credential;
    private static volatile long retryAfter;

    private WaterMediaBridge() {
    }

    static void refreshAfterLogin() {
        refreshIfConfigured();
    }

    static void clear() {
        synchronized (GameSession.class) {
            credential = null;
            pendingCredential = null;
            retryAfter = 0;
        }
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

    /**
     * Checks specifically for WaterMedia's local byte image decoder API ({@code CodecsAPI.reader}).
     * WaterFrames-only or player-only installations return {@code false}.
     */
    public static boolean isImageDecoderAvailable() {
        return isImageDecoderAvailable(WaterMediaBridge.class.getClassLoader());
    }

    static boolean isImageDecoderAvailable(ClassLoader cl) {
        if (cl == null) return false;
        try {
            Class.forName(WATERMEDIA_CLASS, false, cl);
            Class<?> codecs = Class.forName(WATERMEDIA_CODECS_API, false, cl);
            Class<?> reader = Class.forName(WATERMEDIA_IMAGE_READER, false, cl);
            Class<?> pixelFormat = Class.forName(WATERMEDIA_PIXEL_FORMAT, false, cl);
            Method method = codecs.getMethod("reader", ByteBuffer.class, pixelFormat);
            return reader.isAssignableFrom(method.getReturnType());
        } catch (ClassNotFoundException | NoSuchMethodException | LinkageError | SecurityException ignored) {
            return false;
        }
    }

    /**
     * Checks whether WaterMedia's bundled FFmpeg runtime is loaded and JavaCPP bindings are present.
     * WaterFrames-only installations or disabled/unloaded FFmpeg return {@code false}.
     */
    public static boolean isVideoDecoderAvailable() {
        return isVideoDecoderAvailable(WaterMediaBridge.class.getClassLoader());
    }

    static boolean isVideoDecoderAvailable(ClassLoader cl) {
        if (cl == null) return false;
        try {
            Class.forName(WATERMEDIA_CLASS, false, cl);
            Class<?> codecs = Class.forName(WATERMEDIA_CODECS_API, false, cl);
            Method loaded = codecs.getMethod("ffmpegLoaded");
            Object result = loaded.invoke(null);
            if (!(result instanceof Boolean ready) || !ready) return false;
            Class.forName(FFMPEG_AVFORMAT, false, cl);
            Class.forName(FFMPEG_AVCODEC, false, cl);
            Class.forName(FFMPEG_AVUTIL, false, cl);
            Class.forName(FFMPEG_SWSCALE, false, cl);
            return true;
        } catch (ReflectiveOperationException | LinkageError | SecurityException ignored) {
            return false;
        }
    }

    static boolean isWebm(byte[] bytes) {
        if (bytes == null || bytes.length < 16) return false;
        // EBML header magic: 1A 45 DF A3
        if ((bytes[0] & 0xFF) != 0x1A || (bytes[1] & 0xFF) != 0x45
                || (bytes[2] & 0xFF) != 0xDF || (bytes[3] & 0xFF) != 0xA3) {
            return false;
        }
        int limit = Math.min(bytes.length, 64);
        for (int i = 4; i + 4 <= limit; i++) {
            if (bytes[i] == 'w' && bytes[i + 1] == 'e' && bytes[i + 2] == 'b' && bytes[i + 3] == 'm') {
                return true;
            }
        }
        return false;
    }

    /**
     * Decodes already-authorized silent VP9 WebM derivative bytes via WaterMedia's bundled FFmpeg
     * using an in-memory custom {@code AVIOContext}. Never passes URLs, credentials, or temp files.
     */
    static DecodedImage decodeVideoBytes(byte[] bytes) {
        return decodeVideoBytes(
                bytes,
                AnimatedMedia.MAX_ATLAS_SIDE,
                MAX_VIDEO_FRAME_SIDE,
                AnimatedMedia.MAX_FRAMES,
                AnimatedMedia.MAX_ATLAS_PIXELS,
                MAX_VIDEO_SOURCE_BYTES,
                MAX_VIDEO_DURATION_MS,
                MAX_VIDEO_DECODE_TIME_MS);
    }

    static DecodedImage decodeVideoBytes(byte[] bytes, int maxAtlasSide, int maxFrameSide, int maxFrames,
                                         long maxAtlasPixels, int maxSourceBytes, long maxDurationMs,
                                         long maxDecodeTimeMs) {
        if (bytes == null || bytes.length == 0 || bytes.length > maxSourceBytes) return null;
        if (!isWebm(bytes)) return null;
        if (!isVideoDecoderAvailable()) return null;
        try {
            Class<?> decoderClass = Class.forName(VIDEO_DECODER_IMPL, true, WaterMediaBridge.class.getClassLoader());
            Method decode = decoderClass.getDeclaredMethod(
                    "decode", byte[].class, int.class, int.class, int.class,
                    long.class, int.class, long.class, long.class);
            return (DecodedImage) decode.invoke(null, bytes, maxAtlasSide, maxFrameSide, maxFrames,
                    maxAtlasPixels, maxSourceBytes, maxDurationMs, maxDecodeTimeMs);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {
            return null;
        }
    }

    static boolean isAvif(byte[] bytes) {
        return "AVIF".equals(sniffRasterFormat(bytes));
    }

    static String sniffRasterFormat(byte[] bytes) {
        if (bytes == null || bytes.length < 12) return null;
        if ((bytes[0] & 0xFF) == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47
                && bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A && bytes[7] == 0x0A) {
            return "PNG";
        }
        if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) {
            return "JPEG";
        }
        if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
                && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') {
            return "WEBP";
        }
        if (bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8'
                && (bytes[4] == '7' || bytes[4] == '9') && bytes[5] == 'a') {
            return "GIF";
        }
        if (bytes.length >= 12 && bytes[4] == 'f' && bytes[5] == 't' && bytes[6] == 'y' && bytes[7] == 'p') {
            long boxSize = ((long) (bytes[0] & 0xFF) << 24)
                    | ((long) (bytes[1] & 0xFF) << 16)
                    | ((long) (bytes[2] & 0xFF) << 8)
                    | (bytes[3] & 0xFF);
            int limit = boxSize >= 16 ? (int) Math.min(bytes.length, Math.min(boxSize, 128L)) : Math.min(bytes.length, 32);
            if (isFtypBrand(bytes, 8, "avif") || isFtypBrand(bytes, 8, "avis")) {
                return "AVIF";
            }
            for (int offset = 16; offset + 4 <= limit; offset += 4) {
                if (isFtypBrand(bytes, offset, "avif") || isFtypBrand(bytes, offset, "avis")) {
                    return "AVIF";
                }
            }
            if (isFtypBrand(bytes, 8, "heic") || isFtypBrand(bytes, 8, "heix")
                    || isFtypBrand(bytes, 8, "heim") || isFtypBrand(bytes, 8, "heis")
                    || isFtypBrand(bytes, 8, "hevc") || isFtypBrand(bytes, 8, "hevx")
                    || isFtypBrand(bytes, 8, "mif1") || isFtypBrand(bytes, 8, "msf1")) {
                return "HEIF";
            }
        }
        return null;
    }

    private static boolean isFtypBrand(byte[] bytes, int offset, String brand) {
        if (offset + 4 > bytes.length) return false;
        String value = new String(bytes, offset, 4, StandardCharsets.US_ASCII).toLowerCase(Locale.ROOT);
        return brand.equals(value);
    }

    /**
     * Decodes already-authorized image bytes via WaterMedia's local pure-Java {@code CodecsAPI.reader}.
     * Returns {@code null} when WaterMedia is unavailable, the format is unsupported (including AVIF/SVG),
     * or dimensions/frames/bytes exceed safety limits.
     */
    static DecodedImage decodeImageBytes(byte[] bytes) {
        return decodeImageBytes(
                bytes,
                AnimatedMedia.MAX_ATLAS_SIDE,
                AnimatedMedia.MAX_FRAMES,
                AnimatedMedia.MAX_ATLAS_PIXELS,
                MAX_IMAGE_SOURCE_BYTES);
    }

    static DecodedImage decodeImageBytes(
            byte[] bytes, int maxSide, int maxFrames, long maxAtlasPixels, int maxSourceBytes) {
        if (bytes == null || bytes.length == 0 || bytes.length > maxSourceBytes) return null;
        if (!isImageDecoderAvailable()) return null;
        try {
            Class<?> decoderClass = Class.forName(IMAGE_DECODER_IMPL, true, WaterMediaBridge.class.getClassLoader());
            Method decode = decoderClass.getDeclaredMethod(
                    "decode", byte[].class, int.class, int.class, long.class, int.class);
            return (DecodedImage) decode.invoke(null, bytes, maxSide, maxFrames, maxAtlasPixels, maxSourceBytes);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {
            return null;
        }
    }

    record DecodedImage(
            String format,
            int width,
            int height,
            int frameWidth,
            int frameHeight,
            int columns,
            int[] durationsMs,
            byte[] rgbaPixels) {
        DecodedImage {
            durationsMs = durationsMs == null ? null : Arrays.copyOf(durationsMs, durationsMs.length);
            rgbaPixels = rgbaPixels == null ? null : rgbaPixels;
        }

        boolean animated() {
            return durationsMs != null;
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
        String normalized = normalizePlaybackUri(rawUri);
        if (normalized == null) {
            return StaticPlayback.error("Укажите ссылку water://remote или плейлист с диска MediaChat");
        }
        if (!isAvailable()) {
            return StaticPlayback.error("WaterMedia 3.0.3 не установлен");
        }
        try {
            Class<?> implClass = Class.forName(PLAYBACK_IMPL, true, WaterMediaBridge.class.getClassLoader());
            return (Playback) implClass.getDeclaredMethod("open", String.class).invoke(null, normalized);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException failure) {
            return StaticPlayback.error("Не удалось запустить плеер WaterMedia");
        }
    }

    static String normalizePlaybackUri(String raw) {
        String remote = normalizeRemoteUri(raw);
        if (remote != null || raw == null || raw.length() > 512) return remote;
        try {
            return normalizePlaylistUri(raw, GameApi.origin());
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    static String normalizePlaylistUri(String raw, URI origin) {
        try {
            URI actual = URI.create(raw.strip());
            String path = actual.getRawPath();
            return path != null && PLAYLIST_PATH.matcher(path).matches() && matchesEndpoint(actual, path, origin)
                    ? actual.toASCIIString() : null;
        } catch (IllegalArgumentException ignored) {
            return null;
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
            CompletableFuture<Credential> request = refreshIfConfigured();
            if (request == null) return "";
            // WaterMedia invokes the upload hook on its file-transfer worker.
            try {
                active = request.get();
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
                return "";
            } catch (ExecutionException unavailable) {
                return "";
            }
            if (!GameSession.isWaterMediaCredentialCurrent(active) || active.expiresAtMillis() <= System.currentTimeMillis()) return "";
        }
        if (active.expiresAtMillis() - now <= REFRESH_MARGIN_MILLIS) refreshIfConfigured();
        return active.token();
    }

    @SubscribeEvent
    public static void onClientTick(ClientTickEvent.Post event) {
        ChatImageCache.releaseIdleStickers();
        Credential active = credential;
        long now = System.currentTimeMillis();
        if (now >= retryAfter && ((active == null && retryAfter > 0)
                || (active != null && active.expiresAtMillis() - now <= REFRESH_MARGIN_MILLIS))) {
            refreshIfConfigured();
        }
    }

    private static CompletableFuture<Credential> refreshIfConfigured() {
        synchronized (GameSession.class) {
            if (!GameSession.hasGameSession() || !targetsMediaChatStorage()) {
                clear();
                return null;
            }
            if (pendingCredential != null) return pendingCredential;
            if (System.currentTimeMillis() < retryAfter) return null;
            CompletableFuture<Credential> request = GameSession.requestWaterMediaCredential();
            pendingCredential = request;
            request.whenComplete((next, failure) -> {
                synchronized (GameSession.class) {
                    if (pendingCredential != request) return;
                    pendingCredential = null;
                    if (failure == null && GameSession.isWaterMediaCredentialCurrent(next)) {
                        credential = next;
                        retryAfter = 0;
                    } else {
                        retryAfter = System.currentTimeMillis() + RETRY_DELAY_MILLIS;
                    }
                }
            });
            return request;
        }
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
            URI actual = URI.create(effectiveRemoteStorage(trimmed, network));
            return matchesEndpoint(actual, STORAGE_PATH);
        } catch (ReflectiveOperationException | IllegalArgumentException | LinkageError failure) {
            return false;
        }
    }

    public static String effectiveRemoteStorage(String configured) {
        if (!DEFAULT_STORAGE.equals(configured) || !GameSession.hasGameSession()) return configured;
        try {
            Class<?> configClass = Class.forName(WATERMEDIA_CONFIG, false, WaterMediaBridge.class.getClassLoader());
            return effectiveRemoteStorage(configured, configClass.getField("network").get(null));
        } catch (ReflectiveOperationException | LinkageError failure) {
            return configured;
        }
    }

    private static String effectiveRemoteStorage(String configured, Object network) {
        if (!DEFAULT_STORAGE.equals(configured) || !GameSession.hasGameSession()) return configured;
        try {
            Object mode = network.getClass().getField("server").get(network);
            return resolveRemoteStorage(configured, mode instanceof Enum<?> option && option.name().equals("OFF"), GameApi.origin());
        } catch (ReflectiveOperationException | IllegalArgumentException | LinkageError failure) {
            return configured;
        }
    }

    static String resolveRemoteStorage(String configured, boolean localServerDisabled, URI origin) {
        return localServerDisabled && DEFAULT_STORAGE.equals(configured) ? origin.resolve(STORAGE_PATH).toString() : configured;
    }

    static boolean matchesEndpoint(URI actual, String expectedPath) {
        try {
            return matchesEndpoint(actual, expectedPath, GameApi.origin());
        } catch (IllegalArgumentException failure) {
            return false;
        }
    }

    private static boolean matchesEndpoint(URI actual, String expectedPath, URI expected) {
        if (actual == null || !actual.isAbsolute()
                || actual.getHost() == null
                || actual.getRawUserInfo() != null
                || actual.getRawQuery() != null
                || actual.getRawFragment() != null) {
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
