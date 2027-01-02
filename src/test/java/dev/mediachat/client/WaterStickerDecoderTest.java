package dev.mediachat.client;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;

/** Standalone test. Optional arguments are opaque AVIS, alpha AVIS, and 30-second/60 fps AVIS fixtures. */
public final class WaterStickerDecoderTest {
    // Both fixtures show solid red followed by semitransparent blue at 35 ms and 67 ms.
    private static final byte[] APNG = Base64.getDecoder().decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAYAAACJmvbYAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAHAAAABQAAAAAA"
                    + "AAAAAAcAyAAAULTpLgAAABVJREFUeJxj/M/A8J8BB2DCJUFDSQAfWAII2A8Z6AAAABpmY1RMAAAAAQAAAAcAAAAFAAAAAAAAAAAA"
                    + "QwPoAABMTBR9AAAAGWZkQVQAAAACeJxjZGj438CAAzDhkqChJAAe5wIJwEawlAAAAABJRU5ErkJggg==");
    private static final byte[] WEBP = Base64.getDecoder().decode(
            "UklGRoQAAABXRUJQVlA4WAoAAAASAAAABgAABAAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAYAAAQAACMAAAJWUDhMDwAAAC8G"
                    + "AAEABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAYAAAQAAEMAAAJWUDhMEAAAAC8GAAEQB1DA6H8BAxHR/wA=");

    private WaterStickerDecoderTest() {}

    public static void main(String[] args) throws Exception {
        checkRaster(APNG);
        checkRaster(WEBP);
        reject(null);
        reject(new byte[WaterStickerDecoder.MAX_BYTES + 1]);
        reject(Arrays.copyOf(APNG, APNG.length - 1));
        reject(Arrays.copyOf(WEBP, WEBP.length - 1));

        byte[] oversizedPng = APNG.clone();
        ByteBuffer.wrap(oversizedPng).putInt(16, 513);
        reject(oversizedPng);
        byte[] oversizedWebp = WEBP.clone();
        oversizedWebp[25] = 2;
        reject(oversizedWebp);
        byte[] tooManyFrames = APNG.clone();
        ByteBuffer.wrap(tooManyFrames).putInt(41, WaterStickerDecoder.MAX_FRAMES + 1);
        reject(tooManyFrames);
        byte[] excessiveDelay = WEBP.clone();
        int firstWebpDelay = 44 + 8 + 12;
        excessiveDelay[firstWebpDelay + 1] = (byte) 128;
        reject(excessiveDelay);

        try (StickerDecoder decoder = open(APNG)) {
            Thread.currentThread().interrupt();
            try {
                decoder.next();
                throw new AssertionError("Interrupted decoder returned a frame");
            } catch (IOException expected) {
                check(Thread.currentThread().isInterrupted(), "Interrupt status must be preserved");
            } finally {
                Thread.interrupted();
            }
            check(decoder.next() == null, "Read failure must close the decoder");
        }

        if (args.length > 0) {
            byte[] avif = Files.readAllBytes(Path.of(args[0]));
            reject(avif); // WaterMedia natives have not been enabled.
            var loaded = Class.forName("org.watermedia.api.codecs.CodecsAPI").getDeclaredField("ffmpegLoaded");
            loaded.setAccessible(true);
            loaded.setBoolean(null, true);
            checkNative(avif, 2, 102);
            if (args.length > 1) reject(Files.readAllBytes(Path.of(args[1])));
            if (args.length > 2) checkNative(Files.readAllBytes(Path.of(args[2])), 1800, 30_000);
        }
        System.out.println("PASS WaterStickerDecoderTest");
    }

    private static void checkRaster(byte[] bytes) throws Exception {
        try (StickerDecoder decoder = open(bytes)) {
            StickerDecoder.Frame first = decoder.next();
            StickerDecoder.Frame second = decoder.next();
            checkFrame(first, 7, 5, 35, 0xff0000ff);
            checkFrame(second, 7, 5, 67, 0x0080ff80);
            check(first.rgba() != second.rgba(), "Each frame must own its pixels");
            check(decoder.next() == null && decoder.next() == null, "EOF must stay at EOF");
        }
        try (StickerDecoder decoder = open(bytes)) {
            decoder.close();
            check(decoder.next() == null, "Close before decoding must release the reader");
        }
    }

    private static void checkNative(byte[] bytes, int expectedCount, int expectedTime) throws Exception {
        try (StickerDecoder decoder = open(bytes)) {
            int count = 0;
            int total = 0;
            StickerDecoder.Frame frame;
            while ((frame = decoder.next()) != null) {
                check(frame.rgba().length == frame.width() * frame.height() * 4, "Native RGBA dimensions");
                check(frame.delayMs() >= 10, "Native frame delay");
                for (int i = 3; i < frame.rgba().length; i += 4) {
                    check(frame.rgba()[i] == (byte) 255, "Color-only AVIF must be opaque");
                }
                if (expectedCount == 2) {
                    int pixel = ByteBuffer.wrap(frame.rgba()).getInt();
                    if (count == 0) check((pixel >>> 24) > 250 && ((pixel >>> 8) & 255) < 10, "Red AVIF frame");
                    else check((pixel >>> 24) < 10 && ((pixel >>> 8) & 255) > 250, "Blue AVIF frame");
                }
                count++;
                total += frame.delayMs();
            }
            check(count == expectedCount, "Native frame count");
            check(total == expectedTime, "Native duration");
            check(decoder.next() == null, "Native EOF must stay at EOF");
        }
    }

    private static void checkFrame(StickerDecoder.Frame frame, int width, int height, int delay, int pixel) {
        check(frame != null && frame.width() == width && frame.height() == height, "Frame geometry");
        check(frame.delayMs() == delay, "Frame delay");
        ByteBuffer rgba = ByteBuffer.wrap(frame.rgba());
        check(rgba.remaining() == width * height * 4, "Frame length");
        while (rgba.hasRemaining()) check(rgba.getInt() == pixel, "Frame pixels and alpha");
    }

    private static StickerDecoder open(byte[] bytes) throws IOException {
        StickerDecoder decoder = WaterStickerDecoder.open(bytes);
        check(decoder != null, "Expected an available sticker decoder");
        return decoder;
    }

    private static void reject(byte[] bytes) throws IOException {
        try (StickerDecoder decoder = WaterStickerDecoder.open(bytes)) {
            check(decoder == null, "Unsupported input must use fallback");
        } catch (IOException expected) {
            // Both a null decoder and an exception tell the playback worker to use its fallback.
        }
    }

    private static void check(boolean condition, String label) {
        if (!condition) throw new AssertionError(label);
    }
}
