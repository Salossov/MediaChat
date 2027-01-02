package dev.mediachat.client;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Objects;
import java.util.zip.CRC32;
import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.stream.MemoryCacheImageOutputStream;

public final class ChatEmojiTest {
    private static void equal(Object expected, Object actual) {
        if (!Objects.equals(expected, actual)) throw new AssertionError(expected + " != " + actual);
    }

    public static void main(String[] args) throws Exception {
        InlineEmoji<String> emoji = new InlineEmoji<>();
        String a = emoji.bind("Лиса", "first", "");
        String b = emoji.bind("Лиса", "other", a);
        equal(false, a.equals(b));
        equal(a, emoji.bind("Лиса", "first", a + b));
        String prefix = "🌊 :улыбка: ";
        var spans = emoji.spans(prefix + a + b + a);
        equal(3, spans.size());
        equal(prefix.length(), spans.getFirst().start());
        equal(spans.get(0).end(), spans.get(1).start());
        equal("other", spans.get(1).item());
        equal("first", spans.getLast().item());
        equal(0, emoji.spans(a.substring(1)).size());
        equal(0, emoji.spans(":unknown:").size());
        emoji.clear();
        equal(0, emoji.spans(a).size());

        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        ByteBuffer header = ByteBuffer.allocate(16);
        header.putInt(0x4d43414e).putShort((short) 1).putShort((short) 1)
                .putShort((short) 2).putShort((short) 2).putShort((short) 60).putShort((short) 140);
        bytes.write(header.array());
        ImageIO.write(new BufferedImage(2, 1, BufferedImage.TYPE_INT_ARGB), "png", bytes);
        byte[] wire = args.length == 0 ? bytes.toByteArray() : Files.readAllBytes(Path.of(args[0]));
        var atlas = Objects.requireNonNull(AnimatedMedia.parse(wire));
        equal(0, AnimatedMedia.frameAt(atlas.durationsMs(), 59_999_999L));
        equal(1, AnimatedMedia.frameAt(atlas.durationsMs(), 60_000_000L));
        equal(1, AnimatedMedia.frameAt(atlas.durationsMs(), 199_999_999L));
        equal(0, AnimatedMedia.frameAt(atlas.durationsMs(), 200_000_000L));
        equal(null, AnimatedMedia.parse(atlas.png()));
        wire[13] = 0;
        equal(null, AnimatedMedia.parse(wire));
        equal(null, AnimatedMedia.parse(new byte[8]));

        ByteBuffer longHeader = ByteBuffer.allocate(12 + 1800 * 2);
        longHeader.putInt(0x4d43414e).putShort((short) 32).putShort((short) 32)
                .putShort((short) 45).putShort((short) 1800);
        for (int i = 0; i < 1800; i++) longHeader.putShort((short) (i % 3 == 1 ? 16 : 17));
        bytes.reset();
        bytes.write(longHeader.array());
        ImageIO.write(new BufferedImage(45 * 32, 40 * 32, BufferedImage.TYPE_INT_ARGB), "png", bytes);
        byte[] longWire = bytes.toByteArray();
        var longAtlas = Objects.requireNonNull(AnimatedMedia.parse(longWire));
        equal(1799, AnimatedMedia.frameAt(longAtlas.durationsMs(), 29_999_999_999L));
        equal(0, AnimatedMedia.frameAt(longAtlas.durationsMs(), 30_000_000_000L));
        ByteBuffer.wrap(longWire).putShort(10, (short) 1801);
        equal(null, AnimatedMedia.parse(longWire));
        ByteBuffer.wrap(longWire).putShort(10, (short) 1800).putShort(4, (short) 40);
        equal(null, AnimatedMedia.parse(longWire));

        testPages();
        System.out.println("Inline emoji, UTF-16 offsets, MCAN and MCP1 bounds and playback timing passed");
    }

    private static void testPages() throws Exception {
        byte[] firstWire = pageWire(2, 3, 2, 0, 5, png(4, 6), 10, 20, 30);
        equal(true, AnimatedMedia.isPage(firstWire));
        equal(false, AnimatedMedia.isMcan(firstWire));
        equal(null, AnimatedMedia.parse(firstWire));
        var first = Objects.requireNonNull(AnimatedMedia.parsePage(firstWire));
        equal(0, first.firstFrame());
        equal(5, first.totalFrames());
        equal(false, first.last());
        equal(60, first.durationMs());
        equal(2, first.atlas().frameWidth());
        equal(3, first.atlas().frameHeight());
        equal(2, first.atlas().columns());
        equal(4, first.atlas().atlasWidth());
        equal(6, first.atlas().atlasHeight());
        equal(true, Arrays.equals(new int[] {10, 20, 30}, first.atlas().durationsMs()));
        equal(true, Arrays.equals(Arrays.copyOfRange(firstWire, 22, firstWire.length), first.atlas().png()));
        equal(0, AnimatedMedia.frameAt(first.atlas().durationsMs(), 9_999_999L));
        equal(1, AnimatedMedia.frameAt(first.atlas().durationsMs(), 10_000_000L));
        equal(2, AnimatedMedia.frameAt(first.atlas().durationsMs(), 30_000_000L));
        equal(0, AnimatedMedia.frameAt(first.atlas().durationsMs(), 60_000_000L));

        var last = Objects.requireNonNull(AnimatedMedia.parsePage(pageWire(1, 1, 1, 1799, 1800, png(1, 1), 10)));
        equal(1799, last.firstFrame());
        equal(1800, last.totalFrames());
        equal(true, last.last());
        equal(10, last.durationMs());

        int[] delays = new int[120];
        Arrays.fill(delays, 250);
        byte[] maxDuration = pageWire(1, 1, 120, 256, 1800, png(120, 1), delays);
        var middle = Objects.requireNonNull(AnimatedMedia.parsePage(maxDuration));
        equal(256, middle.firstFrame());
        equal(false, middle.last());
        equal(30_000, middle.durationMs());
        equal(120, middle.atlas().durationsMs().length);
        equal(2048, Objects.requireNonNull(AnimatedMedia.parsePage(
                pageWire(512, 512, 4, 0, 8, png(2048, 1024), delays(8)))).atlas().atlasWidth());

        equal(false, AnimatedMedia.isPage(null));
        equal(false, AnimatedMedia.isPage(Arrays.copyOf(firstWire, 15)));
        rejectPage("null", null);
        byte[] wrongMagic = firstWire.clone();
        wrongMagic[3] = '2';
        rejectPage("wrong marker", wrongMagic);
        for (int length = 0; length < firstWire.length; length++) {
            rejectPage("truncated page at byte " + length, Arrays.copyOf(firstWire, length));
        }
        rejectPage("zero frame width", pageShort(firstWire, 4, 0));
        rejectPage("zero frame height", pageShort(firstWire, 6, 0));
        rejectPage("frame width above 512", pageWire(513, 1, 1, 0, 2, png(513, 2), 10, 10));
        rejectPage("frame height above 512", pageWire(1, 513, 2, 0, 2, png(2, 513), 10, 10));
        rejectPage("zero columns", pageShort(firstWire, 8, 0));
        rejectPage("columns exceed frames", pageWire(1, 1, 3, 0, 2, png(3, 1), 10, 10));
        rejectPage("zero frames", pageShort(firstWire, 10, 0));
        rejectPage("more than 120 frames", pageWire(1, 1, 121, 0, 121, png(121, 1), delays(121)));
        rejectPage("range exceeds total", pageShort(firstWire, 12, 3));
        rejectPage("unsigned frame index", pageShort(firstWire, 12, 0xffff));
        rejectPage("total below two", pageWire(1, 1, 1, 0, 1, png(1, 1), 10));
        rejectPage("total above 1800", pageShort(firstWire, 14, 1801));
        rejectPage("nonfinal single frame", pageWire(1, 1, 1, 0, 2, png(1, 1), 10));
        rejectPage("page width above 2048", pageWire(512, 1, 5, 0, 5, png(2560, 1), delays(5)));
        rejectPage("page height above 2048", pageWire(1, 512, 1, 0, 5, png(1, 2560), delays(5)));
        rejectPage("padding exceeds pixel cap", pageWire(512, 512, 3, 0, 7, png(1536, 1536), delays(7)));
        rejectPage("delay below ten milliseconds", pageShort(firstWire, 16, 9));
        rejectPage("duration above 30 seconds", pageShort(maxDuration, 16, 251));
        rejectPage("PNG width mismatch", pageWire(2, 3, 2, 0, 5, png(5, 6), 10, 20, 30));
        rejectPage("PNG height mismatch", pageWire(2, 3, 2, 0, 5, png(4, 5), 10, 20, 30));

        byte[] image = png(2, 1);
        byte[] maxBytes = pageWire(1, 1, 2, 0, 2,
                withPngChunk(image, 0x76704167, new byte[AnimatedMedia.MAX_BYTES - image.length - 32]), 10, 10);
        equal(AnimatedMedia.MAX_BYTES, maxBytes.length);
        Objects.requireNonNull(AnimatedMedia.parsePage(maxBytes));
        byte[] oversized = pageWire(1, 1, 2, 0, 2,
                withPngChunk(image, 0x76704167, new byte[AnimatedMedia.MAX_BYTES - image.length - 31]), 10, 10);
        rejectPage("page byte cap", oversized);
        rejectPage("trailing bytes", Arrays.copyOf(firstWire, firstWire.length + 1));
        byte[] badCrc = firstWire.clone();
        badCrc[badCrc.length - 1] ^= 1;
        rejectPage("PNG chunk CRC", badCrc);
        byte[] missingIdat = ByteBuffer.allocate(45).put(image, 0, 33).put(image, image.length - 12, 12).array();
        rejectPage("missing image data", pageWire(1, 1, 2, 0, 2, missingIdat, 10, 10));
        byte[] badIdat = withPngChunk(missingIdat, 0x49444154, new byte[] {0, 1});
        rejectPage("invalid compressed image data with valid CRC", pageWire(1, 1, 2, 0, 2, badIdat, 10, 10));
        int idatLength = ByteBuffer.wrap(image).getInt(33);
        int idatEnd = 41 + idatLength;
        byte[] truncatedIdat = withPngChunk(missingIdat, 0x49444154, Arrays.copyOfRange(image, 41, idatEnd - 1));
        rejectPage("truncated zlib stream with valid CRC", pageWire(1, 1, 2, 0, 2, truncatedIdat, 10, 10));
        byte[] streamTail = Arrays.copyOfRange(image, idatEnd - 1, idatEnd);
        byte[] splitIdat = withPngChunk(truncatedIdat, 0x49444154, streamTail);
        Objects.requireNonNull(AnimatedMedia.parsePage(pageWire(1, 1, 2, 0, 2, splitIdat, 10, 10)));
        byte[] separatedIdat = withPngChunk(withPngChunk(truncatedIdat, 0x76704167, new byte[0]), 0x49444154, streamTail);
        rejectPage("nonconsecutive image chunks", pageWire(1, 1, 2, 0, 2, separatedIdat, 10, 10));

        byte[] interlaced = interlacedPng();
        equal(1, interlaced[28] & 255);
        Objects.requireNonNull(AnimatedMedia.parsePage(pageWire(7, 5, 1, 1, 2, interlaced, 10)));
    }

    private static byte[] pageWire(int width, int height, int columns, int first, int total, byte[] png, int... delays) {
        ByteBuffer wire = ByteBuffer.allocate(16 + delays.length * Short.BYTES + png.length);
        wire.putInt(0x4d435031).putShort((short) width).putShort((short) height).putShort((short) columns)
                .putShort((short) delays.length).putShort((short) first).putShort((short) total);
        for (int delay : delays) wire.putShort((short) delay);
        return wire.put(png).array();
    }

    private static byte[] pageShort(byte[] wire, int offset, int value) {
        return ByteBuffer.wrap(wire.clone()).putShort(offset, (short) value).array();
    }

    private static int[] delays(int count) {
        int[] delays = new int[count];
        Arrays.fill(delays, 10);
        return delays;
    }

    private static byte[] png(int width, int height) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB), "png", bytes);
        return bytes.toByteArray();
    }

    private static byte[] interlacedPng() throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        var writer = ImageIO.getImageWritersByFormatName("PNG").next();
        try (var output = new MemoryCacheImageOutputStream(bytes)) {
            writer.setOutput(output);
            var params = writer.getDefaultWriteParam();
            params.setProgressiveMode(ImageWriteParam.MODE_DEFAULT);
            var image = new BufferedImage(7, 5, BufferedImage.TYPE_BYTE_BINARY);
            writer.write(null, new IIOImage(image, null, null), params);
        } finally {
            writer.dispose();
        }
        return bytes.toByteArray();
    }

    private static byte[] withPngChunk(byte[] png, int type, byte[] data) {
        int iend = png.length - 12;
        ByteBuffer output = ByteBuffer.allocate(png.length + 12 + data.length);
        output.put(png, 0, iend).putInt(data.length).putInt(type).put(data);
        CRC32 crc = new CRC32();
        crc.update(output.array(), iend + 4, 4 + data.length);
        return output.putInt((int) crc.getValue()).put(png, iend, 12).array();
    }

    private static void rejectPage(String reason, byte[] wire) {
        if (AnimatedMedia.parsePage(wire) != null) throw new AssertionError("Accepted page with " + reason);
    }
}
