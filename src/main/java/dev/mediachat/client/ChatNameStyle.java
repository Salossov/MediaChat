package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;
import net.minecraft.network.chat.contents.TranslatableContents;
import net.minecraft.world.level.GameType;
import net.minecraft.world.scores.PlayerTeam;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Per-account sender name display preference ({@code "minecraft"} or {@code "display"}),
 * client-side player identity cache (all three names + style + avatar/skin URLs &amp; revisions),
 * and client-side TAB list formatting without mutating vanilla profile/command names.
 */
public final class ChatNameStyle {
    static final String MINECRAFT = "minecraft";
    static final String DISPLAY = "display";

    private static final long PLAYERS_FALLBACK_REFRESH_MS = 30_000L;
    private static final long PLAYERS_DEBOUNCE_MS = 1_000L;
    private static final long ERROR_BACKOFF_MS = 5_000L;
    private static final Pattern REVISION_PARAM = Pattern.compile("[?&]v=(\\d{1,12})");

    record PlayerIdentity(String userId, UUID profileId, String minecraftName, String displayName,
                          String handle, String nameStyle, String avatarUrl, int avatarRevision,
                          String skinUrl, int skinRevision, ChatNameColor colors) {
        String preferredName(String fallback) {
            return resolve(nameStyle, minecraftName, displayName, fallback);
        }

        String preferredWithHandle(String fallback) {
            return withHandle(preferredName(fallback), handle);
        }
    }

    private static final Map<String, PlayerIdentity> BY_USER_ID = new HashMap<>();
    private static final Map<UUID, PlayerIdentity> BY_PROFILE_ID = new HashMap<>();
    private static final Map<String, PlayerIdentity> BY_MINECRAFT_NAME = new HashMap<>();

    private static ChatNetwork.SessionStamp activeSession = new ChatNetwork.SessionStamp(null, null);
    private static String selfId = "";
    private static String selfPreference = MINECRAFT;
    private static boolean rosterLoaded;
    private static boolean selfPreferenceLoaded;
    private static boolean selfPreferenceInFlight;
    private static boolean selfProfileInFlight;
    private static boolean playersInFlight;
    private static boolean playersRefreshQueued;
    private static boolean playersForcePending;
    private static long nextPlayersRefreshAtMs;
    private static long nextSelfFetchAtMs;

    private ChatNameStyle() {}

    static String normalize(String raw) {
        if (raw == null) return MINECRAFT;
        return DISPLAY.equalsIgnoreCase(raw.trim()) ? DISPLAY : MINECRAFT;
    }

    static String normalizeHandle(String raw) {
        if (raw == null) return "";
        String value = raw.strip();
        while (value.startsWith("@")) value = value.substring(1);
        return value;
    }

    static String resolve(String nameStyle, String minecraftName, String displayName, String fallback) {
        String mc = clean(minecraftName);
        String display = clean(displayName);
        String fb = clean(fallback);
        if (DISPLAY.equals(normalize(nameStyle))) {
            if (!display.isEmpty()) return display;
            if (!mc.isEmpty()) return mc;
            return fb;
        }
        if (!mc.isEmpty()) return mc;
        if (!display.isEmpty()) return display;
        return fb;
    }

    static String withHandle(String baseName, String rawHandle) {
        String base = clean(baseName);
        String handle = normalizeHandle(rawHandle);
        if (handle.isEmpty()) return base;
        if (base.isEmpty()) return "@" + handle;
        return containsHandle(base, handle) ? base : base + " @" + handle;
    }

    static boolean containsHandle(String text, String rawHandle) {
        String handle = normalizeHandle(rawHandle);
        if (text == null || text.isEmpty() || handle.isEmpty()) return false;
        String needle = "@" + handle.toLowerCase(Locale.ROOT);
        String haystack = text.toLowerCase(Locale.ROOT);
        int from = 0;
        while (from < haystack.length()) {
            int idx = haystack.indexOf(needle, from);
            if (idx < 0) return false;
            boolean leftOk = idx == 0 || !isHandleChar(haystack.charAt(idx - 1));
            int end = idx + needle.length();
            boolean rightOk = end >= haystack.length() || !isHandleChar(haystack.charAt(end));
            if (leftOk && rightOk) return true;
            from = idx + 1;
        }
        return false;
    }

    private static boolean isHandleChar(char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
    }

    static int parseUrlRevision(String url) {
        if (url == null || url.isEmpty()) return 0;
        Matcher matcher = REVISION_PARAM.matcher(url);
        if (!matcher.find()) return 0;
        try {
            return Integer.parseInt(matcher.group(1));
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    static synchronized void clear() {
        activeSession = new ChatNetwork.SessionStamp(null, null);
        BY_USER_ID.clear();
        BY_PROFILE_ID.clear();
        BY_MINECRAFT_NAME.clear();
        selfId = "";
        selfPreference = MINECRAFT;
        rosterLoaded = false;
        selfPreferenceLoaded = false;
        selfPreferenceInFlight = false;
        selfProfileInFlight = false;
        playersInFlight = false;
        playersRefreshQueued = false;
        playersForcePending = false;
        nextPlayersRefreshAtMs = 0L;
        nextSelfFetchAtMs = 0L;
    }

    private static synchronized boolean syncSessionLocked() {
        ChatNetwork.SessionStamp now = ChatNetwork.sessionStamp();
        if (!Objects.equals(now, activeSession)) {
            BY_USER_ID.clear();
            BY_PROFILE_ID.clear();
            BY_MINECRAFT_NAME.clear();
            selfId = "";
            selfPreference = MINECRAFT;
            rosterLoaded = false;
            selfPreferenceLoaded = false;
            selfPreferenceInFlight = false;
            selfProfileInFlight = false;
            playersInFlight = false;
            playersRefreshQueued = false;
            playersForcePending = false;
            nextPlayersRefreshAtMs = 0L;
            nextSelfFetchAtMs = 0L;
            activeSession = now;
        }
        return activeSession.valid();
    }

    static synchronized String selfId() {
        syncSessionLocked();
        return selfId;
    }

    static synchronized boolean isSelf(String userId) {
        syncSessionLocked();
        return userId != null && !userId.isEmpty() && userId.equals(selfId);
    }

    static synchronized String selfPreference() {
        syncSessionLocked();
        return selfPreference;
    }

    static synchronized void setSelfPreferenceFromServer(String id, String rawStyle) {
        if (!syncSessionLocked()) return;
        String normalized = normalize(rawStyle);
        selfPreference = normalized;
        selfPreferenceLoaded = true;
        if (id != null && !id.isEmpty()) {
            selfId = id;
            PlayerIdentity existing = BY_USER_ID.get(id);
            if (existing != null && !existing.nameStyle().equals(normalized)) {
                putLocked(new PlayerIdentity(
                        existing.userId(), existing.profileId(), existing.minecraftName(),
                        existing.displayName(), existing.handle(), normalized,
                        existing.avatarUrl(), existing.avatarRevision(),
                        existing.skinUrl(), existing.skinRevision(), existing.colors()));
            }
        }
    }

    static CompletableFuture<String> fetchSelfPreference() {
        final ChatNetwork.SessionStamp stamp;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) return CompletableFuture.completedFuture(MINECRAFT);
            if (selfPreferenceInFlight) return CompletableFuture.completedFuture(selfPreference);
            stamp = activeSession;
            selfPreferenceInFlight = true;
        }
        return ChatNetwork.getNamePreference().handle((result, error) -> {
            synchronized (ChatNameStyle.class) {
                if (!stamp.equals(activeSession)) return MINECRAFT;
                selfPreferenceInFlight = false;
                if (error == null && result != null) {
                    String style = normalize(jsonString(result, "nameStyle", MINECRAFT));
                    setSelfPreferenceFromServer(selfId, style);
                    nextSelfFetchAtMs = System.currentTimeMillis() + PLAYERS_FALLBACK_REFRESH_MS;
                    return style;
                }
                nextSelfFetchAtMs = System.currentTimeMillis() + ERROR_BACKOFF_MS;
                return selfPreference;
            }
        });
    }

    static CompletableFuture<String> saveSelfPreference(String requestedStyle) {
        String normalized = normalize(requestedStyle);
        final ChatNetwork.SessionStamp stamp;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) {
                return CompletableFuture.failedFuture(new IllegalStateException("Chat is available on the trusted network only"));
            }
            stamp = activeSession;
        }
        return ChatNetwork.setNamePreference(normalized).thenApply(result -> {
            String saved = result != null ? normalize(jsonString(result, "nameStyle", normalized)) : normalized;
            synchronized (ChatNameStyle.class) {
                if (stamp.equals(activeSession)) {
                    setSelfPreferenceFromServer(selfId, saved);
                    nextSelfFetchAtMs = System.currentTimeMillis() + PLAYERS_FALLBACK_REFRESH_MS;
                }
            }
            return saved;
        });
    }

    static void refreshOnConnect(Minecraft mc) {
        refreshOnConnect(mc, ClientEvents.isConnected());
    }

    static void refreshOnConnect(Minecraft mc, boolean sseConnected) {
        long now = System.currentTimeMillis();
        boolean fetchPref;
        boolean fetchPlayers;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) return;
            // When SSE is healthy, avoid regular polling: only run initial load or event-driven invalidations.
            fetchPref = !selfPreferenceLoaded && !selfPreferenceInFlight && now >= nextSelfFetchAtMs;
            if (sseConnected) {
                fetchPlayers = !playersInFlight && (!rosterLoaded || playersForcePending) && now >= nextPlayersRefreshAtMs;
            } else {
                fetchPlayers = !playersInFlight && now >= nextPlayersRefreshAtMs;
            }
        }
        if (fetchPref) {
            fetchSelfPreference();
        }
        if (fetchPlayers) {
            dispatchPlayersRefresh(mc);
        }
    }

    static void onResync(Minecraft mc) {
        invalidateAndRefresh(mc);
        refreshSelfProfile(mc);
    }

    static void onProfileInvalidated(Minecraft mc, String userId) {
        boolean refreshSelf;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) return;
            refreshSelf = userId == null || userId.isEmpty() || selfId.isEmpty() || userId.equals(selfId);
        }
        invalidateAndRefresh(mc);
        if (refreshSelf) {
            refreshSelfProfile(mc);
        }
    }

    static void refreshSelfProfile(Minecraft mc) {
        final ChatNetwork.SessionStamp stamp;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked() || selfProfileInFlight) return;
            stamp = activeSession;
            selfProfileInFlight = true;
        }
        ChatNetwork.me().whenComplete((user, failure) -> mc.execute(() -> {
            synchronized (ChatNameStyle.class) {
                if (!stamp.equals(activeSession)) return;
                selfProfileInFlight = false;
                if (failure != null || user == null) {
                    nextSelfFetchAtMs = System.currentTimeMillis() + ERROR_BACKOFF_MS;
                    return;
                }
                nextSelfFetchAtMs = System.currentTimeMillis() + PLAYERS_FALLBACK_REFRESH_MS;
            }
            recordFromUserJson(user);
            ChatHud.setSelf(
                    jsonString(user, "id", ""),
                    jsonString(user, "handle", ""),
                    jsonString(user, "minecraftName", ""),
                    jsonString(user, "name", ""),
                    jsonString(user, "chatNameStyle", ""));
        }));
    }

    static void invalidateAndRefresh(Minecraft mc) {
        long now = System.currentTimeMillis();
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) return;
            playersForcePending = true;
            if (playersInFlight) {
                playersRefreshQueued = true;
                return;
            }
            if (nextPlayersRefreshAtMs > now + PLAYERS_DEBOUNCE_MS) {
                nextPlayersRefreshAtMs = now + PLAYERS_DEBOUNCE_MS;
                return;
            }
            if (now < nextPlayersRefreshAtMs) return;
        }
        dispatchPlayersRefresh(mc);
    }

    static void onLookInvalidated() {
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked()) return;
            playersForcePending = true;
            long now = System.currentTimeMillis();
            if (playersInFlight) {
                playersRefreshQueued = true;
            } else {
                nextPlayersRefreshAtMs = Math.min(nextPlayersRefreshAtMs, now + PLAYERS_DEBOUNCE_MS);
            }
        }
    }

    private static void dispatchPlayersRefresh(Minecraft mc) {
        final ChatNetwork.SessionStamp stamp;
        synchronized (ChatNameStyle.class) {
            if (!syncSessionLocked() || playersInFlight) return;
            stamp = activeSession;
            playersInFlight = true;
            playersRefreshQueued = false;
            playersForcePending = false;
            nextPlayersRefreshAtMs = System.currentTimeMillis() + PLAYERS_FALLBACK_REFRESH_MS;
        }
        ChatNetwork.playerRoster().whenComplete((result, failure) -> mc.execute(() -> {
            synchronized (ChatNameStyle.class) {
                if (!stamp.equals(activeSession)) return;
                playersInFlight = false;
                if (failure != null) {
                    playersForcePending = true;
                    nextPlayersRefreshAtMs = System.currentTimeMillis() + ERROR_BACKOFF_MS;
                } else if (result != null) {
                    recordFromPlayersResponseLocked(result);
                    if (playersRefreshQueued) {
                        playersRefreshQueued = false;
                        playersForcePending = true;
                        nextPlayersRefreshAtMs = System.currentTimeMillis() + PLAYERS_DEBOUNCE_MS;
                    }
                }
            }
        }));
    }

    static synchronized void recordFromPlayersResponse(JsonObject response) {
        if (!syncSessionLocked() || response == null) return;
        recordFromPlayersResponseLocked(response);
    }

    private static void recordFromPlayersResponseLocked(JsonObject response) {
        if (!(response.get("players") instanceof JsonArray rows)) return;
        rosterLoaded = true;
        for (JsonElement element : rows) {
            if (element instanceof JsonObject obj) {
                recordFromPlayerJsonLocked(obj);
            }
        }
    }

    static synchronized void recordFromUserJson(JsonObject user) {
        if (!syncSessionLocked() || user == null) return;
        String id = jsonString(user, "id", "");
        if (id.isEmpty()) return;
        String name = jsonString(user, "name", "");
        String minecraftName = jsonString(user, "minecraftName", name);
        String handle = normalizeHandle(jsonString(user, "handle", ""));
        String style = user.has("chatNameStyle") && !user.get("chatNameStyle").isJsonNull()
                ? normalize(jsonString(user, "chatNameStyle", selfPreference))
                : selfPreference;
        String avatarUrl = cachedAsset(user, "avatarUrl");
        JsonObject look = user.get("effectiveLook") instanceof JsonObject effective ? effective
                : user.get("look") instanceof JsonObject custom ? custom : null;
        String skinUrl = cachedAsset(look, "skin");
        UUID profileId = parseUuid(jsonString(user, "profileId", ""));
        if (profileId == null) {
            Minecraft mc = Minecraft.getInstance();
            if (mc != null && mc.player != null) {
                String playerMcName = mc.player.getGameProfile().getName();
                if (!minecraftName.isEmpty() && minecraftName.equalsIgnoreCase(playerMcName)) {
                    profileId = mc.player.getUUID();
                }
            }
        }
        selfId = id;
        if (user.has("chatNameStyle") && !user.get("chatNameStyle").isJsonNull()) {
            selfPreference = style;
            selfPreferenceLoaded = true;
        }
        mergeLocked(id, profileId, minecraftName, name, handle, style, avatarUrl, skinUrl, ChatNameColor.read(user, "nameColors"));
    }

    static synchronized void recordFromPlayerJson(JsonObject obj) {
        if (!syncSessionLocked() || obj == null) return;
        recordFromPlayerJsonLocked(obj);
    }

    private static void recordFromPlayerJsonLocked(JsonObject obj) {
        String id = jsonString(obj, "id", "");
        if (id.isEmpty()) return;
        String name = jsonString(obj, "name", "");
        String minecraftName = jsonString(obj, "minecraftName", "");
        String handle = normalizeHandle(jsonString(obj, "handle", ""));
        String style = obj.has("chatNameStyle") && !obj.get("chatNameStyle").isJsonNull()
                ? normalize(jsonString(obj, "chatNameStyle", MINECRAFT))
                : null;
        String avatarUrl = cachedAsset(obj, "avatarUrl");
        String skinUrl = cachedAsset(obj, "skinUrl");
        UUID profileId = parseUuid(jsonString(obj, "profileId", ""));
        mergeLocked(id, profileId, minecraftName, name, handle, style, avatarUrl, skinUrl, ChatNameColor.read(obj, "nameColors"));
        if (style != null && id.equals(selfId)) {
            selfPreference = style;
            selfPreferenceLoaded = true;
        }
    }

    static synchronized void recordFromMessageJson(JsonObject row) {
        if (!syncSessionLocked() || row == null) return;
        String senderId = jsonString(row, "senderId", "");
        if (senderId.isEmpty()) return;
        String displayName = jsonString(row, "senderName", "");
        String minecraftName = jsonString(row, "senderMinecraftName", "");
        String handle = normalizeHandle(jsonString(row, "senderHandle", ""));
        String style = row.has("senderChatNameStyle") && !row.get("senderChatNameStyle").isJsonNull()
                ? normalize(jsonString(row, "senderChatNameStyle", MINECRAFT))
                : null;
        String avatarUrl = cachedAsset(row, "senderAvatarUrl");
        String skinUrl = cachedAsset(row, "senderSkinUrl");
        UUID profileId = parseUuid(jsonString(row, "senderProfileId", ""));
        mergeLocked(senderId, profileId, minecraftName, displayName, handle, style, avatarUrl, skinUrl,
                ChatNameColor.read(row, "senderNameColors"));
        if (style != null && senderId.equals(selfId)) {
            selfPreference = style;
            selfPreferenceLoaded = true;
        }
    }

    private static void mergeLocked(String userId, UUID profileId, String minecraftName, String displayName,
                                    String handle, String nameStyle, String avatarUrl, String skinUrl, ChatNameColor colors) {
        PlayerIdentity prev = BY_USER_ID.get(userId);
        UUID nextProfile = profileId != null ? profileId : (prev != null ? prev.profileId() : null);
        String nextMc = !clean(minecraftName).isEmpty() ? clean(minecraftName)
                : (prev != null ? prev.minecraftName() : "");
        String nextDisplay = !clean(displayName).isEmpty() ? clean(displayName)
                : (prev != null ? prev.displayName() : "");
        String nextHandle = !handle.isEmpty() ? handle : (prev != null ? prev.handle() : "");
        String nextStyle = nameStyle != null ? normalize(nameStyle)
                : (prev != null ? prev.nameStyle() : MINECRAFT);
        String nextAvatarUrl = avatarUrl != null ? avatarUrl : (prev != null ? prev.avatarUrl() : "");
        String nextSkinUrl = skinUrl != null ? skinUrl : (prev != null ? prev.skinUrl() : "");
        int nextAvatarRev = parseUrlRevision(nextAvatarUrl);
        int nextSkinRev = parseUrlRevision(nextSkinUrl);
        putLocked(new PlayerIdentity(userId, nextProfile, nextMc, nextDisplay, nextHandle, nextStyle,
                nextAvatarUrl, nextAvatarRev, nextSkinUrl, nextSkinRev,
                colors != null ? colors : prev == null ? ChatNameColor.WHITE : prev.colors()));
    }

    private static void putLocked(PlayerIdentity identity) {
        PlayerIdentity previous = BY_USER_ID.put(identity.userId(), identity);
        if (previous != null) {
            if (previous.profileId() != null) BY_PROFILE_ID.remove(previous.profileId(), previous);
            if (!previous.minecraftName().isEmpty())
                BY_MINECRAFT_NAME.remove(previous.minecraftName().toLowerCase(Locale.ROOT), previous);
        }
        if (identity.profileId() != null) {
            BY_PROFILE_ID.put(identity.profileId(), identity);
        }
        if (!identity.minecraftName().isEmpty()) {
            BY_MINECRAFT_NAME.put(identity.minecraftName().toLowerCase(Locale.ROOT), identity);
        }
    }

    static synchronized PlayerIdentity lookup(UUID profileId, String minecraftName) {
        if (!syncSessionLocked()) return null;
        if (profileId != null) {
            PlayerIdentity byProfile = BY_PROFILE_ID.get(profileId);
            if (byProfile != null) return byProfile;
        }
        if (minecraftName != null && !minecraftName.isBlank()) {
            return BY_MINECRAFT_NAME.get(minecraftName.strip().toLowerCase(Locale.ROOT));
        }
        return null;
    }

    static synchronized ChatNameColor colorsFor(String userId) {
        if (!ChatMenus.isEnabled(ChatMenus.Setting.COLORS) || !syncSessionLocked()) return ChatNameColor.WHITE;
        PlayerIdentity identity = BY_USER_ID.get(userId);
        return identity == null ? ChatNameColor.WHITE : identity.colors();
    }

    static Component decorateNativeMessage(Minecraft client, UUID sender, Component message) {
        if (!GameSession.connectedToNetwork()
                || !(message.getContents() instanceof TranslatableContents contents)
                || !contents.getKey().equals("chat.type.text")) return message;
        Object[] args = contents.getArgs();
        if (args.length != 2 || !(args[0] instanceof Component originalName) || !(args[1] instanceof Component body))
            return message;
        if (sender == null) return message;
        PlayerInfo info = client.getConnection() == null ? null : client.getConnection().getPlayerInfo(sender);
        PlayerIdentity identity = lookup(sender, info == null ? null : info.getProfile().getName());
        String original = originalName.getString();
        String name = identity == null ? original : identity.preferredName(original);
        String handle = identity == null || containsHandle(name, identity.handle()) ? "" : identity.handle();
        ChatNameColor colors = identity == null ? ChatNameColor.WHITE : colorsFor(identity.userId());
        MutableComponent result = Component.empty().setStyle(message.getStyle())
                .append(ChatHud.vanillaSender(sender, name, handle, colors, originalName.getStyle()))
                .append(": ").append(body);
        message.getSiblings().forEach(result::append);
        return result;
    }

    /**
     * Client-side TAB list display formatting. Never modifies {@link PlayerInfo#getProfile()},
     * command arguments, or vanilla {@link PlayerInfo#getTabListDisplayName()}.
     */
    public static Component applyToTabName(PlayerInfo info, Component base) {
        if (info == null || base == null || !GameSession.connectedToNetwork()) return base;
        UUID profileId = info.getProfile() != null ? info.getProfile().getId() : null;
        String mcName = info.getProfile() != null ? clean(info.getProfile().getName()) : "";
        PlayerIdentity identity = lookup(profileId, mcName);
        if (identity == null) return base;

        String preferred = identity.preferredName(mcName);
        String handle = identity.handle();
        boolean spectator = info.getGameMode() == GameType.SPECTATOR;

        ChatNameColor colors = colorsFor(identity.userId());
        Style style = spectator ? Style.EMPTY.withItalic(true) : Style.EMPTY;
        if (info.getTabListDisplayName() == null) {
            return PlayerTeam.formatNameForTeam(info.getTeam(), colors.label(preferred, handle, style));
        }
        String listed = base.getString();
        if (listed.equals(mcName) || listed.equals(preferred)
                || listed.equals(withHandle(mcName, handle)) || listed.equals(withHandle(preferred, handle))) {
            return colors.label(preferred, handle, style);
        }
        if (handle.isEmpty() || containsHandle(listed, handle)) return base;
        return base.copy().append(" ").append(colors.label("", handle, style));
    }

    private static UUID parseUuid(String value) {
        if (value == null || value.isBlank()) return null;
        try {
            return UUID.fromString(value.strip());
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static String jsonString(JsonObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        var el = obj.get(key);
        return el.isJsonPrimitive() && el.getAsJsonPrimitive().isString() ? el.getAsString() : fallback;
    }

    private static String cachedAsset(JsonObject obj, String key) {
        return obj != null && obj.has(key) ? clean(jsonString(obj, key, "")) : null;
    }

    private static String clean(String value) {
        return value == null ? "" : value.strip();
    }
}
