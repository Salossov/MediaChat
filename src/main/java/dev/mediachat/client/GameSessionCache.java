package dev.mediachat.client;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.jna.Platform;
import com.sun.jna.platform.win32.Crypt32Util;
import com.sun.jna.platform.win32.WinCrypt;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import org.slf4j.LoggerFactory;

final class GameSessionCache {
    static final long DAY_SECONDS = 86_400;

    private GameSessionCache() {}

    static Path path() {
        return net.minecraft.client.Minecraft.getInstance().gameDirectory.toPath().resolve(".mediachat-session");
    }

    static Session read(Path path, String origin, long now) {
        if (!Platform.isWindows() || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) return null;
        try {
            if (Files.size(path) > 8192) return null;
            var bytes = Crypt32Util.cryptUnprotectData(Files.readAllBytes(path), WinCrypt.CRYPTPROTECT_UI_FORBIDDEN);
            var saved = JsonParser.parseString(new String(bytes, StandardCharsets.UTF_8)).getAsJsonObject();
            String token = saved.get("token").getAsString();
            long expiresAt = saved.get("expiresAt").getAsLong();
            if (!origin.equals(saved.get("origin").getAsString())) return null;
            if (expiresAt <= now || expiresAt > now + DAY_SECONDS * 1000 || !validToken(token)) {
                clear(path);
                return null;
            }
            return new Session(token, expiresAt);
        } catch (IOException | RuntimeException | LinkageError failure) {
            log("read", failure);
            return null;
        }
    }

    static void save(Path path, String origin, Session session) {
        if (!Platform.isWindows()) return;
        Path temporary = null;
        try {
            var saved = new JsonObject();
            saved.addProperty("origin", origin);
            saved.addProperty("token", session.token());
            saved.addProperty("expiresAt", session.expiresAt());
            var bytes = Crypt32Util.cryptProtectData(saved.toString().getBytes(StandardCharsets.UTF_8),
                    WinCrypt.CRYPTPROTECT_UI_FORBIDDEN);
            temporary = Files.createTempFile(path.toAbsolutePath().getParent(), ".mediachat-session-", ".tmp");
            Files.write(temporary, bytes);
            Files.move(temporary, path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException | RuntimeException | LinkageError failure) {
            log("save", failure);
        } finally {
            if (temporary != null) clear(temporary);
        }
    }

    static void clear(Path path) {
        try { Files.deleteIfExists(path); }
        catch (IOException | RuntimeException failure) { log("clear", failure); }
    }

    static Session issued(String token, long expiresIn) {
        if (!validToken(token) || expiresIn <= 0 || expiresIn > DAY_SECONDS) {
            throw new IllegalArgumentException("Invalid game session");
        }
        return new Session(token, System.currentTimeMillis() + expiresIn * 1000);
    }

    private static boolean validToken(String token) {
        return token != null && !token.isBlank() && token.length() <= 256;
    }

    private static void log(String operation, Throwable failure) {
        LoggerFactory.getLogger(GameSessionCache.class).warn("MediaChat: unable to {} session cache ({})", operation,
                failure.getClass().getSimpleName());
    }

    record Session(String token, long expiresAt) {}
}
