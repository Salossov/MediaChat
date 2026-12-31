package dev.mediachat.client;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.mediachat.game.GameApi;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

final class BrokerBridge {
    private static final Logger LOGGER = LoggerFactory.getLogger(BrokerBridge.class);
    private static final Path CONFIG = net.minecraft.client.Minecraft.getInstance().gameDirectory.toPath()
            .resolve("config").resolve("mediachat-broker.json");

    private BrokerBridge() { }

    static boolean configured() {
        return Files.isRegularFile(CONFIG);
    }

    static List<String> configuredServers() {
        if (!configured()) {
            String server = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
            return server == null || server.isBlank() ? List.of() : List.of(server);
        }
        try {
            var servers = readConfig().getAsJsonArray("trustedServers");
            if (servers == null) return List.of();
            List<String> addresses = new ArrayList<>();
            for (var entry : servers) {
                if (entry.isJsonPrimitive() && entry.getAsJsonPrimitive().isString()) {
                    addresses.add(entry.getAsString());
                }
            }
            return addresses;
        } catch (IOException | RuntimeException failure) {
            LOGGER.warn("MediaChat: unable to read configured servers ({})", failure.getClass().getSimpleName());
            return List.of();
        }
    }

    private static JsonObject readConfig() throws IOException {
        if (Files.size(CONFIG) > 65536) throw new IOException("Invalid broker config");
        JsonObject config = JsonParser.parseString(Files.readString(CONFIG)).getAsJsonObject();
        if (config.get("version").getAsInt() != 1 || !GameApi.origin().toString().replaceAll("/$", "")
                .equals(config.get("api").getAsString().replaceAll("/$", ""))) {
            throw new IOException("Broker network configuration does not match this game API");
        }
        return config;
    }

    static CompletableFuture<JsonObject> login() {
        try {
            JsonObject config = readConfig();
            String server = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
            if ((server == null || server.isBlank()) && config.getAsJsonArray("trustedServers").size() == 1)
                server = config.getAsJsonArray("trustedServers").get(0).getAsString();
            if (server == null || server.isBlank()) throw new IOException("Choose a trusted MediaChat server first");
            server = server.strip().toLowerCase(java.util.Locale.ROOT);
            return request(config, server, nonce()).thenCompose(token -> GameApi.get("/api/me", token).thenApply(user -> {
                user.addProperty("_gameToken", token);
                return user;
            }));
        } catch (Exception failure) {
            return CompletableFuture.failedFuture(failure);
        }
    }

    static String trustedServer(SocketAddress remote) {
        if (!(remote instanceof InetSocketAddress address) || address.isUnresolved()) return null;
        if (!Files.isRegularFile(CONFIG)) return null;
        try {
            JsonObject config = JsonParser.parseString(Files.readString(CONFIG)).getAsJsonObject();
            var trustedServers = config.getAsJsonArray("trustedServers");
            if (trustedServers == null) return null;
            for (var entry : trustedServers) {
                if (entry == null || !entry.isJsonPrimitive() || !entry.getAsJsonPrimitive().isString()) continue;
                String server = entry.getAsString();
                if (GameTicketClient.matchesServer(server, remote)) return server.toLowerCase(java.util.Locale.ROOT);
            }
        } catch (Exception failure) {
            LOGGER.warn("MediaChat: failed to read broker config for trust check ({})", failure.getClass().getSimpleName());
        }
        return null;
    }

    static String describeTrustFailure(SocketAddress remote) {
        if (!(remote instanceof InetSocketAddress address) || address.isUnresolved()) {
            return "remote address unresolved";
        }
        if (!Files.isRegularFile(CONFIG)) {
            return "broker config missing";
        }
        try {
            JsonObject config = JsonParser.parseString(Files.readString(CONFIG)).getAsJsonObject();
            if (!config.has("version") || config.get("version").getAsInt() != 1) {
                return "broker config version mismatch";
            }
            var trustedServers = config.getAsJsonArray("trustedServers");
            if (trustedServers == null || trustedServers.isEmpty()) {
                return "broker trustedServers is empty";
            }
            List<String> entries = new ArrayList<>();
            for (var entry : trustedServers) {
                if (entry != null && entry.isJsonPrimitive() && entry.getAsJsonPrimitive().isString()) {
                    entries.add(entry.getAsString());
                }
            }
            return "remote " + GameTicketClient.formatRemote(remote) + " not in trustedServers " + entries;
        } catch (Exception failure) {
            return "broker config unreadable: " + failure.getClass().getSimpleName();
        }
    }

    static CompletableFuture<String> requestSession(String server, String challengeNonce) {
        try {
            return request(readConfig(), server, challengeNonce);
        } catch (Exception failure) {
            return CompletableFuture.failedFuture(failure);
        }
    }

    private static String nonce() {
        byte[] random = new byte[16];
        new SecureRandom().nextBytes(random);
        return HexFormat.of().formatHex(random);
    }

    private static CompletableFuture<String> request(JsonObject config, String server, String nonce) {
        try {
            final String trustedServer = server.strip().toLowerCase(java.util.Locale.ROOT);
            boolean trusted = config.getAsJsonArray("trustedServers").asList().stream()
                    .anyMatch(value -> value.getAsString().equalsIgnoreCase(trustedServer));
            if (!trusted) throw new IOException("Game server is not part of the configured MediaChat network");
            JsonObject request = new JsonObject();
            request.addProperty("server", trustedServer);
            request.addProperty("nonce", nonce);
            String instanceKey = config.get("instanceKey").getAsString();
            if (!instanceKey.matches("[a-f0-9]{32}")) throw new IOException("Invalid game instance binding");
            request.addProperty("instanceKey", instanceKey);
            String pipe = config.get("pipe").getAsString();
            if (!pipe.matches("MediaChat\\.Broker\\.[a-f0-9]{32}")) throw new IOException("Invalid local broker name");
            final String address = "\\\\.\\pipe\\" + pipe;
            return CompletableFuture.supplyAsync(() -> {
                try (RandomAccessFile channel = new RandomAccessFile(address, "rw")) {
                    channel.write((request + "\n").getBytes(StandardCharsets.UTF_8));
                    String replyText = channel.readLine();
                    if (replyText == null || replyText.length() > 4096) throw new IOException("Local broker did not respond");
                    return JsonParser.parseString(new String(replyText.getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8)).getAsJsonObject();
                } catch (IOException failure) {
                    throw new CompletionException(failure);
                }
            }).orTimeout(5, TimeUnit.SECONDS).thenCompose(reply -> {
                if (!reply.has("ok") || !reply.get("ok").getAsBoolean()
                        || !config.get("networkId").getAsString().equals(reply.get("networkId").getAsString())) {
                    return CompletableFuture.failedFuture(new IOException("Local broker rejected the game request"));
                }
                JsonObject redeem = new JsonObject();
                redeem.addProperty("code", reply.get("code").getAsString());
                redeem.addProperty("nonce", nonce);
                redeem.addProperty("server", trustedServer);
                return GameApi.post("/api/broker/redeem", redeem, null).thenApply(result -> {
                String token = GameApi.string(result.get("token"));
                if (token.isBlank() || token.length() > 256) throw new IllegalArgumentException("Invalid broker game token");
                return token;
                });
            });
        } catch (Exception failure) {
            return CompletableFuture.failedFuture(failure);
        }
    }
}
