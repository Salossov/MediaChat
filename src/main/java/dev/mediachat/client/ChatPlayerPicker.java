package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.components.PlayerFaceRenderer;
import net.minecraft.network.chat.Component;
import net.minecraft.util.Mth;
import org.lwjgl.glfw.GLFW;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;

import static dev.mediachat.client.InventoryStyle.*;

final class ChatPlayerPicker {
    static final long DEBOUNCE_MS = 220L;
    static final int ROW_HEIGHT = 30;
    static final int ROW_GAP = 2;
    static final int ROW_STEP = ROW_HEIGHT + ROW_GAP;
    static final int SCROLLBAR_WIDTH = 6;

    static final int TEXT_WHITE = 0xfff3f6fa;
    static final int TEXT_MUTED = 0xffadc2cf;
    static final int TEXT_GOLD = 0xffffcf76;
    static final int ONLINE_COLOR = 0xff7be088;
    static final int OFFLINE_COLOR = 0xff8ea0ad;
    static final int SERVER_COLOR = 0xff94b4c4;
    static final int MODAL_SCRIM = 0x80000000;
    static final int MODAL_FILL = 0xf0181f28;
    static final int MODAL_OUTLINE = 0xf20e1218;
    static final int MODAL_INNER_OUTLINE = 0x55a8b5c6;
    static final int ROW_FILL = 0xd8242e3b;
    static final int ROW_HOVER_FILL = 0xe8364557;
    static final int ROW_ACTIVE_FILL = 0xee385064;
    static final int ROW_SELECTED_FILL = 0xea2b4d47;
    static final int FIELD_FILL = 0xf011161d;
    static final int BUTTON_FILL = 0xde232c37;
    static final int BUTTON_HOVER_FILL = 0xf239485b;
    static final int BUTTON_DISABLED_FILL = 0xc81a2029;
    static final int BUTTON_ACCENT_FILL = 0xe8305158;
    static final int BUTTON_ACCENT_HOVER_FILL = 0xf23f6770;

    record PlayerOption(String id, String name, String handle, String minecraftName, String chatNameStyle,
                        String avatarUrl, String skinUrl, UUID profileId,
                        boolean online, String serverName) {
        String displayName() {
            return ChatNameStyle.resolve(chatNameStyle, minecraftName, name, name);
        }

        String handleLabel() {
            return handle.isEmpty() ? "" : "@" + handle;
        }

        String statusLabel() {
            return online ? "В сети" : "Не в сети";
        }

        String compactServerName() {
            return online ? serverName : "";
        }

        String fallbackSprite() {
            int bucket = Math.floorMod(id.hashCode(), 3);
            return "avatar" + bucket;
        }

        static PlayerOption fromJson(JsonObject obj) {
            ChatNameStyle.recordFromPlayerJson(obj);
            String id = jsonString(obj, "id", "");
            String name = jsonString(obj, "name", "");
            String rawHandle = ChatNameStyle.normalizeHandle(jsonString(obj, "handle", ""));
            String minecraftName = jsonString(obj, "minecraftName", name);
            String chatNameStyle = ChatNameStyle.normalize(jsonString(obj, "chatNameStyle", ChatNameStyle.MINECRAFT));
            String avatarUrl = jsonString(obj, "avatarUrl", "");
            String skinUrl = jsonString(obj, "skinUrl", "");
            UUID profileId = parseUuid(jsonString(obj, "profileId", ""));
            boolean online = obj.has("online") && !obj.get("online").isJsonNull() && obj.get("online").getAsBoolean();
            String serverName = jsonString(obj, "serverName", "").strip();
            return new PlayerOption(id, name, rawHandle, minecraftName, chatNameStyle,
                    avatarUrl, skinUrl, profileId, online, serverName);
        }

        private static UUID parseUuid(String value) {
            if (value == null || value.isBlank()) return null;
            try {
                return UUID.fromString(value.strip());
            } catch (IllegalArgumentException ignored) {
                return null;
            }
        }
    }

    private record Hit(int x, int y, int w, int h, Runnable action) {
        boolean contains(double mx, double my) {
            return mx >= x && mx < x + w && my >= y && my < y + h;
        }
    }

    private final Function<String, CompletableFuture<JsonObject>> searchApi;
    private final BooleanSupplier sessionCurrent;
    private final Consumer<Throwable> errorHandler;
    private final Consumer<PlayerOption> onActivate;
    private final boolean multiSelect;

    private final List<Hit> hits = new ArrayList<>();
    private EditBox searchBox;
    private boolean open;
    private boolean loading;
    private String errorMessage = "";
    private String lastInput = "";
    private String pendingQuery = "";
    private String loadedQuery = null;
    private long pendingAtMs;
    private long requestSeq;
    private List<PlayerOption> rawResults = List.of();
    private List<PlayerOption> results = List.of();
    private Set<String> excludedIds = Set.of();
    private Set<String> selectedIds = Set.of();
    private int activeIndex = -1;
    private int scroll;
    private int lastMaxRows = 4;
    private int listX, listY, listW, listH;
    private int clearX, clearY, clearW, clearH;
    private boolean hasClearButton;
    private int scrollbarX, scrollbarY, scrollbarH;
    private boolean scrollbarDragging;

    ChatPlayerPicker(boolean multiSelect,
                     Function<String, CompletableFuture<JsonObject>> searchApi,
                     BooleanSupplier sessionCurrent,
                     Consumer<Throwable> errorHandler,
                     Consumer<PlayerOption> onActivate) {
        this.multiSelect = multiSelect;
        this.searchApi = searchApi;
        this.sessionCurrent = sessionCurrent;
        this.errorHandler = errorHandler;
        this.onActivate = onActivate;
    }

    void open(Font font, String hint, Set<String> excludedIds, Set<String> selectedIds) {
        this.excludedIds = excludedIds == null ? Set.of() : Set.copyOf(excludedIds);
        this.selectedIds = selectedIds == null ? Set.of() : selectedIds;
        searchBox = new EditBox(font, 0, 0, 120, 12, Component.literal(hint));
        searchBox.setMaxLength(40);
        searchBox.setBordered(false);
        searchBox.setCanLoseFocus(true);
        searchBox.setFocused(true);
        searchBox.setValue("");
        open = true;
        scrollbarDragging = false;
        hits.clear();
        rawResults = List.of();
        results = List.of();
        activeIndex = -1;
        scroll = 0;
        lastInput = "";
        pendingQuery = "";
        loadedQuery = null;
        pendingAtMs = 0L;
        errorMessage = "";
        dispatchSearch("");
    }

    void setExcludedIds(Set<String> excludedIds) {
        this.excludedIds = excludedIds == null ? Set.of() : Set.copyOf(excludedIds);
        applyExclusionFilter(false);
    }

    void setSelectedIds(Set<String> selectedIds) {
        this.selectedIds = selectedIds == null ? Set.of() : selectedIds;
    }

    void setFocused(boolean focused) {
        if (searchBox != null) searchBox.setFocused(focused);
    }

    boolean isFocused() {
        return searchBox != null && searchBox.isFocused();
    }

    void setError(String message) {
        errorMessage = message == null ? "" : message;
    }

    String errorMessage() {
        return errorMessage;
    }

    String query() {
        return searchBox == null ? "" : searchBox.getValue().strip();
    }

    boolean isOpen() {
        return open;
    }

    void cancel() {
        open = false;
        loading = false;
        pendingAtMs = 0L;
        scrollbarDragging = false;
        requestSeq++;
        hits.clear();
    }

    void tick() {
        if (!open || searchBox == null) return;
        String current = searchBox.getValue().strip();
        if (!current.equals(lastInput)) {
            lastInput = current;
            errorMessage = "";
            pendingQuery = current;
            pendingAtMs = System.currentTimeMillis() + DEBOUNCE_MS;
            loading = true;
            requestSeq++;
            scroll = 0;
            activeIndex = results.isEmpty() ? -1 : 0;
        }
        if (pendingAtMs > 0L && System.currentTimeMillis() >= pendingAtMs) {
            String nextQuery = pendingQuery;
            pendingAtMs = 0L;
            dispatchSearch(nextQuery);
        }
    }

    void triggerImmediate(String query) {
        if (!open) return;
        String normalized = query == null ? "" : query.strip();
        lastInput = normalized;
        pendingQuery = normalized;
        pendingAtMs = 0L;
        dispatchSearch(normalized);
    }

    private void dispatchSearch(String query) {
        if (!open || !sessionCurrent.getAsBoolean()) return;
        final long seq = ++requestSeq;
        loading = true;
        errorMessage = "";
        CompletableFuture<JsonObject> future;
        try {
            future = searchApi.apply(query);
        } catch (RuntimeException error) {
            loading = false;
            errorMessage = ChatMediaInput.friendlyError(error, "Не удалось загрузить игроков");
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        future.whenComplete((response, failure) -> minecraft.execute(() -> {
            if (!open || seq != requestSeq || !sessionCurrent.getAsBoolean()) return;
            if (!query().equals(query)) return;
            if (failure != null) {
                loading = false;
                if (errorHandler != null) errorHandler.accept(failure);
                if (!open || seq != requestSeq) return;
                rawResults = List.of();
                results = List.of();
                activeIndex = -1;
                scroll = 0;
                errorMessage = ChatMediaInput.friendlyError(failure, "Не удалось загрузить игроков");
                return;
            }
            List<PlayerOption> parsed = new ArrayList<>();
            if (response != null && response.has("players") && response.get("players").isJsonArray()) {
                JsonArray array = response.getAsJsonArray("players");
                for (JsonElement element : array) {
                    if (element.isJsonObject()) {
                        PlayerOption option = PlayerOption.fromJson(element.getAsJsonObject());
                        if (!option.id().isEmpty()) parsed.add(option);
                    }
                }
            }
            loading = false;
            errorMessage = "";
            loadedQuery = query;
            rawResults = parsed;
            applyExclusionFilter(true);
        }));
    }

    private void applyExclusionFilter(boolean resetActive) {
        List<PlayerOption> filtered = new ArrayList<>(rawResults.size());
        for (PlayerOption option : rawResults) {
            if (!excludedIds.contains(option.id())) filtered.add(option);
        }
        results = filtered;
        if (results.isEmpty()) {
            activeIndex = -1;
            scroll = 0;
        } else {
            if (resetActive || activeIndex < 0) activeIndex = 0;
            else activeIndex = Mth.clamp(activeIndex, 0, results.size() - 1);
            ensureVisible(activeIndex, lastMaxRows);
        }
    }

    private void ensureVisible(int index, int maxRows) {
        if (index < 0 || maxRows <= 0) {
            scroll = 0;
            return;
        }
        int limit = Math.max(0, results.size() - maxRows);
        if (index < scroll) scroll = index;
        else if (index >= scroll + maxRows) scroll = index - maxRows + 1;
        scroll = Mth.clamp(scroll, 0, limit);
    }

    void drawSearchField(GuiGraphics g, Font font, int x, int y, int w, int h,
                         int mx, int my, float partialTick, String hint) {
        if (searchBox == null) return;
        boolean focused = searchBox.isFocused();
        glassSlot(g, x, y, w, h, FIELD_FILL);
        if (focused) g.renderOutline(x, y, w, h, 0xaa7be088);
        boolean showClear = !searchBox.getValue().isEmpty();
        hasClearButton = showClear;
        int clearReserve = showClear ? 16 : 0;
        searchBox.setPosition(x + 5, y + (h - 8) / 2);
        searchBox.setWidth(Math.max(10, w - 10 - clearReserve));
        searchBox.setSuggestion(searchBox.getValue().isEmpty() ? hint : null);
        searchBox.render(g, mx, my, partialTick);
        if (showClear) {
            clearX = x + w - 15;
            clearY = y + 2;
            clearW = 13;
            clearH = h - 4;
            boolean hovered = mx >= clearX && mx < clearX + clearW && my >= clearY && my < clearY + clearH;
            if (hovered) g.fill(clearX, clearY, clearX + clearW, clearY + clearH, 0x40ffffff);
            g.drawCenteredString(font, "×", clearX + clearW / 2, y + (h - 8) / 2, hovered ? TEXT_WHITE : TEXT_MUTED);
        }
    }

    String statusSummary() {
        if (loading && pendingAtMs > 0L) return "Поиск...";
        if (loading) return results.isEmpty() ? "Поиск..." : "Обновление...";
        if (!errorMessage.isEmpty()) return errorMessage;
        if (results.isEmpty()) {
            return query().isEmpty() ? "Список игроков пуст" : "Игрок не найден";
        }
        return "";
    }

    void drawList(GuiGraphics g, Font font, Minecraft minecraft,
                  int x, int y, int w, int maxRows, int mx, int my) {
        hits.clear();
        lastMaxRows = Math.max(1, maxRows);
        int listHeight = lastMaxRows * ROW_HEIGHT + Math.max(0, lastMaxRows - 1) * ROW_GAP;
        listX = x;
        listY = y;
        listW = w;
        listH = listHeight;
        int limit = Math.max(0, results.size() - lastMaxRows);
        scroll = Mth.clamp(scroll, 0, limit);
        scrollbarH = 0;

        if (results.isEmpty()) {
            glassSlot(g, x, y, w, listHeight, 0xd8131921);
            String msg = statusSummary();
            int color = !errorMessage.isEmpty() ? 0xffffa6a6 : TEXT_MUTED;
            int cy = y + (listHeight - 8) / 2;
            g.drawCenteredString(font, font.plainSubstrByWidth(msg, Math.max(20, w - 16)), x + w / 2, cy, color);
            return;
        }

        boolean showScrollbar = limit > 0;
        int rowW = showScrollbar ? w - SCROLLBAR_WIDTH - 2 : w;
        int count = Math.min(lastMaxRows, results.size() - scroll);
        for (int i = 0; i < count; i++) {
            int index = scroll + i;
            PlayerOption player = results.get(index);
            int rowY = y + i * ROW_STEP;
            boolean hovered = mx >= x && mx < x + rowW && my >= rowY && my < rowY + ROW_HEIGHT;
            boolean active = index == activeIndex;
            boolean selected = multiSelect && selectedIds.contains(player.id());
            drawRow(g, font, minecraft, player, x, rowY, rowW, ROW_HEIGHT,
                    hovered, active, selected, multiSelect);
            hits.add(new Hit(x, rowY, rowW, ROW_HEIGHT, () -> {
                activeIndex = index;
                onActivate.accept(player);
            }));
        }

        if (showScrollbar) {
            scrollbarX = x + rowW + 2;
            scrollbarY = y;
            scrollbarH = listHeight;
            glassSlot(g, scrollbarX, scrollbarY, SCROLLBAR_WIDTH, scrollbarH, 0x7011161e);
            int thumbH = Math.max(12, scrollbarH * lastMaxRows / results.size());
            int thumbY = scrollbarY + (scrollbarH - thumbH) * scroll / Math.max(1, limit);
            int thumbColor = scrollbarDragging ? 0xff9fb0c0 : 0xcc6b7c8d;
            g.fill(scrollbarX + 1, thumbY + 1, scrollbarX + SCROLLBAR_WIDTH - 1, thumbY + thumbH - 1, thumbColor);
        }
    }

    static void drawRow(GuiGraphics g, Font font, Minecraft minecraft,
                        PlayerOption player, int x, int y, int w, int h,
                        boolean hovered, boolean active, boolean selected, boolean showCheckbox) {
        int bg = selected ? ROW_SELECTED_FILL : active ? ROW_ACTIVE_FILL : hovered ? ROW_HOVER_FILL : ROW_FILL;
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, bg);
        int border = active ? 0xdd7be088 : selected ? 0xaa7be088 : hovered ? 0xb0a9b9ca : 0x708b99ab;
        g.renderOutline(x, y, w, h, border);

        int avatarX = x + 5;
        int avatarY = y + (h - 20) / 2;
        glassSlot(g, avatarX, avatarY, 20, 20, 0x99141921);
        drawAvatar(g, minecraft, player.avatarUrl(), player.skinUrl(), player.profileId(),
                player.fallbackSprite(), false, avatarX + 2, avatarY + 2, 16);
        int dotColor = player.online() ? ONLINE_COLOR : OFFLINE_COLOR;
        g.fill(avatarX + 14, avatarY + 14, avatarX + 20, avatarY + 20, 0xe010151d);
        g.fill(avatarX + 15, avatarY + 15, avatarX + 19, avatarY + 19, dotColor);

        int rightEdge = x + w - 5;
        if (showCheckbox) {
            int cbSize = 13;
            int cbX = x + w - 5 - cbSize;
            int cbY = y + (h - cbSize) / 2;
            glassSlot(g, cbX, cbY, cbSize, cbSize, selected ? 0xb82e5c41 : 0x80151b23);
            if (selected) {
                g.drawCenteredString(font, "✔", cbX + cbSize / 2, cbY + 2, ONLINE_COLOR);
            }
            rightEdge = cbX - 5;
        }

        String status = player.statusLabel();
        int statusTextW = font.width(status);
        int statusWidth = statusTextW + 7;
        int statusX = rightEdge - statusWidth;
        int line1Y = y + 5;
        int line2Y = y + 16;

        g.fill(statusX, line1Y + 2, statusX + 4, line1Y + 6, dotColor);
        g.drawString(font, status, statusX + 7, line1Y, dotColor, false);

        String server = player.compactServerName();
        int serverW = 0;
        if (!server.isEmpty()) {
            int maxServerW = Math.min(72, Math.max(28, (w - 38) / 3));
            String clippedServer = font.plainSubstrByWidth(server, maxServerW);
            serverW = font.width(clippedServer);
            g.drawString(font, clippedServer, rightEdge - serverW, line2Y, SERVER_COLOR, false);
        }

        int textX = x + 30;
        String handle = player.handleLabel();
        int maxNameW = Math.max(24, statusX - textX - 6);
        String displayName = font.plainSubstrByWidth(player.displayName(), maxNameW);
        int nameColor = selected ? ONLINE_COLOR : active ? TEXT_GOLD : TEXT_WHITE;
        if (handle.isEmpty() && server.isEmpty()) {
            g.drawString(font, displayName, textX, y + (h - 8) / 2, nameColor, false);
        } else {
            g.drawString(font, displayName, textX, line1Y, nameColor, false);
            if (!handle.isEmpty()) {
                int maxHandleW = Math.max(24, rightEdge - (serverW > 0 ? serverW + 6 : 0) - textX - 4);
                g.drawString(font, font.plainSubstrByWidth(handle, maxHandleW), textX, line2Y, TEXT_MUTED, false);
            }
        }
    }

    static void drawAvatar(GuiGraphics g, Minecraft minecraft, String avatarUrl, String skinUrl,
                           UUID profileId, String fallbackSprite, boolean selfPending,
                           int x, int y, int size) {
        if (avatarUrl != null && !avatarUrl.isEmpty()) {
            var avatar = ChatImageCache.getOrFetch("avatar:" + avatarUrl, avatarUrl);
            if (avatar != null) {
                MediaPicker.drawCachedImage(g, avatar, x, y, size);
                return;
            }
        }
        if (skinUrl != null && !skinUrl.isEmpty()) {
            var skin = ChatImageCache.getOrFetch("skin:" + skinUrl, skinUrl);
            if (skin != null) {
                PlayerFaceRenderer.draw(g, skin.texture(), x, y, size);
                return;
            }
        }
        var connection = minecraft.getConnection();
        if (connection != null && profileId != null) {
            var info = connection.getPlayerInfo(profileId);
            if (info != null) {
                PlayerFaceRenderer.draw(g, info.getSkin(), x, y, size);
                return;
            }
        }
        if (selfPending && minecraft.player != null) {
            PlayerFaceRenderer.draw(g, minecraft.player.getSkin(), x, y, size);
        } else {
            sprite(g, fallbackSprite, x, y, size, size);
        }
    }

    static void drawModalFrame(GuiGraphics g, int x, int y, int w, int h) {
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, MODAL_FILL);
        g.renderOutline(x + 1, y + 1, w - 2, h - 2, MODAL_INNER_OUTLINE);
        g.renderOutline(x, y, w, h, MODAL_OUTLINE);
    }

    static void drawGlassButton(GuiGraphics g, Font font, int x, int y, int w, int h,
                                String label, int textColor, boolean hovered, boolean enabled, boolean accent) {
        int bg = !enabled ? BUTTON_DISABLED_FILL
                : accent ? (hovered ? BUTTON_ACCENT_HOVER_FILL : BUTTON_ACCENT_FILL)
                : (hovered ? BUTTON_HOVER_FILL : BUTTON_FILL);
        int border = !enabled ? 0x456f7c8a
                : accent ? (hovered ? 0xff7be088 : 0xbb62b870)
                : (hovered ? 0xc0b8c8d8 : 0x889da7b7);
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, bg);
        g.renderOutline(x, y, w, h, border);
        g.drawCenteredString(font, label, x + w / 2, y + (h - 8) / 2, enabled ? textColor : 0xff7b8894);
    }

    boolean mouseClicked(double mx, double my, int button) {
        if (!open || button != 0) return false;
        if (hasClearButton && mx >= clearX && mx < clearX + clearW && my >= clearY && my < clearY + clearH) {
            searchBox.setValue("");
            searchBox.setFocused(true);
            triggerImmediate("");
            return true;
        }
        if (searchBox != null && searchBox.mouseClicked(mx, my, button)) {
            searchBox.setFocused(true);
            return true;
        }
        if (scrollbarH > 0 && mx >= scrollbarX - 1 && mx < scrollbarX + SCROLLBAR_WIDTH + 1
                && my >= scrollbarY && my < scrollbarY + scrollbarH) {
            scrollbarDragging = true;
            scrollToPointer(my);
            return true;
        }
        for (Hit hit : hits) {
            if (hit.contains(mx, my)) {
                hit.action.run();
                return true;
            }
        }
        return false;
    }

    boolean mouseDragged(double mx, double my) {
        if (!open || !scrollbarDragging || scrollbarH <= 0) return false;
        scrollToPointer(my);
        return true;
    }

    void mouseReleased() {
        scrollbarDragging = false;
    }

    private void scrollToPointer(double my) {
        int limit = Math.max(0, results.size() - lastMaxRows);
        if (limit <= 0 || scrollbarH <= 0) return;
        int thumbH = Math.max(12, scrollbarH * lastMaxRows / results.size());
        int travel = Math.max(1, scrollbarH - thumbH);
        double fraction = (my - scrollbarY - thumbH / 2.0) / travel;
        scroll = (int) Math.round(Mth.clamp(fraction, 0.0, 1.0) * limit);
    }

    boolean mouseScrolled(double mx, double my, double vertical) {
        if (!open || results.isEmpty()) return false;
        if (mx < listX || mx >= listX + listW || my < listY || my >= listY + listH) return false;
        int limit = Math.max(0, results.size() - lastMaxRows);
        scroll = Mth.clamp(scroll - (int) Math.signum(vertical), 0, limit);
        return true;
    }

    boolean keyPressed(int key, int scan, int mods) {
        if (!open) return false;
        if (key == GLFW.GLFW_KEY_DOWN) {
            if (!results.isEmpty()) {
                activeIndex = activeIndex < 0 ? 0 : Math.min(results.size() - 1, activeIndex + 1);
                ensureVisible(activeIndex, lastMaxRows);
            }
            return true;
        }
        if (key == GLFW.GLFW_KEY_UP) {
            if (!results.isEmpty()) {
                activeIndex = activeIndex <= 0 ? 0 : activeIndex - 1;
                ensureVisible(activeIndex, lastMaxRows);
            }
            return true;
        }
        if (key == GLFW.GLFW_KEY_PAGE_DOWN) {
            if (!results.isEmpty()) {
                activeIndex = Math.min(results.size() - 1, (activeIndex < 0 ? 0 : activeIndex) + lastMaxRows);
                ensureVisible(activeIndex, lastMaxRows);
            }
            return true;
        }
        if (key == GLFW.GLFW_KEY_PAGE_UP) {
            if (!results.isEmpty()) {
                activeIndex = Math.max(0, (activeIndex < 0 ? 0 : activeIndex) - lastMaxRows);
                ensureVisible(activeIndex, lastMaxRows);
            }
            return true;
        }
        if (key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) {
            String current = query();
            if (pendingAtMs > 0L || !current.equals(loadedQuery)) {
                triggerImmediate(current);
                return true;
            }
            if (!errorMessage.isEmpty() && !loading) {
                triggerImmediate(current);
                return true;
            }
            if (activeIndex >= 0 && activeIndex < results.size()) {
                onActivate.accept(results.get(activeIndex));
                return true;
            }
            return true;
        }
        if (searchBox != null && searchBox.isFocused()) {
            boolean handled = searchBox.keyPressed(key, scan, mods);
            tick();
            return handled;
        }
        return false;
    }

    boolean charTyped(char character, int mods) {
        if (!open || searchBox == null || !searchBox.isFocused()) return false;
        boolean handled = searchBox.charTyped(character, mods);
        tick();
        return handled;
    }

    private static String jsonString(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }
}
