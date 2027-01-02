package dev.mediachat.client;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;

public final class ChatMediaInputTest {
    private static final byte[] MINIMAL_PNG_HEADER = new byte[]{
            (byte) 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0
    };

    public static void main(String[] args) throws Exception {
        defaultLimitIsTwentyMiBAndFormatsUnits();
        backendJpegDecodesWithoutWaterMedia();
        waterMediaUsesTrustedStorageAndPlaylistLinks();
        systemMessageClassificationDistinguishesPublicService();
        Path dir = Files.createTempDirectory("mediachat-image-limit");
        try {
            readImageFileHonorsEffectiveServerLimitAtByteBoundary(dir);
        } finally {
            ChatMediaInput.setMaxImageBytes(ChatMediaInput.DEFAULT_MAX_IMAGE_BYTES);
            Files.deleteIfExists(dir.resolve("exact.png"));
            Files.deleteIfExists(dir.resolve("over.png"));
            Files.delete(dir);
        }
        System.out.println("ChatMediaInputTest passed");
    }

    private static void assertEquals(Object expected, Object actual) {
        if (!Objects.equals(expected, actual)) throw new AssertionError(expected + " != " + actual);
    }

    private static void waterMediaUsesTrustedStorageAndPlaylistLinks() {
        URI origin = URI.create("https://media.example.test");
        String defaultStorage = "http://localhost:25572";
        String explicitStorage = "https://files.example.test/watermedia";
        assertEquals("https://media.example.test/watermedia", WaterMediaBridge.resolveRemoteStorage(defaultStorage, true, origin));
        assertEquals(defaultStorage, WaterMediaBridge.resolveRemoteStorage(defaultStorage, false, origin));
        assertEquals(explicitStorage, WaterMediaBridge.resolveRemoteStorage(explicitStorage, true, origin));

        String path = "/watermedia/playlists/" + "a_-0".repeat(10) + "xyz/index.m3u8";
        String playlist = origin + path;
        assertEquals(playlist, WaterMediaBridge.normalizePlaylistUri(" " + playlist + " ", origin));
        assertEquals(null, WaterMediaBridge.normalizePlaylistUri("https://files.example.test" + path, origin));
        assertEquals(null, WaterMediaBridge.normalizePlaylistUri("http://media.example.test" + path, origin));
        assertEquals(null, WaterMediaBridge.normalizePlaylistUri(playlist + "?a=1", origin));
        assertEquals(null, WaterMediaBridge.normalizePlaylistUri(playlist.replace("/watermedia/", "/other/../watermedia/"), origin));
        assertEquals("water://remote/abcd1234", WaterMediaBridge.normalizePlaybackUri(" water://remote/abcd1234 "));
    }

    private static void backendJpegDecodesWithoutWaterMedia() throws IOException {
        var fixture = new BufferedImage(12, 9, BufferedImage.TYPE_INT_RGB);
        for (int y = 0; y < fixture.getHeight(); y++) {
            for (int x = 0; x < fixture.getWidth(); x++) fixture.setRGB(x, y, 0xD13726);
        }
        var buffer = new ByteArrayOutputStream();
        assertEquals(true, ImageIO.write(fixture, "JPEG", buffer));
        byte[] bytes = buffer.toByteArray();
        assertEquals("JPEG", WaterMediaBridge.sniffRasterFormat(bytes));
        try (var image = ChatImageCache.decodeStaticImage(bytes, true)) {
            assertEquals(12, image.getWidth());
            assertEquals(9, image.getHeight());
            int pixel = image.getPixelRGBA(5, 5);
            assertEquals(255, pixel >>> 24);
            assertEquals(true, (pixel & 0xFF) > 180);
            assertEquals(true, ((pixel >>> 16) & 0xFF) < 70);
        }

        buffer.reset();
        assertEquals(true, ImageIO.write(new BufferedImage(4097, 1, BufferedImage.TYPE_BYTE_GRAY), "JPEG", buffer));
        try (var image = ChatImageCache.decodeStaticImage(buffer.toByteArray(), true)) {
            throw new AssertionError("Accepted a JPEG wider than the decode limit");
        } catch (IOException expected) {
            assertEquals("JPEG dimensions exceed the media cache limit", expected.getMessage());
        }
    }

    private static void systemMessageClassificationDistinguishesPublicService() {
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("death.attack.player"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("death.fell.accident.generic"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("chat.type.advancement.task"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("chat.type.advancement.challenge"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("multiplayer.player.joined"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("multiplayer.player.joined.renamed"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("multiplayer.player.left"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("chat.type.announcement"));
        assertEquals(true, ChatVanillaBridge.isPublicServiceTranslationKey("sleep.skipping_night"));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey("commands.locate.structure.success"));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey("commands.gamemode.success.self"));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey("chat.type.admin"));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey("block.minecraft.set_spawn"));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey(null));
        assertEquals(false, ChatVanillaBridge.isPublicServiceTranslationKey(""));
    }

    private static void defaultLimitIsTwentyMiBAndFormatsUnits() {
        assertEquals(20 * 1024 * 1024, ChatMediaInput.DEFAULT_MAX_IMAGE_BYTES);
        assertEquals(20 * 1024 * 1024, ChatMediaInput.maxImageBytes());
        assertEquals("20 МиБ", ChatMediaInput.formatLimit(ChatMediaInput.DEFAULT_MAX_IMAGE_BYTES));
        assertEquals("512 КиБ", ChatMediaInput.formatLimit(512 * 1024));
        assertEquals("17 Б", ChatMediaInput.formatLimit(17));
    }

    private static void readImageFileHonorsEffectiveServerLimitAtByteBoundary(Path dir) throws Exception {
        byte[] exact = new byte[24];
        System.arraycopy(MINIMAL_PNG_HEADER, 0, exact, 0, MINIMAL_PNG_HEADER.length);
        Path exactFile = dir.resolve("exact.png");
        Files.write(exactFile, exact);

        byte[] over = new byte[25];
        System.arraycopy(MINIMAL_PNG_HEADER, 0, over, 0, MINIMAL_PNG_HEADER.length);
        Path overFile = dir.resolve("over.png");
        Files.write(overFile, over);

        ChatMediaInput.setMaxImageBytes(24);
        assertEquals(24, ChatMediaInput.maxImageBytes());
        assertEquals(24, ChatMediaInput.readImageFile(exactFile).bytes().length);

        try {
            ChatMediaInput.readImageFile(overFile);
            throw new AssertionError("Accepted an image above the configured limit");
        } catch (IllegalArgumentException error) {
            assertEquals("Файл превышает лимит 24 Б", error.getMessage());
        }

        ChatMediaInput.setMaxImageBytes(25);
        assertEquals(25, ChatMediaInput.readImageFile(overFile).bytes().length);

        ChatMediaInput.setMaxImageBytes(Long.MAX_VALUE);
        assertEquals(64 * 1024 * 1024, ChatMediaInput.maxImageBytes());
        ChatMediaInput.setMaxImageBytes(0);
        assertEquals(ChatMediaInput.DEFAULT_MAX_IMAGE_BYTES, ChatMediaInput.maxImageBytes());
    }
}
