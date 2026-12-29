package dev.mediachat.client;

import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.resources.ResourceLocation;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

final class ChatImageCache {
    private static final int MAX_ENTRIES = 64;
    private static final long MAX_CACHE_BYTES = 32L * 1024 * 1024;
    private static final long RETRY_COOLDOWN_MS = 15_000L;
    private static final AtomicInteger SEQUENCE = new AtomicInteger();

    enum State { IDLE, LOADING, READY, FORBIDDEN, FAILED }

    record Entry(ResourceLocation texture, int width, int height, int frameWidth, int frameHeight,
                 int columns, int[] durationsMs, long startedAtNanos) {
        boolean animated() { return durationsMs != null; }
        int frameAt(long nowNanos) {
            return animated() ? AnimatedMedia.frameAt(durationsMs, nowNanos - startedAtNanos) : 0;
        }
    }

    private record Failure(State state, long retryAfterMs) {}

    private static final LinkedHashMap<String, Entry> READY = new LinkedHashMap<>(32, 0.75f, true);
    private static long readyBytes;
    private static final Map<String, Long> IN_FLIGHT = new ConcurrentHashMap<>();
    private static final Map<String, Failure> FAILURES = new ConcurrentHashMap<>();
    private static volatile String activeToken;
    private static volatile long activeGeneration;

    private ChatImageCache() {}

    static synchronized void ensureSession() {
        String current = GameSession.connectedToNetwork() ? GameSession.accessToken() : null;
        if (current == null || !current.equals(activeToken)) {
            clearLocked();
            activeToken = current;
        }
    }

    static synchronized Entry getOrFetch(String key, String relativePath) {
        ensureSession();
        if (activeToken == null) return null;
        Entry cached = READY.get(key);
        if (cached != null) return cached;
        Failure failure = FAILURES.get(key);
        if (failure != null) {
            if (System.currentTimeMillis() < failure.retryAfterMs()) return null;
            FAILURES.remove(key);
        }
        long sessionGeneration = activeGeneration;
        if (IN_FLIGHT.size() >= 6) return null;
        if (IN_FLIGHT.putIfAbsent(key, sessionGeneration) != null) return null;

        String sessionToken = activeToken;
        boolean animatedRequested = relativePath.startsWith("/api/chat/pack-items/");
        ChatNetwork.downloadImageBytes(relativePath).thenApply(bytes -> {
            try {
                AnimatedMedia.Atlas atlas = animatedRequested ? AnimatedMedia.parse(bytes) : null;
                byte[] png = atlas == null ? bytes : atlas.png();
                return new ImageData(NativeImage.read(new ByteArrayInputStream(png)), atlas);
            } catch (IOException error) {
                throw new IllegalStateException("Не удалось декодировать изображение", error);
            }
        }).whenComplete((imageData, error) -> {
            Minecraft minecraft = Minecraft.getInstance();
            if (error != null || imageData == null) {
                if (imageData != null) imageData.image().close();
                IN_FLIGHT.remove(key, sessionGeneration);
                if (sessionGeneration == activeGeneration && sessionToken.equals(activeToken)) {
                    State state = isForbidden(error) ? State.FORBIDDEN : State.FAILED;
                    FAILURES.put(key, new Failure(state, System.currentTimeMillis() + RETRY_COOLDOWN_MS));
                }
                return;
            }
            minecraft.execute(() -> register(sessionToken, sessionGeneration, key, imageData));
        });
        return null;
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
    }

    private record ImageData(NativeImage image, AnimatedMedia.Atlas atlas) {}

    private static synchronized void register(String sessionToken, long sessionGeneration, String key, ImageData data) {
        NativeImage image = data.image();
        IN_FLIGHT.remove(key, sessionGeneration);
        if (sessionGeneration != activeGeneration || !sessionToken.equals(activeToken)) {
            image.close();
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        int width = image.getWidth();
        int height = image.getHeight();
        DynamicTexture texture;
        try {
            texture = new DynamicTexture(image);
        } catch (RuntimeException error) {
            image.close();
            FAILURES.put(key, new Failure(State.FAILED, System.currentTimeMillis() + RETRY_COOLDOWN_MS));
            return;
        }
        ResourceLocation id = ResourceLocation.fromNamespaceAndPath(
                "mediachat", "chat_media/" + SEQUENCE.incrementAndGet());
        minecraft.getTextureManager().register(id, texture);
        AnimatedMedia.Atlas atlas = data.atlas();
        Entry entry = atlas == null
                ? new Entry(id, width, height, width, height, 1, null, 0L)
                : new Entry(id, width, height, atlas.frameWidth(), atlas.frameHeight(), atlas.columns(),
                atlas.durationsMs(), System.nanoTime());
        Entry previous = READY.put(key, entry);
        if (previous != null) {
            readyBytes -= (long) previous.width() * previous.height() * 4;
            minecraft.getTextureManager().release(previous.texture());
        }
        readyBytes += (long) width * height * 4;
        FAILURES.remove(key);
        evictIfNeeded(minecraft);
    }

    private static void evictIfNeeded(Minecraft minecraft) {
        Iterator<Map.Entry<String, Entry>> iterator = READY.entrySet().iterator();
        while ((READY.size() > MAX_ENTRIES || readyBytes > MAX_CACHE_BYTES) && iterator.hasNext()) {
            Entry removed = iterator.next().getValue();
            iterator.remove();
            readyBytes -= (long) removed.width() * removed.height() * 4;
            minecraft.getTextureManager().release(removed.texture());
        }
    }

    private static void clearLocked() {
        activeGeneration++;
        Minecraft minecraft = Minecraft.getInstance();
        for (Entry entry : READY.values()) {
            if (minecraft != null) minecraft.getTextureManager().release(entry.texture());
        }
        READY.clear();
        readyBytes = 0;
        IN_FLIGHT.clear();
        FAILURES.clear();
    }

    private static boolean isForbidden(Throwable error) {
        Throwable cause = error;
        while (cause != null) {
            if (cause instanceof ChatNetwork.HttpStatusException http) {
                return http.statusCode == 403 || http.statusCode == 401;
            }
            cause = cause.getCause();
        }
        return false;
    }
}
