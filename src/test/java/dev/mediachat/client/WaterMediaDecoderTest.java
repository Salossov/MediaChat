package dev.mediachat.client;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.zip.CRC32;
import java.util.zip.Deflater;
import javax.imageio.ImageIO;

/**
 * Standalone verification test for WaterMedia 3.0.3 local byte image decoding.
 * Run with watermedia-3.0.3.jar (+ waterconfig) and log4j on the classpath.
 */
public final class WaterMediaDecoderTest {
    public static void main(String[] args) throws Exception {
        // 1. Classloader isolation: absent / WaterFrames-only classloader must NOT count as decoder.
        ClassLoader emptyCl = new ClassLoader(null) {};
        assertFalse(WaterMediaBridge.isImageDecoderAvailable(emptyCl), "empty classloader must not report decoder");
        assertTrue(WaterMediaBridge.isImageDecoderAvailable(), "WaterMedia 3.0.3 CodecsAPI.reader must be available");

        // 2. Static PNG decode (128x128 RGBA)
        byte[] staticPng = makeStaticPng(128, 128, 0xFF112233);
        assertEquals("PNG", WaterMediaBridge.sniffRasterFormat(staticPng), "sniff static PNG");
        WaterMediaBridge.DecodedImage decodedPng = WaterMediaBridge.decodeImageBytes(staticPng);
        assertTrue(decodedPng != null, "static PNG must decode via WaterMedia");
        assertEquals(128, decodedPng.width(), "PNG width");
        assertEquals(128, decodedPng.height(), "PNG height");
        assertEquals(128, decodedPng.frameWidth(), "PNG frameWidth");
        assertEquals(128, decodedPng.frameHeight(), "PNG frameHeight");
        assertEquals(1, decodedPng.columns(), "PNG columns");
        assertFalse(decodedPng.animated(), "static PNG must not be animated");
        assertEquals(128 * 128 * 4, decodedPng.rgbaPixels().length, "PNG pixel buffer length");
        assertPixelRgba(decodedPng.rgbaPixels(), 0, 0x11, 0x22, 0x33, 0xFF, "PNG pixel[0]");

        // 3. Static JPEG decode (64x48)
        byte[] jpeg = makeJpeg(64, 48, 0xFFE04020);
        assertEquals("JPEG", WaterMediaBridge.sniffRasterFormat(jpeg), "sniff JPEG");
        WaterMediaBridge.DecodedImage decodedJpeg = WaterMediaBridge.decodeImageBytes(jpeg);
        assertTrue(decodedJpeg != null, "JPEG must decode via WaterMedia");
        assertEquals(64, decodedJpeg.width(), "JPEG width");
        assertEquals(48, decodedJpeg.height(), "JPEG height");
        assertFalse(decodedJpeg.animated(), "JPEG must not be animated");

        // 4. Animated APNG (24 frames, 128x128) with varying delays
        int[] apngDelays = new int[24];
        for (int i = 0; i < 24; i++) apngDelays[i] = 40 + (i % 3) * 20;
        byte[] apng = makeSolidApng(128, 128, apngDelays);
        WaterMediaBridge.DecodedImage decodedApng = WaterMediaBridge.decodeImageBytes(apng);
        assertTrue(decodedApng != null, "24-frame 128x128 APNG must decode via WaterMedia");
        assertTrue(decodedApng.animated(), "APNG must be animated");
        assertEquals(128, decodedApng.frameWidth(), "APNG frameWidth");
        assertEquals(128, decodedApng.frameHeight(), "APNG frameHeight");
        assertEquals(24, decodedApng.durationsMs().length, "APNG frame count");
        assertTrue(Arrays.equals(apngDelays, decodedApng.durationsMs()),
                "APNG durations mismatch: " + Arrays.toString(decodedApng.durationsMs()));
        assertTrue(decodedApng.width() <= AnimatedMedia.MAX_ATLAS_SIDE
                && decodedApng.height() <= AnimatedMedia.MAX_ATLAS_SIDE, "APNG atlas bounds");
        assertEquals(decodedApng.width() * decodedApng.height() * 4, decodedApng.rgbaPixels().length, "APNG atlas bytes");
        // Check frame 0 (red-ish), frame 1 (green-ish), frame 2 (blue-ish)
        assertPixelRgba(frameOriginRgba(decodedApng, 0), 0, 220, 40, 40, 255, "APNG frame 0");
        assertPixelRgba(frameOriginRgba(decodedApng, 1), 0, 40, 220, 40, 255, "APNG frame 1");
        assertPixelRgba(frameOriginRgba(decodedApng, 2), 0, 40, 40, 220, 255, "APNG frame 2");

        // 5. Optional fixture files passed as args (webp / gif / avif)
        for (String arg : args) {
            int sep = arg.indexOf('=');
            if (sep <= 0) continue;
            String kind = arg.substring(0, sep);
            byte[] data = Files.readAllBytes(Path.of(arg.substring(sep + 1)));
            switch (kind) {
                case "webp" -> {
                    WaterMediaBridge.DecodedImage img = WaterMediaBridge.decodeImageBytes(data);
                    assertTrue(img != null, "animated WebP fixture must decode via WaterMedia");
                    assertTrue(img.animated(), "animated WebP fixture must be animated");
                    assertEquals(2, img.durationsMs().length, "WebP frame count");
                    assertPixelRgba(frameOriginRgba(img, 0), 0, 255, 0, 0, 255, "WebP frame 0");
                    assertPixelRgba(frameOriginRgba(img, 1), 0, 0, 0, 255, 255, "WebP frame 1");
                    System.out.println("PASS fixture webp: " + img.format() + " " + img.frameWidth() + "x"
                            + img.frameHeight() + " frames=" + img.durationsMs().length
                            + " delays=" + Arrays.toString(img.durationsMs()));
                }
                case "avif" -> {
                    assertTrue(WaterMediaBridge.isAvif(data), "AVIF fixture must be sniffed as AVIF");
                    assertTrue(WaterMediaBridge.decodeImageBytes(data) == null,
                            "AVIF fixture must return null on WaterMedia 3.0.3 CodecsAPI.reader");
                    System.out.println("PASS fixture avif: detected=AVIF, CodecsAPI.reader=unsupported (null)");
                }
                default -> throw new IllegalArgumentException("Unknown fixture kind: " + kind);
            }
        }

        // 6. Synthetic AVIF header rejection
        byte[] fakeAvif = new byte[] {
                0, 0, 0, 24, 'f', 't', 'y', 'p', 'a', 'v', 'i', 'f',
                0, 0, 0, 0, 'm', 'i', 'f', '1', 'a', 'v', 'i', 'f'
        };
        assertTrue(WaterMediaBridge.isAvif(fakeAvif), "synthetic AVIF magic must be detected");
        assertTrue(WaterMediaBridge.decodeImageBytes(fakeAvif) == null, "AVIF must return null");

        // 7. SVG and corrupt/empty/null rejection
        byte[] svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"
                .getBytes(StandardCharsets.UTF_8);
        assertTrue(WaterMediaBridge.sniffRasterFormat(svg) == null, "SVG must not sniff as allowed raster");
        assertTrue(WaterMediaBridge.decodeImageBytes(svg) == null, "SVG must be rejected");
        assertTrue(WaterMediaBridge.decodeImageBytes(null) == null, "null rejected");
        assertTrue(WaterMediaBridge.decodeImageBytes(new byte[0]) == null, "empty rejected");
        byte[] truncatedPng = Arrays.copyOf(staticPng, 20);
        assertTrue(WaterMediaBridge.decodeImageBytes(truncatedPng) == null, "truncated PNG rejected");

        // 8. Limits enforcement
        assertTrue(WaterMediaBridge.decodeImageBytes(apng, 128, 12, AnimatedMedia.MAX_ATLAS_PIXELS, 16_000_000) == null,
                "maxFrames limit must reject 24-frame APNG when maxFrames=12");
        assertTrue(WaterMediaBridge.decodeImageBytes(apng, 128, 120, 128L * 128L * 2, 16_000_000) == null,
                "maxAtlasPixels limit must reject 24-frame APNG");
        assertTrue(WaterMediaBridge.decodeImageBytes(staticPng, 64, 120, AnimatedMedia.MAX_ATLAS_PIXELS, 16_000_000) == null,
                "maxSide limit must reject 128x128 PNG when maxSide=64");
        assertTrue(WaterMediaBridge.decodeImageBytes(staticPng, 2048, 120, AnimatedMedia.MAX_ATLAS_PIXELS, 10) == null,
                "maxSourceBytes limit must reject PNG");

        // 9. AnimatedMedia helpers
        assertFalse(AnimatedMedia.isMcan(staticPng), "PNG is not MCAN");
        assertEquals(12, AnimatedMedia.chooseColumns(128, 128, 24, 2048, 2_097_152), "24x128x128 atlas columns");

        // 10. Repeated decode stress (reader close & no retained buffers)
        for (int i = 0; i < 10; i++) {
            WaterMediaBridge.DecodedImage repeat = WaterMediaBridge.decodeImageBytes(apng);
            if (repeat == null || repeat.durationsMs().length != 24) {
                throw new AssertionError("repeated APNG decode failed at iteration " + i);
            }
        }

        System.out.println("PASS WaterMediaDecoderTest: static PNG, JPEG, 24-frame 128x128 APNG, AVIF/SVG/limits/classloader checks");
    }

    private static byte[] frameOriginRgba(WaterMediaBridge.DecodedImage img, int index) {
        int fx = (index % img.columns()) * img.frameWidth();
        int fy = (index / img.columns()) * img.frameHeight();
        int offset = (fy * img.width() + fx) * 4;
        return Arrays.copyOfRange(img.rgbaPixels(), offset, offset + 4);
    }

    private static byte[] makeStaticPng(int width, int height, int argb) throws Exception {
        BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) img.setRGB(x, y, argb);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(img, "png", out);
        return out.toByteArray();
    }

    private static byte[] makeJpeg(int width, int height, int rgb) throws Exception {
        BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) img.setRGB(x, y, rgb);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(img, "jpg", out);
        return out.toByteArray();
    }

    private static byte[] makeSolidApng(int width, int height, int[] delaysMs) throws Exception {
        int[][] colors = { { 220, 40, 40, 255 }, { 40, 220, 40, 255 }, { 40, 40, 220, 255 } };
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(new byte[] { (byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A });

        byte[] ihdr = new byte[13];
        putInt(ihdr, 0, width);
        putInt(ihdr, 4, height);
        ihdr[8] = 8; // bit depth
        ihdr[9] = 6; // RGBA
        writeChunk(out, "IHDR", ihdr);

        byte[] actl = new byte[8];
        putInt(actl, 0, delaysMs.length);
        putInt(actl, 4, 0);
        writeChunk(out, "acTL", actl);

        int seq = 0;
        for (int i = 0; i < delaysMs.length; i++) {
            byte[] fctl = new byte[26];
            putInt(fctl, 0, seq++);
            putInt(fctl, 4, width);
            putInt(fctl, 8, height);
            putInt(fctl, 12, 0);
            putInt(fctl, 16, 0);
            putShort(fctl, 20, delaysMs[i]);
            putShort(fctl, 22, 1000);
            fctl[24] = 0; // dispose none
            fctl[25] = 0; // blend source
            writeChunk(out, "fcTL", fctl);

            byte[] zdata = zlibSolidRgba(width, height, colors[i % colors.length]);
            if (i == 0) {
                writeChunk(out, "IDAT", zdata);
            } else {
                byte[] fdat = new byte[4 + zdata.length];
                putInt(fdat, 0, seq++);
                System.arraycopy(zdata, 0, fdat, 4, zdata.length);
                writeChunk(out, "fdAT", fdat);
            }
        }
        writeChunk(out, "IEND", new byte[0]);
        return out.toByteArray();
    }

    private static byte[] zlibSolidRgba(int width, int height, int[] rgba) {
        int stride = 1 + width * 4;
        byte[] raw = new byte[stride * height];
        for (int y = 0; y < height; y++) {
            int rowStart = y * stride;
            raw[rowStart] = 0; // filter none
            for (int x = 0; x < width; x++) {
                int p = rowStart + 1 + x * 4;
                raw[p] = (byte) rgba[0];
                raw[p + 1] = (byte) rgba[1];
                raw[p + 2] = (byte) rgba[2];
                raw[p + 3] = (byte) rgba[3];
            }
        }
        Deflater deflater = new Deflater(Deflater.BEST_SPEED);
        deflater.setInput(raw);
        deflater.finish();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        while (!deflater.finished()) {
            int n = deflater.deflate(buf);
            out.write(buf, 0, n);
        }
        deflater.end();
        return out.toByteArray();
    }

    private static void writeChunk(ByteArrayOutputStream out, String type, byte[] data) {
        byte[] tag = type.getBytes(StandardCharsets.US_ASCII);
        byte[] len = new byte[4];
        putInt(len, 0, data.length);
        out.write(len, 0, 4);
        out.write(tag, 0, 4);
        out.write(data, 0, data.length);
        CRC32 crc = new CRC32();
        crc.update(tag);
        crc.update(data);
        byte[] crcBytes = new byte[4];
        putInt(crcBytes, 0, (int) crc.getValue());
        out.write(crcBytes, 0, 4);
    }

    private static void putInt(byte[] buf, int offset, int value) {
        buf[offset] = (byte) (value >>> 24);
        buf[offset + 1] = (byte) (value >>> 16);
        buf[offset + 2] = (byte) (value >>> 8);
        buf[offset + 3] = (byte) value;
    }

    private static void putShort(byte[] buf, int offset, int value) {
        buf[offset] = (byte) (value >>> 8);
        buf[offset + 1] = (byte) value;
    }

    private static void assertPixelRgba(byte[] buf, int offset, int r, int g, int b, int a, String label) {
        assertEquals(r, buf[offset] & 0xFF, label + " R");
        assertEquals(g, buf[offset + 1] & 0xFF, label + " G");
        assertEquals(b, buf[offset + 2] & 0xFF, label + " B");
        assertEquals(a, buf[offset + 3] & 0xFF, label + " A");
    }

    private static void assertEquals(int expected, int actual, String label) {
        if (expected != actual) throw new AssertionError(label + ": expected " + expected + ", got " + actual);
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError(label + ": expected " + expected + ", got " + actual);
        }
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) throw new AssertionError(label);
    }

    private static void assertFalse(boolean condition, String label) {
        if (condition) throw new AssertionError(label);
    }
}
