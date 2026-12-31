package dev.mediachat.client;

import com.sun.jna.Platform;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

public final class GameSessionCacheTest {
    private GameSessionCacheTest() {}

    public static void main(String[] args) throws Exception {
        String origin = "https://media.example.test";
        String token = "fixture-only-game-token";
        long start = System.currentTimeMillis();
        var session = GameSessionCache.issued(token, GameSessionCache.DAY_SECONDS);
        check(session.expiresAt() >= start + 86_400_000, "issued session lasts 24 hours");
        check(session.expiresAt() <= System.currentTimeMillis() + 86_400_000, "expiry is bounded");
        if (!Platform.isWindows()) return;
        var dir = Files.createTempDirectory("mediachat-game-session-test-");
        var file = dir.resolve(".mediachat-session");
        try {
            GameSessionCache.save(file, origin, session);
            var bytes = Files.readAllBytes(file);
            check(!new String(bytes, StandardCharsets.ISO_8859_1).contains(token), "token is protected on disk");
            long now = System.currentTimeMillis();
            check(GameSessionCache.read(file, "https://other.example.test", now) == null, "wrong origin rejected");
            check(session.equals(GameSessionCache.read(file, origin, now)), "restore token and original expiry");
            check(GameSessionCache.read(file, origin, session.expiresAt()) == null, "expired session rejected");
            check(!Files.exists(file), "expired session removed");
        } finally {
            Files.deleteIfExists(file);
            Files.delete(dir);
        }
        System.out.println("GameSessionCacheTest passed");
    }

    private static void check(boolean condition, String reason) {
        if (!condition) throw new AssertionError(reason);
    }
}
