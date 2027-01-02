package dev.mediachat.client;

import com.mojang.blaze3d.platform.NativeImage;
import dev.mediachat.game.GameApi;
import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.resources.ResourceLocation;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

final class ChatImageCache {
    static final int MAX_ENTRIES = 64;
    static final long MAX_CACHE_BYTES = 32L * 1024 * 1024;
    static final int MAX_ENCODED_ENTRIES = 192;
    static final long MAX_ENCODED_BYTES = 16L * 1024 * 1024;
    static final int MAX_ENCODED_ENTRY_BYTES = 4 * 1024 * 1024;
    private static final int MAX_IN_FLIGHT_NETWORK = 6;
    private static final int MAX_IN_FLIGHT_DECODE = 4;
    private static final int MAX_JPEG_SIDE = 4096;
    private static final long RETRY_COOLDOWN_MS = 15_000L;
    private static final Logger LOGGER = LogManager.getLogger("mediachat");
    private static final AtomicInteger SEQUENCE = new AtomicInteger();

    private static final ExecutorService CACHE_EXECUTOR = Executors.newFixedThreadPool(2, runnable -> {
        Thread thread = new Thread(runnable, "mediachat-media-cache");
        thread.setDaemon(true);
        return thread;
    });

    enum State { IDLE, LOADING, READY, FORBIDDEN, FAILED }

    record Entry(ResourceLocation texture, int width, int height, int frameWidth, int frameHeight,
                 int columns, int[] durationsMs, long startedAtNanos) {
        boolean animated() { return durationsMs != null; }
        int frameAt(long nowNanos) {
            return animated() ? AnimatedMedia.frameAt(durationsMs, nowNanos - startedAtNanos) : 0;
        }
    }

    /**
     * Snapshot of cache residency and activity counters for memory/performance inspection.
     * Note: {@code readyRgbaBytes} reflects decoded RGBA pixel buffers held by {@link DynamicTexture}
     * ({@code NativeImage} off-heap memory; OpenGL holds a separate VRAM copy of roughly the same size).
     * {@code encodedBytes} reflects compressed PNG/JPEG/MCAN wire bytes held in JVM heap only.
     */
    record Stats(int readyEntries, long readyRgbaBytes, int encodedEntries, long encodedBytes,
                 int inFlightNetwork, int inFlightDecode, int failureEntries,
                 long readyHits, long encodedHits, long diskFreshHits, long diskRevalidateHits,
                 long networkDownloads, long networkFailures, long forbiddenPurges,
                 long readyEvictions, long encodedEvictions, long sessionClears,
                 long waterMediaDecodes, long waterMediaFallbacks,
                 long waterMediaVideoDecodes, long waterMediaVideoFallbacks,
                 long mcanDecodes, long nativeImageDecodes,
                 boolean waterMediaDecoderAvailable, boolean waterMediaVideoDecoderAvailable,
                 ChatMediaDiskCache.Stats diskStats) {
    }

    private record Failure(State state, long retryAfterMs) {}
    private record InFlightTask(long generation, boolean localDecode) {}
    private record ImageData(NativeImage image, int frameWidth, int frameHeight,
                             int columns, int[] durationsMs, StickerPlayback stream) {
        ImageData(NativeImage image, int frameWidth, int frameHeight, int columns, int[] durationsMs) {
            this(image, frameWidth, frameHeight, columns, durationsMs, null);
        }
        void discard() {
            image.close();
            if (stream != null) stream.close();
        }
    }
    private record ResolvedLookup(ChatMediaDiskCache.LookupResult lookup, String framesMode, String variant) {}

    private static final int MAX_RESOLVED_VARIANTS = 256;
    private static final LinkedHashMap<String, Entry> READY = new LinkedHashMap<>(32, 0.75f, true);
    private static final Map<String, StickerPlayback> PLAYING = new java.util.HashMap<>();
    private static final LinkedHashMap<String, String> RESOLVED_VARIANTS = new LinkedHashMap<>(64, 0.75f, true);
    private static long readyBytes;
    private static final ChatMediaByteCache ENCODED = new ChatMediaByteCache(
            MAX_ENCODED_ENTRIES, MAX_ENCODED_BYTES, MAX_ENCODED_ENTRY_BYTES);
    private static final Map<String, InFlightTask> IN_FLIGHT = new ConcurrentHashMap<>();
    private static final AtomicInteger IN_FLIGHT_NETWORK = new AtomicInteger();
    private static final AtomicInteger IN_FLIGHT_DECODE = new AtomicInteger();
    private static final Map<String, Failure> FAILURES = new ConcurrentHashMap<>();

    private static final Object DISK_INIT_LOCK = new Object();
    private static volatile ChatMediaDiskCache diskCache;
    private static volatile boolean diskInitialized;
    private static volatile String activeOrigin;
    private static volatile String activeToken;
    private static volatile long activeGeneration;

    private static long readyHits;
    private static long encodedHits;
    private static long diskFreshHits;
    private static long diskRevalidateHits;
    private static long networkDownloads;
    private static long networkFailures;
    private static long forbiddenPurges;
    private static long readyEvictions;
    private static long sessionClears;
    private static long waterMediaDecodes;
    private static long waterMediaFallbacks;
    private static long waterMediaVideoDecodes;
    private static long waterMediaVideoFallbacks;
    private static long mcanDecodes;
    private static long nativeImageDecodes;
    private static boolean loggedDecoderAvailability;

    private ChatImageCache() {}

    static synchronized void ensureSession() {
        String currentToken = GameSession.connectedToNetwork() ? GameSession.accessToken() : null;
        String currentOrigin = currentToken != null ? safeCurrentOrigin() : null;
        if (currentToken == null || currentToken.isBlank() || currentOrigin == null) {
            if (activeToken != null || activeOrigin != null || !READY.isEmpty() || ENCODED.stats().entries() > 0) {
                clearLocked();
            }
            activeToken = null;
            activeOrigin = null;
            return;
        }
        if (!currentToken.equals(activeToken) || !currentOrigin.equals(activeOrigin)) {
            clearLocked();
            activeToken = currentToken;
            activeOrigin = currentOrigin;
            initDiskAsync(currentOrigin, currentToken);
        }
    }

    static synchronized Entry getOrFetch(String key, String relativePath) {
        ensureSession();
        if (activeToken == null || activeOrigin == null) return null;
        if (!ChatMediaDiskCache.isSafeRelativeMediaPath(relativePath)) return null;

        Entry cached = READY.get(key);
        if (cached != null) {
            StickerPlayback playback = PLAYING.get(key);
            if (playback != null) playback.draw(System.nanoTime());
            readyHits++;
            return cached;
        }
        Failure failure = FAILURES.get(key);
        if (failure != null) {
            if (System.currentTimeMillis() < failure.retryAfterMs()) return null;
            FAILURES.remove(key);
        }
        if (IN_FLIGHT.containsKey(key)) return null;

        String sessionOrigin = activeOrigin;
        String sessionToken = activeToken;
        long sessionGeneration = activeGeneration;
        boolean animatedRequested = ChatNetwork.requestsAnimatedFrames(relativePath);
        boolean useWaterMedia = WaterMediaBridge.isImageDecoderAvailable();
        boolean useVideoDecoder = useWaterMedia && WaterMediaBridge.isVideoDecoderAvailable();
        if (!loggedDecoderAvailability) {
            loggedDecoderAvailability = true;
            LOGGER.info("MediaChat image decoder: watermedia_codecs={} watermedia_video={} (WaterFrames-only excluded)",
                    useWaterMedia, useVideoDecoder);
        }
        String resolvedMode = animatedRequested ? RESOLVED_VARIANTS.get(key) : null;
        if (ChatNetwork.FRAMES_MODE_VIDEO.equals(resolvedMode) && !useVideoDecoder) {
            resolvedMode = ChatNetwork.FRAMES_MODE_MCAN;
        }
        String framesMode = animatedRequested
                ? (resolvedMode != null
                        ? resolvedMode
                        : (useWaterMedia ? ChatNetwork.FRAMES_MODE_ORIGINAL : ChatNetwork.FRAMES_MODE_MCAN))
                : null;
        String part = useVideoDecoder ? "source" : useWaterMedia ? "raster" : "0";
        String variant = animatedRequested ? ("frames=" + framesMode + "&stickerPart=" + part) : "frames=0";

        // Tier 2: in-memory compressed bytes (survives GPU texture eviction within the session).
        ChatMediaByteCache.Entry memoryEncoded = ENCODED.get(key);
        if (memoryEncoded != null && memoryEncoded.animatedRequested() == animatedRequested) {
            if (IN_FLIGHT_DECODE.get() >= MAX_IN_FLIGHT_DECODE) return null;
            if (!tryStartInFlight(key, sessionGeneration, true)) return null;
            encodedHits++;
            CompletableFuture.supplyAsync(
                    () -> decodeImage(sessionOrigin, sessionToken, sessionGeneration, key,
                            relativePath, memoryEncoded.bytes(), animatedRequested, useWaterMedia),
                    CACHE_EXECUTOR
            ).whenComplete((imageData, error) -> {
                if (error != null || imageData == null) {
                    if (imageData != null) imageData.discard();
                    finishInFlight(key, sessionGeneration);
                    handleCorruptOrFailure(sessionOrigin, sessionToken, sessionGeneration, key, variant, error, true);
                    return;
                }
                scheduleRegister(sessionOrigin, sessionToken, sessionGeneration, key, imageData);
            });
            return null;
        }

        // Tier 3 (disk) + conditional/unconditional HTTP fetch.
        if (IN_FLIGHT_NETWORK.get() >= MAX_IN_FLIGHT_NETWORK) return null;
        if (!tryStartInFlight(key, sessionGeneration, false)) return null;

        CompletableFuture.supplyAsync(() -> {
            if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) {
                return new ResolvedLookup(ChatMediaDiskCache.LookupResult.MISS, framesMode, variant);
            }
            ChatMediaDiskCache disk = ensureDiskCache(sessionOrigin, sessionToken);
            if (disk == null) {
                return new ResolvedLookup(ChatMediaDiskCache.LookupResult.MISS, framesMode, variant);
            }
            return resolveDiskLookup(disk, sessionOrigin, sessionToken, key, framesMode, variant,
                    animatedRequested, useVideoDecoder, System.currentTimeMillis());
        }, CACHE_EXECUTOR).thenCompose(resolved -> {
            if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) {
                return CompletableFuture.completedFuture(null);
            }
            ChatMediaDiskCache.LookupResult lookup = resolved.lookup();
            String activeFramesMode = resolved.framesMode();
            String activeVariant = resolved.variant();
            if (lookup.status() == ChatMediaDiskCache.LookupStatus.HIT_FRESH) {
                return decodeFromDisk(sessionOrigin, sessionToken, sessionGeneration,
                        key, relativePath, activeVariant, lookup.bytes(), animatedRequested, useWaterMedia, true)
                        .whenComplete((img, err) -> {
                            if (err == null && img != null && animatedRequested
                                    && !ChatNetwork.FRAMES_MODE_ORIGINAL.equals(activeFramesMode)) {
                                recordResolvedVariant(sessionOrigin, sessionToken, sessionGeneration,
                                        key, activeFramesMode);
                            }
                        });
            }
            String ifNoneMatch = lookup.status() == ChatMediaDiskCache.LookupStatus.REVALIDATE
                    ? lookup.etag() : null;
            String ifModifiedSince = lookup.status() == ChatMediaDiskCache.LookupStatus.REVALIDATE
                    ? lookup.lastModified() : null;
            String path = animatedRequested && !ChatNetwork.FRAMES_MODE_VIDEO.equals(activeFramesMode)
                    ? partPath(relativePath, part) : relativePath;
            CompletableFuture<ChatNetwork.ImageFetchResult> fetchFuture = ChatNetwork.fetchImage(
                    path, sessionOrigin, sessionToken, ifNoneMatch, ifModifiedSince, activeFramesMode);
            if (ChatNetwork.FRAMES_MODE_VIDEO.equals(activeFramesMode)) {
                return handleVideoFetch(fetchFuture, lookup, relativePath, sessionOrigin, sessionToken,
                        sessionGeneration, key, activeVariant, true);
            }
            return fetchFuture.thenComposeAsync(response -> {
                        if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) {
                            return CompletableFuture.completedFuture(null);
                        }
                        ChatMediaDiskCache disk = ensureDiskCache(sessionOrigin, sessionToken);
                        long nowMs = System.currentTimeMillis();
                        ChatMediaDiskCache.ResponseHeaders headers = new ChatMediaDiskCache.ResponseHeaders(
                                response.etag(), response.lastModified(), response.cacheControl(),
                                response.contentType(), response.vary());
                        byte[] payload;
                        if (response.notModified()
                                && lookup.status() == ChatMediaDiskCache.LookupStatus.REVALIDATE
                                && lookup.bytes() != null) {
                            payload = lookup.bytes();
                            ImageData decoded;
                            try {
                                decoded = decodeImage(sessionOrigin, sessionToken, sessionGeneration, key,
                                        relativePath, payload, animatedRequested, useWaterMedia);
                            } catch (RuntimeException error) {
                                if (disk != null) disk.remove(sessionOrigin, sessionToken, key, activeVariant);
                                throw error;
                            }
                            if (disk != null) {
                                disk.recordNotModified(sessionOrigin, sessionToken, key, activeVariant, headers, nowMs);
                            }
                            recordDiskRevalidateHit(sessionOrigin, sessionToken, sessionGeneration);
                            storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                                    key, payload, animatedRequested);
                            return CompletableFuture.completedFuture(decoded);
                        }
                        payload = response.bytes();
                        if (ChatNetwork.FRAMES_MODE_ORIGINAL.equals(activeFramesMode)
                                && !AnimatedMedia.isMcan(payload) && !StickerPlayback.supports(payload)) {
                            ImageData wmDecoded = tryWaterMediaDecode(
                                    sessionOrigin, sessionToken, sessionGeneration, key, payload);
                            if (wmDecoded != null) {
                                if (disk != null) {
                                    disk.store(sessionOrigin, sessionToken, key, activeVariant, payload, headers, nowMs);
                                }
                                recordNetworkDownload(sessionOrigin, sessionToken, sessionGeneration);
                                storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                                        key, payload, animatedRequested);
                                return CompletableFuture.completedFuture(wmDecoded);
                            }
                            String detected = WaterMediaBridge.sniffRasterFormat(payload);
                            if ("AVIF".equals(detected) && useVideoDecoder) {
                                LOGGER.info("MediaChat WaterMedia AVIF -> trying X-MediaChat-Frames=video: key={}",
                                        shortKey(key));
                                CompletableFuture<ChatNetwork.ImageFetchResult> videoFuture = ChatNetwork.fetchImage(
                                        relativePath, sessionOrigin, sessionToken,
                                        null, null, ChatNetwork.FRAMES_MODE_VIDEO);
                                return handleVideoFetch(videoFuture, ChatMediaDiskCache.LookupResult.MISS,
                                        relativePath, sessionOrigin, sessionToken, sessionGeneration,
                                        key, "frames=" + ChatNetwork.FRAMES_MODE_VIDEO, false);
                            }
                            recordWaterMediaFallback(sessionOrigin, sessionToken, sessionGeneration);
                            LOGGER.info("MediaChat WaterMedia fallback: key={} format={} -> retry X-MediaChat-Frames=1",
                                    shortKey(key), detected != null ? detected : "unknown");
                            return fetchMcanFallback(relativePath, sessionOrigin, sessionToken,
                                    sessionGeneration, key, true);
                        }
                        ImageData decoded = decodeImage(sessionOrigin, sessionToken, sessionGeneration, key,
                                relativePath, payload, animatedRequested, useWaterMedia);
                        if (disk != null) {
                            disk.store(sessionOrigin, sessionToken, key, activeVariant, payload, headers, nowMs);
                        }
                        recordNetworkDownload(sessionOrigin, sessionToken, sessionGeneration);
                        storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                                key, payload, animatedRequested);
                        return CompletableFuture.completedFuture(decoded);
                    }, CACHE_EXECUTOR);
        }).whenComplete((imageData, error) -> {
            if (error != null || imageData == null) {
                if (imageData != null) imageData.discard();
                finishInFlight(key, sessionGeneration);
                if (error != null) {
                    handleCorruptOrFailure(sessionOrigin, sessionToken, sessionGeneration, key, variant, error, false);
                }
                return;
            }
            scheduleRegister(sessionOrigin, sessionToken, sessionGeneration, key, imageData);
        });
        return null;
    }

    private static String partPath(String path, String part) {
        return path + (path.contains("?") ? "&" : "?") + "stickerPart=" + part;
    }

    // Called only on a worker. Keys include the pack revision/message context and
    // disk lookups additionally partition by authenticated server and session.
    private static byte[] loadPage(String origin, String token, long generation, String key,
                                   String relativePath, int first) {
        if (!isSessionCurrent(origin, token, generation)) throw new IllegalStateException("Session expired");
        String variant = "frames=1&stickerPart=" + first;
        ChatMediaDiskCache disk = ensureDiskCache(origin, token);
        var cached = disk == null ? ChatMediaDiskCache.LookupResult.MISS
                : disk.lookup(origin, token, key, variant, System.currentTimeMillis());
        if (cached.status() == ChatMediaDiskCache.LookupStatus.HIT_FRESH) {
            recordDiskFreshHit(origin, token, generation);
            return cached.bytes();
        }
        var response = ChatNetwork.fetchImage(partPath(relativePath, Integer.toString(first)),
                origin, token, cached.etag(), cached.lastModified(), ChatNetwork.FRAMES_MODE_MCAN).join();
        if (!isSessionCurrent(origin, token, generation)) throw new IllegalStateException("Session expired");
        var headers = new ChatMediaDiskCache.ResponseHeaders(response.etag(), response.lastModified(),
                response.cacheControl(), response.contentType(), response.vary());
        if (response.notModified() && cached.bytes() != null) {
            if (disk != null) disk.recordNotModified(origin, token, key, variant, headers, System.currentTimeMillis());
            recordDiskRevalidateHit(origin, token, generation);
            return cached.bytes();
        }
        byte[] bytes = response.bytes();
        if (!AnimatedMedia.isPage(bytes)) throw new IllegalStateException("Invalid sticker response");
        if (disk != null) disk.store(origin, token, key, variant, bytes, headers, System.currentTimeMillis());
        recordNetworkDownload(origin, token, generation);
        return bytes;
    }

    static synchronized void releaseIdleStickers() {
        long now = System.nanoTime();
        var iterator = PLAYING.entrySet().iterator();
        while (iterator.hasNext()) {
            var pair = iterator.next();
            if (!pair.getValue().idle(now)) continue;
            pair.getValue().close();
            Entry entry = READY.remove(pair.getKey());
            if (entry != null) {
                readyBytes -= (long) entry.width() * entry.height() * 4L;
                Minecraft.getInstance().getTextureManager().release(entry.texture());
            }
            iterator.remove();
        }
    }

    static synchronized State state(String key) {
        ensureSession();
        if (READY.containsKey(key)) return State.READY;
        if (IN_FLIGHT.containsKey(key)) return State.LOADING;
        Failure failure = FAILURES.get(key);
        if (failure != null && System.currentTimeMillis() < failure.retryAfterMs()) {
            return failure.state();
        }
        return State.IDLE;
    }

    static synchronized void clear() {
        clearLocked();
        activeToken = null;
        activeOrigin = null;
    }

    static synchronized Stats stats() {
        ChatMediaByteCache.Stats byteStats = ENCODED.stats();
        ChatMediaDiskCache disk = diskCache;
        ChatMediaDiskCache.Stats diskStats = disk != null
                ? disk.stats()
                : new ChatMediaDiskCache.Stats(0, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L);
        return new Stats(
                READY.size(),
                readyBytes,
                byteStats.entries(),
                byteStats.bytes(),
                IN_FLIGHT_NETWORK.get(),
                IN_FLIGHT_DECODE.get(),
                FAILURES.size(),
                readyHits,
                encodedHits,
                diskFreshHits,
                diskRevalidateHits,
                networkDownloads,
                networkFailures,
                forbiddenPurges,
                readyEvictions,
                byteStats.evictions(),
                sessionClears,
                waterMediaDecodes,
                waterMediaFallbacks,
                waterMediaVideoDecodes,
                waterMediaVideoFallbacks,
                mcanDecodes,
                nativeImageDecodes,
                WaterMediaBridge.isImageDecoderAvailable(),
                WaterMediaBridge.isVideoDecoderAvailable(),
                diskStats
        );
    }

    static String statsSummary() {
        Stats s = stats();
        ChatMediaDiskCache.Stats d = s.diskStats();
        return "ready=" + s.readyEntries() + " (" + (s.readyRgbaBytes() / 1024) + " KiB RGBA) "
                + "encoded=" + s.encodedEntries() + " (" + (s.encodedBytes() / 1024) + " KiB) "
                + "disk=" + d.entries() + " (" + (d.bytes() / 1024) + " KiB) "
                + "hits[ready=" + s.readyHits() + ",mem=" + s.encodedHits()
                + ",disk=" + s.diskFreshHits() + ",304=" + s.diskRevalidateHits() + "] "
                + "dec[wm=" + s.waterMediaDecodes() + ",wmVid=" + s.waterMediaVideoDecodes()
                + ",mcan=" + s.mcanDecodes()
                + ",native=" + s.nativeImageDecodes() + ",wmFallback=" + s.waterMediaFallbacks()
                + ",wmVidFallback=" + s.waterMediaVideoFallbacks()
                + ",wmAvail=" + s.waterMediaDecoderAvailable()
                + ",wmVidAvail=" + s.waterMediaVideoDecoderAvailable() + "] "
                + "net[200=" + s.networkDownloads() + ",err=" + s.networkFailures()
                + ",purge=" + s.forbiddenPurges() + "] "
                + "evict[ready=" + s.readyEvictions() + ",mem=" + s.encodedEvictions()
                + ",disk=" + d.evictions() + ",noStore=" + d.noStoreSkips() + "]";
    }

    private static ResolvedLookup resolveDiskLookup(ChatMediaDiskCache disk, String origin, String token,
                                                    String key, String framesMode, String variant,
                                                    boolean animatedRequested, boolean useVideoDecoder,
                                                    long nowMs) {
        ChatMediaDiskCache.LookupResult primary = disk.lookup(origin, token, key, variant, nowMs);
        if (primary.status() != ChatMediaDiskCache.LookupStatus.MISS) {
            return new ResolvedLookup(primary, framesMode, variant);
        }
        if (animatedRequested && ChatNetwork.FRAMES_MODE_ORIGINAL.equals(framesMode)) {
            if (useVideoDecoder) {
                String videoVariant = "frames=" + ChatNetwork.FRAMES_MODE_VIDEO;
                ChatMediaDiskCache.LookupResult videoLookup = disk.lookup(origin, token, key, videoVariant, nowMs);
                if (videoLookup.status() != ChatMediaDiskCache.LookupStatus.MISS) {
                    return new ResolvedLookup(videoLookup, ChatNetwork.FRAMES_MODE_VIDEO, videoVariant);
                }
            }
            String mcanVariant = "frames=" + ChatNetwork.FRAMES_MODE_MCAN;
            ChatMediaDiskCache.LookupResult mcanLookup = disk.lookup(origin, token, key, mcanVariant, nowMs);
            if (mcanLookup.status() != ChatMediaDiskCache.LookupStatus.MISS) {
                return new ResolvedLookup(mcanLookup, ChatNetwork.FRAMES_MODE_MCAN, mcanVariant);
            }
        }
        return new ResolvedLookup(primary, framesMode, variant);
    }

    private static CompletableFuture<ImageData> handleVideoFetch(
            CompletableFuture<ChatNetwork.ImageFetchResult> videoFuture,
            ChatMediaDiskCache.LookupResult lookup,
            String relativePath,
            String sessionOrigin,
            String sessionToken,
            long sessionGeneration,
            String key,
            String videoVariant,
            boolean removeDiskOnFallback) {
        return videoFuture.handle((response, error) -> new Object[] { response, error })
                .thenComposeAsync(outcome -> {
                    if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) {
                        return CompletableFuture.completedFuture(null);
                    }
                    ChatNetwork.ImageFetchResult response = (ChatNetwork.ImageFetchResult) outcome[0];
                    Throwable error = (Throwable) outcome[1];
                    ChatMediaDiskCache disk = diskCache;
                    if (error != null) {
                        int status = ChatNetwork.statusCode(error);
                        if (isVideoUnsupportedStatus(status)) {
                            if (removeDiskOnFallback && disk != null) {
                                disk.remove(sessionOrigin, sessionToken, key, videoVariant);
                            }
                            if (removeDiskOnFallback) {
                                removeResolvedVariant(sessionOrigin, sessionToken, sessionGeneration, key);
                            }
                            recordWaterMediaVideoFallback(sessionOrigin, sessionToken, sessionGeneration);
                            LOGGER.info("MediaChat WaterMedia video fallback: key={} reason=HTTP_{} -> retry X-MediaChat-Frames=1",
                                    shortKey(key), status);
                            boolean cacheMcanVariant = status != 503;
                            return fetchMcanFallback(relativePath, sessionOrigin, sessionToken,
                                    sessionGeneration, key, cacheMcanVariant);
                        }
                        return CompletableFuture.failedFuture(error);
                    }
                    long nowMs = System.currentTimeMillis();
                    ChatMediaDiskCache.ResponseHeaders headers = new ChatMediaDiskCache.ResponseHeaders(
                            response.etag(), response.lastModified(), response.cacheControl(),
                            response.contentType(), response.vary());
                    if (response.notModified()
                            && lookup.status() == ChatMediaDiskCache.LookupStatus.REVALIDATE
                            && lookup.bytes() != null) {
                        byte[] cachedBytes = lookup.bytes();
                        ImageData decoded = tryWaterMediaVideoDecode(
                                sessionOrigin, sessionToken, sessionGeneration, key, cachedBytes);
                        if (decoded != null) {
                            if (disk != null) {
                                disk.recordNotModified(sessionOrigin, sessionToken, key, videoVariant, headers, nowMs);
                            }
                            recordDiskRevalidateHit(sessionOrigin, sessionToken, sessionGeneration);
                            recordResolvedVariant(sessionOrigin, sessionToken, sessionGeneration,
                                    key, ChatNetwork.FRAMES_MODE_VIDEO);
                            storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                                    key, cachedBytes, true);
                            return CompletableFuture.completedFuture(decoded);
                        }
                        if (disk != null) disk.remove(sessionOrigin, sessionToken, key, videoVariant);
                        recordWaterMediaVideoFallback(sessionOrigin, sessionToken, sessionGeneration);
                        LOGGER.info("MediaChat WaterMedia video fallback: key={} reason=cached_decode_failed -> retry X-MediaChat-Frames=1",
                                shortKey(key));
                        return fetchMcanFallback(relativePath, sessionOrigin, sessionToken,
                                sessionGeneration, key, true);
                    }
                    byte[] videoBytes = response.bytes();
                    String contentType = response.contentType();
                    if (!isWebmContentType(contentType)) {
                        if (removeDiskOnFallback && disk != null) {
                            disk.remove(sessionOrigin, sessionToken, key, videoVariant);
                        }
                        recordWaterMediaVideoFallback(sessionOrigin, sessionToken, sessionGeneration);
                        LOGGER.info("MediaChat WaterMedia video fallback: key={} reason=content_type({}) -> retry X-MediaChat-Frames=1",
                                shortKey(key), contentType != null ? contentType : "missing");
                        return fetchMcanFallback(relativePath, sessionOrigin, sessionToken,
                                sessionGeneration, key, true);
                    }
                    ImageData decoded = tryWaterMediaVideoDecode(
                            sessionOrigin, sessionToken, sessionGeneration, key, videoBytes);
                    if (decoded != null) {
                        if (disk != null) {
                            disk.store(sessionOrigin, sessionToken, key, videoVariant, videoBytes, headers, nowMs);
                        }
                        recordNetworkDownload(sessionOrigin, sessionToken, sessionGeneration);
                        recordResolvedVariant(sessionOrigin, sessionToken, sessionGeneration,
                                key, ChatNetwork.FRAMES_MODE_VIDEO);
                        storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                                key, videoBytes, true);
                        return CompletableFuture.completedFuture(decoded);
                    }
                    if (removeDiskOnFallback && disk != null) {
                        disk.remove(sessionOrigin, sessionToken, key, videoVariant);
                    }
                    recordWaterMediaVideoFallback(sessionOrigin, sessionToken, sessionGeneration);
                    LOGGER.info("MediaChat WaterMedia video fallback: key={} reason=decode_or_alpha_unsupported -> retry X-MediaChat-Frames=1",
                            shortKey(key));
                    return fetchMcanFallback(relativePath, sessionOrigin, sessionToken,
                            sessionGeneration, key, true);
                }, CACHE_EXECUTOR);
    }

    private static CompletableFuture<ImageData> fetchMcanFallback(String relativePath,
                                                                    String sessionOrigin,
                                                                    String sessionToken,
                                                                    long sessionGeneration,
                                                                    String key,
                                                                    boolean cacheVariant) {
        return ChatNetwork.fetchImage(relativePath, sessionOrigin, sessionToken,
                        null, null, ChatNetwork.FRAMES_MODE_MCAN)
                .thenApplyAsync(fallbackResp -> {
                    if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) {
                        return null;
                    }
                    byte[] fallbackBytes = fallbackResp.bytes();
                    ImageData decoded = decodeImage(sessionOrigin, sessionToken, sessionGeneration,
                            key, relativePath, fallbackBytes, true, false);
                    ChatMediaDiskCache disk = diskCache;
                    if (disk != null) {
                        ChatMediaDiskCache.ResponseHeaders fbHeaders =
                                new ChatMediaDiskCache.ResponseHeaders(
                                        fallbackResp.etag(), fallbackResp.lastModified(),
                                        fallbackResp.cacheControl(), fallbackResp.contentType(),
                                        fallbackResp.vary());
                        disk.store(sessionOrigin, sessionToken, key, "frames=1",
                                fallbackBytes, fbHeaders, System.currentTimeMillis());
                    }
                    recordNetworkDownload(sessionOrigin, sessionToken, sessionGeneration);
                    if (cacheVariant) {
                        recordResolvedVariant(sessionOrigin, sessionToken, sessionGeneration,
                                key, ChatNetwork.FRAMES_MODE_MCAN);
                    }
                    storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                            key, fallbackBytes, true);
                    return decoded;
                }, CACHE_EXECUTOR);
    }

    private static boolean isWebmContentType(String contentType) {
        if (contentType == null || contentType.isBlank()) return false;
        int semi = contentType.indexOf(';');
        String mime = (semi >= 0 ? contentType.substring(0, semi) : contentType).trim().toLowerCase(Locale.ROOT);
        return "video/webm".equals(mime);
    }

    private static boolean isVideoUnsupportedStatus(int status) {
        return status == 404 || status == 413 || status == 415 || status == 422 || status == 501 || status == 503;
    }

    private static ImageData tryWaterMediaVideoDecode(String sessionOrigin, String sessionToken,
                                                      long sessionGeneration, String key, byte[] bytes) {
        WaterMediaBridge.DecodedImage decoded = WaterMediaBridge.decodeVideoBytes(bytes);
        if (decoded == null) return null;
        NativeImage image = toNativeImage(decoded);
        if (image == null) return null;
        recordWaterMediaVideoDecode(sessionOrigin, sessionToken, sessionGeneration);
        LOGGER.info("MediaChat decoded video derivative via WaterMedia: key={} {}x{} frames={} alpha={}",
                shortKey(key), decoded.frameWidth(), decoded.frameHeight(),
                decoded.animated() ? decoded.durationsMs().length : 1,
                decoded.format() != null && decoded.format().contains("+alpha"));
        return new ImageData(image, decoded.frameWidth(), decoded.frameHeight(),
                decoded.columns(), decoded.durationsMs());
    }

    private static ImageData tryWaterMediaDecode(String sessionOrigin, String sessionToken,
                                                 long sessionGeneration, String key, byte[] bytes) {
        WaterMediaBridge.DecodedImage decoded = WaterMediaBridge.decodeImageBytes(bytes);
        if (decoded == null) return null;
        NativeImage image = toNativeImage(decoded);
        if (image == null) return null;
        recordWaterMediaDecode(sessionOrigin, sessionToken, sessionGeneration);
        LOGGER.info("MediaChat decoded image via WaterMedia: key={} format={} {}x{} frames={} animated={}",
                shortKey(key), decoded.format(), decoded.frameWidth(), decoded.frameHeight(),
                decoded.animated() ? decoded.durationsMs().length : 1, decoded.animated());
        return new ImageData(image, decoded.frameWidth(), decoded.frameHeight(),
                decoded.columns(), decoded.durationsMs());
    }

    private static CompletableFuture<ImageData> decodeFromDisk(String sessionOrigin, String sessionToken,
                                                               long sessionGeneration, String key,
                                                               String relativePath, String variant, byte[] bytes,
                                                               boolean animatedRequested,
                                                               boolean useWaterMedia, boolean fresh) {
        return CompletableFuture.supplyAsync(() -> {
            if (!isSessionCurrent(sessionOrigin, sessionToken, sessionGeneration)) return null;
            try {
                ImageData decoded = decodeImage(sessionOrigin, sessionToken, sessionGeneration, key,
                        relativePath, bytes, animatedRequested, useWaterMedia);
                if (fresh) recordDiskFreshHit(sessionOrigin, sessionToken, sessionGeneration);
                storeEncodedIfCurrent(sessionOrigin, sessionToken, sessionGeneration,
                        key, bytes, animatedRequested);
                return decoded;
            } catch (RuntimeException error) {
                ChatMediaDiskCache disk = diskCache;
                if (disk != null) disk.remove(sessionOrigin, sessionToken, key, variant);
                throw error;
            }
        }, CACHE_EXECUTOR);
    }

    private static ImageData decodeImage(String sessionOrigin, String sessionToken, long sessionGeneration,
                                         String key, String relativePath, byte[] bytes, boolean animatedRequested,
                                         boolean useWaterMedia) {
        if (animatedRequested && StickerPlayback.supports(bytes)) {
            StickerPlayback stream = new StickerPlayback(first -> loadPage(sessionOrigin, sessionToken,
                    sessionGeneration, key, relativePath, first));
            NativeImage first = stream.start(bytes);
            return new ImageData(first, first.getWidth(), first.getHeight(), 1, null, stream);
        }
        if (animatedRequested && WaterMediaBridge.isWebm(bytes)) {
            ImageData videoDecoded = tryWaterMediaVideoDecode(sessionOrigin, sessionToken, sessionGeneration, key, bytes);
            if (videoDecoded != null) {
                return videoDecoded;
            }
            recordWaterMediaVideoFallback(sessionOrigin, sessionToken, sessionGeneration);
            throw new IllegalStateException("Не удалось декодировать видео-анимацию");
        }
        if (animatedRequested && AnimatedMedia.isMcan(bytes)) {
            AnimatedMedia.Atlas atlas = AnimatedMedia.parse(bytes);
            if (atlas != null) {
                try {
                    NativeImage image = NativeImage.read(new ByteArrayInputStream(atlas.png()));
                    recordMcanDecode(sessionOrigin, sessionToken, sessionGeneration);
                    LOGGER.info("MediaChat decoded image via MCAN: key={} {}x{} frames={}",
                            shortKey(key), atlas.frameWidth(), atlas.frameHeight(), atlas.durationsMs().length);
                    return new ImageData(image, atlas.frameWidth(), atlas.frameHeight(),
                            atlas.columns(), atlas.durationsMs());
                } catch (IOException error) {
                    throw new IllegalStateException("Не удалось декодировать изображение", error);
                }
            }
        }
        if (useWaterMedia) {
            ImageData wmDecoded = tryWaterMediaDecode(sessionOrigin, sessionToken, sessionGeneration, key, bytes);
            if (wmDecoded != null) {
                return wmDecoded;
            }
            recordWaterMediaFallback(sessionOrigin, sessionToken, sessionGeneration);
            LOGGER.info("MediaChat WaterMedia unsupported/skipped: key={} format={} -> NativeImage fallback",
                    shortKey(key), WaterMediaBridge.sniffRasterFormat(bytes));
        }
        try {
            boolean jpeg = "JPEG".equals(WaterMediaBridge.sniffRasterFormat(bytes));
            NativeImage image = decodeStaticImage(bytes, jpeg);
            if (!jpeg) recordNativeImageDecode(sessionOrigin, sessionToken, sessionGeneration);
            LOGGER.info("MediaChat decoded image via {}: key={} {}x{}",
                    jpeg ? "ImageIO (JPEG)" : "NativeImage", shortKey(key), image.getWidth(), image.getHeight());
            return new ImageData(image, image.getWidth(), image.getHeight(), 1, null);
        } catch (IOException error) {
            throw new IllegalStateException("Не удалось декодировать изображение", error);
        }
    }

    static NativeImage decodeStaticImage(byte[] bytes, boolean jpeg) throws IOException {
        if (!jpeg) return NativeImage.read(new ByteArrayInputStream(bytes));

        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReadersByFormatName("JPEG");
            if (!readers.hasNext()) throw new IOException("JPEG decoder unavailable");
            var reader = readers.next();
            try {
                reader.setInput(input, true, true);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                if (width <= 0 || height <= 0 || width > MAX_JPEG_SIDE || height > MAX_JPEG_SIDE
                        || (long) width * height * 4 > MAX_CACHE_BYTES) {
                    throw new IOException("JPEG dimensions exceed the media cache limit");
                }
                var decoded = reader.read(0);
                int[] row = new int[width];
                NativeImage image = new NativeImage(width, height, false);
                try {
                    for (int y = 0; y < height; y++) {
                        decoded.getRGB(0, y, width, 1, row, 0, width);
                        for (int x = 0; x < width; x++) {
                            int rgb = row[x];
                            int rgba = 0xff000000 | ((rgb & 0xff) << 16) | (rgb & 0xff00) | ((rgb >>> 16) & 0xff);
                            image.setPixelRGBA(x, y, rgba);
                        }
                    }
                    return image;
                } catch (RuntimeException | Error failure) {
                    image.close();
                    throw failure;
                }
            } finally {
                reader.dispose();
            }
        }
    }

    private static NativeImage toNativeImage(WaterMediaBridge.DecodedImage decoded) {
        return rgbaImage(decoded.width(), decoded.height(), decoded.rgbaPixels());
    }

    static NativeImage rgbaImage(int width, int height, byte[] rgba) {
        long byteCount = (long) width * height * 4L;
        if (width <= 0 || height <= 0 || rgba == null || byteCount <= 0L
                || byteCount > MAX_CACHE_BYTES || rgba.length < byteCount) {
            return null;
        }
        NativeImage image = new NativeImage(NativeImage.Format.RGBA, width, height, false);
        try {
            int offset = 0;
            for (int y = 0; y < height; y++) {
                for (int x = 0; x < width; x++) {
                    int r = rgba[offset] & 0xFF;
                    int g = rgba[offset + 1] & 0xFF;
                    int b = rgba[offset + 2] & 0xFF;
                    int a = rgba[offset + 3] & 0xFF;
                    image.setPixelRGBA(x, y, (a << 24) | (b << 16) | (g << 8) | r);
                    offset += 4;
                }
            }
            return image;
        } catch (RuntimeException error) {
            image.close();
            throw error;
        }
    }

    private static String shortKey(String key) {
        if (key == null) return "";
        return key.length() <= 48 ? key : key.substring(0, 48) + "...";
    }

    private static void scheduleRegister(String sessionOrigin, String sessionToken,
                                         long sessionGeneration, String key, ImageData imageData) {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            imageData.discard();
            finishInFlight(key, sessionGeneration);
            return;
        }
        minecraft.execute(() -> register(sessionOrigin, sessionToken, sessionGeneration, key, imageData));
    }

    private static synchronized void register(String sessionOrigin, String sessionToken,
                                              long sessionGeneration, String key, ImageData data) {
        NativeImage image = data.image();
        finishInFlight(key, sessionGeneration);
        if (!isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) {
            data.discard();
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        int width = image.getWidth();
        int height = image.getHeight();
        long entryBytes = (long) width * height * 4L;
        if (width <= 0 || height <= 0 || entryBytes > MAX_CACHE_BYTES) {
            data.discard();
            FAILURES.put(key, new Failure(State.FAILED, System.currentTimeMillis() + RETRY_COOLDOWN_MS));
            return;
        }
        DynamicTexture texture;
        try {
            texture = new DynamicTexture(image);
        } catch (RuntimeException error) {
            data.discard();
            FAILURES.put(key, new Failure(State.FAILED, System.currentTimeMillis() + RETRY_COOLDOWN_MS));
            return;
        }
        ResourceLocation id = ResourceLocation.fromNamespaceAndPath(
                "mediachat", "chat_media/" + SEQUENCE.incrementAndGet());
        minecraft.getTextureManager().register(id, texture);
        Entry entry = new Entry(id, width, height, data.frameWidth(), data.frameHeight(),
                data.columns(), data.durationsMs(), data.durationsMs() != null ? System.nanoTime() : 0L);
        Entry previous = READY.put(key, entry);
        StickerPlayback old = PLAYING.remove(key);
        if (old != null) old.close();
        if (data.stream() != null) {
            PLAYING.put(key, data.stream());
            data.stream().attach(texture);
        }
        if (previous != null) {
            readyBytes -= (long) previous.width() * previous.height() * 4L;
            minecraft.getTextureManager().release(previous.texture());
        }
        readyBytes += entryBytes;
        FAILURES.remove(key);
        evictIfNeeded(minecraft);
    }

    private static void handleCorruptOrFailure(String sessionOrigin, String sessionToken,
                                               long sessionGeneration, String key, String variant,
                                               Throwable error, boolean fromMemoryCache) {
        int status = ChatNetwork.statusCode(error);
        boolean purge = status == 401 || status == 403 || status == 404 || status == 410;
        if (fromMemoryCache || purge) {
            synchronized (ChatImageCache.class) {
                if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) {
                    ENCODED.remove(key);
                    RESOLVED_VARIANTS.remove(key);
                    if (purge) forbiddenPurges++;
                }
            }
            ChatMediaDiskCache disk = diskCache;
            if (disk != null) {
                CACHE_EXECUTOR.execute(() -> disk.remove(sessionOrigin, sessionToken, key, variant));
            }
        }
        synchronized (ChatImageCache.class) {
            if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) {
                if (!fromMemoryCache) networkFailures++;
                State state = (status == 401 || status == 403) ? State.FORBIDDEN : State.FAILED;
                FAILURES.put(key, new Failure(state, System.currentTimeMillis() + RETRY_COOLDOWN_MS));
            }
        }
    }

    private static boolean tryStartInFlight(String key, long generation, boolean localDecode) {
        InFlightTask task = new InFlightTask(generation, localDecode);
        if (IN_FLIGHT.putIfAbsent(key, task) != null) return false;
        if (localDecode) IN_FLIGHT_DECODE.incrementAndGet();
        else IN_FLIGHT_NETWORK.incrementAndGet();
        return true;
    }

    private static void finishInFlight(String key, long generation) {
        InFlightTask current = IN_FLIGHT.get(key);
        if (current != null && current.generation() == generation && IN_FLIGHT.remove(key, current)) {
            if (current.localDecode()) IN_FLIGHT_DECODE.decrementAndGet();
            else IN_FLIGHT_NETWORK.decrementAndGet();
        }
    }

    private static synchronized void storeEncodedIfCurrent(String sessionOrigin, String sessionToken,
                                                           long sessionGeneration, String key,
                                                           byte[] bytes, boolean animatedRequested) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) {
            if (!StickerPlayback.supports(bytes)) ENCODED.put(key, bytes, animatedRequested);
        }
    }

    private static synchronized void recordDiskFreshHit(String sessionOrigin, String sessionToken,
                                                        long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) diskFreshHits++;
    }

    private static synchronized void recordDiskRevalidateHit(String sessionOrigin, String sessionToken,
                                                             long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) diskRevalidateHits++;
    }

    private static synchronized void recordNetworkDownload(String sessionOrigin, String sessionToken,
                                                           long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) networkDownloads++;
    }

    private static synchronized void recordWaterMediaDecode(String sessionOrigin, String sessionToken,
                                                            long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) waterMediaDecodes++;
    }

    private static synchronized void recordWaterMediaFallback(String sessionOrigin, String sessionToken,
                                                              long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) waterMediaFallbacks++;
    }

    private static synchronized void recordWaterMediaVideoDecode(String sessionOrigin, String sessionToken,
                                                                 long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) waterMediaVideoDecodes++;
    }

    private static synchronized void recordWaterMediaVideoFallback(String sessionOrigin, String sessionToken,
                                                                   long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) waterMediaVideoFallbacks++;
    }

    private static synchronized void recordResolvedVariant(String sessionOrigin, String sessionToken,
                                                           long sessionGeneration, String key, String framesMode) {
        if (!isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) return;
        if (!ChatNetwork.FRAMES_MODE_VIDEO.equals(framesMode)
                && !ChatNetwork.FRAMES_MODE_MCAN.equals(framesMode)) {
            return;
        }
        RESOLVED_VARIANTS.put(key, framesMode);
        Iterator<Map.Entry<String, String>> it = RESOLVED_VARIANTS.entrySet().iterator();
        while (RESOLVED_VARIANTS.size() > MAX_RESOLVED_VARIANTS && it.hasNext()) {
            it.next();
            it.remove();
        }
    }

    private static synchronized void removeResolvedVariant(String sessionOrigin, String sessionToken,
                                                           long sessionGeneration, String key) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) {
            RESOLVED_VARIANTS.remove(key);
        }
    }

    private static synchronized void recordMcanDecode(String sessionOrigin, String sessionToken,
                                                      long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) mcanDecodes++;
    }

    private static synchronized void recordNativeImageDecode(String sessionOrigin, String sessionToken,
                                                             long sessionGeneration) {
        if (isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration)) nativeImageDecodes++;
    }

    private static synchronized boolean isSessionCurrent(String sessionOrigin, String sessionToken,
                                                         long sessionGeneration) {
        return isSessionCurrentLocked(sessionOrigin, sessionToken, sessionGeneration);
    }

    private static boolean isSessionCurrentLocked(String sessionOrigin, String sessionToken,
                                                  long sessionGeneration) {
        return sessionGeneration == activeGeneration
                && sessionOrigin != null && sessionOrigin.equals(activeOrigin)
                && sessionToken != null && sessionToken.equals(activeToken);
    }

    private static void evictIfNeeded(Minecraft minecraft) {
        Iterator<Map.Entry<String, Entry>> iterator = READY.entrySet().iterator();
        while ((READY.size() > MAX_ENTRIES || readyBytes > MAX_CACHE_BYTES) && iterator.hasNext()) {
            var oldest = iterator.next();
            Entry removed = oldest.getValue();
            StickerPlayback stream = PLAYING.remove(oldest.getKey());
            if (stream != null) stream.close();
            iterator.remove();
            readyBytes -= (long) removed.width() * removed.height() * 4L;
            readyEvictions++;
            minecraft.getTextureManager().release(removed.texture());
        }
    }

    private static void clearLocked() {
        String previousOrigin = activeOrigin;
        String previousToken = activeToken;
        activeGeneration++;
        sessionClears++;
        Minecraft minecraft = Minecraft.getInstance();
        for (Entry entry : READY.values()) {
            if (minecraft != null) minecraft.getTextureManager().release(entry.texture());
        }
        PLAYING.values().forEach(StickerPlayback::close);
        PLAYING.clear();
        READY.clear();
        readyBytes = 0L;
        ENCODED.clear();
        RESOLVED_VARIANTS.clear();
        IN_FLIGHT.clear();
        IN_FLIGHT_NETWORK.set(0);
        IN_FLIGHT_DECODE.set(0);
        FAILURES.clear();
        ChatMediaDiskCache disk = diskCache;
        if (disk != null && previousOrigin != null && previousToken != null) {
            CACHE_EXECUTOR.execute(() -> disk.clearAuthScope(previousOrigin, previousToken));
        }
    }

    private static void initDiskAsync(String origin, String token) {
        CACHE_EXECUTOR.execute(() -> ensureDiskCache(origin, token));
    }

    private static ChatMediaDiskCache ensureDiskCache(String origin, String token) {
        ChatMediaDiskCache existing = diskCache;
        if (existing == null) {
            synchronized (DISK_INIT_LOCK) {
                existing = diskCache;
                if (existing == null) {
                    Minecraft minecraft = Minecraft.getInstance();
                    if (minecraft == null || minecraft.gameDirectory == null) return null;
                    Path root = minecraft.gameDirectory.toPath()
                            .resolve("cache").resolve("mediachat").resolve("media-v1");
                    existing = new ChatMediaDiskCache(root);
                    diskCache = existing;
                }
            }
        }
        if (!diskInitialized) {
            synchronized (DISK_INIT_LOCK) {
                if (!diskInitialized) {
                    diskInitialized = true;
                    existing.initializeAndSweepStaleAuth(origin, token);
                }
            }
        }
        return existing;
    }

    private static String safeCurrentOrigin() {
        try {
            return ChatMediaDiskCache.normalizeOrigin(GameApi.origin());
        } catch (RuntimeException error) {
            return null;
        }
    }
}
