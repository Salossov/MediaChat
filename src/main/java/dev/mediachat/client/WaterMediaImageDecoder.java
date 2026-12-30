package dev.mediachat.client;

import dev.mediachat.client.WaterMediaBridge.DecodedImage;
import org.watermedia.api.codecs.CodecsAPI;
import org.watermedia.api.codecs.ImageReader;
import org.watermedia.api.util.PixelFormat;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;

/**
 * Reflection-isolated adapter over WaterMedia 3.0.3's pure-Java {@link CodecsAPI#reader}.
 * Only ever decodes already-authorized in-memory bytes; never receives URLs or credentials.
 */
final class WaterMediaImageDecoder {
    private static final int DEFAULT_DELAY_MS = 100;
    private static final int MIN_DELAY_MS = 10;
    private static final int MAX_DELAY_MS = 65_535;

    private WaterMediaImageDecoder() {
    }

    static DecodedImage decode(byte[] bytes, int maxSide, int maxFrames, long maxAtlasPixels, int maxSourceBytes) {
        if (bytes == null || bytes.length == 0 || bytes.length > maxSourceBytes) return null;
        if (maxSide <= 0 || maxFrames <= 0 || maxAtlasPixels <= 0) return null;

        String format = WaterMediaBridge.sniffRasterFormat(bytes);
        // Only allow pure-Java raster formats supported by WaterMedia 3.0.3 CodecsAPI.reader.
        // SVG, Netpbm, AVIF/AVIS/HEIF, and unknown formats are intentionally rejected here.
        if (format == null || "AVIF".equals(format) || "HEIF".equals(format)) {
            return null;
        }

        ByteBuffer source = ByteBuffer.wrap(bytes);
        try (ImageReader reader = CodecsAPI.reader(source, PixelFormat.RGBA)) {
            int frameWidth = reader.width();
            int frameHeight = reader.height();
            if (frameWidth <= 0 || frameHeight <= 0 || frameWidth > maxSide || frameHeight > maxSide) {
                return null;
            }
            long framePixels = (long) frameWidth * frameHeight;
            if (framePixels > maxAtlasPixels) {
                return null;
            }
            long frameBytesLong = framePixels * 4L;
            if (frameBytesLong <= 0L || frameBytesLong > Integer.MAX_VALUE) {
                return null;
            }
            int frameBytes = (int) frameBytesLong;

            if (reader.pixelFormat() != PixelFormat.RGBA) {
                return null;
            }

            int declaredFrames = reader.frameCount();
            if (declaredFrames > maxFrames) {
                return null;
            }
            if (declaredFrames >= 2
                    && AnimatedMedia.chooseColumns(frameWidth, frameHeight, declaredFrames, maxSide, maxAtlasPixels) == 0) {
                return null;
            }

            if (!reader.hasNext()) {
                return null;
            }
            byte[] firstFrame = copyFrame(reader.next(), frameBytes);
            if (firstFrame == null) {
                return null;
            }
            int firstDelay = normalizeDelayMs(reader.delay());

            if (!reader.hasNext()) {
                return new DecodedImage(
                        reader.name(),
                        frameWidth,
                        frameHeight,
                        frameWidth,
                        frameHeight,
                        1,
                        null,
                        firstFrame);
            }

            if (maxFrames < 2) {
                return null;
            }
            List<byte[]> frames = new ArrayList<>(Math.min(maxFrames, Math.max(2, declaredFrames)));
            List<Integer> delays = new ArrayList<>(Math.min(maxFrames, Math.max(2, declaredFrames)));
            frames.add(firstFrame);
            delays.add(firstDelay);

            while (reader.hasNext()) {
                int nextCount = frames.size() + 1;
                if (nextCount > maxFrames) {
                    return null;
                }
                if (AnimatedMedia.chooseColumns(frameWidth, frameHeight, nextCount, maxSide, maxAtlasPixels) == 0) {
                    return null;
                }
                byte[] nextFrame = copyFrame(reader.next(), frameBytes);
                if (nextFrame == null) {
                    return null;
                }
                frames.add(nextFrame);
                delays.add(normalizeDelayMs(reader.delay()));
            }

            int frameCount = frames.size();
            int columns = AnimatedMedia.chooseColumns(frameWidth, frameHeight, frameCount, maxSide, maxAtlasPixels);
            if (columns == 0) {
                return null;
            }
            int rows = (frameCount + columns - 1) / columns;
            int atlasWidth = columns * frameWidth;
            int atlasHeight = rows * frameHeight;
            long atlasBytesLong = (long) atlasWidth * atlasHeight * 4L;
            if (atlasBytesLong <= 0L || atlasBytesLong > Integer.MAX_VALUE) {
                return null;
            }

            byte[] atlas = new byte[(int) atlasBytesLong];
            int rowBytes = frameWidth * 4;
            int[] durationsMs = new int[frameCount];
            for (int index = 0; index < frameCount; index++) {
                byte[] frame = frames.get(index);
                int destX = (index % columns) * frameWidth;
                int destY = (index / columns) * frameHeight;
                for (int y = 0; y < frameHeight; y++) {
                    int srcOffset = y * rowBytes;
                    int dstOffset = ((destY + y) * atlasWidth + destX) * 4;
                    System.arraycopy(frame, srcOffset, atlas, dstOffset, rowBytes);
                }
                durationsMs[index] = delays.get(index);
            }

            return new DecodedImage(
                    reader.name(),
                    atlasWidth,
                    atlasHeight,
                    frameWidth,
                    frameHeight,
                    columns,
                    durationsMs,
                    atlas);
        } catch (IOException | RuntimeException | LinkageError ignored) {
            return null;
        }
    }

    private static byte[] copyFrame(ByteBuffer buffer, int expectedBytes) {
        if (buffer == null || buffer.remaining() < expectedBytes) {
            return null;
        }
        ByteBuffer slice = buffer.duplicate();
        byte[] copy = new byte[expectedBytes];
        slice.get(copy, 0, expectedBytes);
        return copy;
    }

    private static int normalizeDelayMs(long rawDelayMs) {
        if (rawDelayMs <= 0L) return DEFAULT_DELAY_MS;
        if (rawDelayMs < MIN_DELAY_MS) return MIN_DELAY_MS;
        if (rawDelayMs > MAX_DELAY_MS) return MAX_DELAY_MS;
        return (int) rawDelayMs;
    }
}
