package dev.mediachat.client;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Arrays;

import static dev.mediachat.client.WaterStickerDecoder.MAX_DURATION_MS;
import static dev.mediachat.client.WaterStickerDecoder.MAX_FRAMES;
import static dev.mediachat.client.WaterStickerDecoder.validSize;

/** Checks canvas, frame payload geometry and timing before the WaterMedia reader can allocate. */
record WaterStickerRasterInput(int width, int height, int[] delays) {
    private static final int MAX_CHUNKS = 8192;

    static WaterStickerRasterInput inspect(ByteBuffer data) throws IOException {
        if (data.getLong(0) == 0x89504e470d0a1a0aL) return png(data);
        if (data.getInt(0) == 0x52494646 && data.getInt(8) == 0x57454250) return webp(data);
        return null;
    }

    private static WaterStickerRasterInput png(ByteBuffer data) throws IOException {
        if (data.limit() < 33 || data.getInt(8) != 13 || data.getInt(12) != 0x49484452) throw invalid();
        int width = data.getInt(16);
        int height = data.getInt(20);
        if (!validSize(width, height)) throw invalid();

        Timing timing = new Timing();
        int declared = 0;
        int sequence = 0;
        boolean idat = false;
        boolean frameData = false;
        boolean defaultFrame = false;
        int offset = 33;
        for (int chunks = 0; chunks < MAX_CHUNKS && offset <= data.limit() - 12; chunks++) {
            int size = data.getInt(offset);
            int start = offset + 8;
            if (size < 0 || size > data.limit() - start - 4) throw invalid();
            int type = data.getInt(offset + 4);
            offset = start + size + 4;
            switch (type) {
                case 0x6163544c -> { // acTL
                    if (size != 8 || declared != 0 || idat) throw invalid();
                    declared = data.getInt(start);
                    if (declared < 2 || declared > MAX_FRAMES) return null;
                }
                case 0x6663544c -> { // fcTL
                    if (size != 26 || declared == 0 || timing.count >= declared
                            || (timing.count > 0 && !frameData) || data.getInt(start) != sequence++) throw invalid();
                    int w = data.getInt(start + 4);
                    int h = data.getInt(start + 8);
                    int x = data.getInt(start + 12);
                    int y = data.getInt(start + 16);
                    if (!fits(width, height, w, h, x, y)) throw invalid();
                    if (Byte.toUnsignedInt(data.get(start + 24)) > 2 || Byte.toUnsignedInt(data.get(start + 25)) > 1) {
                        throw invalid();
                    }
                    defaultFrame = !idat;
                    if (defaultFrame && (w != width || h != height)) throw invalid();
                    int denominator = Short.toUnsignedInt(data.getShort(start + 22));
                    timing.add(1000.0 * Short.toUnsignedInt(data.getShort(start + 20))
                            / (denominator == 0 ? 100 : denominator));
                    frameData = false;
                }
                case 0x49444154 -> { // IDAT
                    if (declared == 0) return null;
                    if (timing.count > 0 && !defaultFrame) throw invalid();
                    idat = true;
                    if (defaultFrame && size > 0) frameData = true;
                }
                case 0x66644154 -> { // fdAT
                    if (size < 4 || !idat || defaultFrame || timing.count == 0
                            || data.getInt(start) != sequence++) throw invalid();
                    if (size > 4) frameData = true;
                }
                case 0x49454e44 -> { // IEND
                    if (idat && frameData && size == 0 && offset == data.limit() && timing.count == declared) {
                        return timing.input(width, height);
                    }
                    throw invalid();
                }
                // Bounded color and palette information. Other metadata can use server decoding.
                case 0x504c5445, 0x74524e53, 0x67414d41, 0x6348524d, 0x73524742,
                        0x73424954, 0x63494350, 0x624b4744, 0x70485973 -> {
                    if (size > 768 || idat) throw invalid();
                }
                case 0x74455874 -> { // Uncompressed tEXt.
                    if (size > 1024) return null;
                }
                default -> { return null; }
            }
        }
        throw invalid();
    }

    private static WaterStickerRasterInput webp(ByteBuffer data) throws IOException {
        if (data.limit() < 30 || Integer.reverseBytes(data.getInt(4)) != data.limit() - 8
                || data.getInt(12) != 0x56503858 || Integer.reverseBytes(data.getInt(16)) != 10
                || (data.get(20) & 2) == 0) return null;
        int width = le24(data, 24) + 1;
        int height = le24(data, 27) + 1;
        if (!validSize(width, height)) throw invalid();

        Timing timing = new Timing();
        boolean anim = false;
        int offset = 30;
        for (int chunks = 0; offset < data.limit() && chunks < MAX_CHUNKS; chunks++) {
            int end = riffEnd(data, offset, data.limit());
            int start = offset + 8;
            switch (data.getInt(offset)) {
                case 0x414e494d -> { // ANIM
                    if (anim || end - start != 6) throw invalid();
                    anim = true;
                }
                case 0x414e4d46 -> { // ANMF
                    if (!anim || end - start < 16 || (data.get(start + 15) & ~3) != 0) throw invalid();
                    int x = le24(data, start) * 2;
                    int y = le24(data, start + 3) * 2;
                    int w = le24(data, start + 6) + 1;
                    int h = le24(data, start + 9) + 1;
                    if (!fits(width, height, w, h, x, y)) throw invalid();
                    checkWebpPayload(data, start + 16, end, w, h);
                    timing.add(le24(data, start + 12));
                }
                default -> { return null; }
            }
            offset = end + ((end - start) & 1);
        }
        return offset == data.limit() && timing.count >= 2 ? timing.input(width, height) : null;
    }

    private static void checkWebpPayload(ByteBuffer data, int offset, int end, int width, int height)
            throws IOException {
        int payloadEnd = riffEnd(data, offset, end);
        boolean alpha = data.getInt(offset) == 0x414c5048; // ALPH
        if (alpha) {
            if (payloadEnd == offset + 8) throw invalid();
            offset = payloadEnd + ((payloadEnd - offset) & 1);
            payloadEnd = riffEnd(data, offset, end);
        }
        if (payloadEnd + ((payloadEnd - offset) & 1) != end) throw invalid();
        int start = offset + 8;
        switch (data.getInt(offset)) {
            case 0x56503820 -> { // VP8
                if (payloadEnd - start < 10 || (data.get(start) & 1) != 0 || le24(data, start + 3) != 0x2a019d
                        || Short.toUnsignedInt(Short.reverseBytes(data.getShort(start + 6))) != width
                        || Short.toUnsignedInt(Short.reverseBytes(data.getShort(start + 8))) != height) throw invalid();
            }
            case 0x5650384c -> { // VP8L
                if (alpha || payloadEnd - start < 5 || data.get(start) != 0x2f) throw invalid();
                int geometry = Integer.reverseBytes(data.getInt(start + 1));
                if ((geometry & 0x3fff) + 1 != width || ((geometry >>> 14) & 0x3fff) + 1 != height) throw invalid();
            }
            default -> throw invalid();
        }
    }

    private static int riffEnd(ByteBuffer data, int offset, int limit) throws IOException {
        if (offset > limit - 8) throw invalid();
        int size = Integer.reverseBytes(data.getInt(offset + 4));
        if (size < 0 || size + (long) (size & 1) > limit - offset - 8) throw invalid();
        return offset + 8 + size;
    }

    private static int le24(ByteBuffer data, int offset) {
        return Byte.toUnsignedInt(data.get(offset)) | Byte.toUnsignedInt(data.get(offset + 1)) << 8
                | Byte.toUnsignedInt(data.get(offset + 2)) << 16;
    }

    private static boolean fits(int width, int height, int w, int h, int x, int y) {
        return validSize(w, h) && x >= 0 && y >= 0 && x <= width - w && y <= height - h;
    }

    private static IOException invalid() {
        return new IOException("Invalid or unsupported sticker raster layout");
    }

    private static final class Timing {
        private final int[] delays = new int[MAX_FRAMES];
        private double elapsed;
        private int rounded;
        private int count;

        void add(double delay) throws IOException {
            elapsed += Math.max(10, delay);
            long end = Math.round(elapsed);
            if (count == MAX_FRAMES || end > MAX_DURATION_MS) throw invalid();
            delays[count++] = (int) end - rounded;
            rounded = (int) end;
        }

        WaterStickerRasterInput input(int width, int height) {
            return new WaterStickerRasterInput(width, height, Arrays.copyOf(delays, count));
        }
    }
}
