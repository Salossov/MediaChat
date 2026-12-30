package dev.mediachat.client;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

final class AnimatedMedia {
    static final int MAX_FRAMES = 120;
    static final int MAX_ATLAS_SIDE = 2048;
    static final int MAX_ATLAS_PIXELS = 2_097_152;
    static final int MAX_BYTES = 9 * 1024 * 1024;

    record Atlas(byte[] png, int frameWidth, int frameHeight, int columns, int[] durationsMs,
                 int atlasWidth, int atlasHeight) {
        Atlas {
            durationsMs = Arrays.copyOf(durationsMs, durationsMs.length);
        }

    }

    private AnimatedMedia() {}

    static int frameAt(int[] durationsMs, long elapsedNanos) {
        long totalMs = 0;
        for (int duration : durationsMs) totalMs += duration;
        long elapsedMs = Math.floorMod(elapsedNanos / 1_000_000L, totalMs);
        for (int index = 0; index < durationsMs.length; index++) {
            elapsedMs -= durationsMs[index];
            if (elapsedMs < 0) return index;
        }
        return durationsMs.length - 1;
    }

    static boolean isMcan(byte[] bytes) {
        return bytes != null && bytes.length >= 16
                && bytes[0] == 'M' && bytes[1] == 'C' && bytes[2] == 'A' && bytes[3] == 'N';
    }

    static int chooseColumns(int frameWidth, int frameHeight, int frameCount, int maxAtlasSide, long maxAtlasPixels) {
        if (frameWidth <= 0 || frameHeight <= 0 || frameCount < 2) return 0;
        int maxColumns = Math.min(frameCount, maxAtlasSide / frameWidth);
        int bestColumns = 0;
        long bestArea = Long.MAX_VALUE;
        for (int candidate = 1; candidate <= maxColumns; candidate++) {
            long rows = (frameCount + (long) candidate - 1L) / candidate;
            long atlasWidth = (long) candidate * frameWidth;
            long atlasHeight = rows * frameHeight;
            if (atlasWidth > maxAtlasSide || atlasHeight > maxAtlasSide) continue;
            long area = atlasWidth * atlasHeight;
            if (area <= maxAtlasPixels && (area < bestArea || (area == bestArea && candidate > bestColumns))) {
                bestColumns = candidate;
                bestArea = area;
            }
        }
        return bestColumns;
    }

    static Atlas parse(byte[] bytes) {
        if (!isMcan(bytes) || bytes.length > MAX_BYTES) return null;
        ByteBuffer header = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN);
        header.position(4);
        int frameWidth = Short.toUnsignedInt(header.getShort());
        int frameHeight = Short.toUnsignedInt(header.getShort());
        int columns = Short.toUnsignedInt(header.getShort());
        int count = Short.toUnsignedInt(header.getShort());
        if (frameWidth == 0 || frameHeight == 0 || frameWidth > 128 || frameHeight > 128
                || columns == 0 || columns > count || count < 2 || count > MAX_FRAMES) return null;
        long rows = (count + (long) columns - 1) / columns;
        long atlasWidth = (long) frameWidth * columns;
        long atlasHeight = (long) frameHeight * rows;
        long durationBytes = count * 2L;
        long pngOffset = 12L + durationBytes;
        if (atlasWidth > MAX_ATLAS_SIDE || atlasHeight > MAX_ATLAS_SIDE
                || atlasWidth * atlasHeight > MAX_ATLAS_PIXELS || pngOffset + 24 > bytes.length) return null;
        int[] durations = new int[count];
        for (int i = 0; i < count; i++) {
            int duration = Short.toUnsignedInt(header.getShort());
            if (duration < 10) return null;
            durations[i] = duration;
        }
        int offset = (int) pngOffset;
        if (!isPng(bytes, offset, (int) atlasWidth, (int) atlasHeight)) return null;
        return new Atlas(Arrays.copyOfRange(bytes, offset, bytes.length), frameWidth, frameHeight,
                columns, durations, (int) atlasWidth, (int) atlasHeight);
    }

    private static boolean isPng(byte[] bytes, int offset, int width, int height) {
        return bytes.length - offset >= 24
                && (bytes[offset] & 255) == 137 && bytes[offset + 1] == 80 && bytes[offset + 2] == 78
                && bytes[offset + 3] == 71 && bytes[offset + 4] == 13 && bytes[offset + 5] == 10
                && bytes[offset + 6] == 26 && bytes[offset + 7] == 10
                && bytes[offset + 12] == 73 && bytes[offset + 13] == 72
                && bytes[offset + 14] == 68 && bytes[offset + 15] == 82
                && readInt(bytes, offset + 16) == width && readInt(bytes, offset + 20) == height;
    }

    private static int readInt(byte[] bytes, int offset) {
        return (bytes[offset] & 255) << 24 | (bytes[offset + 1] & 255) << 16
                | (bytes[offset + 2] & 255) << 8 | bytes[offset + 3] & 255;
    }
}
