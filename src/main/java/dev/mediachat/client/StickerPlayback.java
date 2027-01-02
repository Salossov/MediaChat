package dev.mediachat.client;

import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.client.renderer.texture.DynamicTexture;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.IntFunction;

/** One texture, a short decoded queue and at most one prefetched, compressed page. */
final class StickerPlayback implements AutoCloseable {
    private static final ExecutorService DECODE = pool("decode", 3);
    private static final ExecutorService FETCH = pool("fetch", 3);
    private static final Semaphore SLOTS = new Semaphore(6);
    private static ExecutorService pool(String name, int count) {
        return Executors.newFixedThreadPool(count, task -> {
            Thread thread = new Thread(task, "mediachat-sticker-" + name);
            thread.setDaemon(true);
            return thread;
        });
    }

    record Sample(NativeImage image, int delayMs) {}
    private final IntFunction<byte[]> loader;
    private final ArrayBlockingQueue<Sample> queue = new ArrayBlockingQueue<>(3);
    private final AtomicBoolean working = new AtomicBoolean();
    private volatile boolean closed, failed;
    private boolean released, playing;
    private long deadline;
    private long lastDraw;
    private int width, height, firstDelay;
    private DynamicTexture texture;

    // The following state is accessed by a single decoder task at a time.
    private byte[] source;
    private int[] delays;
    private StickerDecoder decoder;
    private int index, total, pageStart;
    private NativeImage page;
    private int pageColumns;
    private CompletableFuture<byte[]> prefetch;

    static boolean supports(byte[] data) {
        return AnimatedMedia.isPage(data) || data != null && data.length >= 10 &&
                data[0] == 'M' && data[1] == 'C' && data[2] == 'S' && data[3] == '1';
    }

    StickerPlayback(IntFunction<byte[]> loader) {
        this.loader = loader;
    }

    NativeImage start(byte[] data) {
        // A crowded picker still gets a real first frame while all playback slots are busy.
        playing = SLOTS.tryAcquire();
        try {
            if (AnimatedMedia.isPage(data)) {
                loadPage(data);
            } else {
                ByteBuffer header = ByteBuffer.wrap(data);
                total = Short.toUnsignedInt(header.getShort(4));
                if (total < 2 || total > 1800 || data.length <= 6 + total * 2) throw new IOException("Frame count");
                delays = new int[total];
                int duration = 0;
                for (int i = 0; i < total; i++) {
                    delays[i] = Short.toUnsignedInt(header.getShort(6 + 2 * i));
                    duration += delays[i];
                    if (delays[i] < 10 || duration > 30_000) throw new IOException("Frame duration");
                }
                source = Arrays.copyOfRange(data, 6 + total * 2, data.length);
            }
            Sample first = next();
            firstDelay = first.delayMs();
            if (!playing) release();
            return first.image();
        } catch (Exception | LinkageError failure) {
            release();
            throw new IllegalStateException("Не удалось открыть стикер", failure);
        }
    }

    void attach(DynamicTexture target) {
        texture = target;
        lastDraw = System.nanoTime();
        if (!playing) return;
        deadline = lastDraw + firstDelay * 1_000_000L;
        fill();
    }

    boolean idle(long now) {
        return failed || now - lastDraw > 2_000_000_000L || !playing && SLOTS.availablePermits() > 0;
    }

    void draw(long now) {
        lastDraw = now;
        if (!playing || closed || failed || now < deadline) return;
        Sample frame = queue.poll();
        if (frame != null) {
            deadline = Math.max(deadline, now - 50_000_000L) + frame.delayMs() * 1_000_000L;
            while (deadline <= now && !queue.isEmpty()) {
                frame.image().close();
                frame = queue.remove();
                deadline += frame.delayMs() * 1_000_000L;
            }
            texture.setPixels(frame.image());
            texture.upload();
        }
        fill();
    }

    private void fill() {
        if (!working.compareAndSet(false, true)) return;
        DECODE.execute(() -> {
            try {
                while (!closed && queue.remainingCapacity() > 0) {
                    Sample frame = next();
                    if (!queue.offer(frame)) frame.image().close();
                }
            } catch (Exception | LinkageError failure) {
                failed = true;
            } finally {
                working.set(false);
                if (closed && working.compareAndSet(false, true)) release();
            }
        });
    }

    private Sample next() throws Exception {
        if (index == total) {
            index = 0;
            closeDecoder();
        }
        if (source != null) {
            try {
                if (decoder == null) {
                    Class<?> type = Class.forName("dev.mediachat.client.WaterStickerDecoder");
                    decoder = (StickerDecoder) type.getDeclaredMethod("open", byte[].class).invoke(null, source);
                }
                if (decoder == null) throw new IOException("Unsupported codec");
                StickerDecoder.Frame frame = decoder.next();
                if (frame == null) throw new IOException("Truncated animation");
                dimensions(frame.width(), frame.height());
                if (frame.rgba().length != width * height * 4) throw new IOException("Frame length");
                return new Sample(ChatImageCache.rgbaImage(width, height, frame.rgba()), delays[index++]);
            } catch (Exception | LinkageError unsupported) {
                closeDecoder();
                source = null;
                index = 0;
            }
        }
        if (page == null) {
            byte[] data = prefetch == null ? loader.apply(index) : prefetch.join();
            prefetch = null;
            loadPage(data);
        }
        int tile = index++ - pageStart;
        NativeImage out = new NativeImage(width, height, false);
        try {
            page.copyRect(out, (tile % pageColumns) * width, (tile / pageColumns) * height,
                    0, 0, width, height, false, false);
        } catch (RuntimeException error) {
            out.close();
            throw error;
        }
        if (tile + 1 == delays.length && delays.length != total) {
            page.close();
            page = null;
        }
        return new Sample(out, delays[tile]);
    }

    private void dimensions(int w, int h) throws IOException {
        if (w < 1 || h < 1 || w > 512 || h > 512 || width != 0 && (w != width || h != height))
            throw new IOException("Sticker dimensions");
        width = w;
        height = h;
    }

    private void loadPage(byte[] data) throws IOException {
        var parsed = AnimatedMedia.parsePage(data);
        if (parsed == null || parsed.firstFrame() != index || total != 0 && total != parsed.totalFrames())
            throw new IOException("Unexpected sticker page");
        var atlas = parsed.atlas();
        dimensions(atlas.frameWidth(), atlas.frameHeight());
        total = parsed.totalFrames();
        pageStart = index;
        delays = atlas.durationsMs();
        pageColumns = atlas.columns();
        page = NativeImage.read(new ByteArrayInputStream(atlas.png()));
        int next = parsed.last() ? 0 : index + delays.length;
        if (playing && !closed && delays.length != total) {
            prefetch = CompletableFuture.supplyAsync(() -> closed ? null : loader.apply(next), FETCH);
        }
    }

    private void closeDecoder() {
        if (decoder != null) {
            try { decoder.close(); } finally { decoder = null; }
        }
    }

    @Override public void close() {
        closed = true;
        if (working.compareAndSet(false, true)) DECODE.execute(this::release);
    }

    private synchronized void release() {
        if (released) return;
        released = true;
        if (prefetch != null) prefetch.cancel(false);
        if (page != null) page.close();
        for (Sample sample : queue) sample.image().close();
        queue.clear();
        source = null;
        try { closeDecoder(); } finally { if (playing) SLOTS.release(); }
    }
}
