package dev.mediachat.client;

import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

public final class ChatImageCacheTest {
    private static int passed;

    private ChatImageCacheTest() {}

    public static void main(String[] args) throws Exception {
        testOriginAndPathValidation();
        testCacheControlParsing();
        testByteCacheLruAndBounds();
        testNoStoreNeverPersisted();
        testStickerPartsSurviveRestart();
        testOriginAndSessionIsolation();
        testDiskEvictionAndByteBound();
        testCorruptionDetectionAndPurge();
        testRestartSweepStaleAuthScopes();
        testConditionalRevalidationHttpFlow();
        System.out.println("PASS: " + passed + " media cache checks");
    }

    private static void testOriginAndPathValidation() {
        assertEquals("https://media.example.com",
                ChatMediaDiskCache.normalizeOrigin(URI.create("HTTPS://MEDIA.EXAMPLE.COM:443/")),
                "HTTPS default port normalized");
        assertEquals("https://media.example.com:8443",
                ChatMediaDiskCache.normalizeOrigin(URI.create("https://Media.Example.com:8443")),
                "HTTPS custom port preserved");
        assertEquals("http://127.0.0.1:3210",
                ChatMediaDiskCache.normalizeOrigin(URI.create("http://127.0.0.1:3210")),
                "loopback IPv4 allowed");
        assertEquals("http://[::1]:3210",
                ChatMediaDiskCache.normalizeOrigin(URI.create("http://[::1]:3210")),
                "loopback IPv6 allowed");

        assertThrows(() -> ChatMediaDiskCache.normalizeOrigin(URI.create("http://media.example.com")),
                "non-loopback HTTP rejected");
        assertThrows(() -> ChatMediaDiskCache.normalizeOrigin(URI.create("http://localhost:3210")),
                "non-literal localhost HTTP rejected");
        assertThrows(() -> ChatMediaDiskCache.normalizeOrigin(URI.create("https://user:pass@media.example.com")),
                "userinfo rejected");
        assertThrows(() -> ChatMediaDiskCache.normalizeOrigin(URI.create("https://media.example.com/api")),
                "origin with path rejected");
        assertThrows(() -> ChatMediaDiskCache.normalizeOrigin(URI.create("file:///etc/passwd")),
                "file scheme rejected");

        assertTrue(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/chat/media/abc-123"), "chat media path allowed");
        assertTrue(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/chat/pack-items/item1?channelId=global&messageId=m1"),
                "pack item query path allowed");
        assertTrue(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/looks/u-carol/avatar?v=4"),
                "user avatar path allowed");
        assertTrue(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/looks/u-carol/skin?v=8"),
                "user skin path allowed");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/looks/u-carol/cape?v=1"),
                "non-avatar look path rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/looks/u-carol/extra/avatar"),
                "nested look path rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/looks//avatar"),
                "empty look id rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("//evil.example/api/chat/media/1"), "protocol-relative rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/chat/media/../secret"), "traversal rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/chat/media/1\r\nX-Bad: 1"), "CRLF rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("https://evil.example/x"), "absolute URL rejected");
        assertFalse(ChatMediaDiskCache.isSafeRelativeMediaPath("/api/other/1"), "non-media path rejected");
    }

    private static void testCacheControlParsing() {
        var noStore = ChatMediaDiskCache.CachePolicy.parse("private, no-store", true);
        assertTrue(noStore.noStore() && noStore.isPrivate() && !noStore.isPublic(), "private no-store parsed");

        var revalidate = ChatMediaDiskCache.CachePolicy.parse("private, no-cache, must-revalidate", true);
        assertTrue(!revalidate.noStore() && revalidate.noCache() && revalidate.mustRevalidate() && revalidate.isPrivate(),
                "private no-cache must-revalidate parsed");

        var maxAge = ChatMediaDiskCache.CachePolicy.parse("public, max-age=120", false);
        assertTrue(maxAge.isPublic() && !maxAge.isPrivate() && maxAge.maxAgeMs() == 120_000L, "public max-age parsed");

        var mixed = ChatMediaDiskCache.CachePolicy.parse("public, private, max-age=\"60\"", true);
        assertTrue(mixed.isPrivate() && !mixed.isPublic() && mixed.maxAgeMs() == 60_000L, "private overrides public");

        var missing = ChatMediaDiskCache.CachePolicy.parse(null, true);
        assertTrue(missing.isPrivate() && missing.noCache(), "missing authenticated Cache-Control fails closed to no-cache");

        var huge = ChatMediaDiskCache.CachePolicy.parse("private, max-age=99999999", true);
        assertEquals(ChatMediaDiskCache.DEFAULT_MAX_TTL_MS, huge.maxAgeMs(), "max-age capped to max TTL");
    }

    private static void testByteCacheLruAndBounds() {
        ChatMediaByteCache cache = new ChatMediaByteCache(3, 100, 60);
        assertTrue(cache.put("a", new byte[40], false), "put a");
        assertTrue(cache.put("b", new byte[40], false), "put b");
        assertTrue(cache.get("a") != null, "touch a makes b LRU");
        assertTrue(cache.put("c", new byte[40], false), "put c evicts b");
        assertTrue(cache.get("b") == null, "b evicted");
        assertTrue(cache.get("a") != null && cache.get("c") != null, "a and c retained");
        assertFalse(cache.put("huge", new byte[70], false), "oversize entry skipped");
        assertEquals(1L, cache.stats().oversizeSkips(), "oversize counter incremented");
        assertEquals(1L, cache.stats().evictions(), "eviction counter incremented");
        cache.clear();
        assertEquals(0, cache.stats().entries(), "clear empties byte cache");
        assertEquals(0L, cache.stats().bytes(), "clear zeroes byte count");
    }

    private static void testNoStoreNeverPersisted() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-nostore-");
        try {
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir);
            byte[] payload = "secret-png".getBytes(StandardCharsets.UTF_8);
            var headers = new ChatMediaDiskCache.ResponseHeaders(
                    "\"v1\"", null, "private, no-store", "image/png", null);
            assertFalse(cache.store("https://a.example", "tokA", "media:1", "frames=0", payload, headers, 1_000L),
                    "no-store rejected");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://a.example", "tokA", "media:1", "frames=0", 1_000L).status(),
                    "no-store not retrievable");
            assertEquals(0, cache.stats().entries(), "no disk entry created");
            assertEquals(1L, cache.stats().noStoreSkips(), "no-store skip counted");

            // Storing a no-store response purges any previously stored entry for the same key.
            var cacheable = new ChatMediaDiskCache.ResponseHeaders(
                    "\"v1\"", null, "private, max-age=60", "image/png", null);
            assertTrue(cache.store("https://a.example", "tokA", "media:1", "frames=0", payload, cacheable, 1_000L),
                    "cacheable stored");
            assertFalse(cache.store("https://a.example", "tokA", "media:1", "frames=0", payload, headers, 2_000L),
                    "subsequent no-store purges");
            assertEquals(0, cache.stats().entries(), "prior entry removed on no-store");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testStickerPartsSurviveRestart() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-sticker-cache-");
        try {
            String origin = "https://one.example", token = "test-session", key = "pack:id:revision";
            var headers = new ChatMediaDiskCache.ResponseHeaders(
                    "\"sticker-v1-file-source\"", null, "private, max-age=300, must-revalidate",
                    "application/octet-stream", "X-MediaChat-Frames");
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir);
            byte[] original = new byte[5 * 1024 * 1024];
            String variant = "frames=original&stickerPart=source";
            long now = System.currentTimeMillis();
            assertTrue(cache.store(origin, token, key, variant, original, headers, now), "large sticker stored");
            assertTrue(cache.store(origin, token, key, "frames=1&stickerPart=8", new byte[]{8}, headers, now),
                    "page stored separately");
            cache = new ChatMediaDiskCache(dir);
            cache.initializeAndSweepStaleAuth(origin, token);
            assertEquals(original.length, cache.lookup(origin, token, key, variant, now + 1000).bytes().length,
                    "same-session restart reuses the original");
            assertEquals(1, cache.lookup(origin, token, key, "frames=1&stickerPart=8", now + 1000).bytes().length,
                    "page remains isolated");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS, cache.lookup(origin, token, "pack:id:new", variant, now + 1000).status(),
                    "new revision misses");
            assertEquals(ChatMediaDiskCache.LookupStatus.REVALIDATE, cache.lookup(origin, token, key, variant, now + 301000).status(),
                    "stale sticker needs an authenticated conditional GET");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testOriginAndSessionIsolation() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-iso-");
        try {
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir);
            byte[] dataA = "alice-private".getBytes(StandardCharsets.UTF_8);
            byte[] dataB = "bob-private".getBytes(StandardCharsets.UTF_8);
            var headers = new ChatMediaDiskCache.ResponseHeaders(
                    "\"e1\"", null, "private, max-age=300", "image/png", "X-MediaChat-Frames");
            assertTrue(cache.store("https://one.example", "tokA", "media:1", "frames=0", dataA, headers, 10_000L),
                    "store alice");
            assertTrue(cache.store("https://one.example", "tokB", "media:1", "frames=0", dataB, headers, 10_000L),
                    "store bob");

            // Variant isolation
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://one.example", "tokA", "media:1", "frames=1", 10_500L).status(),
                    "variant mismatch misses");
            // Origin isolation
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://two.example", "tokA", "media:1", "frames=0", 10_500L).status(),
                    "different origin misses");
            // Session isolation
            var hitA = cache.lookup("https://one.example", "tokA", "media:1", "frames=0", 10_500L);
            var hitB = cache.lookup("https://one.example", "tokB", "media:1", "frames=0", 10_500L);
            assertEquals("alice-private", new String(hitA.bytes(), StandardCharsets.UTF_8), "alice gets alice bytes");
            assertEquals("bob-private", new String(hitB.bytes(), StandardCharsets.UTF_8), "bob gets bob bytes");

            // Logout clears alice only; bob unaffected.
            cache.clearAuthScope("https://one.example", "tokA");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://one.example", "tokA", "media:1", "frames=0", 11_000L).status(),
                    "cleared alice misses");
            assertEquals(ChatMediaDiskCache.LookupStatus.HIT_FRESH,
                    cache.lookup("https://one.example", "tokB", "media:1", "frames=0", 11_000L).status(),
                    "bob still present");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testDiskEvictionAndByteBound() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-evict-");
        try {
            // Allow ~2 small entries plus metadata overhead, cap maxDiskBytes tightly.
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir, 1400, 10, 500, 60_000L);
            var headers = new ChatMediaDiskCache.ResponseHeaders(
                    "\"e1\"", null, "private, max-age=60", "image/png", null);
            byte[] payload = new byte[200];
            assertTrue(cache.store("https://a.example", "tok", "k1", "frames=0", payload, headers, 1_000L), "store k1");
            assertTrue(cache.store("https://a.example", "tok", "k2", "frames=0", payload, headers, 2_000L), "store k2");
            assertTrue(cache.store("https://a.example", "tok", "k3", "frames=0", payload, headers, 3_000L), "store k3");
            assertTrue(cache.stats().bytes() <= 1400, "disk bytes bounded");
            assertTrue(cache.stats().evictions() >= 1, "LRU evicted oldest");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://a.example", "tok", "k1", "frames=0", 3_500L).status(),
                    "oldest k1 evicted");

            // Entry count cap
            ChatMediaDiskCache countCache = new ChatMediaDiskCache(dir.resolve("count"), 64_000, 2, 1024, 60_000L);
            assertTrue(countCache.store("https://a.example", "tok", "c1", "frames=0", new byte[10], headers, 1_000L), "c1");
            assertTrue(countCache.store("https://a.example", "tok", "c2", "frames=0", new byte[10], headers, 2_000L), "c2");
            countCache.lookup("https://a.example", "tok", "c1", "frames=0", 2_500L);
            assertTrue(countCache.store("https://a.example", "tok", "c3", "frames=0", new byte[10], headers, 3_000L), "c3");
            assertEquals(2, countCache.stats().entries(), "entry count bounded to 2");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    countCache.lookup("https://a.example", "tok", "c2", "frames=0", 3_500L).status(),
                    "LRU c2 evicted");
            assertEquals(ChatMediaDiskCache.LookupStatus.HIT_FRESH,
                    countCache.lookup("https://a.example", "tok", "c1", "frames=0", 3_500L).status(),
                    "touched c1 kept");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testCorruptionDetectionAndPurge() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-corrupt-");
        try {
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir);
            byte[] payload = "valid-bytes".getBytes(StandardCharsets.UTF_8);
            var headers = new ChatMediaDiskCache.ResponseHeaders(
                    "\"e1\"", null, "private, max-age=60", "image/png", null);
            assertTrue(cache.store("https://a.example", "tok", "media:9", "frames=0", payload, headers, 1_000L),
                    "store valid");
            // Tamper with the .bin file while keeping its byte length identical.
            try (Stream<Path> walk = Files.walk(dir)) {
                Path bin = walk.filter(p -> p.toString().endsWith(".bin")).findFirst().orElseThrow();
                Files.write(bin, "TAMPR-bytes".getBytes(StandardCharsets.UTF_8));
            }
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup("https://a.example", "tok", "media:9", "frames=0", 1_500L).status(),
                    "tampered payload rejected");
            assertEquals(1L, cache.stats().corruptPurges(), "corrupt purge counted");
            assertEquals(0, cache.stats().entries(), "corrupt entry removed");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testRestartSweepStaleAuthScopes() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-sweep-");
        try {
            long now = System.currentTimeMillis();
            ChatMediaDiskCache firstRun = new ChatMediaDiskCache(dir);
            var privHeaders = new ChatMediaDiskCache.ResponseHeaders(
                    "\"e1\"", null, "private, max-age=600", "image/png", null);
            var pubHeaders = new ChatMediaDiskCache.ResponseHeaders(
                    "\"p1\"", null, "public, max-age=600", "image/png", null);
            assertTrue(firstRun.store("https://a.example", "oldToken", "media:priv", "frames=0",
                    "old-priv".getBytes(StandardCharsets.UTF_8), privHeaders, now), "store old private");
            assertTrue(firstRun.store("https://a.example", null, "pack:pub", "frames=1",
                    "pub-bytes".getBytes(StandardCharsets.UTF_8), pubHeaders, now), "store public");

            // Simulate restart with a new session token.
            ChatMediaDiskCache secondRun = new ChatMediaDiskCache(dir);
            secondRun.initializeAndSweepStaleAuth("https://a.example", "newToken");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    secondRun.lookup("https://a.example", "oldToken", "media:priv", "frames=0", now + 1000).status(),
                    "old auth scope swept on restart");
            assertEquals(ChatMediaDiskCache.LookupStatus.HIT_FRESH,
                    secondRun.lookup("https://a.example", "newToken", "pack:pub", "frames=1", now + 1000).status(),
                    "public asset preserved across restart");
        } finally {
            deleteTree(dir);
        }
    }

    private static void testConditionalRevalidationHttpFlow() throws Exception {
        Path dir = Files.createTempDirectory("mediachat-cache-http-");
        AtomicInteger hits = new AtomicInteger();
        AtomicInteger statusOverride = new AtomicInteger(200);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/api/chat/pack-items/item-1", exchange -> {
            hits.incrementAndGet();
            int forced = statusOverride.get();
            if (forced == 403) {
                exchange.sendResponseHeaders(403, -1);
                exchange.close();
                return;
            }
            String inm = exchange.getRequestHeaders().getFirst("If-None-Match");
            if ("\"etag-v1\"".equals(inm)) {
                exchange.getResponseHeaders().set("ETag", "\"etag-v1\"");
                exchange.getResponseHeaders().set("Cache-Control", "private, no-cache");
                exchange.sendResponseHeaders(304, -1);
                exchange.close();
                return;
            }
            byte[] body = "png-v1".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "image/png");
            exchange.getResponseHeaders().set("ETag", "\"etag-v1\"");
            exchange.getResponseHeaders().set("Cache-Control", "private, no-cache");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        try {
            String origin = "http://127.0.0.1:" + server.getAddress().getPort();
            String token = "session-1";
            ChatMediaDiskCache cache = new ChatMediaDiskCache(dir);
            HttpClient client = HttpClient.newHttpClient();
            long now = System.currentTimeMillis();

            // 1. Cold miss -> 200 -> stored for revalidation
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup(origin, token, "pack:item-1", "frames=1", now).status(), "initial miss");
            HttpResponse<byte[]> r1 = client.send(
                    HttpRequest.newBuilder(URI.create(origin + "/api/chat/pack-items/item-1")).GET().build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, r1.statusCode(), "initial 200");
            assertTrue(cache.store(origin, token, "pack:item-1", "frames=1", r1.body(),
                    new ChatMediaDiskCache.ResponseHeaders(
                            r1.headers().firstValue("ETag").orElse(null),
                            null,
                            r1.headers().firstValue("Cache-Control").orElse(null),
                            r1.headers().firstValue("Content-Type").orElse(null),
                            null), now), "stored for revalidation");

            // 2. Lookup returns REVALIDATE with ETag -> conditional GET returns 304 -> reused without body
            var rev = cache.lookup(origin, token, "pack:item-1", "frames=1", now + 1000);
            assertEquals(ChatMediaDiskCache.LookupStatus.REVALIDATE, rev.status(), "revalidate status");
            assertEquals("\"etag-v1\"", rev.etag(), "etag preserved");
            HttpResponse<byte[]> r2 = client.send(
                    HttpRequest.newBuilder(URI.create(origin + "/api/chat/pack-items/item-1"))
                            .header("If-None-Match", rev.etag())
                            .GET().build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(304, r2.statusCode(), "conditional 304");
            assertEquals(0, r2.body().length, "304 has empty body");
            assertTrue(cache.recordNotModified(origin, token, "pack:item-1", "frames=1",
                    new ChatMediaDiskCache.ResponseHeaders(
                            r2.headers().firstValue("ETag").orElse(null),
                            null,
                            r2.headers().firstValue("Cache-Control").orElse(null),
                            null, null), now + 1000), "304 keeps disk entry");

            // 3. Permission revoked (403) -> purged immediately
            statusOverride.set(403);
            HttpResponse<byte[]> r3 = client.send(
                    HttpRequest.newBuilder(URI.create(origin + "/api/chat/pack-items/item-1"))
                            .header("If-None-Match", rev.etag())
                            .GET().build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(403, r3.statusCode(), "revoked returns 403");
            cache.remove(origin, token, "pack:item-1", "frames=1");
            assertEquals(ChatMediaDiskCache.LookupStatus.MISS,
                    cache.lookup(origin, token, "pack:item-1", "frames=1", now + 2000).status(),
                    "403 purged cached entry");
            assertEquals(3, hits.get(), "all three requests checked server");
        } finally {
            server.stop(0);
            deleteTree(dir);
        }
    }

    private static void deleteTree(Path dir) throws IOException {
        if (!Files.exists(dir)) return;
        try (Stream<Path> walk = Files.walk(dir)) {
            for (Path p : walk.sorted(Comparator.reverseOrder()).toList()) {
                Files.deleteIfExists(p);
            }
        }
    }

    private static void assertTrue(boolean condition, String msg) {
        if (!condition) throw new AssertionError("Expected true: " + msg);
        passed++;
    }

    private static void assertFalse(boolean condition, String msg) {
        if (condition) throw new AssertionError("Expected false: " + msg);
        passed++;
    }

    private static void assertEquals(Object expected, Object actual, String msg) {
        if (!Objects.equals(expected, actual)) {
            throw new AssertionError(msg + ": expected=" + expected + " actual=" + actual);
        }
        passed++;
    }

    private static void assertThrows(Runnable action, String msg) {
        try {
            action.run();
        } catch (RuntimeException expected) {
            passed++;
            return;
        }
        throw new AssertionError("Expected exception: " + msg);
    }
}
