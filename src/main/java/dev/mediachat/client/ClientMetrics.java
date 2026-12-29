package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.sun.management.OperatingSystemMXBean;
import dev.mediachat.game.GameApi;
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
    private static long logOffset = -1;
    private static final Set<String> errors = new LinkedHashSet<>();
    private static volatile boolean enabled;
    private static volatile boolean versionExplicit;
    private static volatile int intervalSeconds = 60;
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
    }

    static void refreshPolicy() {
        if (!GameSession.connectedToNetwork()) { enabled = false; return; }
        String token = GameSession.accessToken();
        if (token == null || token.isBlank()) { enabled = false; return; }
        GameApi.get("/api/metrics/config", token).thenAccept(config -> {
            boolean nextEnabled = config.has("enabled") && config.get("enabled").getAsBoolean();
            int nextInterval = config.has("intervalSeconds")
                    ? Math.max(15, Math.min(3600, config.get("intervalSeconds").getAsInt()))
                    : intervalSeconds;
            synchronized (ClientMetrics.class) {
                boolean turnedOn = !enabled && nextEnabled;
                enabled = nextEnabled;
                intervalSeconds = nextInterval;
                if (turnedOn && nextSend == 0) {
                    nextSend = System.nanoTime() + nextInterval * 1_000_000_000L;
                }
            }
        }).exceptionally(error -> { enabled = false; return null; });
    }

    static synchronized void recordRenderFrame() {
        if (!GameSession.connectedToNetwork()) { lastFrameAt = 0; return; }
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
        if (!enabled || !GameSession.connectedToNetwork()) return;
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

        if (startupMs >= 0 && !startupSent) {
            values.addProperty("startupMs", startupMs);
            startupSent = true;
        }
        if (pingMs >= 0) values.addProperty("pingMs", pingMs);
        if (joinMs >= 0 && !joinSent) {
            values.addProperty("joinMs", joinMs);
            joinSent = true;
        }

        JsonObject body = new JsonObject();
        body.addProperty("version", version);
        body.addProperty("session", SESSION);
        body.add("values", values);
        JsonArray errorList = new JsonArray();
        for (String category : errors) errorList.add(category);
        errors.clear();
        body.add("errors", errorList);

        String token = GameSession.accessToken();
        if (token != null && !token.isBlank() && GameSession.connectedToNetwork()) {
            GameApi.post("/api/metrics/sample", body, token).exceptionally(ignored -> null);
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
        enabled = false;
        nextSend = 0;
        lastFrameAt = 0;
        frameTotalMs = 0;
        frameCount = 0;
        pingMs = -1;
        joinStartedAtMs = 0;
        joinMs = -1;
        joinSent = false;
        errors.clear();
    }

    enum ErrorCategory {
        MIXIN("mixin"), MEMORY("memory"), CLASS_MISSING("class_missing"), NETWORK("network"), OTHER("other");
        private final String value;
        ErrorCategory(String value) { this.value = value; }
    }
}
