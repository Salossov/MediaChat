package dev.mediachat.client;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

import static dev.mediachat.client.WaterStickerDecoder.MAX_DURATION_MS;
import static dev.mediachat.client.WaterStickerDecoder.MAX_FRAMES;
import static dev.mediachat.client.WaterStickerDecoder.validSize;

/** The supported AVIS subset is one local, unfragmented AV1 track with no auxiliary items. */
record WaterStickerAvifInput(int width, int height, int matrix, int range, int transfer,
                             int[] offsets, int[] sizes, int[] delays, byte[] config) {
    private static final int MAX_BOXES = 64;

    static WaterStickerAvifInput inspect(byte[] bytes) throws IOException {
        return new Parser(ByteBuffer.wrap(bytes)).parse();
    }

    private record Box(int start, int end) {
        int size() { return end - start; }
    }

    private static final class Parser {
        private final ByteBuffer data;

        Parser(ByteBuffer data) {
            this.data = data;
        }

        WaterStickerAvifInput parse() throws IOException {
            var file = boxes(new Box(0, data.limit()), 0, "ftyp meta moov mdat free skip");
            Box ftyp = required(file, "ftyp", 8);
            require(ftyp.size() <= 256 && ftyp.size() % 4 == 0);
            boolean avis = data.getInt(ftyp.start) == 0x61766973;
            for (int p = ftyp.start + 8; p < ftyp.end; p += 4) {
                avis |= data.getInt(p) == 0x61766973;
            }
            if (!avis) return null;
            if (file.containsKey("meta")) checkPrimaryItem(file.get("meta"));

            var movie = boxes(required(file, "moov", 8), 0, "mvhd trak");
            var track = boxes(required(movie, "trak", 8), 0, "tkhd edts mdia");
            if (track.containsKey("edts")) checkEdit(track.get("edts"));
            var media = boxes(required(track, "mdia", 8), 0, "mdhd hdlr minf");
            Box handler = required(media, "hdlr", 12);
            int kind = data.getInt(handler.start + 8);
            require(kind == 0x70696374 || kind == 0x76696465); // pict or vide
            Box time = required(media, "mdhd", 24);
            int timeVersion = data.getInt(time.start);
            require(timeVersion == 0 || (timeVersion == 0x01000000 && time.size() >= 36));
            int timescale = data.getInt(time.start + (timeVersion == 0 ? 12 : 20));
            require(timescale > 0);

            var information = boxes(required(media, "minf", 8), 0, "vmhd dinf stbl");
            var drefBoxes = boxes(required(information, "dinf", 8), 0, "dref");
            Box references = required(drefBoxes, "dref", 20);
            require(data.getInt(references.start) == 0 && data.getInt(references.start + 4) == 1);
            Box url = required(boxes(references, 8, "url "), "url ", 4);
            require(url.size() == 4 && data.getInt(url.start) == 1);

            var samples = boxes(required(information, "stbl", 8), 0, "stsd stts stss stsc stsz stco co64");
            Box descriptions = table(samples, "stsd", 8);
            require(data.getInt(descriptions.start + 4) == 1);
            Box visual = required(boxes(descriptions, 8, "av01"), "av01", 78);
            require(data.getShort(visual.start + 6) == 1 && data.getShort(visual.start + 40) == 1);
            int width = Short.toUnsignedInt(data.getShort(visual.start + 24));
            int height = Short.toUnsignedInt(data.getShort(visual.start + 26));
            require(validSize(width, height));
            checkTransform(required(track, "tkhd", 84), width, height);

            var properties = boxes(visual, 78, "av1C colr pasp ccst fiel btrt");
            Box config = required(properties, "av1C", 4);
            require(config.size() <= 4096 && Byte.toUnsignedInt(data.get(config.start)) == 0x81);
            byte[] av1Config = new byte[config.size()];
            data.get(config.start, av1Config);
            Box aspect = properties.get("pasp");
            if (aspect != null) {
                require(aspect.size() == 8 && data.getInt(aspect.start) > 0
                        && data.getInt(aspect.start) == data.getInt(aspect.start + 4));
            }
            Box fields = properties.get("fiel");
            if (fields != null) require(fields.size() == 2 && data.get(fields.start) == 1);
            Box color = properties.get("colr");
            int matrix = 2;
            int range = 0;
            int transfer = 2;
            if (color != null) {
                require(color.size() >= 10);
                int type = data.getInt(color.start);
                require((type == 0x6e636c78 && color.size() == 11) || (type == 0x6e636c63 && color.size() == 10));
                transfer = Short.toUnsignedInt(data.getShort(color.start + 6));
                matrix = Short.toUnsignedInt(data.getShort(color.start + 8));
                if (color.size() == 11) range = (data.get(color.start + 10) & 0x80) != 0 ? 2 : 1;
            }

            int[] sizes = sampleSizes(samples);
            int[] offsets = sampleOffsets(samples, required(file, "mdat", 1), sizes);
            int[] delays = delays(samples, sizes.length, timescale);
            return new WaterStickerAvifInput(width, height, matrix, range, transfer, offsets, sizes, delays, av1Config);
        }

        private void checkPrimaryItem(Box primary) throws IOException {
            require(primary.size() >= 4 && data.getInt(primary.start) == 0);
            var meta = boxes(primary, 4, "hdlr pitm iloc iinf iprp idat");
            // Refuse item relationships and auxiliary or transformative properties, including item-only alpha.
            var props = boxes(required(meta, "iprp", 8), 0, "ipco ipma");
            boxes(required(props, "ipco", 8), 0, "ispe pixi av1C colr");
        }

        private void checkTransform(Box track, int width, int height) throws IOException {
            int version = Byte.toUnsignedInt(data.get(track.start));
            require(version <= 1 && track.size() == (version == 0 ? 84 : 96));
            int matrix = track.end - 44;
            for (int i = 0; i < 9; i++) {
                int value = switch (i) {
                    case 0, 4 -> 1 << 16;
                    case 8 -> 1 << 30;
                    default -> 0;
                };
                require(data.getInt(matrix + i * 4) == value);
            }
            require(data.getInt(track.end - 8) == width << 16 && data.getInt(track.end - 4) == height << 16);
        }

        private void checkEdit(Box edits) throws IOException {
            Box edit = required(boxes(edits, 0, "elst"), "elst", 20);
            int version = Byte.toUnsignedInt(data.get(edit.start));
            require(version <= 1 && edit.size() == (version == 0 ? 20 : 28)
                    && data.getInt(edit.start + 4) == 1 && data.getInt(edit.end - 4) == 0x10000);
            require((version == 0 ? data.getInt(edit.end - 8) : data.getLong(edit.end - 12)) == 0);
        }

        private int[] sampleSizes(Map<String, Box> samples) throws IOException {
            Box box = table(samples, "stsz", 12);
            int fixed = data.getInt(box.start + 4);
            int count = data.getInt(box.start + 8);
            require(count >= 2 && count <= MAX_FRAMES && fixed >= 0
                    && box.size() == 12 + (fixed == 0 ? count * 4 : 0));
            int[] result = new int[count];
            for (int i = 0; i < count; i++) {
                int size = fixed != 0 ? fixed : data.getInt(box.start + 12 + i * 4);
                require(size > 0 && size <= data.limit());
                result[i] = size;
            }
            return result;
        }

        private int[] sampleOffsets(Map<String, Box> samples, Box media, int[] sizes) throws IOException {
            boolean wide = samples.containsKey("co64");
            require(wide != samples.containsKey("stco"));
            Box chunks = table(samples, wide ? "co64" : "stco", 8);
            int stride = wide ? 8 : 4;
            int count = entries(chunks, stride, sizes.length);
            Box patterns = table(samples, "stsc", 8);
            int patternCount = entries(patterns, 12, count);
            int pattern = patterns.start + 8;
            int[] offsets = new int[sizes.length];
            int index = 0;
            long previousEnd = media.start;
            for (int chunk = 1; chunk <= count; chunk++) {
                require(data.getInt(pattern) <= chunk && data.getInt(pattern + 8) == 1);
                if (chunk == 1) require(data.getInt(pattern) == 1);
                int perChunk = data.getInt(pattern + 4);
                require(perChunk > 0 && perChunk <= sizes.length - index);
                int position = chunks.start + 8 + (chunk - 1) * stride;
                long offset = wide ? data.getLong(position) : data.getInt(position);
                require(offset >= previousEnd && offset <= media.end);
                for (int i = 0; i < perChunk; i++, index++) {
                    require(sizes[index] <= media.end - offset);
                    offsets[index] = (int) offset;
                    offset += sizes[index];
                }
                previousEnd = offset;
                if (patternCount > 1) {
                    int next = data.getInt(pattern + 12);
                    require(next > chunk && next <= count);
                    if (next == chunk + 1) {
                        pattern += 12;
                        patternCount--;
                    }
                }
            }
            require(index == sizes.length && patternCount == 1);
            return offsets;
        }

        private int[] delays(Map<String, Box> samples, int count, int timescale) throws IOException {
            Box timing = table(samples, "stts", 8);
            int entries = entries(timing, 8, count);
            int[] delays = new int[count];
            double elapsed = 0;
            int previous = 0;
            int index = 0;
            for (int i = 0; i < entries; i++) {
                int position = timing.start + 8 + i * 8;
                int run = data.getInt(position);
                int ticks = data.getInt(position + 4);
                require(run > 0 && run <= count - index && ticks > 0);
                double delay = Math.max(10, ticks * 1000.0 / timescale);
                for (int s = 0; s < run; s++) {
                    elapsed += delay;
                    long end = Math.round(elapsed);
                    require(end <= MAX_DURATION_MS);
                    delays[index++] = (int) end - previous;
                    previous = (int) end;
                }
            }
            require(index == count);
            return delays;
        }

        private Box table(Map<String, Box> boxes, String name, int min) throws IOException {
            Box box = required(boxes, name, min);
            require(data.getInt(box.start) == 0);
            return box;
        }

        private int entries(Box box, int size, int max) throws IOException {
            int count = data.getInt(box.start + 4);
            require(count > 0 && count <= max && box.size() == 8 + count * size);
            return count;
        }

        private Map<String, Box> boxes(Box parent, int prefix, String allowed) throws IOException {
            Map<String, Box> result = new HashMap<>();
            require(prefix <= parent.size());
            int offset = parent.start + prefix;
            for (int count = 0; offset < parent.end; count++) {
                require(count < MAX_BOXES && offset <= parent.end - 8);
                int size = data.getInt(offset);
                require(size >= 8 && size <= parent.end - offset);
                String type = new String(data.array(), offset + 4, 4, StandardCharsets.ISO_8859_1);
                // Four-character types appear on five-character boundaries in the allowlist.
                int match = allowed.indexOf(type);
                require(match >= 0 && match % 5 == 0);
                Box previous = result.put(type, new Box(offset + 8, offset + size));
                require(previous == null || type.equals("free") || type.equals("skip"));
                offset += size;
            }
            return result;
        }

        private static Box required(Map<String, Box> boxes, String type, int min) throws IOException {
            Box box = boxes.get(type);
            require(box != null && box.size() >= min);
            return box;
        }
    }

    private static void require(boolean valid) throws IOException {
        if (!valid) throw new IOException("Invalid or unsupported AVIF sticker layout");
    }
}
