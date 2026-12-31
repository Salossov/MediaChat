package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.ChatComponent;
import net.minecraft.network.chat.Component;

import static dev.mediachat.client.InventoryStyle.glassFrame;
import static dev.mediachat.client.InventoryStyle.glassSlot;

final class ChatHud {
    private static final long RECENT_MS = 10_000;
    private static final int DISPLAY_TICKS = 200;
    private static final int MAX_SEEN = 512;
    private static final int MAX_NOTIFIED = 512;
    private static final int MAX_PENDING_CHANNELS = 32;
    private static final int MAX_NOTICES = 6;
    private static final int NOTICE_VISIBLE = 4;
    private static final long NOTICE_MS = 9_000L;
    private static final long NOTIFY_SLACK_MS = 2_000L;
    private static final int NOTICE_W = 188;
    private static final int NOTICE_H = 36;
    private static final int NOTICE_GAP = 4;
    private static final Pattern MENTION = Pattern.compile("@([A-Za-z0-9_]{3,16})");

    record Notice(String id, String channelId, String channelKind, String channelTitle, String messageId,
                  String title, String senderLabel, String body, String avatarUrl, String skinUrl,
                  UUID profileId, String fallbackSprite, boolean mention, long expiresAtMs) {}

    private static final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private static final LinkedHashSet<String> pending = new LinkedHashSet<>();
    private static final LinkedHashSet<String> notifiedIds = new LinkedHashSet<>();
    private static final List<Notice> notices = new ArrayList<>();
    private static final List<Runnable> selfWaiters = new ArrayList<>();
    private static ChatNetwork.SessionStamp session;
    private static ChatComponent chat;
    private static boolean loading;
    private static int lastVanillaMessage = -DISPLAY_TICKS;
    private static int lastMediaChatMessage = -DISPLAY_TICKS;
    private static long notifyAfterMs;
    private static String selfId = "";
    private static String selfHandle = "";
    private static String selfMinecraftName = "";
    private static String selfName = "";
    private static boolean selfRequested;

    private ChatHud() {}

    static void clear() {
        session = null;
        chat = null;
        loading = false;
        seen.clear();
        pending.clear();
        notifiedIds.clear();
        notices.clear();
        selfWaiters.clear();
        selfId = "";
        selfHandle = "";
        selfMinecraftName = "";
        selfName = "";
        selfRequested = false;
        notifyAfterMs = 0L;
        lastMediaChatMessage = -DISPLAY_TICKS;
    }

    static void onVanillaMessage(Minecraft client) {
        lastVanillaMessage = client.gui.getGuiTicks();
    }

    static void fetchRecent(Minecraft client, String channel) {
        fetchRecent(client, channel, null);
    }

    static void fetchRecent(Minecraft client, String channel, String channelKind) {
        if (!syncSession() || pending.size() >= MAX_PENDING_CHANNELS) return;
        String key = channel + "\n" + (channelKind == null ? "" : channelKind);
        if (!pending.add(key)) return;
        ensureSelf(client, () -> fetchNext(client));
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
                observe(client, rows);
                evaluateChannel(client, channel, channelKind, kindTitle(channelKind), rows);
            }
            fetchNext(client);
        }));
    }

    static void observe(Minecraft client, JsonArray rows) {
        if (!syncSession()) return;
        long now = System.currentTimeMillis();
        for (var item : rows) {
            if (item instanceof JsonObject row) observeMessage(client, row, now);
        }
    }

    static void observeChannel(Minecraft client, String channelId, String channelKind, String channelTitle,
                               JsonArray rows) {
        if (!syncSession() || rows == null) return;
        observe(client, rows);
        evaluateChannel(client, channelId, channelKind, channelTitle, rows);
    }

    static void observe(Minecraft client, JsonObject row) {
        if (syncSession()) observeMessage(client, row, System.currentTimeMillis());
    }

    static void setSelf(String id, String handle, String minecraftName, String name) {
        syncSession();
        selfId = id == null ? "" : id;
        String normalizedHandle = handle == null ? "" : handle.strip();
        while (normalizedHandle.startsWith("@")) normalizedHandle = normalizedHandle.substring(1);
        selfHandle = normalizedHandle;
        selfMinecraftName = minecraftName == null ? "" : minecraftName.strip();
        selfName = name == null ? "" : name.strip();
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
            setSelf(string(user, "id"), string(user, "handle"), string(user, "minecraftName"), string(user, "name"));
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

    private static void observeMessage(Minecraft client, JsonObject row, long now) {
        String id = string(row, "id");
        if (id.isEmpty() || seen.contains(id)) return;
        try {
            long createdAt = Instant.parse(string(row, "createdAt")).toEpochMilli();
            if (createdAt < now - RECENT_MS) return;
        } catch (DateTimeParseException | ArithmeticException ignored) {
            return;
        }
        String author = string(row, "senderMinecraftName");
        if (author.isEmpty()) author = string(row, "senderName");
        if (author.isEmpty()) return;
        String handle = string(row, "senderHandle");
        String body = string(row, "text");
        var content = Component.literal(author + (handle.isEmpty() ? "" : " @" + handle) + ": ");
        if (body.isBlank()) {
            content.append(Component.translatable("screen.mediachat.hud.attachment"));
        } else {
            String preview = body.strip().replaceAll("\\s+", " ");
            content.append(preview.length() > 240 ? preview.substring(0, 237) + "…" : preview);
        }
        seen.add(id);
        if (seen.size() > MAX_SEEN) seen.removeFirst();
        if (chat == null) chat = new ChatComponent(client);
        chat.addMessage(content);
        lastMediaChatMessage = client.gui.getGuiTicks();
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

        String senderMinecraft = string(row, "senderMinecraftName");
        String senderName = string(row, "senderName");
        String senderHandle = string(row, "senderHandle");
        String senderLabel = !senderMinecraft.isEmpty() ? senderMinecraft : !senderName.isEmpty() ? senderName : "?";
        if (!senderHandle.isEmpty()) senderLabel += " @" + senderHandle;
        String body = text.isBlank()
                ? tr("screen.mediachat.hud.attachment")
                : text.strip().replaceAll("\\s+", " ");
        if (body.length() > 140) body = body.substring(0, 137) + "…";
        String title = mention ? tr("screen.mediachat.hud.mention") : tr("screen.mediachat.hud.dm");
        String resolvedChannelTitle = dm ? senderLabel : (channelTitle == null ? "" : channelTitle);
        UUID profileId = null;
        try {
            String rawProfile = string(row, "senderProfileId");
            if (!rawProfile.isEmpty()) profileId = UUID.fromString(rawProfile);
        } catch (IllegalArgumentException ignored) {}
        Notice notice = new Notice(id, channelId, channelKind, resolvedChannelTitle, id, title, senderLabel, body,
                string(row, "senderAvatarUrl"), string(row, "senderSkinUrl"), profileId, "avatar0", mention,
                now + NOTICE_MS);
        notices.removeIf(existing -> existing.messageId().equals(id));
        notices.addFirst(notice);
        while (notices.size() > MAX_NOTICES) notices.removeLast();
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

    static void render(Minecraft client, GuiGraphics graphics) {
        if (chat == null || client.screen != null || !syncSession()) return;
        int tick = client.gui.getGuiTicks();
        if (tick - lastMediaChatMessage >= DISPLAY_TICKS) return;
        int nativeHeight = tick - lastVanillaMessage < DISPLAY_TICKS
                ? (int) Math.ceil(client.gui.getChat().getHeight() * client.gui.getChat().getScale()) : 0;
        graphics.pose().pushPose();
        graphics.pose().translate(0, -nativeHeight, 0);
        try {
            chat.render(graphics, tick, 0, 0, false);
        } finally {
            graphics.pose().popPose();
        }
    }

    static void renderHudNotifications(Minecraft client, GuiGraphics graphics) {
        if (client.screen != null || !syncSession()) return;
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
            graphics.drawString(font, bodyLine, textX, top + 20, 0xfff3f6fa, false);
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
}
