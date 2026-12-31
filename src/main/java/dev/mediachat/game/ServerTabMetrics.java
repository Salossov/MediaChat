package dev.mediachat.game;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.concurrent.TimeUnit;

@EventBusSubscriber(modid = "mediachat")
public final class ServerTabMetrics {
    private static final Logger LOGGER = LoggerFactory.getLogger(ServerTabMetrics.class);
    private static final String SERVER_KEY = System.getenv("MEDIA_CHAT_SERVER_KEY");
    private static final String SERVER_ID = normalizeServerId(System.getenv().getOrDefault("MEDIA_CHAT_SERVER_ID", "main"));
    private static final boolean ENV_METRICS = Boolean.parseBoolean(
            System.getenv().getOrDefault("MEDIA_CHAT_TAB_METRICS", "false"));
    private static final String DEFAULT_METRICS_FORMAT = "TPS {tps}, MSPT {mspt}, {used} / {allocated}";
    private static final long SAMPLE_INTERVAL_NANOS = TimeUnit.SECONDS.toNanos(15);
    private static final long SETTINGS_INTERVAL_NANOS = TimeUnit.SECONDS.toNanos(15);
    private static volatile MinecraftServer activeServer;
    private static volatile Sample latestSample;
    private static String tabHeader = "";
    private static String tabFooter = "";
    private static String tabMetricsFormat;
    private static long nextSample;
    private static long nextSettingsFetch;
    private static long lastSampleAt;
    private static long gameTicksSinceSample;
    private static boolean settingsRequestInFlight;

    private ServerTabMetrics() {}

    @SubscribeEvent
    public static void onServerStarted(ServerStartedEvent event) {
        MinecraftServer server = event.getServer();
        if (!enabled(server)) return;
        activeServer = server;
        long now = System.nanoTime();
        lastSampleAt = now;
        gameTicksSinceSample = 0;
        latestSample = sample(server, 0L, 0L);
        nextSample = now + SAMPLE_INTERVAL_NANOS;
        nextSettingsFetch = now;
        pollSettings(server);
    }

    @SubscribeEvent
    public static void onServerTick(ServerTickEvent.Post event) {
        MinecraftServer server = event.getServer();
        if (!enabled(server) || activeServer != server) return;
        long now = System.nanoTime();
        var tickRate = server.tickRateManager();
        if (!tickRate.isFrozen() && tickRate.runsNormally()) gameTicksSinceSample++;
        if (now >= nextSample) {
            nextSample = now + SAMPLE_INTERVAL_NANOS;
            latestSample = sample(server, gameTicksSinceSample, now - lastSampleAt);
            gameTicksSinceSample = 0;
            lastSampleAt = now;
            sendToAll(server);
        }
        if (now >= nextSettingsFetch) {
            nextSettingsFetch = now + SETTINGS_INTERVAL_NANOS;
            pollSettings(server);
        }
    }

    @SubscribeEvent
    public static void onPlayerLoggedIn(PlayerEvent.PlayerLoggedInEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player) || !enabled(player.server)) return;
        if (activeServer != player.server) {
            activeServer = player.server;
            long now = System.nanoTime();
            lastSampleAt = now;
            gameTicksSinceSample = 0;
            latestSample = sample(player.server, 0L, 0L);
            nextSample = now + SAMPLE_INTERVAL_NANOS;
            nextSettingsFetch = now;
        }
        sendTo(player);
    }

    @SubscribeEvent
    public static void onServerStopping(ServerStoppingEvent event) {
        if (activeServer != event.getServer()) return;
        activeServer = null;
        latestSample = null;
        settingsRequestInFlight = false;
        tabHeader = "";
        tabFooter = "";
        tabMetricsFormat = null;
    }

    private static boolean enabled(MinecraftServer server) {
        return server.isDedicatedServer();
    }

    private static Sample sample(MinecraftServer server, long gameTicks, long elapsedNanos) {
        double mspt = Math.max(0.0, server.getAverageTickTimeNanos() / 1_000_000.0);
        var tickRate = server.tickRateManager();
        double tps = tickRate.isFrozen() ? 0.0 : elapsedNanos <= 0L
                ? tickRate.tickrate() : gameTicks * 1_000_000_000.0 / elapsedNanos;
        Runtime runtime = Runtime.getRuntime();
        long allocated = runtime.totalMemory();
        long used = Math.max(0L, allocated - runtime.freeMemory());
        return new Sample(tps, mspt, used, allocated);
    }

    private static void pollSettings(MinecraftServer server) {
        if (SERVER_KEY == null || SERVER_KEY.isBlank() || settingsRequestInFlight) return;
        settingsRequestInFlight = true;
        GameApi.get("/api/game/servers/" + SERVER_ID + "/tab", SERVER_KEY).whenComplete((response, error) ->
                server.execute(() -> {
                    settingsRequestInFlight = false;
                    if (activeServer != server || error != null || response == null) {
                        if (error != null) LOGGER.debug("MediaChat TAB settings request failed", error);
                        return;
                    }
                    tabHeader = readText(response, "tabHeader", GamePayloads.TabStatus.MAX_HEADER_CHARS, 8, "");
                    tabFooter = readText(response, "tabFooter", GamePayloads.TabStatus.MAX_FOOTER_CHARS, 8, "");
                    tabMetricsFormat = readMetricsFormat(response.get("tabMetricsFormat"));
                    sendToAll(server);
                }));
    }

    private static String readMetricsFormat(JsonElement value) {
        if (value == null || value.isJsonNull()) return null;
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) return null;
        return singleLine(value.getAsString(), GamePayloads.TabStatus.MAX_METRICS_CHARS);
    }

    private static String readText(JsonObject object, String key, int maxLength, int maxLines, String fallback) {
        JsonElement value = object.get(key);
        if (value == null || value.isJsonNull()) return fallback;
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) return fallback;
        String text = value.getAsString().replace("\r", "");
        StringBuilder bounded = new StringBuilder();
        int lines = 1;
        int index = 0;
        int codePoints = 0;
        while (index < text.length() && codePoints < maxLength) {
            int point = text.codePointAt(index);
            if (point == '\n' && lines >= maxLines) break;
            bounded.appendCodePoint(point);
            if (point == '\n') lines++;
            index += Character.charCount(point);
            codePoints++;
        }
        return bounded.toString();
    }

    private static String singleLine(String value, int maxLength) {
        String normalized = value.replace('\r', ' ').replace('\n', ' ');
        int count = normalized.codePointCount(0, normalized.length());
        if (count <= maxLength) return normalized;
        return normalized.substring(0, normalized.offsetByCodePoints(0, maxLength));
    }

    private static String renderMetrics() {
        Sample sample = latestSample;
        String format = tabMetricsFormat == null ? (ENV_METRICS ? DEFAULT_METRICS_FORMAT : "") : tabMetricsFormat;
        if (format.isEmpty() || sample == null) return "";
        String text = format.replace("{tps}", String.format(java.util.Locale.ROOT, "%.1f", sample.tps()))
                .replace("{mspt}", String.format(java.util.Locale.ROOT, "%.1f", sample.mspt()))
                .replace("{used}", formatMebibytes(sample.usedMemory()))
                .replace("{allocated}", formatMebibytes(sample.allocatedMemory()));
        return singleLine(text, GamePayloads.TabStatus.MAX_METRICS_CHARS);
    }

    private static String formatMebibytes(long bytes) {
        return Math.max(0L, Math.round(bytes / (1024.0 * 1024.0))) + " MiB";
    }

    private static String normalizeServerId(String value) {
        return value != null && value.matches("[a-z0-9][a-z0-9_-]{0,47}") ? value : "main";
    }

    private static void sendToAll(MinecraftServer server) {
        for (ServerPlayer player : server.getPlayerList().getPlayers()) sendTo(player);
    }

    private static void sendTo(ServerPlayer player) {
        Sample sample = latestSample;
        boolean metricsEnabled = tabMetricsFormat == null ? ENV_METRICS : !tabMetricsFormat.isEmpty();
        String metrics = renderMetrics();
        GamePayloads.TabStatus status = new GamePayloads.TabStatus(tabHeader, tabFooter, metricsEnabled,
                metricsEnabled && sample != null, metrics);
        if (player.connection.hasChannel(GamePayloads.TabStatus.TYPE)) player.connection.send(status);
    }

    private record Sample(double tps, double mspt, long usedMemory, long allocatedMemory) {}
}
