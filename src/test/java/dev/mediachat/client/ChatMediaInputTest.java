package dev.mediachat.client;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;

public final class ChatMediaInputTest {
    private static final byte[] MINIMAL_PNG_HEADER = new byte[]{
            (byte) 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0
    };

    public static void main(String[] args) throws Exception {
        defaultLimitIsTwentyMiBAndFormatsUnits();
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
