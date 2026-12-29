package dev.mediachat.client;

import com.mojang.blaze3d.systems.RenderSystem;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.regex.Pattern;

import static dev.mediachat.client.InventoryStyle.*;

final class MediaPicker {
    private static final int WIDTH = 216, HEIGHT = 184;
    private static final ResourceLocation FACES = ResourceLocation.fromNamespaceAndPath("mediachat", "textures/gui/faces.png");
    private static final ResourceLocation STICKERS = ResourceLocation.fromNamespaceAndPath("mediachat", "textures/gui/stickers.png");
    private static final ResourceLocation FONT = ResourceLocation.fromNamespaceAndPath("mediachat", "emojis");
    private static final Pattern CODE = Pattern.compile(":([а-я_]+):");
    private static final List<String> EMOJI_NAMES = List.of(
            "улыбка", "смех", "любовь", "пот", "злость", "радость", "сон", "слезы", "звезды",
            "смущение", "удивление", "язык", "шок", "рыдания", "скука", "хитрость", "хохот", "грусть",
            "очки", "подмигивание", "усталость", "ярость", "довольный", "веселье", "зеваю", "неловко", "влюблен",
            "красное_сердце", "оранжевое_сердце", "желтое_сердце", "зеленое_сердце", "голубое_сердце",
            "синее_сердце", "фиолетовое_сердце", "розовое_сердце", "белое_сердце");
    private static final List<String> ANIMALS = List.of(
            "Лисенок", "Медведь", "Лягушка", "Заяц", "Сонный кот", "Панда", "Енот", "Сова", "Утенок", "Поросенок",
            "Рыжик", "Соня", "Снежок", "Звездочка", "Ласка", "Грустный кот", "Росток", "Гроза", "Искра", "Персик");

    record CustomItem(String id, String packId, String name, String url, boolean official, boolean sticker) {
        String cacheKey() { return "pack:" + id; }
    }

    record CustomPack(String id, String name, String ownerName, boolean sticker, boolean official,
                      boolean visible, boolean trusted, boolean added, int itemCount, List<CustomItem> items) {}

    private enum Shelf { RECENT, FAVORITE, FIRST, SECOND, CUSTOM }
    private record Entry(boolean sticker, int index) {
        String name() { return (sticker ? ANIMALS : EMOJI_NAMES).get(index); }
        boolean firstPack() { return index < (sticker ? 10 : 27); }
        String pack() { return packName(sticker, firstPack()); }
        String code() { return sticker ? "sticker/" + index : ":" + name() + ":"; }
    }
    private record GridItem(Entry builtin, CustomItem custom) {
        String name() { return custom != null ? custom.name() : builtin.name(); }
        String tip(boolean favorite) {
            if (custom != null) {
                return custom.name() + (custom.official() ? " (офиц.)" : " (набор)");
            }
            return (builtin.sticker ? builtin.name() : builtin.code()) + (favorite ? "   ПКМ убрать" : "   ПКМ в избранное");
        }
    }

    private final ItemStack clock = new ItemStack(Items.CLOCK);
    private final ItemStack star = new ItemStack(Items.NETHER_STAR);
    private final ItemStack packIcon = new ItemStack(Items.PAINTING);
    private final ItemStack lockedIcon = new ItemStack(Items.BARRIER);
    private final List<Entry> recent = new ArrayList<>();
    private final Set<Entry> favorites = new HashSet<>();
    private final List<Entry> catalog = new ArrayList<>();
    private final Consumer<String> insertEmoji;
    private final Consumer<String> sendSticker;
    private final Consumer<CustomItem> sendCustomItem;
    private final BiConsumer<String, Boolean> collectPack;
    private final Runnable close;
    private final List<Hit> hits = new ArrayList<>();
    private record Hit(int x, int y, int w, int h, Runnable click, Runnable favorite) {
        boolean contains(double mx, double my) {
            return mx >= x && mx < x + w && my >= y && my < y + h;
        }
    }

    private List<CustomPack> customPacks = List.of();
    private boolean canViewPacks = true;
    private boolean canAddPacks;
    private String selectedCustomPackId;
    private int packShelfOffset;

    private EditBox search;
    private int x, y, scroll, maxScroll;
    private Shelf shelf = Shelf.FIRST;
    private boolean stickers;

    MediaPicker(Consumer<String> insertEmoji, Consumer<String> sendSticker,
                Consumer<CustomItem> sendCustomItem, BiConsumer<String, Boolean> collectPack,
                Runnable close) {
        this.insertEmoji = insertEmoji;
        this.sendSticker = sendSticker;
        this.sendCustomItem = sendCustomItem;
        this.collectPack = collectPack;
        this.close = close;
        for (int i = 0; i < EMOJI_NAMES.size(); i++) catalog.add(new Entry(false, i));
        for (int i = 0; i < ANIMALS.size(); i++) catalog.add(new Entry(true, i));
    }

    void setCustomPacks(boolean canViewPacks, boolean canAddPacks, List<CustomPack> packs) {
        this.canViewPacks = canViewPacks;
        this.canAddPacks = canAddPacks;
        this.customPacks = packs == null ? List.of() : List.copyOf(packs);
        if (selectedCustomPackId != null
                && this.customPacks.stream().noneMatch(p -> p.id().equals(selectedCustomPackId))) {
            selectedCustomPackId = null;
            if (shelf == Shelf.CUSTOM) shelf = Shelf.FIRST;
        }
    }

    void open(Font font) {
        search = new EditBox(font, 0, 0, WIDTH - 24, 12, Component.literal("Поиск"));
        search.setBordered(false);
        search.setMaxLength(40);
        search.setCanLoseFocus(false);
        search.setFocused(true);
        search.setResponder(value -> scroll = 0);
        scroll = 0;
    }

    static MutableComponent format(String text, int color) {
        var matcher = CODE.matcher(text);
        var result = Component.empty().withColor(color);
        int start = 0;
        while (matcher.find()) {
            int index = EMOJI_NAMES.indexOf(matcher.group(1));
            if (index < 0) continue;
            result.append(Component.literal(text.substring(start, matcher.start())));
            result.append(Component.literal(String.valueOf((char)(0xe100 + index)))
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
        tile(g, new Entry(true, Integer.parseInt(image.substring("sticker/".length()))), x, y, size);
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

    private static void tile(GuiGraphics g, Entry e, int x, int y, int size) {
        int cols = e.sticker ? 5 : 9;
        int n = e.sticker ? 32 : 16;
        RenderSystem.enableBlend();
        g.blit(e.sticker ? STICKERS : FACES, x, y, size, size, (e.index % cols) * n,
                (e.index / cols) * n, n, n, cols * n, n * 4);
    }

    private void choose(Entry e) {
        recent.remove(e);
        recent.addFirst(e);
        close.run();
        if (e.sticker) sendSticker.accept(e.code());
        else insertEmoji.accept(e.code());
    }

    private void chooseCustom(CustomItem item) {
        close.run();
        sendCustomItem.accept(item);
    }

    private void switchShelf(Shelf next) {
        shelf = next;
        if (next != Shelf.CUSTOM) selectedCustomPackId = null;
        search.setValue("");
        scroll = 0;
    }

    private void selectCustomPack(CustomPack pack) {
        shelf = Shelf.CUSTOM;
        selectedCustomPackId = pack.id();
        search.setValue("");
        scroll = 0;
    }

    private List<CustomPack> tabCustomPacks() {
        return customPacks.stream().filter(p -> p.sticker() == stickers).toList();
    }

    private CustomPack selectedCustomPack() {
        if (shelf != Shelf.CUSTOM || selectedCustomPackId == null) return null;
        return customPacks.stream()
                .filter(p -> p.id().equals(selectedCustomPackId) && p.sticker() == stickers)
                .findFirst().orElse(null);
    }

    private static String packName(boolean stickers, boolean first) {
        if (stickers) return first ? "Лесные друзья" : "Котики";
        return first ? "Эмоции" : "Сердца";
    }

    private static String normalize(String s) {
        return s.strip().toLowerCase(Locale.ROOT).replace(' ', '_').replace(":", "");
    }

    private String title() {
        if (!search.getValue().isBlank()) return "Результаты поиска";
        if (shelf == Shelf.CUSTOM) {
            CustomPack selected = selectedCustomPack();
            if (selected != null) {
                return selected.name() + (selected.official() ? " (офиц.)" : "");
            }
        }
        return switch (shelf) {
            case RECENT -> "Недавние";
            case FAVORITE -> "Избранное";
            case FIRST -> packName(stickers, true);
            case SECOND -> packName(stickers, false);
            case CUSTOM -> "Пользовательские";
        };
    }

    private List<GridItem> entries() {
        String query = normalize(search.getValue());
        if (!query.isEmpty()) {
            List<GridItem> found = new ArrayList<>();
            for (Entry e : catalog) {
                if (e.sticker == stickers && (normalize(e.name()).contains(query) || normalize(e.pack()).contains(query))) {
                    found.add(new GridItem(e, null));
                }
            }
            for (CustomPack pack : tabCustomPacks()) {
                if (!pack.visible()) continue;
                for (CustomItem item : pack.items()) {
                    if (normalize(item.name()).contains(query) || normalize(pack.name()).contains(query)) {
                        found.add(new GridItem(null, item));
                    }
                }
            }
            return found;
        }
        if (shelf == Shelf.CUSTOM) {
            CustomPack selected = selectedCustomPack();
            if (selected == null || !selected.visible()) return List.of();
            return selected.items().stream().map(item -> new GridItem(null, item)).toList();
        }
        return (shelf == Shelf.RECENT ? recent : catalog).stream()
                .filter(e -> e.sticker == stickers)
                .filter(e -> switch (shelf) {
                    case RECENT -> true;
                    case FAVORITE -> favorites.contains(e);
                    case FIRST -> e.firstPack();
                    case SECOND -> !e.firstPack();
                    case CUSTOM -> false;
                }).map(e -> new GridItem(e, null)).toList();
    }

    void draw(GuiGraphics g, Font font, int width, int height, int top, int right, int bottom,
              int mx, int my, float tick) {
        boolean beside = right + WIDTH + 8 <= width;
        x = beside ? right + 4 : Mth.clamp(right - WIDTH, 3, width - WIDTH - 3);
        int anchor = beside ? bottom : top >= HEIGHT + 6 ? top - 3 : bottom - 22;
        y = Mth.clamp(anchor - HEIGHT, 3, height - HEIGHT - 3);
        hits.clear();
        frame(g, x, y + 21, WIDTH, HEIGHT - 21);
        for (int i = 0; i < 2; i++) {
            boolean tab = i == 1;
            int tx = x + i * 91;
            var hit = new Hit(tx, y, 92, 23, () -> {
                if (stickers != tab) {
                    stickers = tab;
                    packShelfOffset = 0;
                    switchShelf(Shelf.FIRST);
                }
            }, null);
            hits.add(hit);
            tabBackground(g, tx, y, 92, stickers == tab, i == 0, hit.contains(mx, my));
            tile(g, new Entry(tab, 0), tx + 7, y + 5, 15);
            g.drawString(font, tab ? "Стикеры" : "Эмодзи", tx + 27, y + 9,
                    tab == stickers ? TEXT : -1, tab != stickers);
        }
        var cancel = new Hit(x + WIDTH - 21, y + 3, 20, 18, close, null);
        hits.add(cancel);
        button(g, cancel.x, cancel.y, cancel.w, cancel.h, cancel.contains(mx, my));
        g.drawCenteredString(font, "×", cancel.x + 10, y + 8, -1);

        slot(g, x + 8, y + 29, 200, 17, 0xff101010);
        search.setPosition(x + 12, y + 34);
        search.setWidth(search.getValue().isEmpty() ? 191 : 174);
        if (!search.getValue().isEmpty()) {
            var clear = new Hit(x + 192, y + 30, 15, 15, () -> search.setValue(""), null);
            hits.add(clear);
            g.drawCenteredString(font, "×", x + 199, y + 34, clear.contains(mx, my) ? 0xffff55 : 0xeeeeee);
        }
        search.setSuggestion(search.getValue().isEmpty() ? stickers ? " Поиск стикеров" : " Поиск эмодзи" : null);
        search.render(g, mx, my, tick);
        var results = entries();
        CustomPack selectedPack = search.getValue().isBlank() ? selectedCustomPack() : null;
        String headerTitle = font.plainSubstrByWidth(title(), 170);
        g.drawString(font, headerTitle, x + 9, y + 51, TEXT, false);
        String count = selectedPack != null && !selectedPack.visible()
                ? Integer.toString(selectedPack.itemCount())
                : Integer.toString(results.size());
        g.drawString(font, count, x + 206 - font.width(count), y + 51, TEXT, false);

        int cols = stickers ? 5 : 9;
        int rows = stickers ? 2 : 3;
        int step = stickers ? 40 : 22;
        int cellH = stickers ? 40 : 26;
        maxScroll = Math.max(0, Math.ceilDiv(results.size(), cols) - rows);
        scroll = Math.min(maxScroll, scroll);
        String tip = null;
        if (selectedPack != null && !selectedPack.visible()) {
            slot(g, x + 8, y + 63, 200, 80, 0xff5a5a5a);
            g.drawCenteredString(font, "Набор скрыт (" + selectedPack.ownerName() + ")", x + WIDTH / 2, y + 79, -1);
            if (canAddPacks) {
                var addHit = new Hit(x + 48, y + 100, 120, 20, () -> collectPack.accept(selectedPack.id(), true), null);
                hits.add(addHit);
                button(g, addHit.x, addHit.y, addHit.w, addHit.h, addHit.contains(mx, my));
                g.drawCenteredString(font, "Добавить набор", addHit.x + addHit.w / 2, addHit.y + 6, 0xffa5ff88);
            } else {
                g.drawCenteredString(font, "Добавьте набор на сайте", x + WIDTH / 2, y + 103, 0xdadada);
            }
        } else if (results.isEmpty()) {
            slot(g, x + 8, y + 63, 200, 80, 0xff676767);
            String emptyMsg = !search.getValue().isBlank() ? "Ничего не найдено"
                    : shelf == Shelf.FAVORITE ? "ПКМ по картинке для добавления"
                    : !canViewPacks ? "Нет прав на просмотр наборов"
                    : "Пока ничего нет";
            g.drawCenteredString(font, emptyMsg, x + WIDTH / 2, y + 99, -1);
        } else for (int i = 0; i < cols * rows; i++) {
            int px = x + (stickers ? 8 : 9) + (i % cols) * step;
            int py = y + 63 + (i / cols) * cellH;
            slot(g, px, py, step, cellH, 0xff8b8b8b);
            int index = scroll * cols + i;
            if (index >= results.size()) continue;
            GridItem item = results.get(index);
            var hit = new Hit(px, py, step, cellH,
                    () -> { if (item.custom != null) chooseCustom(item.custom); else choose(item.builtin); },
                    item.builtin != null ? () -> {
                        if (!favorites.add(item.builtin)) favorites.remove(item.builtin);
                    } : null);
            hits.add(hit);
            int size = stickers ? 32 : 16;
            if (item.custom != null) {
                ChatImageCache.Entry img = ChatImageCache.getOrFetch(item.custom.cacheKey(), item.custom.url());
                if (img != null) {
                    drawCachedImage(g, img, px + (step - size) / 2, py + (cellH - size) / 2, size);
                } else {
                    g.drawCenteredString(font, "...", px + step / 2, py + cellH / 2 - 4, 0xeeeeee);
                }
            } else {
                tile(g, item.builtin, px + (step - size) / 2, py + (cellH - size) / 2, size);
                if (favorites.contains(item.builtin)) tile(g, new Entry(false, 29), px + step - 8, py + 1, 7);
            }
            if (hit.contains(mx, my)) {
                g.fill(px + 1, py + 1, px + step - 1, py + cellH - 1, 0x55ffffff);
                boolean fav = item.builtin != null && favorites.contains(item.builtin);
                tip = item.tip(fav);
            }
        }
        if (maxScroll > 0) {
            int h = rows * 76 / (rows + maxScroll);
            int sy = y + 64 + (76 - h) * scroll / maxScroll;
            g.fill(x + WIDTH - 7, sy, x + WIDTH - 4, sy + h, 0xff525252);
        }
        g.hLine(x + 7, x + WIDTH - 8, y + 147, 0xff777777);
        g.hLine(x + 7, x + WIDTH - 8, y + 148, -1);

        int sx = x + 8;
        for (Shelf id : List.of(Shelf.RECENT, Shelf.FAVORITE, Shelf.FIRST, Shelf.SECOND)) {
            var hit = new Hit(sx, y + 153, 24, 24, () -> switchShelf(id), null);
            hits.add(hit);
            if (shelf == id && search.getValue().isBlank()) {
                slot(g, sx, y + 153, 24, 24, 0xff555555);
                g.renderOutline(sx + 1, y + 154, 22, 22, 0xffffe586);
            } else button(g, sx, y + 153, 24, 24, hit.contains(mx, my));
            switch (id) {
                case RECENT -> g.renderItem(clock, sx + 4, y + 157);
                case FAVORITE -> g.renderItem(star, sx + 4, y + 157);
                case FIRST -> tile(g, new Entry(stickers, 0), sx + 3, y + 156, 18);
                case SECOND -> tile(g, new Entry(stickers, stickers ? 10 : 27), sx + 3, y + 156, 18);
                default -> {}
            }
            if (hit.contains(mx, my)) tip = switch (id) {
                case RECENT -> "Недавние";
                case FAVORITE -> "Избранное";
                case FIRST -> packName(stickers, true);
                case SECOND -> packName(stickers, false);
                default -> null;
            };
            sx += id == Shelf.FAVORITE ? 31 : 25;
        }

        List<CustomPack> tabPacks = tabCustomPacks();
        if (!tabPacks.isEmpty()) {
            int maxShown = tabPacks.size() > 3 ? 2 : 3;
            packShelfOffset = Mth.clamp(packShelfOffset, 0, Math.max(0, tabPacks.size() - maxShown));
            int shown = Math.min(maxShown, tabPacks.size() - packShelfOffset);
            for (int i = 0; i < shown; i++) {
                CustomPack pack = tabPacks.get(packShelfOffset + i);
                boolean active = shelf == Shelf.CUSTOM && pack.id().equals(selectedCustomPackId) && search.getValue().isBlank();
                var hit = new Hit(sx, y + 153, 24, 24, () -> selectCustomPack(pack), null);
                hits.add(hit);
                if (active) {
                    slot(g, sx, y + 153, 24, 24, 0xff555555);
                    g.renderOutline(sx + 1, y + 154, 22, 22, 0xffffe586);
                } else button(g, sx, y + 153, 24, 24, hit.contains(mx, my));
                if (!pack.visible()) {
                    g.renderItem(lockedIcon, sx + 4, y + 157);
                } else if (!pack.items().isEmpty()) {
                    CustomItem first = pack.items().getFirst();
                    ChatImageCache.Entry img = ChatImageCache.getOrFetch(first.cacheKey(), first.url());
                    if (img != null) drawCachedImage(g, img, sx + 3, y + 156, 18);
                    else g.renderItem(packIcon, sx + 4, y + 157);
                } else {
                    g.renderItem(packIcon, sx + 4, y + 157);
                }
                if (hit.contains(mx, my)) {
                    tip = pack.name() + (pack.official() ? " (офиц.)" : pack.visible() ? "" : " (скрыт)");
                }
                sx += 25;
            }
            if (tabPacks.size() > 3) {
                var next = new Hit(sx, y + 153, 20, 24, () -> {
                    packShelfOffset = (packShelfOffset + maxShown) % tabPacks.size();
                }, null);
                hits.add(next);
                button(g, next.x, next.y, next.w, next.h, next.contains(mx, my));
                g.drawCenteredString(font, ">", next.x + 10, next.y + 8, -1);
                if (next.contains(mx, my)) tip = "Еще наборы (" + tabPacks.size() + ")";
            }
        } else {
            String footer = canViewPacks ? (stickers ? "Стикерпаки" : "Наборы") : "Нет прав";
            g.drawString(font, footer, x + 127, y + 161, TEXT, false);
        }
        if (tip != null) g.renderTooltip(font, Component.literal(tip), mx, my);
    }

    void click(double mx, double my, int button) {
        if (mx < x || mx >= x + WIDTH || my < y || my >= y + HEIGHT) {
            close.run();
            return;
        }
        if (search.mouseClicked(mx, my, button)) return;
        for (Hit hit : hits) {
            if (!hit.contains(mx, my)) continue;
            if (button == 0) hit.click.run();
            else if (button == 1 && hit.favorite != null) hit.favorite.run();
            return;
        }
    }

    void scroll(double delta) {
        scroll = Mth.clamp(scroll - (int)Math.signum(delta), 0, maxScroll);
    }

    boolean key(int key, int scan, int mods) { return search.keyPressed(key, scan, mods); }
    boolean type(char c, int mods) { return search.charTyped(c, mods); }
}
