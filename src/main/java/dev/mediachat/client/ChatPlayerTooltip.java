package dev.mediachat.client;

import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.inventory.tooltip.DefaultTooltipPositioner;
import net.minecraft.client.gui.screens.inventory.tooltip.TooltipRenderUtil;
import net.minecraft.locale.Language;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.Style;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.UUID;

final class ChatPlayerTooltip {
    record Player(String id, UUID profileId, String name, String minecraftName, String displayName,
                  String handle, String avatar, String skin, String fallback) {}

    private record Profile(boolean online, String server, JsonObject stats) {}
    private record Entry(long expires, Profile profile) {}

    private static final long TTL_MS = 30_000;
    private static final int MAX_ENTRIES = 128;
    private static final LinkedHashMap<String, Entry> profiles = new LinkedHashMap<>();
    private static ChatNetwork.SessionStamp session;

    private ChatPlayerTooltip() {}

    static void invalidate(String id) { profiles.remove(id); }

    static void clear() {
        profiles.clear();
        session = null;
    }

    private static Entry profile(Minecraft client, String id) {
        var current = ChatNetwork.sessionStamp();
        if (!current.equals(session)) {
            clear();
            session = current;
        }
        if (id.isEmpty() || !current.valid()) return null;
        long now = System.currentTimeMillis();
        var cached = profiles.get(id);
        if (cached != null && cached.expires() > now) return cached;
        var pending = new Entry(now + TTL_MS, null);
        profiles.put(id, pending);
        if (profiles.size() > MAX_ENTRIES) profiles.pollFirstEntry();
        ChatNetwork.player(id).whenComplete((json, error) -> client.execute(() -> {
            if (!current.equals(ChatNetwork.sessionStamp()) || profiles.get(id) != pending) return;
            var profile = error == null && json != null ? new Profile(
                    json.has("online") && json.get("online").getAsBoolean(),
                    json.has("serverName") && !json.get("serverName").isJsonNull() ? json.get("serverName").getAsString() : "",
                    json.get("stats") instanceof JsonObject stats ? stats : null) : new Profile(false, "", null);
            profiles.put(id, new Entry(System.currentTimeMillis() + (error == null ? TTL_MS : 15_000), profile));
        }));
        return pending;
    }

    static void draw(GuiGraphics graphics, Minecraft client, Player player, int x, int y, int width, int height) {
        var font = client.font;
        var entry = profile(client, player.id());
        var lines = new ArrayList<Component>();
        var colors = ChatNameStyle.colorsFor(player.id());
        lines.add(colors.label(player.name(), "", Style.EMPTY));
        if (!player.handle().isEmpty()) lines.add(colors.label("", player.handle(), Style.EMPTY));
        if (!player.minecraftName().isEmpty() && !player.minecraftName().equals(player.name())) {
            lines.add(Component.literal("Minecraft: " + player.minecraftName()).withColor(0xffe6e6e6));
        }
        if (!player.displayName().isEmpty() && !player.displayName().equals(player.name())
                && !player.displayName().equals(player.minecraftName())) {
            lines.add(Component.literal(player.displayName()).withColor(0xffe6e6e6));
        }
        var connection = client.getConnection();
        var onlinePlayer = player.profileId() == null || connection == null ? null : connection.getPlayerInfo(player.profileId());
        if (entry != null && entry.profile() == null) {
            lines.add(Component.translatable("screen.mediachat.player.loading").withColor(0xffa5a5a5));
        } else {
            var info = entry == null ? null : entry.profile();
            boolean online = onlinePlayer != null || info != null && info.online();
            var status = Component.translatable(online ? "screen.mediachat.player.online" : "screen.mediachat.player.offline")
                    .withColor(online ? 0xff91d4ad : 0xffa5a5a5);
            if (online && info != null && !info.server().isBlank()) status.append(" · " + info.server());
            if (onlinePlayer != null && onlinePlayer.getLatency() >= 0) {
                status.append(" · " + onlinePlayer.getLatency() + " ms");
            }
            lines.add(status);
            if (info != null && info.stats() != null) {
                long seconds = count(info.stats(), "playtimeSec");
                lines.add(Component.translatable("screen.mediachat.player.playtime", "%d:%02d:%02d".formatted(
                        seconds / 3600, seconds / 60 % 60, seconds % 60)));
                lines.add(Component.translatable("screen.mediachat.player.sessions", count(info.stats(), "sessionsCount")));
                lines.add(Component.translatable("screen.mediachat.player.deaths", count(info.stats(), "deaths")));
            }
        }

        int avatarSize = 20;
        int textOffset = avatarSize + 6;
        int lineHeight = font.lineHeight + 1;
        int contentWidth = Math.min(width - 8, textOffset + lines.stream().mapToInt(font::width).max().orElse(0));
        int contentHeight = Math.max(avatarSize, lines.size() * lineHeight - 1);
        var position = DefaultTooltipPositioner.INSTANCE.positionTooltip(width, height, x, y, contentWidth, contentHeight);
        graphics.flush();
        graphics.pose().pushPose();
        graphics.pose().translate(0, 0, 400);
        try {
            TooltipRenderUtil.renderTooltipBackground(graphics, position.x(), position.y(), contentWidth, contentHeight, 0);
            ChatPlayerPicker.drawAvatar(graphics, client, player.avatar(), player.skin(), player.profileId(),
                    player.fallback(), false, position.x(), position.y(), avatarSize);
            int ty = position.y();
            for (var line : lines) {
                var clipped = font.getSplitter().headByWidth(line, Math.max(1, contentWidth - textOffset), Style.EMPTY);
                graphics.drawString(font, Language.getInstance().getVisualOrder(clipped),
                        position.x() + textOffset, ty, 0xffffffff, true);
                ty += lineHeight;
            }
        } finally {
            graphics.pose().popPose();
        }
    }

    private static long count(JsonObject stats, String field) {
        var value = stats.get(field);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()
                ? Math.max(0, value.getAsLong()) : 0;
    }
}
