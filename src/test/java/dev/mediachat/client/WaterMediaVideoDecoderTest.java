package dev.mediachat.client;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Objects;

/**
 * Standalone verification test for WaterMedia 3.0.3 bundled FFmpeg VP9 WebM decoding.
 * Run with watermedia-3.0.3.jar (+ extracted natives dir) on the classpath.
 */
public final class WaterMediaVideoDecoderTest {
    private static int passed;

    private WaterMediaVideoDecoderTest() {
    }

    public static void main(String[] args) throws Exception {
        String nativesDir = null;
        byte[] opaqueWebm = null;
        byte[] alphaWebm = null;
        byte[] audioWebm = null;
        byte[] vp8Webm = null;
        byte[] singleFrameWebm = null;
        byte[] mkvBytes = null;

        for (String arg : args) {
            int sep = arg.indexOf('=');
            if (sep <= 0) continue;
            String key = arg.substring(0, sep);
            String value = arg.substring(sep + 1);
            switch (key) {
                case "natives" -> nativesDir = value;
                case "opaque" -> opaqueWebm = Files.readAllBytes(Path.of(value));
                case "alpha" -> alphaWebm = Files.readAllBytes(Path.of(value));
                case "audio" -> audioWebm = Files.readAllBytes(Path.of(value));
                case "vp8" -> vp8Webm = Files.readAllBytes(Path.of(value));
                case "single" -> singleFrameWebm = Files.readAllBytes(Path.of(value));
                case "mkv" -> mkvBytes = Files.readAllBytes(Path.of(value));
                default -> throw new IllegalArgumentException("Unknown argument: " + key);
            }
        }

        // 1. Classloader isolation & unloaded FFmpeg safety
        ClassLoader emptyCl = new ClassLoader(null) {};
        assertFalse(WaterMediaBridge.isVideoDecoderAvailable(emptyCl), "empty classloader must not report video decoder");
        assertFalse(WaterMediaBridge.isVideoDecoderAvailable(), "unbootstrapped CodecsAPI.ffmpegLoaded() must be false");

        // 2. ChatNetwork header/route guards
        assertTrue(ChatNetwork.isAllowedFramesMode(ChatNetwork.FRAMES_MODE_MCAN), "frames=1 allowed");
        assertTrue(ChatNetwork.isAllowedFramesMode(ChatNetwork.FRAMES_MODE_ORIGINAL), "frames=original allowed");
        assertTrue(ChatNetwork.isAllowedFramesMode(ChatNetwork.FRAMES_MODE_VIDEO), "frames=video allowed");
        assertFalse(ChatNetwork.isAllowedFramesMode("video\r\nX-Evil: 1"), "CRLF frames mode rejected");
        assertFalse(ChatNetwork.isAllowedFramesMode("raw"), "unknown frames mode rejected");
        assertTrue(ChatNetwork.requestsAnimatedFrames("/api/chat/pack-items/abc"), "pack-items route eligible");
        assertFalse(ChatNetwork.requestsAnimatedFrames("/api/chat/media/abc"), "media upload route not eligible");
        assertFalse(ChatNetwork.requestsAnimatedFrames("/watermedia/upload"), "watermedia upload route not eligible");

        // 3. WebM sniffing & rejection without natives
        assertFalse(WaterMediaBridge.isWebm(null), "null is not WebM");
        assertFalse(WaterMediaBridge.isWebm(new byte[0]), "empty is not WebM");
        assertFalse(WaterMediaBridge.isWebm("<svg/>".getBytes(StandardCharsets.UTF_8)), "SVG is not WebM");
        assertFalse(WaterMediaBridge.isWebm(new byte[] { (byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0 }),
                "PNG is not WebM");
        assertFalse(WaterMediaBridge.isWebm(new byte[] { 0, 0, 0, 24, 'f', 't', 'y', 'p', 'a', 'v', 'i', 's', 0, 0, 0, 0 }),
                "AVIF is not WebM");
        if (mkvBytes != null) {
            assertFalse(WaterMediaBridge.isWebm(mkvBytes), "MKV must not sniff as WebM");
        }

        if (nativesDir == null) {
            System.out.println("PASS WaterMediaVideoDecoderTest (no-natives mode): " + passed + " checks");
            return;
        }

        loadWaterMediaFfmpegNatives(nativesDir);

        // 4. Opaque VP9 WebM decode (3 solid frames: red, green, blue, 64x64)
        if (opaqueWebm != null) {
            assertTrue(WaterMediaBridge.isWebm(opaqueWebm), "opaque fixture sniffs as WebM");
            assertTrue(WaterMediaBridge.decodeVideoBytes(opaqueWebm) == null,
                    "bridge must stay closed while CodecsAPI.ffmpegLoaded() is false");

            WaterMediaBridge.DecodedImage img = WaterMediaVideoDecoder.decodeInternal(
                    opaqueWebm,
                    AnimatedMedia.MAX_ATLAS_SIDE,
                    WaterMediaBridge.MAX_VIDEO_FRAME_SIDE,
                    AnimatedMedia.MAX_FRAMES,
                    AnimatedMedia.MAX_ATLAS_PIXELS,
                    WaterMediaBridge.MAX_VIDEO_SOURCE_BYTES,
                    WaterMediaBridge.MAX_VIDEO_DURATION_MS,
                    WaterMediaBridge.MAX_VIDEO_DECODE_TIME_MS);
            assertTrue(img != null, "opaque VP9 WebM must decode");
            assertTrue(img.animated(), "opaque VP9 WebM must be animated");
            assertEquals("WEBM/VP9", img.format(), "opaque format label");
            assertEquals(64, img.frameWidth(), "opaque frameWidth");
            assertEquals(64, img.frameHeight(), "opaque frameHeight");
            assertEquals(3, img.durationsMs().length, "opaque frame count");
            assertEquals(img.width() * img.height() * 4, img.rgbaPixels().length, "opaque atlas byte size");
            assertTrue(img.width() <= AnimatedMedia.MAX_ATLAS_SIDE && img.height() <= AnimatedMedia.MAX_ATLAS_SIDE,
                    "opaque atlas side bounds");

            byte[] f0 = frameCenterRgba(img, 0);
            byte[] f1 = frameCenterRgba(img, 1);
            byte[] f2 = frameCenterRgba(img, 2);
            assertTrue((f0[0] & 0xFF) > 180 && (f0[1] & 0xFF) < 60 && (f0[2] & 0xFF) < 60 && (f0[3] & 0xFF) == 255,
                    "opaque frame 0 must be red RGBA, got " + rgbaString(f0));
            assertTrue((f1[1] & 0xFF) > 100 && (f1[0] & 0xFF) < 60 && (f1[2] & 0xFF) < 60 && (f1[3] & 0xFF) == 255,
                    "opaque frame 1 must be green RGBA, got " + rgbaString(f1));
            assertTrue((f2[2] & 0xFF) > 180 && (f2[0] & 0xFF) < 60 && (f2[1] & 0xFF) < 60 && (f2[3] & 0xFF) == 255,
                    "opaque frame 2 must be blue RGBA, got " + rgbaString(f2));

            // Strict limit checks
            assertTrue(WaterMediaVideoDecoder.decodeInternal(opaqueWebm, 2048, 32, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "maxFrameSide limit must reject 64x64 when max=32");
            assertTrue(WaterMediaVideoDecoder.decodeInternal(opaqueWebm, 2048, 512, 2, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "maxFrames limit must reject 3-frame WebM when max=2");
            assertTrue(WaterMediaVideoDecoder.decodeInternal(opaqueWebm, 2048, 512, 120, 64L * 64L * 2, 4_194_304, 30_000, 3_000) == null,
                    "maxAtlasPixels limit must reject 3-frame 64x64 WebM");
            assertTrue(WaterMediaVideoDecoder.decodeInternal(opaqueWebm, 2048, 512, 120, 2_097_152, 100, 30_000, 3_000) == null,
                    "maxSourceBytes limit must reject WebM");
            assertTrue(WaterMediaVideoDecoder.decodeInternal(opaqueWebm, 2048, 512, 120, 2_097_152, 4_194_304, 150, 3_000) == null,
                    "maxDurationMs limit must reject ~300ms WebM when max=150ms");

            // Corrupt truncated WebM rejection
            byte[] truncated = Arrays.copyOf(opaqueWebm, opaqueWebm.length / 2);
            assertTrue(WaterMediaVideoDecoder.decodeInternal(truncated, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "truncated WebM must be rejected");

            System.out.println("PASS fixture opaque: " + img.format() + " " + img.frameWidth() + "x"
                    + img.frameHeight() + " frames=" + img.durationsMs().length
                    + " delays=" + Arrays.toString(img.durationsMs())
                    + " f0=" + rgbaString(f0) + " f1=" + rgbaString(f1) + " f2=" + rgbaString(f2));
        }

        // 5. Alpha VP9 WebM decode (yuva420p: frame 0 red@0.5, frame 1 blue@0.0)
        if (alphaWebm != null) {
            WaterMediaBridge.DecodedImage img = WaterMediaVideoDecoder.decodeInternal(
                    alphaWebm,
                    AnimatedMedia.MAX_ATLAS_SIDE,
                    WaterMediaBridge.MAX_VIDEO_FRAME_SIDE,
                    AnimatedMedia.MAX_FRAMES,
                    AnimatedMedia.MAX_ATLAS_PIXELS,
                    WaterMediaBridge.MAX_VIDEO_SOURCE_BYTES,
                    WaterMediaBridge.MAX_VIDEO_DURATION_MS,
                    WaterMediaBridge.MAX_VIDEO_DECODE_TIME_MS);
            assertTrue(img != null, "alpha VP9 WebM must decode with libvpx-vp9");
            assertEquals("WEBM/VP9+alpha", img.format(), "alpha format label must report +alpha");
            assertEquals(2, img.durationsMs().length, "alpha frame count");
            byte[] f0 = frameCenterRgba(img, 0);
            byte[] f1 = frameCenterRgba(img, 1);
            int a0 = f0[3] & 0xFF;
            int a1 = f1[3] & 0xFF;
            assertTrue(a0 >= 90 && a0 <= 165, "alpha frame 0 must preserve semi-transparency (~128), got " + rgbaString(f0));
            assertTrue(a1 <= 20, "alpha frame 1 must preserve full transparency (~0), got " + rgbaString(f1));
            System.out.println("PASS fixture alpha: " + img.format() + " " + img.frameWidth() + "x"
                    + img.frameHeight() + " frames=" + img.durationsMs().length
                    + " delays=" + Arrays.toString(img.durationsMs())
                    + " f0=" + rgbaString(f0) + " f1=" + rgbaString(f1));
        }

        // 6. Reject audio-bearing, VP8, single-frame, and MKV inputs
        if (audioWebm != null) {
            assertTrue(WaterMediaVideoDecoder.decodeInternal(audioWebm, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "audio-bearing WebM must be rejected (silent only)");
        }
        if (vp8Webm != null) {
            assertTrue(WaterMediaVideoDecoder.decodeInternal(vp8Webm, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "VP8 WebM must be rejected (VP9 only)");
        }
        if (singleFrameWebm != null) {
            assertTrue(WaterMediaVideoDecoder.decodeInternal(singleFrameWebm, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "single-frame WebM must be rejected (< 2 frames)");
        }
        if (mkvBytes != null) {
            assertTrue(WaterMediaVideoDecoder.decodeInternal(mkvBytes, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000) == null,
                    "MKV must be rejected");
        }

        // 7. Repeated decode stress (verifies clean native teardown and semaphore release)
        if (opaqueWebm != null && alphaWebm != null) {
            byte[] bad = Arrays.copyOf(opaqueWebm, 32);
            for (int i = 0; i < 20; i++) {
                WaterMediaBridge.DecodedImage a = WaterMediaVideoDecoder.decodeInternal(
                        opaqueWebm, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000);
                WaterMediaBridge.DecodedImage b = WaterMediaVideoDecoder.decodeInternal(
                        alphaWebm, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000);
                WaterMediaBridge.DecodedImage c = WaterMediaVideoDecoder.decodeInternal(
                        bad, 2048, 512, 120, 2_097_152, 4_194_304, 30_000, 3_000);
                assertTrue(a != null && b != null && c == null, "stress iteration " + i);
            }
        }

        System.out.println("PASS WaterMediaVideoDecoderTest: " + passed + " checks");
    }

    private static void loadWaterMediaFfmpegNatives(String nativesDir) {
        String[] libs = {
                "libwinpthread-1.dll", "avutil-61.dll", "swresample-7.dll", "swscale-10.dll",
                "avcodec-63.dll", "avformat-63.dll", "avfilter-12.dll", "avdevice-63.dll",
                "jniavutil.dll", "jniswresample.dll", "jniswscale.dll",
                "jniavcodec.dll", "jniavformat.dll", "jniavfilter.dll", "jniavdevice.dll"
        };
        for (String lib : libs) {
            System.load(Path.of(nativesDir, lib).toAbsolutePath().toString());
        }
    }

    private static byte[] frameCenterRgba(WaterMediaBridge.DecodedImage img, int index) {
        int fx = (index % img.columns()) * img.frameWidth() + img.frameWidth() / 2;
        int fy = (index / img.columns()) * img.frameHeight() + img.frameHeight() / 2;
        int offset = (fy * img.width() + fx) * 4;
        return Arrays.copyOfRange(img.rgbaPixels(), offset, offset + 4);
    }

    private static String rgbaString(byte[] px) {
        return "(" + (px[0] & 0xFF) + "," + (px[1] & 0xFF) + "," + (px[2] & 0xFF) + "," + (px[3] & 0xFF) + ")";
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!Objects.equals(expected, actual)) {
            throw new AssertionError(label + ": expected " + expected + ", got " + actual);
        }
        passed++;
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) throw new AssertionError(label);
        passed++;
    }

    private static void assertFalse(boolean condition, String label) {
        if (condition) throw new AssertionError(label);
        passed++;
    }
}
