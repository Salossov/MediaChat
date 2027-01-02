package dev.mediachat.client;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.zip.CRC32;
import java.util.zip.DataFormatException;
import java.util.zip.Inflater;

final class AnimatedMedia {
    static final int MAX_FRAMES = 120;
    // MCAN stores a single bounded atlas, independent of the number of frames.
    private static final int MAX_MCAN_FRAMES = 1800;
    static final int MAX_ATLAS_SIDE = 2048;
    static final int MAX_ATLAS_PIXELS = 2_097_152;
    static final int MAX_BYTES = 9 * 1024 * 1024;
    private static final int PAGE_HEADER_BYTES = 16;
    private static final int MAX_PAGE_FRAME_SIDE = 512;
    private static final int MAX_TOTAL_FRAMES = 1800;
    private static final int MAX_PAGE_DURATION_MS = 30_000;
    private static final int PNG_IHDR = 0x49484452;
    private static final int PNG_PLTE = 0x504c5445;
    private static final int PNG_IDAT = 0x49444154;
    private static final int PNG_IEND = 0x49454e44;
    private static final int[][] ADAM7_PASSES = {
        {0, 0, 8, 8}, {4, 0, 8, 8}, {0, 4, 4, 8}, {2, 0, 4, 4}, {0, 2, 2, 4}, {1, 0, 2, 2}, {0, 1, 1, 2}
    };

    record Atlas(byte[] png, int frameWidth, int frameHeight, int columns, int[] durationsMs,
                 int atlasWidth, int atlasHeight) {
        Atlas {
            durationsMs = Arrays.copyOf(durationsMs, durationsMs.length);
        }

    }

    record Page(Atlas atlas, int firstFrame, int totalFrames) {
        int durationMs() {
            int total = 0;
            for (int duration : atlas.durationsMs()) total += duration;
            return total;
        }

        boolean last() {
            return firstFrame + atlas.durationsMs().length == totalFrames;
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

    static boolean isPage(byte[] bytes) {
        return bytes != null && bytes.length >= PAGE_HEADER_BYTES
                && bytes[0] == 'M' && bytes[1] == 'C' && bytes[2] == 'P' && bytes[3] == '1';
    }

    static Page parsePage(byte[] bytes) {
        if (!isPage(bytes) || bytes.length > MAX_BYTES) return null;
        ByteBuffer header = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN);
        header.position(4);
        int frameWidth = Short.toUnsignedInt(header.getShort());
        int frameHeight = Short.toUnsignedInt(header.getShort());
        int columns = Short.toUnsignedInt(header.getShort());
        int count = Short.toUnsignedInt(header.getShort());
        int first = Short.toUnsignedInt(header.getShort());
        int total = Short.toUnsignedInt(header.getShort());
        if (frameWidth < 1 || frameWidth > MAX_PAGE_FRAME_SIDE || frameHeight < 1 || frameHeight > MAX_PAGE_FRAME_SIDE
                || count < 1 || count > MAX_FRAMES || columns < 1 || columns > count
                || total < 2 || total > MAX_TOTAL_FRAMES || first + count > total
                || (count == 1 && first + count != total)) return null;

        int rows = (count + columns - 1) / columns;
        int atlasWidth = frameWidth * columns;
        int atlasHeight = frameHeight * rows;
        if (atlasWidth > MAX_ATLAS_SIDE || atlasHeight > MAX_ATLAS_SIDE
                || atlasWidth * atlasHeight > MAX_ATLAS_PIXELS) return null;

        int pngOffset = PAGE_HEADER_BYTES + count * Short.BYTES;
        if (!isPng(bytes, pngOffset, atlasWidth, atlasHeight)) return null;
        int[] durations = new int[count];
        int durationMs = 0;
        for (int i = 0; i < count; i++) {
            int duration = Short.toUnsignedInt(header.getShort());
            if (duration < 10) return null;
            durations[i] = duration;
            durationMs += duration;
        }
        if (durationMs > MAX_PAGE_DURATION_MS || !isCompletePagePng(bytes, pngOffset, atlasWidth, atlasHeight)) return null;

        Atlas atlas = new Atlas(Arrays.copyOfRange(bytes, pngOffset, bytes.length), frameWidth, frameHeight,
                columns, durations, atlasWidth, atlasHeight);
        return new Page(atlas, first, total);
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
                || columns == 0 || columns > count || count < 2 || count > MAX_MCAN_FRAMES) return null;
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

    private static boolean isCompletePagePng(byte[] bytes, int pngOffset, int width, int height) {
        int chunkOffset = pngOffset + 8;
        if (bytes.length - chunkOffset < 25 || readInt(bytes, chunkOffset) != 13) return false;
        int depth = bytes[pngOffset + 24] & 255;
        int color = bytes[pngOffset + 25] & 255;
        int samples = switch (color) {
            case 0, 3 -> 1;
            case 2 -> 3;
            case 4 -> 2;
            case 6 -> 4;
            default -> 0;
        };
        int interlace = bytes[pngOffset + 28] & 255;
        boolean validDepth = depth == 8 || (depth == 16 && color != 3)
                || ((depth == 1 || depth == 2 || depth == 4) && (color == 0 || color == 3));
        if (samples == 0 || !validDepth || bytes[pngOffset + 26] != 0
                || bytes[pngOffset + 27] != 0 || interlace > 1) return false;

        int[] scanlines = pngScanlines(width, height, samples * depth, interlace == 1);
        CRC32 crc = new CRC32();
        Inflater inflater = new Inflater();
        byte[] decoded = new byte[8192];
        int decodedBytes = 0;
        int nextScanline = 0;
        boolean hasPalette = false;
        boolean hasImageData = false;
        boolean imageDataEnded = false;
        try {
            while (bytes.length - chunkOffset >= 12) {
                int length = readInt(bytes, chunkOffset);
                int typeOffset = chunkOffset + 4;
                int type = readInt(bytes, typeOffset);
                if (length < 0 || length > bytes.length - chunkOffset - 12) return false;
                int dataOffset = typeOffset + 4;
                int crcOffset = dataOffset + length;
                crc.reset();
                crc.update(bytes, typeOffset, length + 4);
                if ((int) crc.getValue() != readInt(bytes, crcOffset)) return false;

                if (type == PNG_IHDR) {
                    if (chunkOffset != pngOffset + 8) return false;
                } else if (type == PNG_PLTE) {
                    if (hasPalette || hasImageData || color == 0 || color == 4 || length == 0 || length % 3 != 0
                            || length > 768 || (color == 3 && length / 3 > (1 << depth))) return false;
                    hasPalette = true;
                } else if (type == PNG_IDAT) {
                    if (imageDataEnded || (color == 3 && !hasPalette)) return false;
                    hasImageData = true;
                    inflater.setInput(bytes, dataOffset, length);
                    while (!inflater.finished()) {
                        int count = inflater.inflate(decoded);
                        if (count == 0) {
                            if (inflater.needsInput() || inflater.finished()) break;
                            return false;
                        }
                        int end = decodedBytes + count;
                        if (end > scanlines[scanlines.length - 1]) return false;
                        while (scanlines[nextScanline] < end) {
                            if ((decoded[scanlines[nextScanline] - decodedBytes] & 255) > 4) return false;
                            nextScanline++;
                        }
                        decodedBytes = end;
                    }
                    if (inflater.getRemaining() != 0) return false;
                } else if (type == PNG_IEND) {
                    return length == 0 && crcOffset + 4 == bytes.length && inflater.finished()
                            && decodedBytes == scanlines[scanlines.length - 1];
                } else {
                    // The lowercase first byte marks an ancillary chunk.
                    if (bytes[typeOffset] < 'a' || bytes[typeOffset] > 'z') return false;
                    for (int i = 1; i < 4; i++) {
                        int letter = bytes[typeOffset + i] | 0x20;
                        if (letter < 'a' || letter > 'z') return false;
                    }
                    imageDataEnded = hasImageData;
                }
                chunkOffset = crcOffset + 4;
            }
        } catch (DataFormatException e) {
            return false;
        } finally {
            inflater.end();
        }
        return false;
    }

    private static int[] pngScanlines(int width, int height, int bitsPerPixel, boolean interlaced) {
        int[] offsets = new int[height * (interlaced ? ADAM7_PASSES.length : 1) + 1];
        int position = 0;
        int row = 0;
        if (interlaced) {
            for (int[] pass : ADAM7_PASSES) {
                if (width <= pass[0]) continue;
                int passWidth = (width - pass[0] + pass[2] - 1) / pass[2];
                int rowBytes = 1 + (passWidth * bitsPerPixel + 7) / 8;
                for (int y = pass[1]; y < height; y += pass[3]) {
                    offsets[row++] = position;
                    position += rowBytes;
                }
            }
        } else {
            int rowBytes = 1 + (width * bitsPerPixel + 7) / 8;
            for (; row < height; row++) offsets[row] = row * rowBytes;
            position = height * rowBytes;
        }
        offsets[row] = position;
        return Arrays.copyOf(offsets, row + 1);
    }

    private static int readInt(byte[] bytes, int offset) {
        return (bytes[offset] & 255) << 24 | (bytes[offset + 1] & 255) << 16
                | (bytes[offset + 2] & 255) << 8 | bytes[offset + 3] & 255;
    }
}
