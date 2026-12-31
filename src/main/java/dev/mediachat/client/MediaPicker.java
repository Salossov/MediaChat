package dev.mediachat.client;

import com.mojang.blaze3d.systems.RenderSystem;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.regex.Pattern;

import static dev.mediachat.client.InventoryStyle.*;

final class MediaPicker {
    private static final int COMPACT_WIDTH = 216, COMPACT_GRID_HEIGHT = 80;
    private static final int GRID_MARGIN = 8, GRID_TOP = 63, FOOTER_HEIGHT = 41;
    private static final int MIN_STICKER_COLUMNS = 4, MIN_STICKER_ROWS = 2;
    private static final double SCROLL_RESPONSE = 16.0;
    private static final double MAX_DT_SECONDS = 0.05;
    private static final ResourceLocation FACES = ResourceLocation.fromNamespaceAndPath("mediachat", "textures/gui/faces.png");
    private static final ResourceLocation STICKERS = ResourceLocation.fromNamespaceAndPath("mediachat", "textures/gui/stickers.png");
    private static final ResourceLocation FONT = ResourceLocation.fromNamespaceAndPath("mediachat", "emojis");
    private static final ResourceLocation INLINE_FONT = ResourceLocation.fromNamespaceAndPath("mediachat", "inline");
    private static final int INLINE_BASE = 0xe200;
    private static final Pattern CODE = Pattern.compile(":([а-я_]+):");
    private static final List<String> EMOJI_NAMES = List.of(
            "улыбка", "смех", "любовь", "пот", "злость", "радость", "сон", "слезы", "звезды",
            "смущение", "удивление", "язык", "шок", "рыдания", "скука", "хитрость", "хохот", "грусть",
            "очки", "подмигивание", "усталость", "ярость", "довольный", "веселье", "зеваю", "неловко", "влюблен",
            "красное_сердце", "оранжевое_сердце", "желтое_сердце", "зеленое_сердце", "голубое_сердце",
            "синее_сердце", "фиолетовое_сердце", "розовое_сердце", "белое_сердце");

    @FunctionalInterface
    public interface ItemAction {
        void invoke(String packId, String itemId, String action, String targetPackId);
    }

    record CustomItem(String id, String packId, String name, String url, String revision,
                      boolean official, boolean sticker, boolean hidden) {
        CustomItem(String id, String packId, String name, String url, String revision,
                   boolean official, boolean sticker) {
            this(id, packId, name, url, revision, official, sticker, false);
        }

        String cacheKey() { return packCacheKey(id, revision); }

        static String packCacheKey(String id, String revision) {
            return "pack:" + id + (revision == null || revision.isBlank() ? "" : ":" + revision);
        }
    }

    record CustomPack(String id, String name, String ownerName, boolean sticker, boolean official,
                      boolean visible, boolean trusted, boolean added, int itemCount, List<CustomItem> items,
                      boolean canEdit, int used, int limit) {
        CustomPack(String id, String name, String ownerName, boolean sticker, boolean official,
                   boolean visible, boolean trusted, boolean added, int itemCount, List<CustomItem> items) {
            this(id, name, ownerName, sticker, official, visible, trusted, added, itemCount, items,
                    false, itemCount, 0);
        }

        CustomPack {
            items = items == null ? List.of() : List.copyOf(items);
        }
    }

    private enum MenuMode { ACTIONS, MOVE, COPY }

    private static final class TabState {
        String selectedCustomPackId;
        int packShelfOffset;
        String search = "";
        double scrollPx;
        double targetScrollPx;
    }

    private static final class ActionMenu {
        final String packId;
        final String itemId;
        final String itemName;
        final int anchorX;
        final int anchorY;
        MenuMode mode = MenuMode.ACTIONS;
        boolean confirmDelete;
        double scrollPx;
        double maxScrollPx;
        int boxX, boxY, boxW, boxH;
        final List<Hit> hits = new ArrayList<>();

        ActionMenu(String packId, String itemId, String itemName, int anchorX, int anchorY) {
            this.packId = packId;
            this.itemId = itemId;
            this.itemName = itemName;
            this.anchorX = anchorX;
            this.anchorY = anchorY;
        }

        boolean contains(double mx, double my) {
            return mx >= boxX && mx < boxX + boxW && my >= boxY && my < boxY + boxH;
        }
    }

    private record GridItem(CustomItem custom, CustomPack pack) {
        boolean canEdit() { return pack != null && pack.canEdit(); }
        boolean hidden() { return custom.hidden(); }
    }


    private record Hit(int x, int y, int w, int h, Runnable click, Runnable secondary) {
        boolean contains(double mx, double my) {
            return mx >= x && mx < x + w && my >= y && my < y + h;
        }
    }

    private final ItemStack packIcon = new ItemStack(Items.PAINTING);
    private final ItemStack lockedIcon = new ItemStack(Items.BARRIER);
    private final Consumer<CustomItem> sendCustomItem;
    private final BiConsumer<String, Boolean> collectPack;
    private final Runnable close;
    private ItemAction itemAction;
    private final List<Hit> hits = new ArrayList<>();
    private final TabState emojiTab = new TabState();
    private final TabState stickerTab = new TabState();

    private List<CustomPack> customPacks = List.of();
    private boolean canViewPacks = true;
    private boolean canAddPacks;
    private boolean suppressSearchReset;
    private boolean stickers;
    private float stickerScale = 1.0f;
    private int panelWidth = COMPACT_WIDTH, panelHeight = GRID_TOP + COMPACT_GRID_HEIGHT + FOOTER_HEIGHT;
    private int gridCell = 22;

    private EditBox search;
    private int x, y;
    private double maxScrollPx;
    private int trackX, trackY, trackW, trackH, thumbH;
    private long lastFrameNanos;
    private ActionMenu actionMenu;
    private String statusText;
    private long statusUntilNanos;

    MediaPicker(Consumer<CustomItem> sendCustomItem, BiConsumer<String, Boolean> collectPack,
                Runnable close) {
        this.sendCustomItem = sendCustomItem;
        this.collectPack = collectPack;
        this.close = close;
    }

    void setItemAction(ItemAction itemAction) {
        this.itemAction = itemAction;
    }

    void setStickerScale(float scale) {
        if (!Float.isFinite(scale) || scale <= 0.0f) return;
        this.stickerScale = Mth.clamp(scale, 0.5f, 2.0f);
    }

    void setCustomPacks(boolean canViewPacks, boolean canAddPacks, List<CustomPack> packs) {
        this.canViewPacks = canViewPacks;
        this.canAddPacks = canAddPacks;
        this.customPacks = packs == null ? List.of() : List.copyOf(packs);
        validateTabPack(emojiTab, false);
        validateTabPack(stickerTab, true);
        if (actionMenu != null) {
            CustomPack pack = findPack(actionMenu.packId);
            if (pack == null || !pack.canEdit() || findItemIndex(pack, actionMenu.itemId) < 0) {
                actionMenu = null;
            }
        }
    }

    private void validateTabPack(TabState tab, boolean isSticker) {
        List<CustomPack> tabPacks = packsFor(isSticker);
        if (tabPacks.isEmpty()) {
            tab.selectedCustomPackId = null;
            tab.packShelfOffset = 0;
            tab.scrollPx = 0.0;
            tab.targetScrollPx = 0.0;
            return;
        }
        int selectedIndex = -1;
        if (tab.selectedCustomPackId != null) {
            for (int i = 0; i < tabPacks.size(); i++) {
                if (tabPacks.get(i).id().equals(tab.selectedCustomPackId)) {
                    selectedIndex = i;
                    break;
                }
            }
        }
        if (selectedIndex < 0) {
            tab.selectedCustomPackId = tabPacks.getFirst().id();
            tab.packShelfOffset = 0;
            tab.scrollPx = 0.0;
            tab.targetScrollPx = 0.0;
            return;
        }
        int visibleSlots = tabPacks.size() > 8 ? 6 : 8;
        int maxOffset = Math.max(0, tabPacks.size() - visibleSlots);
        tab.packShelfOffset = Mth.clamp(tab.packShelfOffset, 0, maxOffset);
        if (selectedIndex < tab.packShelfOffset) {
            tab.packShelfOffset = selectedIndex;
        } else if (selectedIndex >= tab.packShelfOffset + visibleSlots) {
            tab.packShelfOffset = selectedIndex - visibleSlots + 1;
        }
    }

    void open(Font font) {
        validateTabPack(emojiTab, false);
        validateTabPack(stickerTab, true);
        search = new EditBox(font, 0, 0, COMPACT_WIDTH - 24, 12, Component.literal("Поиск"));
        search.setBordered(false);
        search.setMaxLength(40);
        search.setCanLoseFocus(false);
        search.setFocused(true);
        suppressSearchReset = true;
        try {
            search.setValue(currentTab().search);
        } finally {
            suppressSearchReset = false;
        }
        search.setResponder(value -> {
            if (!suppressSearchReset) {
                TabState tab = currentTab();
                tab.search = value;
                tab.scrollPx = 0.0;
                tab.targetScrollPx = 0.0;
                actionMenu = null;
            }
        });
        actionMenu = null;
        lastFrameNanos = 0L;
    }

    static Component inlineGlyph(int index) {
        return Component.literal(Character.toString(INLINE_BASE + index)).withStyle(style -> style.withFont(INLINE_FONT));
    }

    static int inlineIndex(int codepoint, Style style) {
        return INLINE_FONT.equals(style.getFont()) ? codepoint - INLINE_BASE : -1;
    }

    static MutableComponent format(String text, int color) {
        var matcher = CODE.matcher(text);
        var result = Component.empty().withColor(color);
        int start = 0;
        while (matcher.find()) {
            int index = EMOJI_NAMES.indexOf(matcher.group(1));
            if (index < 0) continue;
            result.append(Component.literal(text.substring(start, matcher.start())));
            result.append(Component.literal(String.valueOf((char) (0xe100 + index)))
                    .withStyle(s -> s.withFont(FONT).withColor(0xffffff)));
            start = matcher.end();
        }
        return result.append(Component.literal(text.substring(start)));
    }

    static int builtinEnd(String text, int offset) {
        var matcher = CODE.matcher(text).region(offset, text.length());
        return matcher.lookingAt() && EMOJI_NAMES.contains(matcher.group(1)) ? matcher.end() : offset;
    }

    static void drawSticker(GuiGraphics g, String image, int x, int y, int size) {
        int index = Integer.parseInt(image.substring("sticker/".length()));
        drawTile(g, true, index, x, y, size);
    }

    static void drawCachedImage(GuiGraphics g, ChatImageCache.Entry entry, int x, int y, int boxSize) {
        int frame = entry.frameAt(System.nanoTime());
        int w = entry.frameWidth();
        int h = entry.frameHeight();
        if (w <= 0 || h <= 0) return;
        float scale = Math.min((float) boxSize / w, (float) boxSize / h);
        int drawW = Math.max(1, Math.round(w * scale));
        int drawH = Math.max(1, Math.round(h * scale));
        int drawX = x + (boxSize - drawW) / 2;
        int drawY = y + (boxSize - drawH) / 2;
        int u = entry.animated() ? (frame % entry.columns()) * w : 0;
        int v = entry.animated() ? (frame / entry.columns()) * h : 0;
        RenderSystem.enableBlend();
        g.blit(entry.texture(), drawX, drawY, drawW, drawH, u, v, w, h, entry.width(), entry.height());
    }

    private static void drawTile(GuiGraphics g, boolean sticker, int index, int x, int y, int size) {
        int cols = sticker ? 5 : 9;
        int n = sticker ? 32 : 16;
        RenderSystem.enableBlend();
        g.blit(sticker ? STICKERS : FACES, x, y, size, size, (index % cols) * n,
                (index / cols) * n, n, n, cols * n, n * 4);
    }

    private static void drawOfficialBadge(GuiGraphics g, int bx, int by) {
        g.fill(bx, by, bx + 7, by + 7, 0xff0d3c59);
        g.fill(bx + 1, by + 1, bx + 6, by + 6, 0xff1f8ad1);
        g.fill(bx + 1, by + 3, bx + 2, by + 4, -1);
        g.fill(bx + 2, by + 4, bx + 3, by + 5, -1);
        g.fill(bx + 3, by + 3, bx + 4, by + 4, -1);
        g.fill(bx + 4, by + 2, bx + 5, by + 3, -1);
        g.fill(bx + 5, by + 1, bx + 6, by + 2, -1);
    }

    private static void drawTrustedBadge(GuiGraphics g, int bx, int by) {
        g.fill(bx, by, bx + 6, by + 6, 0xff154726);
        g.fill(bx + 1, by + 1, bx + 5, by + 5, 0xff2da356);
        g.fill(bx + 2, by + 2, bx + 4, by + 4, 0xffb7ffca);
    }

    private static void drawEditableBadge(GuiGraphics g, int bx, int by) {
        g.fill(bx, by, bx + 5, by + 5, 0xff523b12);
        g.fill(bx + 1, by + 1, bx + 4, by + 4, 0xffdfa83e);
    }

    private static void drawHiddenOverlay(GuiGraphics g, int px, int py, int w, int h) {
        g.fill(px + 1, py + 1, px + w - 1, py + h - 1, 0x99262626);
        int bx = px + w - 7;
        int by = py + 1;
        g.fill(bx, by, bx + 6, by + 6, 0xff4a1f1f);
        g.fill(bx + 1, by + 1, bx + 5, by + 5, 0xffb84c4c);
        g.fill(bx + 1, by + 2, bx + 5, by + 3, -1);
    }

    private TabState currentTab() {
        return stickers ? stickerTab : emojiTab;
    }

    private void switchTab(boolean nextStickers) {
        if (stickers == nextStickers) return;
        if (search != null) currentTab().search = search.getValue();
        stickers = nextStickers;
        actionMenu = null;
        lastFrameNanos = 0L;
        validateTabPack(currentTab(), stickers);
        if (search != null) {
            suppressSearchReset = true;
            try {
                search.setValue(currentTab().search);
            } finally {
                suppressSearchReset = false;
            }
        }
    }

    private void setSearchText(String text) {
        currentTab().search = text;
        if (search != null) {
            suppressSearchReset = true;
            try {
                search.setValue(text);
            } finally {
                suppressSearchReset = false;
            }
        }
    }

    private void setSearchTextAndReset(String text) {
        TabState tab = currentTab();
        setSearchText(text);
        tab.scrollPx = 0.0;
        tab.targetScrollPx = 0.0;
        actionMenu = null;
    }

    private void chooseCustom(CustomItem item) {
        if (item == null || item.hidden()) return;
        close.run();
        sendCustomItem.accept(item);
    }

    private void selectCustomPack(CustomPack pack) {
        TabState tab = currentTab();
        tab.selectedCustomPackId = pack.id();
        setSearchText("");
        tab.scrollPx = 0.0;
        tab.targetScrollPx = 0.0;
        actionMenu = null;
    }

    private List<CustomPack> packsFor(boolean isSticker) {
        return customPacks.stream().filter(p -> p.sticker() == isSticker).toList();
    }

    private CustomPack findPack(String packId) {
        if (packId == null) return null;
        for (CustomPack p : customPacks) {
            if (p.id().equals(packId)) return p;
        }
        return null;
    }

    private static int findItemIndex(CustomPack pack, String itemId) {
        if (pack == null || itemId == null) return -1;
        List<CustomItem> items = pack.items();
        for (int i = 0; i < items.size(); i++) {
            if (items.get(i).id().equals(itemId)) return i;
        }
        return -1;
    }

    private List<CustomPack> destinationPacks(CustomPack source) {
        return customPacks.stream()
                .filter(p -> p.canEdit()
                        && p.sticker() == source.sticker()
                        && !p.id().equals(source.id()))
                .toList();
    }

    private void openActionMenu(CustomPack pack, CustomItem item, int anchorX, int anchorY) {
        if (pack == null || !pack.canEdit() || item == null) return;
        actionMenu = new ActionMenu(pack.id(), item.id(), item.name(), anchorX, anchorY);
    }

    private void dispatchItemAction(String packId, String itemId, String action, String targetPackId) {
        actionMenu = null;
        if (itemAction == null) {
            showStatus("Действия недоступны", 2000L);
            return;
        }
        itemAction.invoke(packId, itemId, action, targetPackId);
    }

    private void showStatus(String text, long durationMs) {
        statusText = text;
        statusUntilNanos = System.nanoTime() + durationMs * 1_000_000L;
    }

    private CustomPack selectedCustomPack() {
        TabState tab = currentTab();
        if (tab.selectedCustomPackId == null) return null;
        return customPacks.stream()
                .filter(p -> p.id().equals(tab.selectedCustomPackId) && p.sticker() == stickers)
                .findFirst().orElse(null);
    }

    private static String normalize(String s) {
        return s.strip().toLowerCase(Locale.ROOT).replace(' ', '_').replace(":", "");
    }

    private static String packStatusTip(CustomPack pack) {
        StringBuilder sb = new StringBuilder(pack.name());
        if (pack.official()) sb.append(" • офиц. (проверен адм.)");
        if (pack.trusted()) sb.append(" • доверенный");
        if (pack.canEdit()) sb.append(" • ред.");
        if (pack.limit() > 0) sb.append(" (").append(pack.used()).append('/').append(pack.limit()).append(')');
        if (!pack.visible()) sb.append(" • скрыт");
        return sb.toString();
    }

    private static String itemTip(GridItem item) {
        StringBuilder sb = new StringBuilder(item.custom.name());
        if (item.custom.official()) sb.append(" • офиц.");
        if (item.pack != null && item.pack.trusted()) sb.append(" • довер.");
        if (item.custom.hidden()) sb.append(" • скрыт");
        if (item.canEdit()) {
            sb.append(item.custom.hidden() ? "   ЛКМ/ПКМ действия" : "   ПКМ действия");
        }
        return sb.toString();
    }

    private List<GridItem> entries(List<CustomPack> tabPacks) {
        String query = normalize(search.getValue());
        if (!query.isEmpty()) {
            List<GridItem> found = new ArrayList<>();
            for (CustomPack pack : tabPacks) {
                if (!pack.visible()) continue;
                for (CustomItem item : pack.items()) {
                    if (item.hidden() && !pack.canEdit()) continue;
                    if (normalize(item.name()).contains(query) || normalize(pack.name()).contains(query)) {
                        found.add(new GridItem(item, pack));
                    }
                }
            }
            return found;
        }
        CustomPack selected = selectedCustomPack();
        if (selected == null || !selected.visible()) return List.of();
        return selected.items().stream()
                .filter(item -> !item.hidden() || selected.canEdit())
                .map(item -> new GridItem(item, selected))
                .toList();
    }

    private void stepSmoothScroll(TabState tab, long now) {
        if (lastFrameNanos == 0L) {
            lastFrameNanos = now;
            tab.scrollPx = Mth.clamp(tab.scrollPx, 0.0, maxScrollPx);
            tab.targetScrollPx = Mth.clamp(tab.targetScrollPx, 0.0, maxScrollPx);
            return;
        }
        double dt = Mth.clamp((now - lastFrameNanos) / 1_000_000_000.0, 0.0, MAX_DT_SECONDS);
        lastFrameNanos = now;
        tab.targetScrollPx = Mth.clamp(tab.targetScrollPx, 0.0, maxScrollPx);
        tab.scrollPx = Mth.clamp(tab.scrollPx, 0.0, maxScrollPx);
        double diff = tab.targetScrollPx - tab.scrollPx;
        if (Math.abs(diff) < 0.25) {
            tab.scrollPx = tab.targetScrollPx;
        } else {
            double factor = 1.0 - Math.exp(-SCROLL_RESPONSE * dt);
            tab.scrollPx += diff * factor;
        }
    }

    void draw(GuiGraphics g, Font font, int width, int height, int top, int right, int bottom,
              int mx, int my, float tick) {
        int sideWidth = width - right - 8;
        boolean beside = sideWidth >= COMPACT_WIDTH;
        int targetCell = stickers ? Mth.clamp(Math.round(40 * stickerScale), 24, 80) : 22;
        int targetWidth = stickers ? Math.max(COMPACT_WIDTH, MIN_STICKER_COLUMNS * targetCell + 2 * GRID_MARGIN) : COMPACT_WIDTH;
        panelWidth = Math.min(targetWidth, beside ? sideWidth : width - 6);
        int gridWidth = panelWidth - 2 * GRID_MARGIN;
        int maxGridHeight = height - 6 - GRID_TOP - FOOTER_HEIGHT;
        gridCell = stickers ? Math.max(1, Math.min(targetCell,
                Math.min(gridWidth / MIN_STICKER_COLUMNS, maxGridHeight / MIN_STICKER_ROWS))) : targetCell;
        int gridHeight = stickers ? gridCell * Math.max(MIN_STICKER_ROWS, COMPACT_GRID_HEIGHT / gridCell)
                : Math.min(COMPACT_GRID_HEIGHT, maxGridHeight);
        gridHeight = Math.min(gridHeight, maxGridHeight);
        panelHeight = GRID_TOP + gridHeight + FOOTER_HEIGHT;
        x = beside ? right + 4 : Mth.clamp(right - panelWidth, 3, width - panelWidth - 3);
        int anchor = beside ? bottom : top >= panelHeight + 6 ? top - 3 : bottom - 22;
        y = Mth.clamp(anchor - panelHeight, 3, height - panelHeight - 3);
        hits.clear();
        TabState tab = currentTab();
        boolean menuOpen = actionMenu != null;
        long now = System.nanoTime();
        List<CustomPack> tabPacks = packsFor(stickers);

        glassFrame(g, x, y + 21, panelWidth, panelHeight - 21);

        for (int i = 0; i < 2; i++) {
            boolean stickerTab = i == 1;
            boolean active = stickers == stickerTab;
            int tx = x + i * 91;
            var tabHit = new Hit(tx, y, 92, 23, () -> switchTab(stickerTab), null);
            hits.add(tabHit);
            boolean hovered = !menuOpen && tabHit.contains(mx, my);
            glassSlot(g, tx, y + (active ? 0 : 2), 91, active ? 23 : 19,
                    active ? 0xc0496279 : hovered ? 0xb73d5265 : 0xa5293542);
            if (stickerTab) g.renderItem(packIcon, tx + 6, y + 4);
            else drawTile(g, false, 0, tx + 7, y + 5, 15);
            g.drawString(font, stickerTab ? "Стикеры" : "Эмодзи", tx + 27, y + 9, -1, true);
        }
        var cancel = new Hit(x + panelWidth - 23, y + 2, 19, 19, () -> {
            actionMenu = null;
            close.run();
        }, null);
        hits.add(cancel);
        closeButton(g, cancel.x, cancel.y, cancel.w, !menuOpen && cancel.contains(mx, my));

        glassSlot(g, x + GRID_MARGIN, y + 29, gridWidth, 17, 0x9c131921);
        search.setPosition(x + 12, y + 34);
        search.setWidth(gridWidth - (search.getValue().isEmpty() ? 9 : 26));
        if (!search.getValue().isEmpty()) {
            var clear = new Hit(x + panelWidth - 24, y + 30, 15, 15, () -> setSearchTextAndReset(""), null);
            hits.add(clear);
            g.drawCenteredString(font, "×", clear.x + 7, y + 34, !menuOpen && clear.contains(mx, my) ? 0xffff55 : 0xeeeeee);
        }
        search.setSuggestion(search.getValue().isEmpty() ? stickers ? " Поиск стикеров" : " Поиск эмодзи" : null);
        search.render(g, menuOpen ? -1 : mx, menuOpen ? -1 : my, tick);

        var results = entries(tabPacks);
        boolean isSearching = !search.getValue().isBlank();
        CustomPack selectedPack = isSearching ? null : selectedCustomPack();

        String count;
        int countColor = 0xfff0f3f7;
        if (selectedPack != null && !selectedPack.visible()) {
            count = Integer.toString(selectedPack.itemCount());
        } else if (selectedPack != null && selectedPack.limit() > 0) {
            count = selectedPack.used() + "/" + selectedPack.limit();
            if (selectedPack.used() >= selectedPack.limit()) countColor = 0xffffa1a1;
        } else {
            count = Integer.toString(results.size());
        }
        int countX = x + panelWidth - 10 - font.width(count);
        int badgeSpace = 0;
        if (selectedPack != null) {
            if (selectedPack.official()) badgeSpace += 9;
            if (selectedPack.trusted()) badgeSpace += 8;
            if (selectedPack.canEdit()) badgeSpace += 7;
        }
        String rawTitle = isSearching ? "Результаты поиска"
                : selectedPack != null ? selectedPack.name()
                : (stickers ? "Стикеры" : "Эмодзи");
        int maxTitleW = Math.max(40, countX - (x + 9) - badgeSpace - 6);
        String headerTitle = font.plainSubstrByWidth(rawTitle, maxTitleW);
        g.drawString(font, headerTitle, x + 9, y + 51, -1, true);
        int bx = x + 9 + font.width(headerTitle) + 3;
        if (selectedPack != null) {
            if (selectedPack.official()) {
                drawOfficialBadge(g, bx, y + 51);
                bx += 9;
            }
            if (selectedPack.trusted()) {
                drawTrustedBadge(g, bx, y + 52);
                bx += 8;
            }
            if (selectedPack.canEdit()) {
                drawEditableBadge(g, bx, y + 52);
            }
        }
        g.drawString(font, count, countX, y + 51, countColor, true);

        String tip = null;
        if (!menuOpen && selectedPack != null && mx >= x + 9 && mx < x + panelWidth - 9 && my >= y + 49 && my < y + 61) {
            tip = packStatusTip(selectedPack);
            if (selectedPack.canEdit()) {
                long hiddenCount = selectedPack.items().stream().filter(CustomItem::hidden).count();
                if (hiddenCount > 0) tip += " • скрыто: " + hiddenCount;
            }
        }

        int gridX = x + GRID_MARGIN, gridY = y + GRID_TOP;
        int gridBottom = gridY + gridHeight;
        int gridCenter = x + panelWidth / 2;
        int cell = gridCell;
        int cols = Math.max(1, gridWidth / cell);
        int iconSize = stickers ? Math.max(1, Math.min(Math.round(32 * stickerScale), cell - 6)) : 16;
        int cellOriginX = gridX + (gridWidth - cols * cell) / 2;
        int minRows = Math.max(1, gridHeight / cell);
        int totalRows = results.isEmpty() ? 0 : Math.ceilDiv(results.size(), cols);
        int contentH = totalRows * cell;
        maxScrollPx = Math.max(0.0, contentH - gridHeight);
        stepSmoothScroll(tab, now);
        int renderOffsetPx = (int) Math.round(Mth.clamp(tab.scrollPx, 0.0, maxScrollPx));

        trackX = x + panelWidth - 7;
        trackY = gridY + 1;
        trackW = 3;
        trackH = gridHeight - 2;
        thumbH = maxScrollPx > 0.0 && contentH > 0
                ? Math.max(10, (int) Math.round((double) trackH * gridHeight / contentH))
                : 0;

        if (!isSearching && selectedPack != null && !selectedPack.visible()) {
            glassSlot(g, gridX, gridY, gridWidth, gridHeight, 0x81131921);
            int cardY = gridY + gridHeight / 2 - 24;
            g.drawCenteredString(font, "Набор скрыт (" + selectedPack.ownerName() + ")", gridCenter, cardY, -1);
            if (canAddPacks) {
                var addHit = new Hit(gridCenter - 60, cardY + 21, 120, 20, () -> collectPack.accept(selectedPack.id(), true), null);
                hits.add(addHit);
                button(g, addHit.x, addHit.y, addHit.w, addHit.h, !menuOpen && addHit.contains(mx, my));
                g.drawCenteredString(font, "Добавить набор", addHit.x + addHit.w / 2, addHit.y + 6, 0xffa5ff88);
            } else {
                g.drawCenteredString(font, "Добавьте набор на сайте", gridCenter, cardY + 24, 0xdadada);
            }
        } else if (results.isEmpty()) {
            glassSlot(g, gridX, gridY, gridWidth, gridHeight, 0x79131921);
            String emptyMsg = !canViewPacks ? "Нет прав на просмотр наборов"
                    : tabPacks.isEmpty() ? "Нет подходящих серверных наборов"
                    : isSearching ? "Ничего не найдено"
                    : "В наборе пока нет элементов";
            g.drawCenteredString(font, emptyMsg, gridCenter, gridY + gridHeight / 2 - 4, -1);
        } else {
            int firstRow = renderOffsetPx / cell;
            int lastVisibleRow = (renderOffsetPx + gridHeight - 1) / cell;
            scissor(g, gridX, gridY, gridX + gridWidth, gridBottom);
            try {
                for (int row = firstRow; row <= lastVisibleRow; row++) {
                    int py = gridY + row * cell - renderOffsetPx;
                    int visTop = Math.max(py, gridY);
                    int visBottom = Math.min(py + cell, gridBottom);
                    if (visBottom <= visTop) continue;
                    for (int col = 0; col < cols; col++) {
                        int px = cellOriginX + col * cell;
                        int index = row * cols + col;
                        if (index >= results.size()) {
                            if (row < Math.max(totalRows, minRows)) {
                                glassSlot(g, px, py, cell, cell, 0x5026303d);
                            }
                            continue;
                        }
                        GridItem item = results.get(index);
                        glassSlot(g, px, py, cell, cell, item.hidden() ? 0x9b262a31 : 0x6726303d);
                        int menuAnchorX = px + cell - 2;
                        int menuAnchorY = visTop + 2;
                        Runnable primary = item.hidden()
                                ? (item.canEdit() ? () -> openActionMenu(item.pack, item.custom, menuAnchorX, menuAnchorY) : null)
                                : () -> chooseCustom(item.custom);
                        Runnable secondary = item.canEdit()
                                ? () -> openActionMenu(item.pack, item.custom, menuAnchorX, menuAnchorY)
                                : null;
                        var hit = new Hit(px, visTop, cell, visBottom - visTop, primary, secondary);
                        hits.add(hit);
                        ChatImageCache.Entry img = ChatImageCache.getOrFetch(item.custom.cacheKey(), item.custom.url());
                        if (img != null) {
                            drawCachedImage(g, img, px + (cell - iconSize) / 2, py + (cell - iconSize) / 2, iconSize);
                        } else {
                            g.drawCenteredString(font, "...", px + cell / 2, py + cell / 2 - 4, 0xeeeeee);
                        }
                        if (item.hidden()) {
                            drawHiddenOverlay(g, px, py, cell, cell);
                        }
                        if (!menuOpen && hit.contains(mx, my)) {
                            g.fill(px + 1, visTop, px + cell - 1, visBottom, 0x55ffffff);
                            tip = itemTip(item);
                        }
                    }
                }
            } finally {
                g.disableScissor();
            }
        }

        if (maxScrollPx > 0.0) {
            int travel = Math.max(0, trackH - thumbH);
            int thumbY = trackY + (int) Math.round(travel * (renderOffsetPx / maxScrollPx));
            g.fill(trackX, trackY, trackX + trackW, trackY + trackH, 0x33000000);
            g.fill(trackX, thumbY, trackX + trackW, thumbY + thumbH, 0xff525252);
        }

        if (statusText != null) {
            if (now >= statusUntilNanos) {
                statusText = null;
            } else {
                int sw = font.width(statusText) + 8;
                int sx = gridCenter - sw / 2;
                int sy = gridBottom - 14;
                g.fill(sx, sy, sx + sw, sy + 12, 0xd8181818);
                g.drawCenteredString(font, statusText, gridCenter, sy + 2, 0xffffe586);
            }
        }

        g.hLine(x + 7, x + panelWidth - 8, gridBottom + 4, 0xff777777);
        g.hLine(x + 7, x + panelWidth - 8, gridBottom + 5, -1);
        int shelfY = gridBottom + 10;

        // Server packs shelf only (no hardcoded/default packs)
        if (tabPacks.isEmpty()) {
            String footer = canViewPacks ? "Нет серверных наборов" : "Нет прав";
            g.drawString(font, footer, gridCenter - font.width(footer) / 2, shelfY + 8, -1, true);
        } else {
            boolean paged = tabPacks.size() > 8;
            int maxShown = paged ? 6 : 8;
            int maxOffset = Math.max(0, tabPacks.size() - maxShown);
            tab.packShelfOffset = Mth.clamp(tab.packShelfOffset, 0, maxOffset);
            int shown = Math.min(maxShown, tabPacks.size() - tab.packShelfOffset);
            int sx = paged ? x + 31 : x + 8;
            int stride = paged ? 26 : 25;

            if (paged) {
                boolean canPrev = tab.packShelfOffset > 0;
                var prev = new Hit(x + 8, shelfY, 18, 24,
                        canPrev ? () -> tab.packShelfOffset = Math.max(0, tab.packShelfOffset - 1) : null, null);
                hits.add(prev);
                button(g, prev.x, prev.y, prev.w, prev.h, canPrev && !menuOpen && prev.contains(mx, my));
                g.drawCenteredString(font, "‹", prev.x + 9, prev.y + 8, canPrev ? -1 : 0xff888888);
                if (!menuOpen && prev.contains(mx, my) && canPrev) tip = "Предыдущие наборы";
            }

            for (int i = 0; i < shown; i++) {
                CustomPack pack = tabPacks.get(tab.packShelfOffset + i);
                boolean active = pack.id().equals(tab.selectedCustomPackId) && !isSearching;
                var hit = new Hit(sx, shelfY, 24, 24, () -> selectCustomPack(pack), null);
                hits.add(hit);
                if (active) {
                    glassSlot(g, sx, shelfY, 24, 24, 0xab273847);
                    g.renderOutline(sx + 1, shelfY + 1, 22, 22, 0xffffe586);
                } else {
                    glassSlot(g, sx, shelfY, 24, 24, !menuOpen && hit.contains(mx, my) ? 0xae3d5265 : 0x86232b35);
                }
                if (!pack.visible()) {
                    g.renderItem(lockedIcon, sx + 4, shelfY + 4);
                } else if (!pack.items().isEmpty()) {
                    CustomItem first = pack.items().getFirst();
                    ChatImageCache.Entry img = ChatImageCache.getOrFetch(first.cacheKey(), first.url());
                    if (img != null) drawCachedImage(g, img, sx + 3, shelfY + 3, 18);
                    else g.renderItem(packIcon, sx + 4, shelfY + 4);
                } else {
                    g.renderItem(packIcon, sx + 4, shelfY + 4);
                }
                if (pack.canEdit()) drawEditableBadge(g, sx + 1, shelfY + 1);
                if (pack.official()) drawOfficialBadge(g, sx + 16, shelfY + 1);
                if (pack.trusted()) drawTrustedBadge(g, sx + 17, shelfY + 17);
                if (!menuOpen && hit.contains(mx, my)) {
                    tip = packStatusTip(pack);
                }
                sx += stride;
            }

            if (paged) {
                boolean canNext = tab.packShelfOffset < maxOffset;
                var next = new Hit(x + panelWidth - 26, shelfY, 18, 24,
                        canNext ? () -> tab.packShelfOffset = Math.min(maxOffset, tab.packShelfOffset + 1) : null, null);
                hits.add(next);
                button(g, next.x, next.y, next.w, next.h, canNext && !menuOpen && next.contains(mx, my));
                g.drawCenteredString(font, "›", next.x + 9, next.y + 8, canNext ? -1 : 0xff888888);
                if (!menuOpen && next.contains(mx, my) && canNext) {
                    tip = "Еще наборы (" + tabPacks.size() + ")";
                }
            }
        }

        if (actionMenu != null) {
            String menuTip = drawActionMenu(g, font, mx, my);
            if (menuTip != null) tip = menuTip;
        }

        if (tip != null) g.renderTooltip(font, Component.literal(tip), mx, my);
    }

    private String drawActionMenu(GuiGraphics g, Font font, int mx, int my) {
        ActionMenu menu = actionMenu;
        if (menu == null) return null;
        CustomPack pack = findPack(menu.packId);
        int idx = findItemIndex(pack, menu.itemId);
        if (pack == null || !pack.canEdit() || idx < 0) {
            actionMenu = null;
            return null;
        }
        CustomItem item = pack.items().get(idx);
        menu.hits.clear();

        if (menu.mode == MenuMode.ACTIONS) {
            int menuW = 106;
            int headerH = 14;
            int rowH = 14;
            int menuH = headerH + 6 * rowH + 4;
            menu.boxW = menuW;
            menu.boxH = menuH;
            menu.boxX = Mth.clamp(menu.anchorX, x + 4, x + panelWidth - menuW - 4);
            menu.boxY = Mth.clamp(menu.anchorY, y + 4, y + panelHeight - menuH - 4);
            drawMenuFrame(g, menu.boxX, menu.boxY, menuW, menuH);

            String head = font.plainSubstrByWidth(menu.itemName, menuW - 20);
            g.drawString(font, head, menu.boxX + 4, menu.boxY + 4, 0xffe8e8e8, false);
            var closeHit = new Hit(menu.boxX + menuW - 13, menu.boxY + 2, 11, 11, () -> actionMenu = null, null);
            menu.hits.add(closeHit);
            g.drawCenteredString(font, "×", closeHit.x + 6, closeHit.y + 1,
                    closeHit.contains(mx, my) ? 0xffff7777 : 0xffbbbbbb);
            g.hLine(menu.boxX + 2, menu.boxX + menuW - 3, menu.boxY + headerH, 0xff525252);

            int ry = menu.boxY + headerH + 2;
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, "Вверх", idx > 0, false,
                    () -> dispatchItemAction(pack.id(), item.id(), "up", null));
            ry += rowH;
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, "Вниз", idx < pack.items().size() - 1, false,
                    () -> dispatchItemAction(pack.id(), item.id(), "down", null));
            ry += rowH;
            String visAction = item.hidden() ? "show" : "hide";
            String visLabel = item.hidden() ? "Показать" : "Скрыть";
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, visLabel, true, false,
                    () -> dispatchItemAction(pack.id(), item.id(), visAction, null));
            ry += rowH;
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, "Переместить ▸", true, false, () -> {
                menu.mode = MenuMode.MOVE;
                menu.scrollPx = 0.0;
                menu.confirmDelete = false;
            });
            ry += rowH;
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, "Копировать ▸", true, false, () -> {
                menu.mode = MenuMode.COPY;
                menu.scrollPx = 0.0;
                menu.confirmDelete = false;
            });
            ry += rowH;
            String delLabel = menu.confirmDelete ? "Точно удалить?" : "Удалить";
            drawMenuRow(g, font, menu, mx, my, ry, menuW, rowH, delLabel, true, true, () -> {
                if (!menu.confirmDelete) {
                    menu.confirmDelete = true;
                } else {
                    dispatchItemAction(pack.id(), item.id(), "delete", null);
                }
            });
            return null;
        }

        List<CustomPack> targets = destinationPacks(pack);
        String action = menu.mode == MenuMode.MOVE ? "move" : "copy";
        String heading = menu.mode == MenuMode.MOVE ? "Переместить" : "Копировать";
        int menuW = 124;
        int headerH = 15;
        int rowH = 15;
        int maxVisible = 5;
        int listH = targets.isEmpty() ? 24 : Math.min(maxVisible, targets.size()) * rowH;
        int menuH = headerH + listH + 4;
        menu.boxW = menuW;
        menu.boxH = menuH;
        menu.boxX = Mth.clamp(menu.anchorX, x + 4, x + panelWidth - menuW - 4);
        menu.boxY = Mth.clamp(menu.anchorY, y + 4, y + panelHeight - menuH - 4);
        drawMenuFrame(g, menu.boxX, menu.boxY, menuW, menuH);

        var backHit = new Hit(menu.boxX + 2, menu.boxY + 2, 12, 12, () -> {
            menu.mode = MenuMode.ACTIONS;
            menu.scrollPx = 0.0;
        }, null);
        menu.hits.add(backHit);
        g.drawCenteredString(font, "←", backHit.x + 6, backHit.y + 2,
                backHit.contains(mx, my) ? 0xffffe586 : 0xffdddddd);
        g.drawString(font, heading, menu.boxX + 16, menu.boxY + 4, 0xffe8e8e8, false);
        var closeHit = new Hit(menu.boxX + menuW - 13, menu.boxY + 2, 11, 11, () -> actionMenu = null, null);
        menu.hits.add(closeHit);
        g.drawCenteredString(font, "×", closeHit.x + 6, closeHit.y + 2,
                closeHit.contains(mx, my) ? 0xffff7777 : 0xffbbbbbb);
        g.hLine(menu.boxX + 2, menu.boxX + menuW - 3, menu.boxY + headerH, 0xff525252);

        if (targets.isEmpty()) {
            menu.maxScrollPx = 0.0;
            g.drawCenteredString(font, "Нет других наборов", menu.boxX + menuW / 2, menu.boxY + headerH + 9, 0xffaaaaaa);
            return null;
        }

        int contentH = targets.size() * rowH;
        menu.maxScrollPx = Math.max(0.0, contentH - listH);
        menu.scrollPx = Mth.clamp(menu.scrollPx, 0.0, menu.maxScrollPx);
        int scrollOff = (int) Math.round(menu.scrollPx);
        int listX = menu.boxX + 2;
        int listY = menu.boxY + headerH + 2;
        int listW = menuW - (menu.maxScrollPx > 0.0 ? 8 : 4);
        String tip = null;

        scissor(g, listX, listY, listX + listW, listY + listH);
        try {
            for (int i = 0; i < targets.size(); i++) {
                CustomPack dest = targets.get(i);
                int ry = listY + i * rowH - scrollOff;
                int visTop = Math.max(ry, listY);
                int visBottom = Math.min(ry + rowH, listY + listH);
                if (visBottom <= visTop) continue;
                boolean full = dest.limit() > 0 && dest.used() >= dest.limit();
                var hit = new Hit(listX, visTop, listW, visBottom - visTop,
                        full ? null : () -> dispatchItemAction(pack.id(), item.id(), action, dest.id()), null);
                menu.hits.add(hit);
                boolean hovered = hit.contains(mx, my);
                if (hovered) {
                    g.fill(listX, visTop, listX + listW, visBottom, full ? 0x33663333 : 0x555b7aa6);
                    tip = full
                            ? "Лимит набора достигнут (" + dest.used() + "/" + dest.limit() + ")"
                            : packStatusTip(dest);
                }
                String cap = dest.limit() > 0 ? dest.used() + "/" + dest.limit() : "";
                int capW = cap.isEmpty() ? 0 : font.width(cap) + 4;
                int badgeW = (dest.official() ? 9 : 0) + (dest.trusted() ? 8 : 0);
                int nameMaxW = Math.max(26, listW - capW - badgeW - 6);
                String name = font.plainSubstrByWidth(dest.name(), nameMaxW);
                g.drawString(font, name, listX + 3, ry + 4, full ? 0xff888888 : 0xfff0f0f0, false);
                int dbx = listX + 3 + font.width(name) + 2;
                if (dest.official()) {
                    drawOfficialBadge(g, dbx, ry + 4);
                    dbx += 9;
                }
                if (dest.trusted()) {
                    drawTrustedBadge(g, dbx, ry + 4);
                }
                if (!cap.isEmpty()) {
                    g.drawString(font, cap, listX + listW - font.width(cap) - 2, ry + 4,
                            full ? 0xffd06a6a : 0xffb8c2cf, false);
                }
            }
        } finally {
            g.disableScissor();
        }
        if (menu.maxScrollPx > 0.0) {
            int barX = menu.boxX + menuW - 5;
            int thumb = Math.max(8, (int) Math.round((double) listH * listH / contentH));
            int ty = listY + (int) Math.round((listH - thumb) * (scrollOff / menu.maxScrollPx));
            g.fill(barX, listY, barX + 3, listY + listH, 0x33ffffff);
            g.fill(barX, ty, barX + 3, ty + thumb, 0xff999999);
        }
        return tip;
    }

    private static void drawMenuFrame(GuiGraphics g, int mx, int my, int mw, int mh) {
        g.fill(mx, my, mx + mw, my + mh, 0xff090909);
        g.fill(mx + 1, my + 1, mx + mw - 1, my + mh - 1, 0xff626262);
        g.fill(mx + 2, my + 2, mx + mw - 2, my + mh - 2, 0xff222222);
    }

    private static void drawMenuRow(GuiGraphics g, Font font, ActionMenu menu, int mx, int my,
                                    int ry, int menuW, int rowH, String label,
                                    boolean enabled, boolean danger, Runnable onClick) {
        int rx = menu.boxX + 2;
        int rw = menuW - 4;
        var hit = new Hit(rx, ry, rw, rowH, enabled ? onClick : null, null);
        menu.hits.add(hit);
        boolean hovered = enabled && hit.contains(mx, my);
        if (hovered) g.fill(rx, ry, rx + rw, ry + rowH, danger ? 0xff7a2a2a : 0xff3b5170);
        int color = !enabled ? 0xff6c6c6c : danger ? (hovered ? 0xffffd8d8 : 0xffe88585) : 0xfff0f0f0;
        g.drawString(font, label, rx + 4, ry + 3, color, false);
    }

    void click(double mx, double my, int button) {
        if (mx < x || mx >= x + panelWidth || my < y || my >= y + panelHeight) {
            actionMenu = null;
            close.run();
            return;
        }
        if (actionMenu != null) {
            if (actionMenu.contains(mx, my)) {
                if (button == 0) {
                    for (Hit hit : actionMenu.hits) {
                        if (hit.contains(mx, my) && hit.click != null) {
                            hit.click.run();
                            return;
                        }
                    }
                }
                return;
            }
            actionMenu = null;
            return;
        }
        if (button == 0 && maxScrollPx > 0.0
                && mx >= trackX - 1 && mx < trackX + trackW + 1
                && my >= trackY && my < trackY + trackH) {
            double travel = Math.max(1.0, trackH - thumbH);
            double ratio = Mth.clamp((my - trackY - thumbH / 2.0) / travel, 0.0, 1.0);
            currentTab().targetScrollPx = ratio * maxScrollPx;
            return;
        }
        if (search.mouseClicked(mx, my, button)) return;
        for (Hit hit : hits) {
            if (!hit.contains(mx, my)) continue;
            if (button == 0 && hit.click != null) hit.click.run();
            else if (button == 1 && hit.secondary != null) hit.secondary.run();
            return;
        }
    }

    boolean secondaryClick(double mx, double my) {
        if (mx < x || mx >= x + panelWidth || my < y || my >= y + panelHeight) return false;
        click(mx, my, 1);
        return true;
    }

    void operate(String packId, String itemId, String action, String targetPackId) {
        if (packId == null || itemId == null || action == null) return;
        CustomPack source = findPack(packId);
        if (source == null || !source.canEdit()) return;
        int idx = findItemIndex(source, itemId);
        if (idx < 0) return;
        switch (action) {
            case "up" -> { if (idx <= 0) return; }
            case "down" -> { if (idx >= source.items().size() - 1) return; }
            case "hide" -> { if (source.items().get(idx).hidden()) return; }
            case "show" -> { if (!source.items().get(idx).hidden()) return; }
            case "delete" -> {}
            case "move", "copy" -> {
                if (targetPackId == null || targetPackId.equals(packId)) return;
                CustomPack target = findPack(targetPackId);
                if (target == null || !target.canEdit() || target.sticker() != source.sticker()) return;
                if (target.limit() > 0 && target.used() >= target.limit()) return;
            }
            default -> { return; }
        }
        dispatchItemAction(packId, itemId, action, targetPackId);
    }

    void scroll(double delta) {
        if (delta == 0.0 || !Double.isFinite(delta)) return;
        if (actionMenu != null) {
            if (actionMenu.maxScrollPx > 0.0) {
                actionMenu.scrollPx = Mth.clamp(actionMenu.scrollPx - delta * 15.0, 0.0, actionMenu.maxScrollPx);
            }
            return;
        }
        if (maxScrollPx <= 0.0) return;
        double rowPx = gridCell;
        TabState tab = currentTab();
        tab.targetScrollPx = Mth.clamp(tab.targetScrollPx - delta * rowPx, 0.0, maxScrollPx);
    }

    boolean key(int key, int scan, int mods) {
        if (actionMenu != null) return true;
        return search.keyPressed(key, scan, mods);
    }

    boolean type(char c, int mods) {
        if (actionMenu != null) return true;
        return search.charTyped(c, mods);
    }
}
