package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.blaze3d.platform.NativeImage;
import dev.mediachat.game.GameApi;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.client.resources.PlayerSkin;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class LooksSync {
    private static final String LOOKS_PATH = "/api/game/looks";
    private static final Pattern TEXTURE_PATH = Pattern.compile("^/api/looks/[A-Za-z0-9_-]{1,64}/(skin|cape|wings)\\?v=\\d{1,12}$");
    private static final long POLL_INTERVAL_MS = 2_000L;
    private static final long LIVE_FALLBACK_POLL_MS = 30_000L;
    private static final long FAST_POLL_DELAY_MS = 250L;
    private static final long MIN_ERROR_BACKOFF_MS = 3_000L;
    private static final long MAX_ERROR_BACKOFF_MS = 15_000L;
    private static final long FAILED_URL_COOLDOWN_MS = 10_000L;
    private static final long PEER_PRUNE_MS = 30_000L;
    private static final int MAX_QUERIED_PROFILES = 64;
    private static final int MAX_PEER_ENTRIES = 80;
    private static final int MAX_TEXTURE_CACHE = 256;
    private static final int MAX_FAILED_URLS = 128;
    private static final int MAX_IN_FLIGHT_DOWNLOADS = 4;
    private static final int MAX_JSON_BYTES = 256 * 1024;
    private static final int MAX_TEXTURE_BYTES = 1024 * 1024;
    private static final int MAX_CAPE_WIDTH = 1024;
    private static final int MAX_CAPE_HEIGHT = 512;
    private static final long PNG_SIGNATURE = 0x89504e470d0a1a0aL;
    private static final int IHDR_LENGTH = 13;
    private static final int IHDR_TYPE = 0x49484452;

    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();

    private static final ConcurrentHashMap<UUID, ActiveLook> ACTIVE_LOOKS = new ConcurrentHashMap<>();
    private static final LinkedHashMap<UUID, PeerLook> PEERS = new LinkedHashMap<>(16, 0.75f, true);
    private static final LinkedHashMap<String, CachedTexture> TEXTURES = new LinkedHashMap<>(16, 0.75f, true);
    private static final LinkedHashMap<String, Long> FAILED_URLS = new LinkedHashMap<>(16, 0.75f, true);
    private static final Map<UUID, Long> LAST_SEEN = new HashMap<>();
    private static final Set<String> IN_FLIGHT_URLS = new HashSet<>();
    private static final Set<UUID> KNOWN_ONLINE = new HashSet<>();
    private static final Set<UUID> PRIORITY_PROFILES = new HashSet<>();
    private static final AtomicLong TEXTURE_COUNTER = new AtomicLong();
    private static final AtomicInteger IN_FLIGHT_DOWNLOADS = new AtomicInteger();

    private static volatile boolean active;
    private static volatile long epoch;
    private static volatile String activeToken;
    private static ClientPacketListener activeConnection;
    private static boolean pollInFlight;
    private static boolean repollRequested;
    private static long nextPollAt;
    private static long errorBackoffMs;
    private static int rotationCursor;

    private LooksSync() {
    }

    public static PlayerSkin applyLook(UUID profileId, PlayerSkin base) {
        if (!active || profileId == null || base == null || !GameSession.connectedToNetwork()) {
            return base;
        }
        ActiveLook look = ACTIVE_LOOKS.get(profileId);
        return look == null ? base : look.apply(base);
    }

    static void onEventsResync() {
        if (!active || !GameSession.connectedToNetwork()) return;
        if (pollInFlight) {
            repollRequested = true;
        } else {
            nextPollAt = 0L;
        }
    }

    static void onLookInvalidated(UUID profileId, int revision, boolean self) {
        if (!active || !GameSession.connectedToNetwork()) return;
        Minecraft mc = Minecraft.getInstance();
        UUID localUuid = localProfileId(mc);
        UUID targetId = self && localUuid != null ? localUuid : profileId;
        if (targetId == null) {
            if (self) onEventsResync();
            return;
        }
        boolean relevant = self
                || targetId.equals(localUuid)
                || KNOWN_ONLINE.contains(targetId)
                || PEERS.containsKey(targetId);
        if (!relevant) return;
        PeerLook existing = PEERS.get(targetId);
        if (existing != null && existing.meta != null && existing.meta.revision() >= revision) {
            return;
        }
        if (PRIORITY_PROFILES.size() < MAX_QUERIED_PROFILES) {
            PRIORITY_PROFILES.add(targetId);
        }
        if (pollInFlight) {
            repollRequested = true;
        } else {
            nextPollAt = 0L;
        }
    }

    @SubscribeEvent
    public static void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut event) {
        resetSession(null, null);
    }

    @SubscribeEvent
    public static void onClientTick(ClientTickEvent.Post event) {
        Minecraft mc = Minecraft.getInstance();
        ClientPacketListener connection = mc.getConnection();
        String token = GameSession.accessToken();
        boolean eligible = connection != null
                && mc.level != null
                && GameSession.connectedToNetwork()
                && token != null
                && !token.isBlank();
        if (!eligible) {
            if (active || activeConnection != null || activeToken != null || !PEERS.isEmpty() || !TEXTURES.isEmpty()) {
                resetSession(null, null);
            }
            return;
        }
        if (!active || connection != activeConnection || !Objects.equals(token, activeToken)) {
            resetSession(connection, token);
            active = true;
            nextPollAt = 0L;
        }

        long now = System.currentTimeMillis();
        Collection<PlayerInfo> online = connection.getOnlinePlayers();
        boolean newPeer = trackOnline(online, now);
        prunePeers(now);
        if (newPeer && !pollInFlight) {
            nextPollAt = Math.min(nextPollAt, now + FAST_POLL_DELAY_MS);
        }
        if (!pollInFlight && now >= nextPollAt) {
            UUID localUuid = localProfileId(mc);
            List<UUID> batch = selectBatch(online, localUuid);
            startPoll(mc, token, epoch, localUuid, batch);
        }
        startPendingDownloads(mc, token, epoch, now);
    }

    private static void resetSession(ClientPacketListener connection, String token) {
        active = false;
        epoch++;
        activeConnection = connection;
        activeToken = token;
        pollInFlight = false;
        repollRequested = false;
        nextPollAt = 0L;
        errorBackoffMs = 0L;
        rotationCursor = 0;
        ACTIVE_LOOKS.clear();
        PEERS.clear();
        LAST_SEEN.clear();
        KNOWN_ONLINE.clear();
        PRIORITY_PROFILES.clear();
        FAILED_URLS.clear();
        IN_FLIGHT_URLS.clear();
        releaseAllTextures();
    }

    private static void releaseAllTextures() {
        Minecraft mc = Minecraft.getInstance();
        if (TEXTURES.isEmpty()) return;
        for (CachedTexture cached : TEXTURES.values()) {
            mc.getTextureManager().release(cached.id());
        }
        TEXTURES.clear();
    }

    private static UUID localProfileId(Minecraft mc) {
        if (mc.player != null) return mc.player.getUUID();
        return mc.getUser().getProfileId();
    }

    private static boolean trackOnline(Collection<PlayerInfo> online, long now) {
        Set<UUID> current = new HashSet<>(online.size() * 2);
        boolean discovered = false;
        for (PlayerInfo info : online) {
            UUID id = info.getProfile().getId();
            if (id == null) continue;
            current.add(id);
            LAST_SEEN.put(id, now);
            if (KNOWN_ONLINE.add(id)) discovered = true;
        }
        KNOWN_ONLINE.retainAll(current);
        return discovered;
    }

    private static List<UUID> selectBatch(Collection<PlayerInfo> online, UUID localUuid) {
        List<UUID> others = new ArrayList<>(online.size());
        Set<UUID> seen = new HashSet<>();
        if (localUuid != null) seen.add(localUuid);
        for (PlayerInfo info : online) {
            UUID id = info.getProfile().getId();
            if (id != null && seen.add(id)) others.add(id);
        }
        List<UUID> batch = new ArrayList<>(Math.min(MAX_QUERIED_PROFILES, others.size() + 1));
        Set<UUID> picked = new HashSet<>();
        if (localUuid != null && picked.add(localUuid)) batch.add(localUuid);
        if (!PRIORITY_PROFILES.isEmpty()) {
            Iterator<UUID> it = PRIORITY_PROFILES.iterator();
            while (it.hasNext() && batch.size() < MAX_QUERIED_PROFILES) {
                UUID priority = it.next();
                if (!KNOWN_ONLINE.contains(priority)) {
                    it.remove();
                    continue;
                }
                if (picked.add(priority)) {
                    batch.add(priority);
                }
                it.remove();
            }
        }
        int limit = MAX_QUERIED_PROFILES - batch.size();
        if (others.size() <= limit) {
            for (UUID id : others) {
                if (picked.add(id)) batch.add(id);
            }
            rotationCursor = 0;
        } else {
            int start = Math.floorMod(rotationCursor, others.size());
            int checked = 0;
            while (batch.size() < MAX_QUERIED_PROFILES && checked < others.size()) {
                UUID candidate = others.get((start + checked) % others.size());
                if (picked.add(candidate)) batch.add(candidate);
                checked++;
            }
            rotationCursor = (start + checked) % others.size();
        }
        return batch;
    }

    private static void startPoll(Minecraft mc, String token, long runEpoch, UUID localUuid, List<UUID> batch) {
        pollInFlight = true;
        JsonObject payload = new JsonObject();
        JsonArray profiles = new JsonArray();
        for (UUID id : batch) profiles.add(id.toString());
        payload.add("profiles", profiles);
        URI uri;
        try {
            uri = resolveChecked(LOOKS_PATH);
        } catch (IllegalArgumentException error) {
            pollInFlight = false;
            scheduleErrorBackoff();
            return;
        }
        HttpRequest request = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(6))
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(payload.toString(), StandardCharsets.UTF_8))
                .build();
        HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
                .thenApply(response -> readBoundedBody(response, MAX_JSON_BYTES))
                .thenApply(bytes -> JsonParser.parseString(new String(bytes, StandardCharsets.UTF_8)).getAsJsonObject())
                .whenComplete((result, failure) -> mc.execute(() -> {
                    if (runEpoch != epoch || !active || !Objects.equals(token, activeToken)
                            || !GameSession.connectedToNetwork()) {
                        return;
                    }
                    pollInFlight = false;
                    if (failure != null) {
                        scheduleErrorBackoff();
                        return;
                    }
                    errorBackoffMs = 0L;
                    if (repollRequested) {
                        repollRequested = false;
                        nextPollAt = 0L;
                    } else {
                        nextPollAt = System.currentTimeMillis()
                                + (ClientEvents.isConnected() ? LIVE_FALLBACK_POLL_MS : POLL_INTERVAL_MS);
                    }
                    applyPollResult(mc, localUuid, batch, result);
                    startPendingDownloads(mc, token, runEpoch, System.currentTimeMillis());
                }));
    }

    private static void scheduleErrorBackoff() {
        repollRequested = false;
        errorBackoffMs = errorBackoffMs == 0L
                ? MIN_ERROR_BACKOFF_MS
                : Math.min(MAX_ERROR_BACKOFF_MS, errorBackoffMs * 2L);
        nextPollAt = System.currentTimeMillis() + errorBackoffMs;
    }

    private static void applyPollResult(Minecraft mc, UUID localUuid, List<UUID> queried, JsonObject result) {
        JsonObject looks = result.has("looks") && result.get("looks").isJsonObject()
                ? result.getAsJsonObject("looks") : new JsonObject();
        Set<UUID> matched = new HashSet<>();
        for (UUID id : queried) {
            String key = id.toString();
            JsonElement element = looks.get(key);
            if (element != null && element.isJsonObject()) {
                LookMeta meta = parseMeta(element.getAsJsonObject());
                if (meta != null) {
                    updatePeer(id, meta);
                    matched.add(id);
                    continue;
                }
            }
            if (localUuid != null && localUuid.equals(id)) continue;
            removePeer(id);
        }
        if (localUuid != null && !matched.contains(localUuid)) {
            JsonElement selfElement = result.get("self");
            if (selfElement != null && selfElement.isJsonObject()) {
                LookMeta self = parseMeta(selfElement.getAsJsonObject());
                if (self != null && (self.profileId() == null || localUuid.equals(self.profileId()))) {
                    updatePeer(localUuid, self);
                } else {
                    removePeer(localUuid);
                }
            } else {
                removePeer(localUuid);
            }
        }
        enforcePeerCap();
        releaseUnusedTextures(mc);
    }

    private static LookMeta parseMeta(JsonObject obj) {
        try {
            String userId = GameApi.string(obj.get("userId"));
            UUID profileId = null;
            JsonElement profileEl = obj.get("profileId");
            if (profileEl != null && !profileEl.isJsonNull()) {
                profileId = UUID.fromString(GameApi.string(profileEl));
            }
            int revision = obj.get("revision").getAsInt();
            boolean thin = obj.has("thin") && obj.get("thin").getAsBoolean();
            String skin = parsePartUrl(obj.get("skin"), "skin");
            String cape = parsePartUrl(obj.get("cape"), "cape");
            String wings = parsePartUrl(obj.get("wings"), "wings");
            return new LookMeta(userId, profileId, revision, thin, skin, cape, wings);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static String parsePartUrl(JsonElement element, String expectedPart) {
        if (element == null || element.isJsonNull()) return null;
        String value = GameApi.string(element);
        Matcher matcher = TEXTURE_PATH.matcher(value);
        if (!matcher.matches() || !expectedPart.equals(matcher.group(1))) return null;
        return value;
    }

    private static void updatePeer(UUID id, LookMeta meta) {
        if (meta.skinUrl() == null && meta.capeUrl() == null && meta.wingsUrl() == null) {
            removePeer(id);
            return;
        }
        PeerLook peer = PEERS.computeIfAbsent(id, ignored -> new PeerLook());
        peer.meta = meta;
        if (meta.skinUrl() == null) {
            peer.skinUrl = null;
            peer.skinTex = null;
        } else {
            CachedTexture cached = TEXTURES.get(meta.skinUrl());
            if (cached != null) {
                peer.skinUrl = meta.skinUrl();
                peer.skinTex = cached.id();
            }
        }
        if (meta.capeUrl() == null) {
            peer.capeUrl = null;
            peer.capeTex = null;
        } else {
            CachedTexture cached = TEXTURES.get(meta.capeUrl());
            if (cached != null) {
                peer.capeUrl = meta.capeUrl();
                peer.capeTex = cached.id();
            }
        }
        if (meta.wingsUrl() == null) {
            peer.wingsUrl = null;
            peer.wingsTex = null;
        } else {
            CachedTexture cached = TEXTURES.get(meta.wingsUrl());
            if (cached != null) {
                peer.wingsUrl = meta.wingsUrl();
                peer.wingsTex = cached.id();
            }
        }
        publishActive(id, peer);
    }

    private static void removePeer(UUID id) {
        PEERS.remove(id);
        ACTIVE_LOOKS.remove(id);
    }

    private static void publishActive(UUID id, PeerLook peer) {
        if (peer.skinTex == null && peer.capeTex == null && peer.wingsTex == null) {
            ACTIVE_LOOKS.remove(id);
            return;
        }
        boolean clearBaseElytra = peer.wingsTex == null && peer.capeTex != null;
        ACTIVE_LOOKS.put(id, new ActiveLook(
                peer.skinTex, peer.capeTex, peer.wingsTex,
                peer.meta.thin(), clearBaseElytra));
    }

    private static void startPendingDownloads(Minecraft mc, String token, long runEpoch, long now) {
        if (IN_FLIGHT_DOWNLOADS.get() >= MAX_IN_FLIGHT_DOWNLOADS) return;
        for (PeerLook peer : PEERS.values()) {
            if (peer.meta == null) continue;
            if (maybeDownload(mc, token, runEpoch, now, peer.meta.skinUrl(), Part.SKIN)) return;
            if (maybeDownload(mc, token, runEpoch, now, peer.meta.capeUrl(), Part.CAPE)) return;
            if (maybeDownload(mc, token, runEpoch, now, peer.meta.wingsUrl(), Part.WINGS)) return;
        }
    }

    private static boolean maybeDownload(
            Minecraft mc, String token, long runEpoch, long now, String url, Part part) {
        if (url == null || TEXTURES.containsKey(url) || IN_FLIGHT_URLS.contains(url)) return false;
        if (TEXTURES.size() >= MAX_TEXTURE_CACHE) return true;
        Long failedAt = FAILED_URLS.get(url);
        if (failedAt != null && now - failedAt < FAILED_URL_COOLDOWN_MS) return false;
        if (IN_FLIGHT_DOWNLOADS.get() >= MAX_IN_FLIGHT_DOWNLOADS) return true;
        URI uri;
        try {
            uri = resolveChecked(url);
        } catch (IllegalArgumentException error) {
            recordFailure(url, now);
            return false;
        }
        IN_FLIGHT_URLS.add(url);
        IN_FLIGHT_DOWNLOADS.incrementAndGet();
        HttpRequest request = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(6))
                .header("Authorization", "Bearer " + token)
                .GET()
                .build();
        HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
                .thenApply(response -> {
                    byte[] bytes = readBoundedBody(response, MAX_TEXTURE_BYTES);
                    if (!hasValidPngHeader(bytes, part)) {
                        throw new IllegalArgumentException("Invalid PNG dimensions");
                    }
                    return bytes;
                })
                .whenComplete((bytes, failure) -> mc.execute(() -> {
                    IN_FLIGHT_DOWNLOADS.decrementAndGet();
                    if (runEpoch != epoch || !active || !Objects.equals(token, activeToken)
                            || !GameSession.connectedToNetwork()) {
                        return;
                    }
                    IN_FLIGHT_URLS.remove(url);
                    if (failure != null) {
                        recordFailure(url, System.currentTimeMillis());
                        return;
                    }
                    if (!isUrlDesired(url, part)) {
                        return;
                    }
                    installTexture(mc, url, part, bytes);
                }));
        return IN_FLIGHT_DOWNLOADS.get() >= MAX_IN_FLIGHT_DOWNLOADS;
    }

    private static void installTexture(Minecraft mc, String url, Part part, byte[] bytes) {
        NativeImage image;
        try {
            image = NativeImage.read(bytes);
        } catch (IOException | RuntimeException error) {
            recordFailure(url, System.currentTimeMillis());
            return;
        }
        if (!isValidTextureDimensions(image.getWidth(), image.getHeight(), part)) {
            image.close();
            recordFailure(url, System.currentTimeMillis());
            return;
        }
        ResourceLocation id = ResourceLocation.fromNamespaceAndPath(
                "mediachat", "looks/" + TEXTURE_COUNTER.incrementAndGet());
        mc.getTextureManager().register(id, new DynamicTexture(image));
        FAILED_URLS.remove(url);
        TEXTURES.put(url, new CachedTexture(id, url));
        for (Map.Entry<UUID, PeerLook> entry : PEERS.entrySet()) {
            PeerLook peer = entry.getValue();
            if (peer.meta == null) continue;
            boolean updated = false;
            if (part == Part.SKIN && url.equals(peer.meta.skinUrl())) {
                peer.skinUrl = url;
                peer.skinTex = id;
                updated = true;
            } else if (part == Part.CAPE && url.equals(peer.meta.capeUrl())) {
                peer.capeUrl = url;
                peer.capeTex = id;
                updated = true;
            } else if (part == Part.WINGS && url.equals(peer.meta.wingsUrl())) {
                peer.wingsUrl = url;
                peer.wingsTex = id;
                updated = true;
            }
            if (updated) publishActive(entry.getKey(), peer);
        }
        releaseUnusedTextures(mc);
    }

    private static boolean isUrlDesired(String url, Part part) {
        for (PeerLook peer : PEERS.values()) {
            if (peer.meta == null) continue;
            if (part == Part.SKIN && url.equals(peer.meta.skinUrl())) return true;
            if (part == Part.CAPE && url.equals(peer.meta.capeUrl())) return true;
            if (part == Part.WINGS && url.equals(peer.meta.wingsUrl())) return true;
        }
        return false;
    }

    private static void prunePeers(long now) {
        boolean removed = false;
        Iterator<Map.Entry<UUID, PeerLook>> it = PEERS.entrySet().iterator();
        while (it.hasNext()) {
            UUID id = it.next().getKey();
            Long last = LAST_SEEN.get(id);
            if (last == null || now - last > PEER_PRUNE_MS) {
                it.remove();
                ACTIVE_LOOKS.remove(id);
                LAST_SEEN.remove(id);
                removed = true;
            }
        }
        LAST_SEEN.entrySet().removeIf(entry -> now - entry.getValue() > PEER_PRUNE_MS);
        enforcePeerCap();
        if (removed) releaseUnusedTextures(Minecraft.getInstance());
    }

    private static void enforcePeerCap() {
        while (PEERS.size() > MAX_PEER_ENTRIES) {
            Iterator<UUID> it = PEERS.keySet().iterator();
            if (!it.hasNext()) break;
            UUID oldest = it.next();
            it.remove();
            ACTIVE_LOOKS.remove(oldest);
        }
    }

    private static void releaseUnusedTextures(Minecraft mc) {
        if (TEXTURES.isEmpty()) return;
        Set<String> referenced = new HashSet<>();
        for (PeerLook peer : PEERS.values()) {
            if (peer.skinUrl != null) referenced.add(peer.skinUrl);
            if (peer.capeUrl != null) referenced.add(peer.capeUrl);
            if (peer.wingsUrl != null) referenced.add(peer.wingsUrl);
            if (peer.meta != null) {
                if (peer.meta.skinUrl() != null) referenced.add(peer.meta.skinUrl());
                if (peer.meta.capeUrl() != null) referenced.add(peer.meta.capeUrl());
                if (peer.meta.wingsUrl() != null) referenced.add(peer.meta.wingsUrl());
            }
        }
        Iterator<Map.Entry<String, CachedTexture>> it = TEXTURES.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, CachedTexture> entry = it.next();
            if (!referenced.contains(entry.getKey())) {
                mc.getTextureManager().release(entry.getValue().id());
                it.remove();
            }
        }
        if (TEXTURES.size() > MAX_TEXTURE_CACHE) {
            Iterator<Map.Entry<String, CachedTexture>> trim = TEXTURES.entrySet().iterator();
            while (TEXTURES.size() > MAX_TEXTURE_CACHE && trim.hasNext()) {
                Map.Entry<String, CachedTexture> entry = trim.next();
                if (!referenced.contains(entry.getKey())) {
                    mc.getTextureManager().release(entry.getValue().id());
                    trim.remove();
                }
            }
        }
    }

    private static void recordFailure(String url, long now) {
        FAILED_URLS.put(url, now);
        while (FAILED_URLS.size() > MAX_FAILED_URLS) {
            Iterator<String> it = FAILED_URLS.keySet().iterator();
            if (!it.hasNext()) break;
            it.next();
            it.remove();
        }
    }

    private static URI resolveChecked(String path) {
        URI origin = GameApi.origin();
        URI resolved = origin.resolve(path);
        if (!Objects.equals(origin.getScheme(), resolved.getScheme())
                || !Objects.equals(origin.getAuthority(), resolved.getAuthority())) {
            throw new IllegalArgumentException("Unexpected MediaChat origin");
        }
        return resolved;
    }

    private static byte[] readBoundedBody(HttpResponse<InputStream> response, int maxBytes) {
        try (InputStream in = response.body()) {
            if (response.statusCode() != 200) {
                throw new IllegalStateException("MediaChat HTTP " + response.statusCode());
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(maxBytes, 8192));
            byte[] buffer = new byte[4096];
            int total = 0;
            int read;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > maxBytes) {
                    throw new IllegalStateException("Response exceeds size limit");
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        } catch (IOException error) {
            throw new IllegalStateException("MediaChat read failed", error);
        }
    }

    private static boolean isValidTextureDimensions(int width, int height, Part part) {
        if (part == Part.CAPE) {
            return width >= 64 && height >= 32
                    && width <= MAX_CAPE_WIDTH && height <= MAX_CAPE_HEIGHT
                    && width == height * 2;
        }
        return width == 64 && height == part.height;
    }

    private static boolean hasValidPngHeader(byte[] data, Part part) {
        if (data.length < 24 || data.length > MAX_TEXTURE_BYTES) return false;
        ByteBuffer header = ByteBuffer.wrap(data);
        return header.getLong() == PNG_SIGNATURE
                && header.getInt() == IHDR_LENGTH
                && header.getInt() == IHDR_TYPE
                && isValidTextureDimensions(header.getInt(), header.getInt(), part);
    }

    private enum Part {
        SKIN(64), CAPE(32), WINGS(32);
        final int height;
        Part(int height) { this.height = height; }
    }

    private record LookMeta(
            String userId, UUID profileId, int revision, boolean thin,
            String skinUrl, String capeUrl, String wingsUrl) {
    }

    private record CachedTexture(ResourceLocation id, String url) {
    }

    private record CachedSkin(PlayerSkin base, PlayerSkin result) {
    }

    private static final class PeerLook {
        LookMeta meta;
        String skinUrl;
        String capeUrl;
        String wingsUrl;
        ResourceLocation skinTex;
        ResourceLocation capeTex;
        ResourceLocation wingsTex;
    }

    private static final class ActiveLook {
        final ResourceLocation skin;
        final ResourceLocation cape;
        final ResourceLocation wings;
        final boolean thin;
        final boolean clearBaseElytra;
        private volatile CachedSkin cached;

        ActiveLook(
                ResourceLocation skin, ResourceLocation cape, ResourceLocation wings,
                boolean thin, boolean clearBaseElytra) {
            this.skin = skin;
            this.cape = cape;
            this.wings = wings;
            this.thin = thin;
            this.clearBaseElytra = clearBaseElytra;
        }

        PlayerSkin apply(PlayerSkin base) {
            CachedSkin prev = cached;
            if (prev != null && prev.base() == base) return prev.result();
            ResourceLocation nextSkin = skin != null ? skin : base.texture();
            String nextUrl = skin != null ? null : base.textureUrl();
            ResourceLocation nextCape = cape != null ? cape : base.capeTexture();
            ResourceLocation nextElytra = wings != null ? wings : (clearBaseElytra ? null : base.elytraTexture());
            PlayerSkin.Model nextModel = skin != null
                    ? (thin ? PlayerSkin.Model.SLIM : PlayerSkin.Model.WIDE)
                    : base.model();
            PlayerSkin result = new PlayerSkin(nextSkin, nextUrl, nextCape, nextElytra, nextModel, base.secure());
            cached = new CachedSkin(base, result);
            return result;
        }
    }
}
