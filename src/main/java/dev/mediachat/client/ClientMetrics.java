package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.sun.management.OperatingSystemMXBean;
import dev.mediachat.game.GameApi;
import dev.mediachat.game.MetricsSocket;
import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.LinkedHashSet;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.neoforged.fml.loading.FMLPaths;

final class ClientMetrics {
    private static final String SESSION = UUID.randomUUID().toString();
    private static final long JVM_STARTED_AT_MS = safeJvmStartTime();
    private static final long MAX_FRAME_DELTA_MS = 5_000L;
    private static final long MAX_METRIC_MS = 1_000_000L;
    private static final int MAX_LOG_READ_BYTES = 64 * 1024;
    private static final int MAX_ERRORS = 20;
    private static final Pattern LOG_ENTRY = Pattern.compile(
            "^\\[(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d\\] \\[[^\\]\\r\\n]{1,160}/(?<level>WARN|ERROR|FATAL)\\]");

    private static long nextSend;
    private static long lastFrameAt;
    private static double frameTotalMs;
    private static long frameCount;
    private static long pingMs = -1;
    private static long startupMs = -1;
    private static boolean startupSent;
    private static long joinStartedAtMs;
    private static long joinMs = -1;
    private static boolean joinSent;
    private static long joinGeneration;
    private static long logOffset = -1;
    private static final Set<String> errors = new LinkedHashSet<>();
    private static boolean enabled;
    private static String policyToken;
    private static long policyGeneration;
    private static MetricsSocket socket;
    private static volatile boolean versionExplicit;
    private static int intervalSeconds = 60;
    private static volatile String version = "managed";

    private ClientMetrics() { }

    private static long safeJvmStartTime() {
        try {
            long started = ManagementFactory.getRuntimeMXBean().getStartTime();
            if (started > 0) return started;
        } catch (RuntimeException ignored) { }
        return System.currentTimeMillis();
    }

    static void setVersion(String value) {
        if (value != null && value.matches("[\\w.+-]{1,48}")) {
            version = value;
            versionExplicit = true;
        }
    }

    static void initVersionIfUnset(String value) {
        if (!versionExplicit && value != null && value.matches("[\\w.+-]{1,48}")) {
            version = value;
        }
    }

    static synchronized void markStarted() {
        if (startupMs >= 0) return;
        long elapsed = System.currentTimeMillis() - JVM_STARTED_AT_MS;
        if (elapsed >= 0 && elapsed <= MAX_METRIC_MS) startupMs = elapsed;
    }

    static synchronized void markJoinStart() {
        joinStartedAtMs = System.currentTimeMillis();
        joinMs = -1;
        joinSent = false;
        joinGeneration++;
    }

    static void refreshPolicy() {
        String token = GameSession.connectedToNetwork() ? GameSession.accessToken() : null;
        long request;
        synchronized (ClientMetrics.class) {
            if (!Objects.equals(policyToken, token)) {
                disablePolicy();
                policyToken = token;
            }
            request = ++policyGeneration;
        }
        if (token == null) return;
        GameApi.get("/api/metrics/config", token).whenComplete((config, error) -> applyPolicy(request, token, config));
    }

    private static synchronized void applyPolicy(long request, String token, JsonObject config) {
        if (request != policyGeneration || !token.equals(GameSession.accessToken())) return;
        int nextInterval = enabledInterval(config);
        if (nextInterval == 0) {
            disablePolicy();
            return;
        }
        if (!enabled || intervalSeconds != nextInterval) {
            nextSend = System.nanoTime() + nextInterval * 1_000_000_000L;
        }
        intervalSeconds = nextInterval;
        enabled = true;
    }

    private static int enabledInterval(JsonObject config) {
        if (config == null) return 0;
        try {
            var flag = config.getAsJsonPrimitive("enabled");
            var interval = config.getAsJsonPrimitive("intervalSeconds");
            if (flag == null || !flag.isBoolean() || !flag.getAsBoolean() || interval == null || !interval.isNumber()) return 0;
            int seconds = interval.getAsBigDecimal().intValueExact();
            return seconds >= 15 && seconds <= 3600 ? seconds : 0;
        } catch (RuntimeException ignored) {
            return 0;
        }
    }

    private static void disablePolicy() {
        enabled = false;
        nextSend = 0;
        lastFrameAt = 0;
        frameCount = 0;
        frameTotalMs = 0;
        var old = socket;
        socket = null;
        if (old != null) old.close();
    }

    static synchronized void recordRenderFrame() {
        if (!enabled || !GameSession.connectedToNetwork()) { lastFrameAt = 0; return; }
        long now = System.nanoTime();
        if (lastFrameAt != 0) {
            double deltaMs = (now - lastFrameAt) / 1_000_000.0;
            if (deltaMs > 0 && deltaMs <= MAX_FRAME_DELTA_MS) {
                frameTotalMs += deltaMs;
                frameCount++;
            }
        }
        lastFrameAt = now;
    }

    static synchronized void frame(double fps) {
        recordRenderFrame();
        tick(fps);
    }

    static synchronized void tick(double fps) {
        if (!Double.isFinite(fps) || fps < 0 || fps > 10000) return;
        String token = GameSession.accessToken();
        if (!enabled) return;
        if (token == null || !token.equals(policyToken) || !GameSession.connectedToNetwork()) {
            policyToken = null;
            policyGeneration++;
            disablePolicy();
            return;
        }
        long now = System.nanoTime();
        if (nextSend == 0) {
            nextSend = now + intervalSeconds * 1_000_000_000L;
            return;
        }
        if (now < nextSend) return;
        nextSend = now + intervalSeconds * 1_000_000_000L;
        pollManagedLogCategories();

        double frameMs = frameCount > 0 ? frameTotalMs / frameCount : (fps > 0 ? 1000.0 / fps : -1);
        frameCount = 0;
        frameTotalMs = 0;

        JsonObject values = new JsonObject();
        values.addProperty("fps", round2(fps));
        if (frameMs >= 0 && frameMs <= MAX_METRIC_MS) values.addProperty("frameMs", round2(frameMs));

        double usedMb = Math.max(0.0, (Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory()) / 1048576.0);
        double maxMb = Math.max(0.0, Runtime.getRuntime().maxMemory() / 1048576.0);
        if (usedMb <= MAX_METRIC_MS) values.addProperty("jvmUsedMb", round2(usedMb));
        if (maxMb <= MAX_METRIC_MS) values.addProperty("jvmMaxMb", round2(maxMb));

        double cpuPercent = readProcessCpuPercent();
        if (cpuPercent >= 0) values.addProperty("cpuPercent", round2(cpuPercent));

        boolean sendsStartup = startupMs >= 0 && !startupSent;
        long sentJoin = joinMs >= 0 && !joinSent ? joinGeneration : -1;
        if (sendsStartup) {
            values.addProperty("startupMs", startupMs);
        }
        if (pingMs >= 0) values.addProperty("pingMs", pingMs);
        if (sentJoin >= 0) {
            values.addProperty("joinMs", joinMs);
        }

        JsonObject body = new JsonObject();
        body.addProperty("version", version);
        body.addProperty("session", SESSION);
        String deviceId = installationDeviceId();
        if (deviceId != null) body.addProperty("deviceId", deviceId);
        body.add("values", values);
        JsonArray errorList = new JsonArray();
        for (String category : errors) errorList.add(category);
        errors.clear();
        body.add("errors", errorList);

        if (!token.equals(GameSession.accessToken()) || !GameSession.connectedToNetwork()) return;
        if (socket == null) socket = new MetricsSocket(token);
        var current = socket;
        current.send(body).thenAcceptAsync(status -> sampleAcknowledged(current, status, sendsStartup, sentJoin));
    }

    private static synchronized void sampleAcknowledged(MetricsSocket current, int status, boolean startup, long join) {
        if (current != socket) return;
        if (status == 200) {
            if (startup) startupSent = true;
            if (join == joinGeneration) joinSent = true;
            nextSend = System.nanoTime() + intervalSeconds * 1_000_000_000L;
        } else if (status == 401 || status == 403) {
            policyGeneration++;
            disablePolicy();
        }
    }

    private static String installationDeviceId() {
        var path = net.neoforged.fml.loading.FMLPaths.CONFIGDIR.get().resolve("mediachat-broker.json");
        try {
            if (!java.nio.file.Files.isRegularFile(path) || java.nio.file.Files.size(path) > 65536) return null;
            var config = com.google.gson.JsonParser.parseString(java.nio.file.Files.readString(path)).getAsJsonObject();
            if (!GameApi.origin().resolve("/").equals(java.net.URI.create(config.get("api").getAsString()).resolve("/"))) return null;
            String id = config.get("deviceId").getAsString();
            return id.matches("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}") ? id : null;
        } catch (java.io.IOException | RuntimeException ignored) {
            return null;
        }
    }

    private static double round2(double value) {
        return Math.round(value * 100.0) / 100.0;
    }

    private static double readProcessCpuPercent() {
        try {
            var bean = ManagementFactory.getOperatingSystemMXBean();
            if (bean instanceof OperatingSystemMXBean osBean) {
                double load = osBean.getProcessCpuLoad();
                if (Double.isFinite(load) && load >= 0.0 && load <= 1.0) return load * 100.0;
            }
        } catch (RuntimeException ignored) { }
        return -1.0;
    }

    private static void pollManagedLogCategories() {
        Path gameDir;
        try {
            gameDir = FMLPaths.GAMEDIR.get();
        } catch (Throwable ignored) {
            return;
        }
        if (gameDir == null) return;
        Path logsDir = gameDir.resolve("logs");
        Path logFile = logsDir.resolve("latest.log");
        try {
            if (Files.isSymbolicLink(logsDir) || Files.isSymbolicLink(logFile)
                    || !Files.isRegularFile(logFile, LinkOption.NOFOLLOW_LINKS)) return;
            try (FileChannel channel = FileChannel.open(logFile, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
                long size = channel.size();
                if (logOffset < 0) {
                    logOffset = Math.max(0L, size - MAX_LOG_READ_BYTES);
                } else if (size < logOffset) {
                    logOffset = 0L;
                }
                long available = size - logOffset;
                if (available <= 0) return;
                int toRead = (int) Math.min(available, MAX_LOG_READ_BYTES);
                if (available > MAX_LOG_READ_BYTES) {
                    logOffset = size - MAX_LOG_READ_BYTES;
                }
                ByteBuffer buffer = ByteBuffer.allocate(toRead);
                channel.position(logOffset);
                int read = 0;
                while (read < toRead) {
                    int chunk = channel.read(buffer);
                    if (chunk <= 0) break;
                    read += chunk;
                }
                if (read <= 0) return;
                byte[] bytes = new byte[read];
                buffer.flip();
                buffer.get(bytes);
                int lastNewline = -1;
                for (int i = bytes.length - 1; i >= 0; i--) {
                    if (bytes[i] == '\n') { lastNewline = i; break; }
                }
                if (lastNewline < 0) return;
                logOffset += lastNewline + 1L;
                String text = new String(bytes, 0, lastNewline + 1, StandardCharsets.UTF_8);
                for (String line : text.split("\n")) {
                    ErrorCategory category = classifyLogLine(line);
                    if (category != null) error(category);
                }
            }
        } catch (IOException | RuntimeException ignored) { }
    }

    static ErrorCategory classifyLogLine(String line) {
        if (line == null || line.isEmpty()) return null;
        Matcher matcher = LOG_ENTRY.matcher(line);
        if (!matcher.find()) return null;
        if (line.contains("OutOfMemoryError")) return ErrorCategory.MEMORY;
        if (line.contains("ClassNotFoundException") || line.contains("NoClassDefFoundError")) return ErrorCategory.CLASS_MISSING;
        if (line.contains("Mixin")) return ErrorCategory.MIXIN;
        if (line.contains("ConnectException") || line.contains("SocketTimeoutException")
                || line.contains("UnknownHostException") || line.contains("SocketException")
                || line.contains("SSLException")) return ErrorCategory.NETWORK;
        String level = matcher.group("level");
        if ("ERROR".equals(level) || "FATAL".equals(level) || line.contains("Exception")) return ErrorCategory.OTHER;
        return null;
    }

    static synchronized void ping(long value) { if (value >= 0 && value <= 60000) pingMs = value; }
    static synchronized void error(ErrorCategory category) { if (category != null && errors.size() < MAX_ERRORS) errors.add(category.value); }
    static synchronized void joined() {
        if (!GameSession.connectedToNetwork()) return;
        if (joinStartedAtMs > 0) {
            long elapsed = System.currentTimeMillis() - joinStartedAtMs;
            if (elapsed >= 0 && elapsed <= MAX_METRIC_MS) {
                joinMs = elapsed;
                joinSent = false;
            }
        }
    }
    static synchronized void disconnected() {
        policyGeneration++;
        policyToken = null;
        disablePolicy();
        pingMs = -1;
        joinStartedAtMs = 0;
        joinMs = -1;
        joinSent = false;
        joinGeneration++;
        errors.clear();
    }

    enum ErrorCategory {
        MIXIN("mixin"), MEMORY("memory"), CLASS_MISSING("class_missing"), NETWORK("network"), OTHER("other");
        private final String value;
        ErrorCategory(String value) { this.value = value; }
    }
}
