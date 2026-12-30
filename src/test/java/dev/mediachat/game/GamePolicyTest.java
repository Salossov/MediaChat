package dev.mediachat.game;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

public final class GamePolicyTest {
    private static int passed;

    private GamePolicyTest() {
    }

    public static void main(String[] args) throws Exception {
        testCanonicalUuidValidation();
        testMinecraftProfileBinding();
        testServerIntegrationScope();
        testMixedModeScope();
        testLoginChannelAndNonceValidation();
        testGameProfileNameValidation();
        testDisplayNameSanitization();
        testChatArchivePredicateAndEntry();
        testMessagesEndpointHttpContract();
        testMixedLoginHttpContracts();
        testOfficialTextureValidation();
        testPermissionHandlerAutoSelect();
        testPrivateMessageCommandDetection();
        System.out.println("PASS: " + passed + " checks");
    }

    private static void testMinecraftProfileBinding() {
        UUID profileId = UUID.fromString("123e4567-e89b-12d3-a456-426614174000");
        assertTrue(GamePolicy.matchesMinecraftProfile(profileId, profileId), "matching Minecraft profile accepted");
        assertFalse(GamePolicy.matchesMinecraftProfile(profileId, UUID.randomUUID()), "different Minecraft profile rejected");
        assertFalse(GamePolicy.matchesMinecraftProfile(null, profileId), "missing server profile rejected");
        assertFalse(GamePolicy.matchesMinecraftProfile(profileId, null), "missing API profile rejected");
    }

    private static void testServerIntegrationScope() {
        assertFalse(GamePolicy.isServerIntegrationEnabled(false, "secret"), "integration disabled in singleplayer");
        assertFalse(GamePolicy.isServerIntegrationEnabled(true, ""), "integration disabled with blank key");
        assertFalse(GamePolicy.isServerIntegrationEnabled(true, null), "integration disabled with null key");
        assertTrue(GamePolicy.isServerIntegrationEnabled(true, "secret"), "integration enabled on dedicated with key");
    }

    private static void testMixedModeScope() {
        assertTrue(GamePolicy.isMixedModeRequested(true, false, "true"), "mixed requested on offline dedicated");
        assertFalse(GamePolicy.isMixedModeRequested(true, true, "true"), "online mode never uses mixed login");
        assertFalse(GamePolicy.isMixedModeRequested(false, false, "true"), "singleplayer never uses mixed login");
        assertFalse(GamePolicy.isMixedModeRequested(true, false, "false"), "mixed off when flag false");
        assertFalse(GamePolicy.isMixedModeRequested(true, false, "TRUE"), "mixed requires explicit true");
        assertFalse(GamePolicy.isMixedModeRequested(true, false, null), "mixed off when flag missing");

        assertTrue(GamePolicy.isMixedLoginEnabled(true, false, "secret", "true"), "mixed login enabled with key");
        assertFalse(GamePolicy.isMixedLoginEnabled(true, false, "", "true"), "mixed login disabled without key");
        assertFalse(GamePolicy.isMixedLoginEnabled(true, true, "secret", "true"), "mixed login disabled in online mode");
    }

    private static void testLoginChannelAndNonceValidation() {
        String validNonce = "0123456789abcdef0123456789abcdef";
        assertTrue(GamePolicy.isValidNonce(validNonce), "valid lowercase 32 hex nonce");
        assertFalse(GamePolicy.isValidNonce("0123456789ABCDEF0123456789ABCDEF"), "uppercase nonce rejected");
        assertFalse(GamePolicy.isValidNonce("0123456789abcdef"), "short nonce rejected");
        assertFalse(GamePolicy.isValidNonce(validNonce + "0"), "long nonce rejected");
        assertFalse(GamePolicy.isValidNonce("0123456789abcdef0123456789abcdeg"), "non-hex nonce rejected");
        assertFalse(GamePolicy.isValidNonce(null), "null nonce rejected");

        assertTrue(GamePolicy.isLoginChannel("mediachat", "login/" + validNonce), "mediachat login channel recognized");
        assertFalse(GamePolicy.isLoginChannel("other", "login/" + validNonce), "other namespace ignored");
        assertFalse(GamePolicy.isLoginChannel("mediachat", "other/" + validNonce), "other path ignored");
        assertFalse(GamePolicy.isLoginChannel("mediachat", "login"), "missing slash ignored");

        assertEquals(Optional.of(validNonce), GamePolicy.parseLoginNonce("mediachat", "login/" + validNonce), "nonce parsed");
        assertTrue(GamePolicy.parseLoginNonce("mediachat", "login/bad").isEmpty(), "bad nonce not parsed");
        assertTrue(GamePolicy.parseLoginNonce("other", "login/" + validNonce).isEmpty(), "other namespace not parsed");
    }

    private static void testGameProfileNameValidation() {
        assertTrue(GamePolicy.isValidGameProfileName("Steve"), "valid ascii name");
        assertTrue(GamePolicy.isValidGameProfileName("Player_123456789"), "16 char name accepted");
        assertFalse(GamePolicy.isValidGameProfileName("Player_1234567890"), "17 char name rejected");
        assertFalse(GamePolicy.isValidGameProfileName(""), "empty name rejected");
        assertFalse(GamePolicy.isValidGameProfileName(null), "null name rejected");
        assertFalse(GamePolicy.isValidGameProfileName("Bad Name"), "space in name rejected");
        assertFalse(GamePolicy.isValidGameProfileName("Игрок"), "non-ascii name rejected");
        assertFalse(GamePolicy.isValidGameProfileName("Bad\nName"), "control char in name rejected");
    }

    private static void testCanonicalUuidValidation() {
        UUID sample = UUID.fromString("123e4567-e89b-12d3-a456-426614174000");
        assertEquals(sample, GamePolicy.parseCanonicalUuid(sample.toString()), "canonical uuid accepted");
        assertThrows(() -> GamePolicy.parseCanonicalUuid(null), "null uuid rejected");
        assertThrows(() -> GamePolicy.parseCanonicalUuid("123E4567-E89B-12D3-A456-426614174000"), "uppercase uuid rejected");
        assertThrows(() -> GamePolicy.parseCanonicalUuid("123e4567e89b12d3a456426614174000"), "compact uuid rejected");
        assertThrows(() -> GamePolicy.parseCanonicalUuid("not-a-uuid"), "malformed uuid rejected");
    }

    private static void testDisplayNameSanitization() {
        assertEquals("", GamePolicy.sanitizeDisplayName(null), "null name");
        assertEquals("", GamePolicy.sanitizeDisplayName("   \t\n  "), "blank name");
        assertEquals("Анна Петрова", GamePolicy.sanitizeDisplayName("  Анна Петрова  "), "utf8 name trimmed");
        assertEquals("cAdmin", GamePolicy.sanitizeDisplayName("\u00A7cAdmin\n\r\u202E"), "control, section and bidi stripped");
        String overlong = "a".repeat(100);
        assertEquals(GamePolicy.MAX_DISPLAY_NAME_LENGTH, GamePolicy.sanitizeDisplayName(overlong).length(), "name capped");
    }

    private static void testChatArchivePredicateAndEntry() {
        UUID accountId = UUID.randomUUID();
        UUID messageId = UUID.randomUUID();

        assertTrue(GamePolicy.shouldArchiveChatEvent(true, false, accountId, true, "Привет"), "allowed chat archived");
        assertFalse(GamePolicy.shouldArchiveChatEvent(false, false, accountId, true, "Привет"), "disabled server skipped");
        assertFalse(GamePolicy.shouldArchiveChatEvent(true, true, accountId, true, "Привет"), "canceled chat skipped");
        assertFalse(GamePolicy.shouldArchiveChatEvent(true, false, null, true, "Привет"), "missing account skipped");
        assertFalse(GamePolicy.shouldArchiveChatEvent(true, false, accountId, false, "Привет"), "unauthorized chat skipped");
        assertFalse(GamePolicy.shouldArchiveChatEvent(true, false, accountId, true, "   "), "blank chat skipped");

        assertTrue(GamePolicy.createChatArchiveEntry(null, "hi", messageId).isEmpty(), "null id rejected");
        assertTrue(GamePolicy.createChatArchiveEntry(accountId, "hi", null).isEmpty(), "null messageId rejected");
        assertTrue(GamePolicy.createChatArchiveEntry(accountId, "  ", messageId).isEmpty(), "blank text rejected");

        Optional<GamePolicy.ChatArchiveEntry> entry = GamePolicy.createChatArchiveEntry(accountId, "Привет, мир", messageId);
        assertTrue(entry.isPresent(), "entry present");
        assertEquals(accountId, entry.get().id(), "id field");
        assertEquals("Привет, мир", entry.get().text(), "text field");
        assertEquals(messageId, entry.get().messageId(), "messageId field");
    }

    private static void testMessagesEndpointHttpContract() throws IOException, InterruptedException {
        AtomicReference<String> authHeader = new AtomicReference<>();
        AtomicReference<String> contentType = new AtomicReference<>();
        AtomicReference<String> receivedPath = new AtomicReference<>();
        AtomicReference<String> receivedBody = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try {
            server.createContext(GamePolicy.MESSAGES_PATH, exchange -> {
                receivedPath.set(exchange.getRequestURI().getPath());
                authHeader.set(exchange.getRequestHeaders().getFirst("Authorization"));
                contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
                receivedBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] response = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                exchange.close();
            });
            server.start();

            UUID accountId = UUID.randomUUID();
            UUID messageId = UUID.randomUUID();
            GamePolicy.ChatArchiveEntry entry =
                    GamePolicy.createChatArchiveEntry(accountId, "Тест сообщения", messageId).orElseThrow();
            String body = "{\"id\":\"" + entry.id() + "\",\"text\":\"" + entry.text()
                    + "\",\"messageId\":\"" + entry.messageId() + "\"}";
            URI uri = URI.create("http://127.0.0.1:" + server.getAddress().getPort() + GamePolicy.MESSAGES_PATH);
            HttpRequest request = HttpRequest.newBuilder(uri)
                    .header("Authorization", "Bearer test-server-key")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                    .build();
            HttpResponse<String> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));

            assertEquals(200, response.statusCode(), "status 200");
            assertEquals(GamePolicy.MESSAGES_PATH, receivedPath.get(), "endpoint path");
            assertEquals("Bearer test-server-key", authHeader.get(), "bearer header");
            assertEquals("application/json", contentType.get(), "content type");
            assertEquals(body, receivedBody.get(), "transmitted body");
        } finally {
            server.stop(0);
        }
    }

    private static void testMixedLoginHttpContracts() throws IOException, InterruptedException {
        String nonce = "fedcba9876543210fedcba9876543210";
        UUID accountId = UUID.fromString("123e4567-e89b-12d3-a456-426614174000");
        UUID profileId = UUID.fromString("223e4567-e89b-12d3-a456-426614174000");
        AtomicReference<String> beginAuth = new AtomicReference<>();
        AtomicReference<String> beginBody = new AtomicReference<>();
        AtomicReference<String> claimAuth = new AtomicReference<>();
        AtomicReference<String> claimBody = new AtomicReference<>();
        AtomicReference<String> resolveAuth = new AtomicReference<>();
        AtomicReference<String> resolveBody = new AtomicReference<>();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try {
            server.createContext(GamePolicy.BEGIN_PATH, exchange -> {
                beginAuth.set(exchange.getRequestHeaders().getFirst("Authorization"));
                beginBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] response = ("{\"nonce\":\"" + nonce + "\"}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                exchange.close();
            });
            server.createContext(GamePolicy.CLAIM_PATH, exchange -> {
                claimAuth.set(exchange.getRequestHeaders().getFirst("Authorization"));
                claimBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] response = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                exchange.close();
            });
            server.createContext(GamePolicy.RESOLVE_PATH, exchange -> {
                resolveAuth.set(exchange.getRequestHeaders().getFirst("Authorization"));
                resolveBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] response = ("{\"id\":\"" + accountId + "\",\"name\":\"MixedUser\",\"profileId\":\""
                        + profileId + "\",\"permissions\":[\"game.join\"],\"roleIds\":[],\"look\":{}}")
                        .getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                exchange.close();
            });
            server.start();

            HttpClient client = HttpClient.newHttpClient();
            String base = "http://127.0.0.1:" + server.getAddress().getPort();

            HttpResponse<String> beginResp = client.send(HttpRequest.newBuilder(URI.create(base + GamePolicy.BEGIN_PATH))
                    .header("Authorization", "Bearer server-key")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString("{}", StandardCharsets.UTF_8))
                    .build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            assertEquals(200, beginResp.statusCode(), "begin status 200");
            assertEquals("Bearer server-key", beginAuth.get(), "begin server bearer");
            assertEquals("{}", beginBody.get(), "begin body");
            assertEquals(Optional.of(nonce), GamePolicy.parseLoginNonce(
                    GamePolicy.LOGIN_NAMESPACE, GamePolicy.LOGIN_CHANNEL_PREFIX + nonce), "channel round-trip");

            String nonceJson = "{\"nonce\":\"" + nonce + "\"}";
            HttpResponse<String> claimResp = client.send(HttpRequest.newBuilder(URI.create(base + GamePolicy.CLAIM_PATH))
                    .header("Authorization", "Bearer game-token")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(nonceJson, StandardCharsets.UTF_8))
                    .build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            assertEquals(200, claimResp.statusCode(), "claim status 200");
            assertEquals("Bearer game-token", claimAuth.get(), "claim game bearer");
            assertEquals(nonceJson, claimBody.get(), "claim body");

            HttpResponse<String> resolveResp = client.send(HttpRequest.newBuilder(URI.create(base + GamePolicy.RESOLVE_PATH))
                    .header("Authorization", "Bearer server-key")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(nonceJson, StandardCharsets.UTF_8))
                    .build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            assertEquals(200, resolveResp.statusCode(), "resolve status 200");
            assertEquals("Bearer server-key", resolveAuth.get(), "resolve server bearer");
            assertEquals(nonceJson, resolveBody.get(), "resolve body");
        } finally {
            server.stop(0);
        }
    }

    private static void testOfficialTextureValidation() {
        UUID profileId = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        String undashed = profileId.toString().replace("-", "");
        String validUrl = "https://textures.minecraft.net/texture/0123456789abcdef";
        String validHttpUrl = "http://textures.minecraft.net/texture/ABCDEF0123";

        assertTrue(GamePolicy.isAllowedOfficialTextureUrl(validUrl), "https textures.minecraft.net accepted");
        assertTrue(GamePolicy.isAllowedOfficialTextureUrl(validHttpUrl), "http textures.minecraft.net accepted");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl(null), "null url rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://evil.example/texture/0123abcd"), "evil host rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://sub.textures.minecraft.net/texture/0123abcd"), "subdomain rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://textures.minecraft.net:8443/texture/0123abcd"), "custom port rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://user@textures.minecraft.net/texture/0123abcd"), "userinfo rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://textures.minecraft.net/texture/0123abcd?x=1"), "query rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://textures.minecraft.net/texture/0123abcd#frag"), "fragment rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://textures.minecraft.net/texture/../../etc/passwd"), "traversal rejected");
        assertFalse(GamePolicy.isAllowedOfficialTextureUrl("https://textures.minecraft.net/texture/not-hex"), "non-hex rejected");

        String sig = Base64.getEncoder().encodeToString("valid-sig".getBytes(StandardCharsets.UTF_8));
        String validValue = Base64.getEncoder().encodeToString(
                ("{\"profileId\":\"" + undashed + "\",\"textures\":{\"SKIN\":{\"url\":\"" + validUrl
                        + "\",\"metadata\":{\"model\":\"slim\"}},\"CAPE\":{\"url\":\"" + validHttpUrl + "\"}}}")
                        .getBytes(StandardCharsets.UTF_8));
        assertTrue(GamePolicy.isValidOfficialTextures(validValue, sig, profileId), "signed valid official textures accepted");
        assertFalse(GamePolicy.isValidOfficialTextures(validValue, "", profileId), "empty signature rejected");
        assertFalse(GamePolicy.isValidOfficialTextures(validValue, null, profileId), "null signature rejected");
        assertFalse(GamePolicy.isValidOfficialTextures(validValue, "not base64!", profileId), "invalid base64 signature rejected");
        assertFalse(GamePolicy.isValidOfficialTextures(validValue, sig, UUID.randomUUID()), "profileId mismatch rejected");

        String badUrlValue = Base64.getEncoder().encodeToString(
                ("{\"profileId\":\"" + undashed + "\",\"textures\":{\"SKIN\":{\"url\":\"https://evil.example/texture/abcd\"}}}")
                        .getBytes(StandardCharsets.UTF_8));
        assertFalse(GamePolicy.isValidOfficialTextures(badUrlValue, sig, profileId), "disallowed texture url rejected");

        String badModelValue = Base64.getEncoder().encodeToString(
                ("{\"profileId\":\"" + undashed + "\",\"textures\":{\"SKIN\":{\"url\":\"" + validUrl
                        + "\",\"metadata\":{\"model\":\"wide\"}}}}").getBytes(StandardCharsets.UTF_8));
        assertFalse(GamePolicy.isValidOfficialTextures(badModelValue, sig, profileId), "invalid skin model rejected");
    }

    private static void testPermissionHandlerAutoSelect() {
        assertEquals(null, MinecraftPermissions.autoSelectHandler(false, "neoforge:default_handler"),
                "unmanaged server never auto-selects");
        assertEquals("mediachat:permissions", MinecraftPermissions.autoSelectHandler(true, "neoforge:default_handler"),
                "managed server opts in from default handler");
        assertEquals("mediachat:permissions", MinecraftPermissions.autoSelectHandler(true, ""),
                "managed server opts in from blank handler");
        assertEquals("mediachat:permissions", MinecraftPermissions.autoSelectHandler(true, null),
                "managed server opts in from null handler");
        assertEquals(null, MinecraftPermissions.autoSelectHandler(true, "mediachat:permissions"),
                "already configured mediachat handler needs no rewrite");
        assertEquals(null, MinecraftPermissions.autoSelectHandler(true, "luckperms:permission_handler"),
                "third-party permission handler preserved");
    }

    private static void testPrivateMessageCommandDetection() {
        assertTrue(GameAccess.isPrivateMessageCommand("msg", null), "msg recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("tell", null), "tell recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("w", null), "w recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("minecraft:msg", null), "minecraft:msg recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("minecraft:tell", null), "minecraft:tell recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("minecraft:w", null), "minecraft:w recognized");
        assertTrue(GameAccess.isPrivateMessageCommand("custom_whisper", "msg"), "redirect to msg recognized");
        assertFalse(GameAccess.isPrivateMessageCommand("tellraw", null), "tellraw not DM");
        assertFalse(GameAccess.isPrivateMessageCommand("say", null), "say not DM");
        assertFalse(GameAccess.isPrivateMessageCommand("me", null), "me not DM");
        assertFalse(GameAccess.isPrivateMessageCommand("mymod:w", null), "unrelated namespaced command not DM");
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) throw new AssertionError("Expected true: " + label);
        passed++;
    }

    private static void assertFalse(boolean condition, String label) {
        if (condition) throw new AssertionError("Expected false: " + label);
        passed++;
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!Objects.equals(expected, actual)) {
            throw new AssertionError(label + ": expected <" + expected + "> but got <" + actual + ">");
        }
        passed++;
    }

    private static void assertThrows(Runnable action, String label) {
        try {
            action.run();
        } catch (IllegalArgumentException expected) {
            passed++;
            return;
        }
        throw new AssertionError("Expected IllegalArgumentException: " + label);
    }
}
