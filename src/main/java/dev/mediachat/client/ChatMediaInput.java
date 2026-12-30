package dev.mediachat.client;

import org.lwjgl.PointerBuffer;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.util.tinyfd.TinyFileDialogs;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

final class ChatMediaInput {
    static final int DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
    private static final int MAX_SUPPORTED_IMAGE_BYTES = 64 * 1024 * 1024;
    private static volatile int serverMaxImageBytes = DEFAULT_MAX_IMAGE_BYTES;
    private static final Set<String> EXTENSIONS = Set.of("png", "jpg", "jpeg", "webp", "gif");

    static int maxImageBytes() {
        return serverMaxImageBytes;
    }

    static long effectiveMaxImageBytes() {
        return serverMaxImageBytes;
    }

    static void setMaxImageBytes(long bytes) {
        serverMaxImageBytes = bytes > 0 ? (int) Math.min(bytes, MAX_SUPPORTED_IMAGE_BYTES) : DEFAULT_MAX_IMAGE_BYTES;
    }

    static String formatLimit(long bytes) {
        if (bytes > 0 && bytes % (1024L * 1024L) == 0) return (bytes / (1024L * 1024L)) + " МиБ";
        if (bytes > 0 && bytes % 1024L == 0) return (bytes / 1024L) + " КиБ";
        return bytes + " Б";
    }
    private static final AtomicBoolean DIALOG_OPEN = new AtomicBoolean();
    private static final ExecutorService IO_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "mediachat-media-io");
        thread.setDaemon(true);
        return thread;
    });

    record SelectedImage(String fileName, byte[] bytes) {}

    private ChatMediaInput() {}

    static CompletableFuture<SelectedImage> pickFileAsync() {
        if (!DIALOG_OPEN.compareAndSet(false, true)) {
            return CompletableFuture.completedFuture(null);
        }
        return CompletableFuture.supplyAsync(() -> {
            try {
                String selected;
                try (MemoryStack stack = MemoryStack.stackPush()) {
                    PointerBuffer filters = stack.mallocPointer(5);
                    filters.put(stack.UTF8("*.png"));
                    filters.put(stack.UTF8("*.jpg"));
                    filters.put(stack.UTF8("*.jpeg"));
                    filters.put(stack.UTF8("*.webp"));
                    filters.put(stack.UTF8("*.gif"));
                    filters.flip();
                    selected = TinyFileDialogs.tinyfd_openFileDialog(
                            "Выберите изображение", null, filters,
                            "Изображения (PNG, JPEG, WebP, GIF)", false);
                }
                if (selected == null || selected.isBlank()) return null;
                return readImageFile(Path.of(selected));
            } finally {
                DIALOG_OPEN.set(false);
            }
        }, IO_EXECUTOR);
    }

    static CompletableFuture<SelectedImage> readClipboardImageAsync() {
        return CompletableFuture.supplyAsync(() -> {
            String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
            if (os.contains("win")) return readWindowsClipboard();
            if (os.contains("mac")) return readMacClipboard();
            return readLinuxClipboard();
        }, IO_EXECUTOR);
    }

    static SelectedImage readImageFile(Path path) {
        try {
            if (!Files.isRegularFile(path)) {
                throw new IllegalArgumentException("Файл изображения не найден");
            }
            String fileName = path.getFileName() == null ? "image.png" : path.getFileName().toString();
            String ext = extension(fileName);
            if (!EXTENSIONS.contains(ext)) {
                throw new IllegalArgumentException("Поддерживаются только PNG, JPEG, WebP и GIF");
            }
            long size = Files.size(path);
            int limit = maxImageBytes();
            if (size <= 0) throw new IllegalArgumentException("Файл изображения пуст");
            if (size > limit) throw new IllegalArgumentException("Файл превышает лимит " + formatLimit(effectiveMaxImageBytes()));
            byte[] bytes;
            try (InputStream in = Files.newInputStream(path)) {
                bytes = readBounded(in, limit);
            }
            if (bytes.length == 0) throw new IllegalArgumentException("Файл изображения пуст");
            if (!isSupportedImage(bytes)) {
                throw new IllegalArgumentException("Файл не является корректным изображением");
            }
            return new SelectedImage(fileName, bytes);
        } catch (IOException error) {
            throw new IllegalStateException("Не удалось прочитать файл изображения", error);
        }
    }

    static boolean isSupportedImage(byte[] bytes) {
        if (bytes == null || bytes.length < 12) return false;
        if ((bytes[0] & 0xff) == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47
                && bytes[4] == 0x0d && bytes[5] == 0x0a && bytes[6] == 0x1a && bytes[7] == 0x0a) return true;
        if ((bytes[0] & 0xff) == 0xff && (bytes[1] & 0xff) == 0xd8 && (bytes[2] & 0xff) == 0xff) return true;
        if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
                && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') return true;
        return bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8'
                && (bytes[4] == '7' || bytes[4] == '9') && bytes[5] == 'a';
    }

    private static SelectedImage readWindowsClipboard() {
        Path temp = null;
        try {
            temp = Files.createTempFile("mediachat-clip-", ".png");
            String script = """
                    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
                    Add-Type -AssemblyName System.Windows.Forms
                    Add-Type -AssemblyName System.Drawing
                    $out = $env:MEDIACHAT_CLIP_OUT
                    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
                        $img = [System.Windows.Forms.Clipboard]::GetImage()
                        try {
                            $img.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
                            Write-Output 'IMAGE'
                        } finally {
                            $img.Dispose()
                        }
                    } elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
                        $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
                        if ($files.Count -gt 0) {
                            Write-Output ('FILE:' + $files[0])
                        } else {
                            Write-Output 'EMPTY'
                        }
                    } else {
                        Write-Output 'EMPTY'
                    }
                    """;
            ProcessBuilder builder = new ProcessBuilder(
                    "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", script);
            builder.environment().put("MEDIACHAT_CLIP_OUT", temp.toAbsolutePath().toString());
            builder.redirectErrorStream(false);
            Process process = builder.start();
            boolean finished = process.waitFor(6, TimeUnit.SECONDS);
            if (!finished) {
                process.destroyForcibly();
                throw new IllegalStateException("Таймаут чтения буфера обмена");
            }
            if (process.exitValue() != 0) {
                throw new IllegalStateException("Не удалось прочитать буфер обмена");
            }
            String stdout = new String(readBounded(process.getInputStream(), 16 * 1024), StandardCharsets.UTF_8).strip();
            if (stdout.equals("IMAGE")) {
                long size = Files.size(temp);
                int limit = maxImageBytes();
                if (size <= 0) throw new IllegalStateException("Буфер обмена вернул пустое изображение");
                if (size > limit) throw new IllegalArgumentException("Изображение в буфере превышает " + formatLimit(effectiveMaxImageBytes()));
                byte[] bytes;
                try (InputStream in = Files.newInputStream(temp)) {
                    bytes = readBounded(in, limit);
                }
                if (bytes.length == 0) throw new IllegalStateException("Буфер обмена вернул пустое изображение");
                if (!isSupportedImage(bytes)) throw new IllegalStateException("Некорректное изображение в буфере");
                return new SelectedImage("clipboard.png", bytes);
            }
            if (stdout.startsWith("FILE:")) {
                String pathStr = stdout.substring("FILE:".length()).strip();
                if (!pathStr.isEmpty()) return readImageFile(Path.of(pathStr));
            }
            throw new IllegalArgumentException("В буфере обмена нет изображения");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Чтение буфера обмена прервано", error);
        } catch (IOException error) {
            throw new IllegalStateException("Не удалось прочитать буфер обмена", error);
        } finally {
            if (temp != null) {
                try { Files.deleteIfExists(temp); } catch (IOException ignored) {}
            }
        }
    }

    private static SelectedImage readMacClipboard() {
        Path temp = null;
        try {
            temp = Files.createTempFile("mediachat-clip-", ".png");
            String script = "set outPath to system attribute \"MEDIACHAT_CLIP_OUT\"\n"
                    + "try\n"
                    + "  set dataObj to the clipboard as «class PNGf»\n"
                    + "  set fRef to open for access POSIX file outPath with write permission\n"
                    + "  write dataObj to fRef\n"
                    + "  close access fRef\n"
                    + "  return \"OK\"\n"
                    + "on error\n"
                    + "  return \"EMPTY\"\n"
                    + "end try";
            ProcessBuilder builder = new ProcessBuilder("osascript", "-e", script);
            builder.environment().put("MEDIACHAT_CLIP_OUT", temp.toAbsolutePath().toString());
            Process process = builder.start();
            if (!process.waitFor(5, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                throw new IllegalStateException("Таймаут чтения буфера обмена");
            }
            String out = new String(readBounded(process.getInputStream(), 1024), StandardCharsets.UTF_8).strip();
            if (!out.equals("OK")) throw new IllegalArgumentException("В буфере обмена нет изображения");
            return readImageFile(temp);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Чтение буфера обмена прервано", error);
        } catch (IOException error) {
            throw new IllegalStateException("Не удалось прочитать буфер обмена", error);
        } finally {
            if (temp != null) {
                try { Files.deleteIfExists(temp); } catch (IOException ignored) {}
            }
        }
    }

    private static SelectedImage readLinuxClipboard() {
        byte[] bytes = tryCommand("wl-paste", "--type", "image/png");
        if (bytes == null) bytes = tryCommand("xclip", "-selection", "clipboard", "-t", "image/png", "-o");
        if (bytes == null || !isSupportedImage(bytes)) {
            throw new IllegalArgumentException("В буфере обмена нет изображения");
        }
        return new SelectedImage("clipboard.png", bytes);
    }

    private static byte[] tryCommand(String... command) {
        try {
            Process process = new ProcessBuilder(command).start();
            if (!process.waitFor(4, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                return null;
            }
            if (process.exitValue() != 0) return null;
            return readBounded(process.getInputStream(), maxImageBytes());
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return null;
        } catch (IOException ignored) {
            return null;
        }
    }

    private static byte[] readBounded(InputStream in, int maxBytes) throws IOException {
        byte[] buffer = new byte[8192];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > maxBytes) throw new IOException("Изображение превышает лимит " + formatLimit(maxBytes));
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static String extension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot < 0 || dot == fileName.length() - 1) return "";
        return fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    static String friendlyError(Throwable error, String fallback) {
        Throwable cause = error;
        while (cause instanceof java.util.concurrent.CompletionException && cause.getCause() != null) {
            cause = cause.getCause();
        }
        String message = cause == null ? null : cause.getMessage();
        if (message == null || message.isBlank()) return fallback;
        return message.length() <= 80 ? message : fallback;
    }
}
