package dev.mediachat.game;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import net.minecraft.advancements.AdvancementHolder;
import net.minecraft.advancements.DisplayInfo;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.Level;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.ServerChatEvent;
import net.neoforged.neoforge.event.entity.living.LivingDeathEvent;
import net.neoforged.neoforge.event.entity.player.AdvancementEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.level.BlockEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@EventBusSubscriber(modid = "mediachat")
public final class ServerStats {
    private static final Logger LOGGER = LoggerFactory.getLogger(ServerStats.class);
    private static final String SERVER_KEY = System.getenv("MEDIA_CHAT_SERVER_KEY");
    private static final Pattern VALID_SERVER_ID = Pattern.compile("^[a-z0-9][a-z0-9_-]{0,47}$");
    private static final String SERVER_ID = normalizeServerId(System.getenv().getOrDefault("MEDIA_CHAT_SERVER_ID", "main"));

    static String serverId() {
        return SERVER_ID;
    }
    private static final long MIN_HEARTBEAT_GAP_NANOS = TimeUnit.SECONDS.toNanos(2);
    private static final long FLUSH_INTERVAL_NANOS = TimeUnit.SECONDS.toNanos(15);
    private static final long DISTANCE_SAMPLE_NANOS = TimeUnit.SECONDS.toNanos(1);
    private static final int MAX_PENDING_PLAYERS = 500;
    private static final int MAX_PENDING_ACHIEVEMENTS = 64;
    private static final int MAX_RETRY_BATCHES = 16;
    private static final double MAX_STEP_BLOCKS = 32.0;

    private static final Map<UUID, PlayerDelta> PENDING = new HashMap<>();
    private static final Map<UUID, LastPos> POSITIONS = new HashMap<>();
    private static final Deque<PendingBatch> RETRY_QUEUE = new ArrayDeque<>();

    private static volatile long heartbeatIntervalNanos = TimeUnit.SECONDS.toNanos(15);
    private static volatile boolean trackStats = true;
    private static volatile boolean trackAchievements = true;
    private static long nextHeartbeat;
    private static long lastHeartbeatSent;
    private static long nextFlush;
    private static long nextDistanceSample;
    private static long lastServerTs;
    private static boolean heartbeatDirty;
    private static boolean heartbeatInFlight;
    private static boolean flushInFlight;

    private ServerStats() {
    }

    @SubscribeEvent
    public static void onServerStarted(ServerStartedEvent event) {
        MinecraftServer server = event.getServer();
        if (!isEnabled(server)) return;
        long now = System.nanoTime();
        nextHeartbeat = now;
        lastHeartbeatSent = now - MIN_HEARTBEAT_GAP_NANOS;
        nextFlush = now + FLUSH_INTERVAL_NANOS;
        nextDistanceSample = now + DISTANCE_SAMPLE_NANOS;
        sendHeartbeat(server, false);
        var icons = new LinkedHashSet<ResourceLocation>();
        for (var advancement : server.getAdvancements().getAllAdvancements()) {
            if (advancement.id().getPath().startsWith("recipes/")) continue;
            advancement.value().display().ifPresent(display -> {
                if (!display.getIcon().isEmpty())
                    icons.add(BuiltInRegistries.ITEM.getKey(display.getIcon().getItem()));
            });
        }
        AchievementIcons.publish(icons, SERVER_KEY);
    }

    @SubscribeEvent
    public static void onServerStopping(ServerStoppingEvent event) {
        MinecraftServer server = event.getServer();
        if (!isEnabled(server)) return;
        flushPending(server, true);
        sendHeartbeat(server, true);
        POSITIONS.clear();
        PENDING.clear();
        RETRY_QUEUE.clear();
    }

    @SubscribeEvent
    public static void onServerTick(ServerTickEvent.Post event) {
        MinecraftServer server = event.getServer();
        if (!isEnabled(server)) return;
        long now = System.nanoTime();
        if (now - nextDistanceSample >= 0) {
            nextDistanceSample = now + DISTANCE_SAMPLE_NANOS;
            sampleDistances(server);
        }
        boolean dueInterval = now - nextHeartbeat >= 0;
        boolean dueDirty = heartbeatDirty && now - lastHeartbeatSent >= MIN_HEARTBEAT_GAP_NANOS;
        if (!heartbeatInFlight && (dueInterval || dueDirty)) {
            sendHeartbeat(server, false);
        }
        if (!flushInFlight && now - nextFlush >= 0) {
            nextFlush = now + FLUSH_INTERVAL_NANOS;
            flushPending(server, false);
        }
    }

    @SubscribeEvent
    public static void onPlayerLoggedIn(PlayerEvent.PlayerLoggedInEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player) || !isEnabled(player.server)) return;
        POSITIONS.put(player.getUUID(), LastPos.of(player));
        heartbeatDirty = true;
    }

    @SubscribeEvent
    public static void onPlayerLoggedOut(PlayerEvent.PlayerLoggedOutEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player) || !isEnabled(player.server)) return;
        sampleDistanceForPlayer(player);
        POSITIONS.remove(player.getUUID());
        heartbeatDirty = true;
        if (!flushInFlight && !PENDING.isEmpty()) {
            flushPending(player.server, false);
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onChat(ServerChatEvent event) {
        ServerPlayer player = event.getPlayer();
        if (event.isCanceled() || !isEnabled(player.server) || !trackStats) return;
        delta(player.getUUID()).messagesCount++;
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onBlockBreak(BlockEvent.BreakEvent event) {
        if (event.isCanceled() || !(event.getPlayer() instanceof ServerPlayer player)) return;
        if (!isEnabled(player.server) || !trackStats) return;
        delta(player.getUUID()).blocksBroken++;
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onBlockPlace(BlockEvent.EntityPlaceEvent event) {
        if (event.isCanceled() || !(event.getEntity() instanceof ServerPlayer player)) return;
        if (!isEnabled(player.server) || !trackStats) return;
        delta(player.getUUID()).blocksPlaced++;
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onLivingDeath(LivingDeathEvent event) {
        if (event.isCanceled()) return;
        if (event.getEntity() instanceof ServerPlayer dead) {
            if (isEnabled(dead.server) && trackStats) {
                delta(dead.getUUID()).deaths++;
            }
        }
        if (event.getSource().getEntity() instanceof ServerPlayer killer && event.getEntity() != killer) {
            if (isEnabled(killer.server) && trackStats) {
                delta(killer.getUUID()).mobsKilled++;
            }
        }
    }

    @SubscribeEvent
    public static void onItemCrafted(PlayerEvent.ItemCraftedEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player)) return;
        if (!isEnabled(player.server) || !trackStats) return;
        int count = Math.max(1, Math.min(64, event.getCrafting().getCount()));
        delta(player.getUUID()).itemsCrafted += count;
    }

    @SubscribeEvent
    public static void onAdvancementEarn(AdvancementEvent.AdvancementEarnEvent event) {
        if (!(event.getEntity() instanceof ServerPlayer player)) return;
        if (!isEnabled(player.server) || !trackAchievements) return;
        AdvancementHolder holder = event.getAdvancement();
        String path = holder.id().getPath();
        if (path.startsWith("recipes/")) return;
        var optionalDisplay = holder.value().display();
        if (optionalDisplay.isEmpty()) return;
        DisplayInfo display = optionalDisplay.get();
        String title = sanitizeTitle(display.getTitle().getString());
        if (title.isEmpty()) return;
        String category = categoryFromPath(path);
        String iconItem = null;
        if (!display.getIcon().isEmpty()) {
            var itemKey = BuiltInRegistries.ITEM.getKey(display.getIcon().getItem());
            if (itemKey != null) {
                iconItem = itemKey.toString();
            }
        }
        PlayerDelta playerDelta = delta(player.getUUID());
        if (playerDelta.achievements.size() < MAX_PENDING_ACHIEVEMENTS) {
            playerDelta.achievements.add(new EarnedAchievement(
                    holder.id().toString(), title, category, System.currentTimeMillis(), iconItem));
        }
    }

    private static void sendHeartbeat(MinecraftServer server, boolean stopping) {
        long nowNanos = System.nanoTime();
        lastHeartbeatSent = nowNanos;
        nextHeartbeat = nowNanos + heartbeatIntervalNanos;
        heartbeatDirty = false;
        heartbeatInFlight = !stopping;

        JsonObject payload = new JsonObject();
        payload.addProperty("serverId", SERVER_ID);
        long sentAt = Math.max(System.currentTimeMillis(), lastServerTs + 1);
        lastServerTs = sentAt;
        payload.addProperty("sentAt", sentAt);
        payload.addProperty("stopping", stopping);
        payload.addProperty("version", server.getServerVersion());
        payload.addProperty("maxPlayers", Math.max(1, Math.min(1000, server.getMaxPlayers())));

        double mspt = stopping ? 0.0 : server.getAverageTickTimeNanos() / 1_000_000.0;
        double tps = stopping ? 0.0 : (mspt <= 0.0 ? 20.0 : Math.min(20.0, 1000.0 / mspt));
        payload.addProperty("mspt", Math.max(0.0, Math.min(60000.0, mspt)));
        payload.addProperty("tps", Math.max(0.0, Math.min(20.0, tps)));

        JsonArray profileIds = new JsonArray();
        if (!stopping) {
            for (ServerPlayer player : server.getPlayerList().getPlayers()) {
                profileIds.add(player.getUUID().toString());
            }
        }
        payload.addProperty("onlineCount", profileIds.size());
        payload.add("profileIds", profileIds);

        var future = GameApi.post("/api/game/servers/heartbeat", payload, SERVER_KEY);
        if (stopping) {
            try {
                future.get(3, TimeUnit.SECONDS);
            } catch (Exception e) {
                LOGGER.warn("MediaChat: не удалось отправить финальный сигнал сервера.");
            }
            return;
        }
        future.whenComplete((response, error) -> server.execute(() -> {
            heartbeatInFlight = false;
            if (error != null) {
                LOGGER.warn("MediaChat: не удалось отправить сигнал сервера {}.", SERVER_ID);
                return;
            }
            if (response != null && response.has("settings") && response.get("settings").isJsonObject()) {
                applySettings(response.getAsJsonObject("settings"));
            }
        }));
    }

    private static void applySettings(JsonObject settings) {
        if (settings.has("heartbeatIntervalSec") && settings.get("heartbeatIntervalSec").isJsonPrimitive()) {
            int sec = Math.max(5, Math.min(120, settings.get("heartbeatIntervalSec").getAsInt()));
            heartbeatIntervalNanos = TimeUnit.SECONDS.toNanos(sec);
        }
        if (settings.has("trackStats") && settings.get("trackStats").isJsonPrimitive()) {
            trackStats = settings.get("trackStats").getAsBoolean();
        }
        if (settings.has("trackAchievements") && settings.get("trackAchievements").isJsonPrimitive()) {
            trackAchievements = settings.get("trackAchievements").getAsBoolean();
        }
    }

    private static void flushPending(MinecraftServer server, boolean sync) {
        PendingBatch batch = RETRY_QUEUE.pollFirst();
        if (batch == null) {
            if (PENDING.isEmpty()) return;
            batch = drainToBatch();
            if (batch == null) return;
        }
        flushInFlight = !sync;
        PendingBatch current = batch;
        var future = GameApi.post("/api/game/servers/stats", current.payload(), SERVER_KEY);
        if (sync) {
            try {
                future.get(3, TimeUnit.SECONDS);
            } catch (Exception e) {
                LOGGER.warn("MediaChat: не удалось отправить статистику при остановке сервера.");
            }
            return;
        }
        future.whenComplete((ignored, error) -> server.execute(() -> {
            flushInFlight = false;
            if (error != null) {
                if (RETRY_QUEUE.size() < MAX_RETRY_BATCHES) {
                    RETRY_QUEUE.addLast(current);
                }
                LOGGER.warn("MediaChat: не удалось отправить статистику {}, повтор позже.", current.eventId());
            }
        }));
    }

    private static PendingBatch drainToBatch() {
        JsonArray players = new JsonArray();
        for (var entry : PENDING.entrySet()) {
            PlayerDelta d = entry.getValue();
            if (d.isEmpty()) continue;
            JsonObject row = new JsonObject();
            row.addProperty("profileId", entry.getKey().toString());
            if (d.messagesCount > 0) row.addProperty("messagesCount", Math.min(10000, d.messagesCount));
            if (d.blocksBroken > 0) row.addProperty("blocksBroken", Math.min(10000, d.blocksBroken));
            if (d.blocksPlaced > 0) row.addProperty("blocksPlaced", Math.min(10000, d.blocksPlaced));
            if (d.mobsKilled > 0) row.addProperty("mobsKilled", Math.min(10000, d.mobsKilled));
            if (d.deaths > 0) row.addProperty("deaths", Math.min(10000, d.deaths));
            if (d.itemsCrafted > 0) row.addProperty("itemsCrafted", Math.min(10000, d.itemsCrafted));
            if (d.distanceCm > 0) row.addProperty("distanceCm", Math.min(50_000_000, d.distanceCm));
            if (!d.achievements.isEmpty()) {
                JsonArray achs = new JsonArray();
                for (EarnedAchievement ach : d.achievements) {
                    JsonObject obj = new JsonObject();
                    obj.addProperty("key", ach.key());
                    obj.addProperty("title", ach.title());
                    obj.addProperty("category", ach.category());
                    obj.addProperty("earnedAt", ach.earnedAt());
                    if (ach.iconItem() != null && !ach.iconItem().isEmpty()) {
                        obj.addProperty("iconItem", ach.iconItem());
                    }
                    achs.add(obj);
                }
                row.add("achievements", achs);
            }
            players.add(row);
        }
        PENDING.clear();
        if (players.isEmpty()) return null;
        String eventId = SERVER_ID + "-" + UUID.randomUUID();
        JsonObject payload = new JsonObject();
        payload.addProperty("serverId", SERVER_ID);
        payload.addProperty("eventId", eventId);
        payload.add("players", players);
        return new PendingBatch(eventId, payload);
    }

    private static void sampleDistances(MinecraftServer server) {
        if (!trackStats) return;
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            sampleDistanceForPlayer(player);
        }
    }

    private static void sampleDistanceForPlayer(ServerPlayer player) {
        UUID uuid = player.getUUID();
        LastPos current = LastPos.of(player);
        LastPos previous = POSITIONS.put(uuid, current);
        if (previous == null || !previous.dimension.equals(current.dimension)) return;
        double dx = current.x - previous.x;
        double dy = current.y - previous.y;
        double dz = current.z - previous.z;
        double blocks = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (blocks > 0.05 && blocks <= MAX_STEP_BLOCKS) {
            int cm = (int) Math.round(blocks * 100.0);
            if (cm > 0) delta(uuid).distanceCm += cm;
        }
    }

    private static PlayerDelta delta(UUID uuid) {
        PlayerDelta existing = PENDING.get(uuid);
        if (existing != null) return existing;
        if (PENDING.size() >= MAX_PENDING_PLAYERS) {
            return new PlayerDelta();
        }
        PlayerDelta created = new PlayerDelta();
        PENDING.put(uuid, created);
        return created;
    }

    private static String categoryFromPath(String path) {
        int slash = path.indexOf('/');
        String prefix = slash > 0 ? path.substring(0, slash) : path;
        return switch (prefix) {
            case "story", "nether", "end", "adventure", "husbandry" -> prefix;
            default -> "general";
        };
    }

    private static String sanitizeTitle(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        StringBuilder out = new StringBuilder(Math.min(raw.length(), 120));
        int count = 0;
        for (int i = 0; i < raw.length() && count < 120; ) {
            int cp = raw.codePointAt(i);
            i += Character.charCount(cp);
            if (Character.isISOControl(cp) || cp == '\u00A7' || Character.getType(cp) == Character.FORMAT) continue;
            out.appendCodePoint(cp);
            count++;
        }
        return out.toString().strip();
    }

    private static String normalizeServerId(String raw) {
        String id = raw == null ? "main" : raw.trim().toLowerCase();
        return VALID_SERVER_ID.matcher(id).matches() ? id : "main";
    }

    private static boolean isEnabled(MinecraftServer server) {
        return server != null && GamePolicy.isServerIntegrationEnabled(server.isDedicatedServer(), SERVER_KEY);
    }

    private record LastPos(ResourceKey<Level> dimension, double x, double y, double z) {
        static LastPos of(ServerPlayer player) {
            return new LastPos(player.level().dimension(), player.getX(), player.getY(), player.getZ());
        }
    }

    private record EarnedAchievement(String key, String title, String category, long earnedAt, String iconItem) {
    }

    private record PendingBatch(String eventId, JsonObject payload) {
    }

    private static final class PlayerDelta {
        int messagesCount;
        int blocksBroken;
        int blocksPlaced;
        int mobsKilled;
        int deaths;
        int itemsCrafted;
        int distanceCm;
        final List<EarnedAchievement> achievements = new ArrayList<>();

        boolean isEmpty() {
            return messagesCount == 0 && blocksBroken == 0 && blocksPlaced == 0
                    && mobsKilled == 0 && deaths == 0 && itemsCrafted == 0
                    && distanceCm == 0 && achievements.isEmpty();
        }
    }
}
