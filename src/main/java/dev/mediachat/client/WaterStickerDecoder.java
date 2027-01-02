package dev.mediachat.client;

import org.watermedia.api.codecs.CodecsAPI;
import org.watermedia.api.codecs.ImageReader;
import org.watermedia.api.util.PixelFormat;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.TimeUnit;

/** Reflection entry point. The worker must keep the source bytes unchanged until close. */
abstract class WaterStickerDecoder implements StickerDecoder {
    static final int MAX_BYTES = 10 * 1024 * 1024;
    static final int MAX_SIDE = 512;
    static final int MAX_FRAMES = 1800;
    static final int MAX_DURATION_MS = 30_000;
    private static final long CALL_NANOS = TimeUnit.SECONDS.toNanos(1);

    private final int expectedFrames;
    private int frames;
    private int elapsedMs;
    private boolean closed;

    WaterStickerDecoder(int expectedFrames) {
        this.expectedFrames = expectedFrames;
    }

    static StickerDecoder open(byte[] bytes) throws IOException {
        if (bytes == null || bytes.length < 12 || bytes.length > MAX_BYTES) return null;

        long deadline = deadline();
        ByteBuffer data = ByteBuffer.wrap(bytes);
        try {
            if (data.getInt(4) == 0x66747970) { // ftyp
                if (!CodecsAPI.ffmpegLoaded()) return null;
                return WaterStickerAvifDecoder.openAvif(bytes, deadline);
            }
            WaterStickerRasterInput input = WaterStickerRasterInput.inspect(data);
            if (input == null) return null;
            checkTime(deadline);
            ImageReader reader = CodecsAPI.reader(data, PixelFormat.RGBA);
            boolean ready = false;
            try {
                checkTime(deadline);
                if (reader.width() != input.width() || reader.height() != input.height()
                        || reader.frameCount() != input.delays().length || reader.pixelFormat() != PixelFormat.RGBA) {
                    throw new IOException("Unsupported sticker reader layout");
                }
                StickerDecoder decoder = new RasterDecoder(reader, input);
                ready = true;
                return decoder;
            } finally {
                if (!ready) reader.close();
            }
        } catch (LinkageError unavailable) {
            return null;
        }
    }

    @Override
    public final Frame next() throws IOException {
        if (closed) return null;
        long deadline = deadline();
        try {
            checkTime(deadline);
            Frame frame = readFrame(frames, deadline);
            checkTime(deadline);
            if (frame == null) {
                if (frames != expectedFrames) throw new IOException("Incomplete sticker animation");
                close();
                return null;
            }
            if (++frames > expectedFrames || frame.delayMs() <= 0 || frame.delayMs() > MAX_DURATION_MS - elapsedMs) {
                throw new IOException("Sticker animation exceeds playback limits");
            }
            elapsedMs += frame.delayMs();
            return frame;
        } catch (IOException | RuntimeException | LinkageError failure) {
            try {
                close();
            } catch (RuntimeException | LinkageError cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            if (failure instanceof IOException io) throw io;
            throw new IOException("Sticker frame decode failed", failure);
        }
    }

    @Override
    public final void close() {
        if (closed) return;
        closed = true;
        release();
    }

    abstract Frame readFrame(int index, long deadline) throws IOException;

    abstract void release();

    static boolean validSize(int width, int height) {
        return width > 0 && width <= MAX_SIDE && height > 0 && height <= MAX_SIDE;
    }

    private static long deadline() {
        return System.nanoTime() + CALL_NANOS;
    }

    static boolean expired(long deadline) {
        return System.nanoTime() - deadline >= 0 || Thread.currentThread().isInterrupted();
    }

    static void checkTime(long deadline) throws IOException {
        if (expired(deadline)) throw new IOException("Sticker decode interrupted or timed out");
    }

    private static final class RasterDecoder extends WaterStickerDecoder {
        private ImageReader reader;
        private final WaterStickerRasterInput input;

        RasterDecoder(ImageReader reader, WaterStickerRasterInput input) {
            super(input.delays().length);
            this.reader = reader;
            this.input = input;
        }

        @Override
        Frame readFrame(int index, long deadline) throws IOException {
            if (!reader.hasNext()) return null;
            if (index >= input.delays().length) throw new IOException("Unexpected extra sticker frame");
            ByteBuffer rgba = reader.next();
            int size = input.width() * input.height() * 4;
            if (rgba == null || rgba.remaining() != size
                    || reader.frameWidth() != input.width() || reader.frameHeight() != input.height()) {
                throw new IOException("Invalid sticker frame size");
            }
            byte[] pixels = new byte[size];
            rgba.duplicate().get(pixels);
            return new Frame(pixels, input.width(), input.height(), input.delays()[index]);
        }

        @Override
        void release() {
            ImageReader previous = reader;
            reader = null;
            previous.close();
        }
    }
}
