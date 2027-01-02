package dev.mediachat.client;

import java.io.IOException;

/** Checks AV1 sequence dimensions before handing a packet to a software decoder. */
final class WaterStickerAv1Headers {
    private WaterStickerAv1Headers() {}

    static boolean check(byte[] bytes, int offset, int size, boolean hasSequence) throws IOException {
        int end = offset + size;
        int frames = 0;
        for (int units = 0; offset < end; units++) {
            int header = Byte.toUnsignedInt(bytes[offset++]);
            require(units < 128 && (header & 0x87) == 2); // Sized OBUs with no extension or reserved bits.
            int type = header >>> 3;
            int length = 0;
            int shift = 0;
            int part;
            do {
                require(offset < end && shift < 28);
                part = Byte.toUnsignedInt(bytes[offset++]);
                length |= (part & 0x7f) << shift;
                shift += 7;
            } while ((part & 0x80) != 0);
            require(length <= end - offset);
            switch (type) {
                case 1 -> {
                    checkSequence(new Bits(bytes, offset, offset + length));
                    hasSequence = true;
                }
                case 3, 6 -> require(hasSequence && ++frames <= 8);
                case 4, 7 -> require(hasSequence);
                case 2, 5, 15 -> { } // Temporal delimiter, metadata and padding.
                default -> throw invalid();
            }
            offset += length;
        }
        return hasSequence;
    }

    private static void checkSequence(Bits bits) throws IOException {
        bits.skip(4); // Profile and still_picture.
        if (bits.flag()) {
            bits.skip(5);
        } else {
            int bufferDelayBits = 0;
            if (bits.flag()) {
                bits.skip(64);
                if (bits.flag()) {
                    int zeros = 0;
                    while (!bits.flag()) require(++zeros < 32);
                    bits.skip(zeros);
                }
                if (bits.flag()) {
                    bufferDelayBits = bits.read(5) + 1;
                    bits.skip(42);
                }
            }
            boolean initialDelay = bits.flag();
            require(bits.read(5) == 0 && bits.read(12) == 0); // One operating point with no layer selection.
            if (bits.read(5) > 7) bits.skip(1);
            if (bufferDelayBits != 0 && bits.flag()) bits.skip(2 * bufferDelayBits + 1);
            if (initialDelay && bits.flag()) bits.skip(4);
        }
        int widthBits = bits.read(4) + 1;
        int heightBits = bits.read(4) + 1;
        int width = bits.read(widthBits) + 1;
        int height = bits.read(heightBits) + 1;
        require(WaterStickerDecoder.validSize(width, height));
    }

    private static final class Bits {
        private final byte[] bytes;
        private final int end;
        private int bit;

        Bits(byte[] bytes, int start, int end) {
            this.bytes = bytes;
            this.bit = start * 8;
            this.end = end * 8;
        }

        boolean flag() throws IOException {
            return read(1) != 0;
        }

        int read(int count) throws IOException {
            require(count <= end - bit);
            int value = 0;
            for (int i = 0; i < count; i++, bit++) value = (value << 1) | ((bytes[bit >>> 3] >>> (7 - (bit & 7))) & 1);
            return value;
        }

        void skip(int count) throws IOException {
            require(count <= end - bit);
            bit += count;
        }
    }

    private static void require(boolean valid) throws IOException {
        if (!valid) throw invalid();
    }

    private static IOException invalid() {
        return new IOException("Invalid or oversized AV1 sticker bitstream");
    }
}
