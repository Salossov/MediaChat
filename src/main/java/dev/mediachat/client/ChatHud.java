package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.mediachat.client.ChatMenus.Setting;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.util.Mth;

import static dev.mediachat.client.InventoryStyle.glassFrame;
import static dev.mediachat.client.InventoryStyle.glassSlot;

final class ChatHud {
    private static final long RECENT_MS = 10_000;
    private static final int MAX_SEEN = 512;
    private static final int MAX_NOTIFIED = 512;
    private static final int MAX_NATIVE_MESSAGES = 100;
    private static final String NATIVE_MARKER = "mediachat:" + UUID.randomUUID() + ":";
    private static final String VANILLA_PLAYER = NATIVE_MARKER + "vanilla:";
    private static final int MAX_PENDING_CHANNELS = 32;
    private static final int MAX_NOTICES = 6;
    private static final int NOTICE_VISIBLE = 4;
    private static final long NOTICE_MS = 9_000L;
    private static final long NOTIFY_SLACK_MS = 2_000L;
    private static final int NOTICE_W = 188;
    private static final int NOTICE_H = 36;
    private static final int NOTICE_GAP = 4;
    private static final int WHITE = 0xf3f6fa;
    private static final int MUTED = 0xadc2cf;
    private static final Pattern MENTION = Pattern.compile("@([A-Za-z0-9_]{3,16})");

    record Notice(String id, String channelId, String channelKind, String channelTitle, String messageId,
                  String title, String senderLabel, String body, String avatarUrl, String skinUrl,
                  UUID profileId, String fallbackSprite, boolean mention, long expiresAtMs) {}

    private record InlineEmojiPart(int start, int end, String itemId, String packId, boolean official) {}

    private record HudMedia(String kind, String refId, String channelId, String messageId,
                            String channelKind, boolean official) {
        boolean isImage() { return "image".equals(kind); }
        boolean isPackEmoji() { return "pack_emoji".equals(kind); }

        String cacheKey() {
            return isImage() ? "media:" + refId : "packmsg:" + refId + ":" + channelId + ":" + messageId;
        }

        String path() {
            if (isImage()) return "/api/chat/media/" + refId;
            return "/api/chat/pack-items/" + encode(refId)
                    + "?channelId=" + encode(channelId)
                    + "&messageId=" + encode(messageId);
        }

        private static String encode(String value) {
            return URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8);
        }
    }

    private record HudEntry(String id, String senderId, String name, String minecraftName, String displayName, String handle, String text,
                            String builtinSticker, HudMedia media, List<InlineEmojiPart> inline, URI link,
                            String channelId, String channelKind, String avatarUrl, String skinUrl, UUID profileId,
                            String originServer, String originChannel, Component waypoint) {}

    private static final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private static final LinkedHashSet<String> pending = new LinkedHashSet<>();
    private static final LinkedHashSet<String> notifiedIds = new LinkedHashSet<>();
    private static final LinkedHashMap<String, HudEntry> nativeMessages = new LinkedHashMap<>();
    private static final LinkedHashMap<String, ChatPlayerTooltip.Player> vanillaPlayers = new LinkedHashMap<>();
    private static final List<Notice> notices = new ArrayList<>();
    private static final List<Runnable> selfWaiters = new ArrayList<>();
    private static ChatNetwork.SessionStamp session;
    private static boolean loading;
    private static long notifyAfterMs;
    private static String selfId = "";
    private static String selfHandle = "";
    private static String selfMinecraftName = "";
    private static String selfName = "";
    private static boolean selfRequested;
    private static Set<String> mergedServerChannels = Set.of();
    private static String activeServerChannel = "";
    private static boolean projectionKnown;
    private static boolean projectionLoading;

    private ChatHud() {}

    static void clear() {
        session = null;
        loading = false;
        projectionKnown = false;
        projectionLoading = false;
        mergedServerChannels = Set.of();
        activeServerChannel = "";
        seen.clear();
        pending.clear();
        notifiedIds.clear();
        vanillaPlayers.clear();
        ChatPlayerTooltip.clear();
        if (!nativeMessages.isEmpty()) {
            nativeMessages.clear();
            var client = Minecraft.getInstance();
            if (client.gui != null && client.gui.getChat() instanceof ChatVanillaBridge.NativeChatLayout layout) {
                layout.mediachat$removeMessages(ChatVanillaBridge::isMediaChatMessage);
            }
        }
        notices.clear();
        selfWaiters.clear();
        selfId = "";
        selfHandle = "";
        selfMinecraftName = "";
        selfName = "";
        selfRequested = false;
        notifyAfterMs = 0L;
    }

    static void fetchRecent(Minecraft client, String channel) {
        fetchRecent(client, channel, null);
    }

    static void fetchRecent(Minecraft client, String channel, String channelKind) {
        if (!syncSession() || pending.size() >= MAX_PENDING_CHANNELS) return;
        if (channel.equals("global") && !projectionKnown) {
            refreshProjection(client);
            return;
        }
        String key = channel + "\n" + (channelKind == null ? "" : channelKind);
        if (!pending.add(key)) return;
        ensureSelf(client, () -> fetchNext(client));
    }

    static void refreshProjection(Minecraft client) {
        if (!syncSession() || projectionLoading) return;
        projectionLoading = true;
        var requested = session;
        ChatNetwork.list().whenComplete((snapshot, failure) -> client.execute(() -> {
            if (session != requested || !requested.equals(ChatNetwork.sessionStamp())) return;
            projectionLoading = false;
            if (failure != null) return;
            updateProjection(client, snapshot);
            fetchRecent(client, "global", "global");
        }));
    }

    static Set<String> updateProjection(Minecraft client, JsonObject snapshot) {
        if (!syncSession()) return Set.of();
        projectionKnown = true;
        activeServerChannel = string(snapshot, "activeServerChannelId");
        Set<String> next = new HashSet<>();
        if (snapshot.get("mergedServerChannelIds") instanceof JsonArray merged) {
            for (var item : merged) {
                if (item.isJsonPrimitive() && item.getAsJsonPrimitive().isString()) next.add(item.getAsString());
            }
        }
        if (!next.equals(mergedServerChannels)) {
            mergedServerChannels = Set.copyOf(next);
            Set<String> removedMarkers = new HashSet<>();
            nativeMessages.entrySet().removeIf(entry -> {
                HudEntry message = entry.getValue();
                if (message.originChannel().isEmpty() || next.contains(message.originChannel())) return false;
                removedMarkers.add(entry.getKey());
                seen.remove(message.id());
                notifiedIds.remove(message.id());
                notices.removeIf(notice -> notice.messageId().equals(message.id()));
                return true;
            });
            if (!removedMarkers.isEmpty() && client.gui.getChat() instanceof ChatVanillaBridge.NativeChatLayout layout) {
                layout.mediachat$removeMessages(message -> removedMarkers.contains(message.getStyle().getInsertion()));
            }
        }
        return mergedServerChannels;
    }

    private static void fetchNext(Minecraft client) {
        if (loading || pending.isEmpty()) return;
        loading = true;
        var requested = session;
        String key = pending.removeFirst();
        int split = key.indexOf('\n');
        String channel = split < 0 ? key : key.substring(0, split);
        String channelKind = split < 0 ? "" : key.substring(split + 1);
        ChatNetwork.history(channel, null).whenComplete((result, failure) -> client.execute(() -> {
            if (session != requested || !requested.equals(ChatNetwork.sessionStamp())) return;
            loading = false;
            if (failure != null && ChatNetwork.statusCode(failure) == 401) {
                clear();
                GameSession.logout();
                return;
            }
            if (failure == null && result.get("messages") instanceof JsonArray rows) {
                observeChannel(client, channel, channelKind, kindTitle(channelKind), rows);
            }
            fetchNext(client);
        }));
    }

    static void observe(Minecraft client, JsonArray rows) {
        if (!syncSession()) return;
        long now = System.currentTimeMillis();
        for (var item : rows) {
            if (item instanceof JsonObject row) observeMessage(client, "", "", row, now);
        }
    }

    static void observeChannel(Minecraft client, String channelId, String channelKind, String channelTitle,
                               JsonArray rows) {
        if (!syncSession() || rows == null) return;
        long now = System.currentTimeMillis();
        String safeChannelId = channelId == null ? "" : channelId;
        String safeChannelKind = channelKind == null ? "" : channelKind;
        for (var item : rows) {
            if (item instanceof JsonObject row) {
                observeMessage(client, safeChannelId, safeChannelKind, row, now);
            }
        }
        evaluateChannel(client, safeChannelId, safeChannelKind, channelTitle, rows);
    }

    static void observe(Minecraft client, JsonObject row) {
        observe(client, "", "", row);
    }

    static void observe(Minecraft client, String channelId, String channelKind, JsonObject row) {
        if (syncSession()) {
            observeMessage(client, channelId == null ? "" : channelId, channelKind == null ? "" : channelKind,
                    row, System.currentTimeMillis());
        }
    }

    static void setSelf(String id, String handle, String minecraftName, String name) {
        setSelf(id, handle, minecraftName, name, null);
    }

    static void setSelf(String id, String handle, String minecraftName, String name, String chatNameStyle) {
        syncSession();
        selfId = id == null ? "" : id;
        selfHandle = ChatNameStyle.normalizeHandle(handle);
        selfMinecraftName = minecraftName == null ? "" : minecraftName.strip();
        selfName = name == null ? "" : name.strip();
        if (chatNameStyle != null && !chatNameStyle.isBlank()) {
            ChatNameStyle.setSelfPreferenceFromServer(selfId, chatNameStyle);
        }
        if (!selfId.isEmpty()) {
            selfRequested = false;
            runSelfWaiters();
        }
    }

    private static void ensureSelf(Minecraft client, Runnable ready) {
        if (!selfId.isEmpty() || !syncSession()) {
            ready.run();
            return;
        }
        selfWaiters.add(ready);
        if (selfRequested) return;
        selfRequested = true;
        var requested = session;
        ChatNetwork.me().thenAccept(user -> client.execute(() -> {
            if (session != requested || !requested.equals(ChatNetwork.sessionStamp())) return;
            ChatNameStyle.recordFromUserJson(user);
            setSelf(string(user, "id"), string(user, "handle"), string(user, "minecraftName"),
                    string(user, "name"), string(user, "chatNameStyle"));
        })).exceptionally(error -> {
            client.execute(() -> {
                if (session != requested || !requested.equals(ChatNetwork.sessionStamp())) return;
                selfRequested = false;
                runSelfWaiters();
            });
            return null;
        });
    }

    private static void runSelfWaiters() {
        if (selfWaiters.isEmpty()) return;
        List<Runnable> waiters = new ArrayList<>(selfWaiters);
        selfWaiters.clear();
        for (Runnable waiter : waiters) waiter.run();
    }

    private static boolean syncSession() {
        var current = ChatNetwork.sessionStamp();
        if (!current.equals(session)) {
            clear();
            if (!current.valid()) return false;
            session = current;
            notifyAfterMs = System.currentTimeMillis();
        }
        return true;
    }

    private static void observeMessage(Minecraft client, String channelId, String channelKind,
                                       JsonObject row, long now) {
        ChatNameStyle.recordFromMessageJson(row);
        String originChannel = string(row, "originServerChannelId");
        if (jsonBool(row, "importedFromServer")
                || originChannel.isEmpty() && mergedServerChannels.contains(channelId)
                || !originChannel.isEmpty() && projectionKnown && !mergedServerChannels.contains(originChannel)) return;
        if ("minecraft".equals(string(row, "source")) && ChatVanillaBridge.isCurrentServerTrusted()
                && (originChannel.isEmpty() || originChannel.equals(activeServerChannel))) return;
        String id = string(row, "id");
        if (id.isEmpty() || seen.contains(id)) return;
        try {
            long createdAt = Instant.parse(string(row, "createdAt")).toEpochMilli();
            if (createdAt < now - RECENT_MS) return;
        } catch (DateTimeParseException | ArithmeticException ignored) {
            return;
        }
        String resolvedName = ChatNameStyle.resolve(
                string(row, "senderChatNameStyle"),
                string(row, "senderMinecraftName"),
                string(row, "senderName"),
                "");
        if (resolvedName.isEmpty()) return;
        String handle = ChatNameStyle.normalizeHandle(string(row, "senderHandle"));
        String rawText = string(row, "text");
        String preview = rawText.isBlank() ? "" : rawText.strip().replaceAll("\\s+", " ");
        if (preview.length() > 240) preview = preview.substring(0, 237) + "…";

        String resolvedChannelId = !channelId.isEmpty() ? channelId : string(row, "channelId");
        String builtinSticker = "";
        HudMedia media = null;
        List<InlineEmojiPart> inline = List.of();
        URI link = null;
        if (row.has("media") && !row.get("media").isJsonNull()) {
            try {
                JsonObject attachment = JsonParser.parseString(row.get("media").getAsString()).getAsJsonObject();
                String kind = string(attachment, "kind");
                if (attachment.has("inline") && attachment.get("inline").isJsonArray()) {
                    List<InlineEmojiPart> parts = new ArrayList<>();
                    int cursor = 0;
                    for (JsonElement element : attachment.getAsJsonArray("inline")) {
                        if (!(element instanceof JsonObject part)) continue;
                        int start = jsonInt(part, "start", -1);
                        int end = jsonInt(part, "end", -1);
                        String itemId = string(part, "itemId");
                        if (start < cursor || end <= start || end > rawText.length() || itemId.isEmpty()
                                || parts.size() >= InlineEmoji.LIMIT) {
                            break;
                        }
                        parts.add(new InlineEmojiPart(start, end, itemId, string(part, "packId"),
                                jsonBool(part, "official")));
                        cursor = end;
                    }
                    if (!parts.isEmpty()) {
                        preview = rawText.replace('\r', ' ').replace('\n', ' ');
                        if (preview.length() > 240) preview = preview.substring(0, 237) + "…";
                        int previewLength = preview.length();
                        inline = parts.stream().filter(part -> part.end() <= previewLength).toList();
                    }
                }
                switch (kind) {
                    case "sticker" -> builtinSticker = string(attachment, "code");
                    case "link" -> {
                        URI candidate = URI.create(string(attachment, "url"));
                        if ("https".equalsIgnoreCase(candidate.getScheme()) && candidate.getHost() != null
                                && candidate.getRawUserInfo() == null) link = candidate;
                    }
                    case "image" -> {
                        String mediaId = string(attachment, "mediaId");
                        if (!mediaId.isEmpty()) {
                            media = new HudMedia("image", mediaId, resolvedChannelId, id, channelKind, true);
                        }
                    }
                    case "pack_sticker", "pack_emoji" -> {
                        String itemId = string(attachment, "itemId");
                        if (!itemId.isEmpty()) {
                            media = new HudMedia(kind, itemId, resolvedChannelId, id, channelKind,
                                    jsonBool(attachment, "official"));
                        }
                    }
                    default -> {}
                }
            } catch (RuntimeException ignored) {}
        }

        seen.add(id);
        if (seen.size() > MAX_SEEN) seen.removeFirst();
        if (client.gui.getChat() instanceof ChatVanillaBridge.NativeChatLayout layout) {
            String marker = NATIVE_MARKER + id;
            nativeMessages.put(marker, new HudEntry(id, string(row, "senderId"), resolvedName,
                    string(row, "senderMinecraftName"), string(row, "senderName"), handle, preview,
                    builtinSticker, media, inline, link, resolvedChannelId, channelKind,
                    string(row, "senderAvatarUrl"), string(row, "senderSkinUrl"), senderProfileId(row),
                    string(row, "originServerName"), originChannel,
                    inline.isEmpty() && media == null ? WaypointChat.format(id, rawText) : null));
            if (nativeMessages.size() > MAX_NATIVE_MESSAGES) nativeMessages.pollFirstEntry();
            layout.mediachat$addMessage(Component.literal(ChatNameStyle.withHandle(resolvedName, handle))
                    .withStyle(style -> style.withInsertion(marker)));
        }
    }

    private static void evaluateChannel(Minecraft client, String channelId, String channelKind, String channelTitle,
                                        JsonArray rows) {
        if (rows == null) return;
        long now = System.currentTimeMillis();
        for (var item : rows) {
            if (item instanceof JsonObject row) evaluateNotice(channelId, channelKind, channelTitle, row, now);
        }
    }

    private static void evaluateNotice(String channelId, String channelKind, String channelTitle,
                                       JsonObject row, long now) {
        if (jsonBool(row, "importedFromServer")) return;
        String id = string(row, "id");
        if (id.isEmpty() || notifiedIds.contains(id)) return;
        long createdAt;
        try {
            createdAt = Instant.parse(string(row, "createdAt")).toEpochMilli();
        } catch (DateTimeParseException | ArithmeticException ignored) {
            return;
        }
        if (createdAt < notifyAfterMs - NOTIFY_SLACK_MS || createdAt > now + 60_000L) return;
        String senderId = string(row, "senderId");
        String text = string(row, "text");
        boolean dm = "dm".equals(channelKind);
        if (!senderId.isEmpty() && senderId.equals(selfId)) {
            markNotified(id);
            return;
        }
        boolean mention = mentionsSelf(text);
        if (!dm && !mention) return;
        if (dm && senderId.isEmpty()) return;
        markNotified(id);

        String resolvedName = ChatNameStyle.resolve(
                string(row, "senderChatNameStyle"),
                string(row, "senderMinecraftName"),
                string(row, "senderName"),
                "?");
        String senderLabel = ChatNameStyle.withHandle(resolvedName, string(row, "senderHandle"));
        String body = text.isBlank()
                ? tr("screen.mediachat.hud.attachment")
                : text.strip().replaceAll("\\s+", " ");
        if (body.length() > 140) body = body.substring(0, 137) + "…";
        String title = mention ? tr("screen.mediachat.hud.mention") : tr("screen.mediachat.hud.dm");
        String resolvedChannelTitle = dm ? senderLabel : (channelTitle == null ? "" : channelTitle);
        Notice notice = new Notice(id, channelId, channelKind, resolvedChannelTitle, id, title, senderLabel, body,
                string(row, "senderAvatarUrl"), string(row, "senderSkinUrl"), senderProfileId(row), "avatar0", mention,
                now + NOTICE_MS);
        notices.removeIf(existing -> existing.messageId().equals(id));
        notices.addFirst(notice);
        while (notices.size() > MAX_NOTICES) notices.removeLast();
    }

    private static UUID senderProfileId(JsonObject row) {
        String profileId = string(row, "senderProfileId");
        if (profileId.isEmpty()) return null;
        try {
            return UUID.fromString(profileId);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static void markNotified(String id) {
        notifiedIds.add(id);
        if (notifiedIds.size() > MAX_NOTIFIED) notifiedIds.removeFirst();
    }

    private static boolean mentionsSelf(String text) {
        if (text == null || text.indexOf('@') < 0 || selfId.isEmpty()) return false;
        Matcher matcher = MENTION.matcher(text);
        while (matcher.find()) {
            String token = matcher.group(1).toLowerCase(Locale.ROOT);
            if (!selfHandle.isEmpty() && selfHandle.toLowerCase(Locale.ROOT).equals(token)) return true;
            if (!selfMinecraftName.isEmpty() && selfMinecraftName.toLowerCase(Locale.ROOT).equals(token)) return true;
            if (!selfName.isEmpty() && selfName.toLowerCase(Locale.ROOT).equals(token)) return true;
        }
        return false;
    }

    private static String kindTitle(String kind) {
        return switch (kind == null ? "" : kind) {
            case "server" -> "Сервер";
            case "global" -> "Общий";
            case "group" -> "Группа";
            case "dm" -> tr("screen.mediachat.hud.dm");
            default -> "";
        };
    }

    static boolean isNativeMessage(Component content) {
        return isNativeMarker(content.getStyle().getInsertion());
    }

    static boolean isNativeMarker(String marker) {
        return marker != null && marker.startsWith(NATIVE_MARKER);
    }

    static Component vanillaSender(UUID profileId, String name, String handle, ChatNameColor colors, Style style) {
        var client = Minecraft.getInstance();
        var playerInfo = client.getConnection() == null ? null : client.getConnection().getPlayerInfo(profileId);
        String mcName = playerInfo == null ? name : playerInfo.getProfile().getName();
        var identity = ChatNameStyle.lookup(profileId, mcName);
        String marker = VANILLA_PLAYER + profileId;
        vanillaPlayers.put(marker, new ChatPlayerTooltip.Player(identity == null ? "" : identity.userId(), profileId,
                name, mcName, identity == null ? "" : identity.displayName(), handle,
                identity == null ? "" : identity.avatarUrl(), identity == null ? "" : identity.skinUrl(), "avatar0"));
        if (vanillaPlayers.size() > MAX_NATIVE_MESSAGES) vanillaPlayers.pollFirstEntry();
        var prefix = Component.empty();
        if (avatarInset() > 0) prefix.append(avatarSpace(marker));
        return prefix.append(colors.label(name, handle, style.withInsertion(marker + "#name")));
    }

    private static Component avatarSpace(String marker) {
        return MediaPicker.inlineGlyph(0).copy().withStyle(style -> style.withInsertion(marker + "#avatar"));
    }

    static void reflowNativeMessages() {
        if (!nativeMessages.isEmpty()) Minecraft.getInstance().gui.getChat().rescaleChat();
    }

    static Component layoutNativeMessage(Component content, Font font, int width, int lineHeight) {
        String marker = content.getStyle().getInsertion();
        HudEntry entry = nativeMessages.get(marker);
        if (entry == null) return content;
        if (entry.link() != null || entry.waypoint() != null) {
            var linkText = Component.empty();
            if (ChatMenus.isEnabled(Setting.AVATARS)) {
                linkText.append(avatarSpace(marker));
            }
            linkText.append(messageText(entry, Style.EMPTY.withInsertion(marker + "#name")));
            if (entry.link() != null) {
                linkText.append(" ").append(
                        Component.translatable("screen.mediachat.hud.attachment").withStyle(style -> style.withColor(0x55ffff)
                                .withUnderlined(true).withClickEvent(new ClickEvent(ClickEvent.Action.OPEN_URL, entry.link().toString()))));
            }
            return linkText;
        }
        int lines = layoutEntryLines(font, entry, width).size()
                + Math.ceilDiv(mediaHeight(entry, width - avatarInset(), lineHeight), lineHeight);
        var placeholder = Component.empty();
        for (int index = 0; index < lines; index++) {
            if (index != 0) placeholder.append("\n");
            String rowMarker = marker + "#" + index;
            placeholder.append(Component.literal("·").withStyle(style -> style.withInsertion(rowMarker)));
        }
        return placeholder;
    }

    static boolean drawNativeRow(GuiGraphics graphics, Font font, FormattedCharSequence text,
                                 int x, int lineTop, int width, int lineHeight, int textOffset, double scale, int alpha) {
        if (nativeMessages.isEmpty() && vanillaPlayers.isEmpty()) return false;
        String[] insertion = new String[1];
        text.accept((index, style, codepoint) -> {
            if (isNativeMarker(style.getInsertion())) {
                insertion[0] = style.getInsertion();
                return false;
            }
            return true;
        });
        String marker = insertion[0];
        if (!isNativeMarker(marker)) return false;
        int separator = marker.lastIndexOf('#');
        if (separator < NATIVE_MARKER.length()) return false;
        String key = marker.substring(0, separator);
        HudEntry entry = nativeMessages.get(key);
        String row = marker.substring(separator + 1);
        if (row.equals("avatar")) {
            int[] avatarX = {x};
            text.accept((index, style, codepoint) -> {
                if (marker.equals(style.getInsertion())) return false;
                avatarX[0] += font.width(FormattedCharSequence.codepoint(codepoint, style));
                return true;
            });
            var player = entry == null ? currentVanillaPlayer(key) : player(entry);
            if (player != null && avatarInset() > 0) drawAvatar(graphics, player, avatarX[0], lineTop, lineHeight);
            return false;
        }
        if (row.equals("name")) return false;
        if (entry == null) return true;
        int index = Integer.parseInt(row);
        int upper = Mth.floor(lineTop * scale);
        int lower = Mth.floor((lineTop + lineHeight) * scale);
        graphics.enableScissor(0, upper, Mth.ceil((width + 4) * scale), lower);
        try {
            drawEntry(graphics, font, entry, x, lineTop - index * lineHeight, width, lineHeight, textOffset, alpha);
        } finally {
            graphics.disableScissor();
        }
        return true;
    }

    static ChatPlayerTooltip.Player nativePlayerAt(Font font, FormattedCharSequence line, int x) {
        Style style = font.getSplitter().componentStyleAtWidth(line, x);
        String marker = style == null ? null : style.getInsertion();
        if (isNativeMarker(marker)) {
            int split = marker.lastIndexOf('#');
            if (split > NATIVE_MARKER.length()) {
                String key = marker.substring(0, split);
                var entry = nativeMessages.get(key);
                if (entry != null && (marker.endsWith("#avatar") || marker.endsWith("#name"))) return player(entry);
                if (key.startsWith(VANILLA_PLAYER)) return currentVanillaPlayer(key);
            }
        }
        String[] first = new String[1];
        line.accept((index, content, glyph) -> {
            first[0] = content.getInsertion();
            return false;
        });
        if (!isNativeMarker(first[0]) || !first[0].endsWith("#0")) return null;
        var entry = nativeMessages.get(first[0].substring(0, first[0].length() - 2));
        return entry != null && x <= avatarInset() + font.width(senderName(entry, Style.EMPTY)) ? player(entry) : null;
    }

    private static ChatPlayerTooltip.Player currentVanillaPlayer(String key) {
        var sender = vanillaPlayers.get(key);
        if (sender == null) return null;
        var identity = ChatNameStyle.lookup(sender.profileId(), sender.minecraftName());
        if (identity == null) return sender;
        return new ChatPlayerTooltip.Player(identity.userId(), sender.profileId(), identity.preferredName(sender.name()),
                identity.minecraftName(), identity.displayName(), identity.handle(), identity.avatarUrl(), identity.skinUrl(), sender.fallback());
    }

    private static int avatarInset() {
        return ChatMenus.isEnabled(Setting.AVATARS) ? 11 : 0;
    }

    private static List<FormattedCharSequence> layoutEntryLines(Font font, HudEntry entry, int width) {
        return font.split(messageText(entry, Style.EMPTY), Math.max(1, width - avatarInset()));
    }

    private static int mediaHeight(HudEntry entry, int width, int lineHeight) {
        if (entry.media() != null && !canShowMedia(entry)) return lineHeight;
        if (entry.media() == null && entry.builtinSticker().isEmpty()) return 0;
        int size = entry.media() != null && entry.media().isPackEmoji() ? 14
                : Math.min(48, Math.max(20, ChatMenus.stickerSizeForHud(24)));
        return Math.max(1, Math.min(width, size));
    }

    private static ChatPlayerTooltip.Player player(HudEntry entry) {
        return new ChatPlayerTooltip.Player(entry.senderId(), entry.profileId(), entry.name(), entry.minecraftName(),
                entry.displayName(), entry.handle(), entry.avatarUrl(), entry.skinUrl(), "avatar0");
    }

    private static void drawAvatar(GuiGraphics graphics, ChatPlayerTooltip.Player player, int x, int top, int lineHeight) {
        int size = Math.min(8, lineHeight);
        ChatPlayerPicker.drawAvatar(graphics, Minecraft.getInstance(), player.avatar(), player.skin(), player.profileId(),
                player.fallback(), false, x, top + (lineHeight - size) / 2, size);
    }

    private static boolean canShowMedia(HudEntry entry) {
        if (entry.media() == null) return false;
        if (entry.media().isImage()) {
            Setting setting = switch (entry.channelKind()) {
                case "group" -> Setting.GROUP;
                case "dm" -> Setting.PERSONAL;
                default -> Setting.SERVER;
            };
            return ChatMenus.isEnabled(setting);
        }
        return entry.media().official() || ChatMenus.isEnabled(Setting.CUSTOM);
    }

    private static MutableComponent senderName(HudEntry entry, Style style) {
        String handle = ChatNameStyle.containsHandle(entry.name(), entry.handle()) ? "" : entry.handle();
        return ChatNameStyle.colorsFor(entry.senderId()).label(entry.name(), handle, style);
    }

    private static MutableComponent messageText(HudEntry entry, Style nameStyle) {
        var heading = Component.empty();
        if (!entry.originServer().isEmpty()) {
            heading.append(Component.literal("[" + entry.originServer() + "] ").withColor(MUTED));
        }
        heading.append(senderName(entry, nameStyle)).append(": ");
        if (entry.waypoint() != null) return heading.append(entry.waypoint());
        String text = entry.text();
        if (text.isEmpty()) {
            if (entry.builtinSticker().isEmpty() && entry.media() == null && entry.link() == null) {
                heading.append(Component.translatable("screen.mediachat.hud.attachment"));
            }
            return heading;
        }
        int cursor = 0;
        for (int i = 0; i < entry.inline().size(); i++) {
            var part = entry.inline().get(i);
            heading.append(MediaPicker.format(text.substring(cursor, part.start()), WHITE));
            heading.append(MediaPicker.inlineGlyph(i));
            cursor = part.end();
        }
        return heading.append(MediaPicker.format(text.substring(cursor), WHITE));
    }

    private static void drawInline(GuiGraphics graphics, Font font, HudEntry entry, FormattedCharSequence line,
                                   int left, int rowTop, int textY, int lineHeight, int color) {
        int[] x = {left};
        int size = Math.min(10, lineHeight);
        line.accept((index, style, codepoint) -> {
            int slot = MediaPicker.inlineIndex(codepoint, style);
            if (slot >= 0 && slot < entry.inline().size()) {
                var part = entry.inline().get(slot);
                var item = new HudMedia("pack_emoji", part.itemId(), entry.channelId(), entry.id(), entry.channelKind(), part.official());
                if (part.official() || ChatMenus.isEnabled(Setting.CUSTOM)) {
                    var image = ChatImageCache.getOrFetch(item.cacheKey(), item.path());
                    if (image != null) {
                        MediaPicker.drawCachedImage(graphics, image, x[0], rowTop + (lineHeight - size) / 2, size);
                    } else {
                        graphics.drawString(font, "·", x[0] + 3, textY, color, false);
                    }
                } else {
                    graphics.drawString(font, "?", x[0] + 2, textY, color, false);
                }
            }
            x[0] += font.width(FormattedCharSequence.codepoint(codepoint, style));
            return true;
        });
    }

    private static void drawEntry(GuiGraphics graphics, Font font, HudEntry entry,
                                  int x, int y, int width, int lineHeight, int textOffset, int alpha) {
        int textColor = WHITE | (alpha << 24);
        int mutedColor = MUTED | (alpha << 24);
        int inset = avatarInset();
        if (inset > 0) drawAvatar(graphics, player(entry), x, y, lineHeight);
        int left = x + inset;
        int curY = y;
        for (var line : layoutEntryLines(font, entry, width)) {
            int textY = curY + textOffset;
            graphics.drawString(font, line, left, textY, textColor, false);
            if (!entry.inline().isEmpty()) {
                drawInline(graphics, font, entry, line, left, curY, textY, lineHeight, mutedColor);
            }
            curY += lineHeight;
        }

        int size = mediaHeight(entry, width - inset, lineHeight);
        int mediaY = curY + (Math.ceilDiv(size, lineHeight) * lineHeight - size) / 2;
        if (entry.builtinSticker().startsWith("sticker/")) {
            MediaPicker.drawSticker(graphics, entry.builtinSticker(), left, mediaY, size);
        } else if (entry.media() != null) {
            HudMedia media = entry.media();
            var ready = canShowMedia(entry) ? ChatImageCache.getOrFetch(media.cacheKey(), media.path()) : null;
            if (ready != null) {
                MediaPicker.drawCachedImage(graphics, ready, left, mediaY, size);
            } else {
                String label = media.isImage() ? "screen.mediachat.hud.image"
                        : media.isPackEmoji() ? "screen.mediachat.hud.emoji" : "screen.mediachat.hud.sticker";
                graphics.drawString(font, "[" + tr(label) + "]", left, curY + textOffset, mutedColor, false);
            }
        }
    }

    static void renderHudNotifications(Minecraft client, GuiGraphics graphics) {
        if ((client.screen != null && !(client.screen instanceof ChatScreen)) || !syncSession()) return;
        int width = client.getWindow().getGuiScaledWidth();
        int height = client.getWindow().getGuiScaledHeight();
        renderNotifications(graphics, width, height, -1, -1);
    }

    static void renderNotifications(GuiGraphics graphics, int viewportW, int viewportH, int mouseX, int mouseY) {
        long now = System.currentTimeMillis();
        notices.removeIf(notice -> now >= notice.expiresAtMs());
        if (notices.isEmpty()) return;
        Minecraft client = Minecraft.getInstance();
        Font font = client.font;
        int width = Math.min(NOTICE_W, Math.max(120, viewportW - 12));
        int x = viewportW - width - 6;
        int y = 6;
        int shown = Math.min(notices.size(), NOTICE_VISIBLE);
        for (int i = 0; i < shown; i++) {
            Notice notice = notices.get(i);
            int top = y + i * (NOTICE_H + NOTICE_GAP);
            boolean hovered = mouseX >= x && mouseX < x + width && mouseY >= top && mouseY < top + NOTICE_H;
            glassFrame(graphics, x, top, width, NOTICE_H);
            int accent = notice.mention() ? 0xffffcf76 : 0xff7be088;
            graphics.fill(x + 2, top + 2, x + 4, top + NOTICE_H - 2, accent);
            glassSlot(graphics, x + 6, top + (NOTICE_H - 20) / 2, 20, 20, 0x99141921);
            ChatPlayerPicker.drawAvatar(graphics, client, notice.avatarUrl(), notice.skinUrl(), notice.profileId(),
                    notice.fallbackSprite(), false, x + 8, top + (NOTICE_H - 16) / 2, 16);
            int textX = x + 30;
            int maxWidth = Math.max(30, width - 36);
            String heading = notice.channelTitle().isEmpty()
                    ? notice.title() : notice.title() + " · " + notice.channelTitle();
            String titleLine = font.plainSubstrByWidth(heading, maxWidth);
            String bodyLine = font.plainSubstrByWidth(notice.senderLabel() + ": " + notice.body(), maxWidth);
            graphics.drawString(font, titleLine, textX, top + 7, notice.mention() ? 0xffffe08a : 0xff9bf0aa, true);
            graphics.drawString(font, bodyLine, textX, top + 20, WHITE, false);
            if (hovered) graphics.renderOutline(x, top, width, NOTICE_H, 0xccf3f6fa);
        }
    }

    static Notice consumeNotification(double mouseX, double mouseY, int viewportW, int viewportH) {
        long now = System.currentTimeMillis();
        notices.removeIf(notice -> now >= notice.expiresAtMs());
        if (notices.isEmpty()) return null;
        int width = Math.min(NOTICE_W, Math.max(120, viewportW - 12));
        int x = viewportW - width - 6;
        int y = 6;
        int shown = Math.min(notices.size(), NOTICE_VISIBLE);
        for (int i = 0; i < shown; i++) {
            int top = y + i * (NOTICE_H + NOTICE_GAP);
            if (mouseX >= x && mouseX < x + width && mouseY >= top && mouseY < top + NOTICE_H) {
                Notice notice = notices.get(i);
                notices.remove(i);
                return notice;
            }
        }
        return null;
    }

    private static String tr(String key, Object... args) {
        return Component.translatable(key, args).getString();
    }

    private static String string(JsonObject object, String key) {
        var value = object.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
                ? value.getAsString() : "";
    }

    private static int jsonInt(JsonObject object, String key, int fallback) {
        var value = object.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()
                ? value.getAsInt() : fallback;
    }

    private static boolean jsonBool(JsonObject object, String key) {
        var value = object.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isBoolean()
                && value.getAsBoolean();
    }
}
