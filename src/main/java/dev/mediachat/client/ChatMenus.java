package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import dev.mediachat.client.ChatPlayerPicker.PlayerOption;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.network.chat.Component;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.neoforged.fml.loading.FMLPaths;
import org.lwjgl.glfw.GLFW;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;

import static dev.mediachat.client.ChatPlayerPicker.*;
import static dev.mediachat.client.InventoryStyle.*;

final class ChatMenus {
    private static final int MAX_WIDTH = 272;
    private static final int MIN_WIDTH = 240;
    private static final int MAX_HEIGHT = 220;
    private static final int MIN_HEIGHT = 192;
    private static final Path SETTINGS_FILE = FMLPaths.CONFIGDIR.get().resolve("mediachat-chat.json");
    private static final List<ItemStack> ICONS = List.of(
            new ItemStack(Items.CRAFTING_TABLE), new ItemStack(Items.DIAMOND_PICKAXE),
            new ItemStack(Items.CAMPFIRE), new ItemStack(Items.CHERRY_SAPLING),
            new ItemStack(Items.ENDER_PEARL), new ItemStack(Items.GOLDEN_APPLE),
            new ItemStack(Items.SPYGLASS), new ItemStack(Items.RED_BED), new ItemStack(Items.AMETHYST_SHARD));
    private static final ItemStack BOOK = new ItemStack(Items.WRITABLE_BOOK);
    private static final ItemStack PLAYERS = new ItemStack(Items.PLAYER_HEAD);

    enum Setting {
        COLORS("Цветные имена"), AVATARS("Аватары"), REACTIONS("Реакции"),
        SPACED("Отступы между сообщениями"), LARGE("Крупные превью"),
        SERVER("Картинки на сервере"), GROUP("Картинки в группах"),
        PERSONAL("Картинки в ЛС"), CUSTOM("Паки игроков");
        final String label;
        Setting(String label) { this.label = label; }
    }

    static final List<Setting> STYLE_OPTIONS = List.of(Setting.COLORS, Setting.AVATARS,
            Setting.REACTIONS, Setting.SPACED);
    static final List<Setting> MEDIA_OPTIONS = List.of(Setting.SERVER, Setting.GROUP,
            Setting.PERSONAL, Setting.CUSTOM, Setting.LARGE);
    static final int CHAT_SCALE_MIN = 75, CHAT_SCALE_MAX = 150;
    static final int STICKER_SCALE_MIN = 50, STICKER_SCALE_MAX = 200;
    static final int SCALE_STEP = 25;

    private static EnumSet<Setting> settings = EnumSet.of(Setting.COLORS, Setting.AVATARS, Setting.REACTIONS,
            Setting.SERVER, Setting.GROUP, Setting.PERSONAL);
    private static int chatScale = 100, stickerScale = 200;
    private static boolean useChatShell = true;
    private static boolean showPingNumbers;

    static {
        loadSettings();
    }

    enum Access {
        INVITE("По приглашению"), REQUEST("По заявке"), OPEN("Свободный");
        final String label;
        Access(String label) { this.label = label; }
    }

    record Group(String title, int icon, Access access, boolean fullHistory, Set<Integer> players) {
        Group {
            players = Set.copyOf(players);
        }
        ItemStack badge() { return ICONS.get(icon); }
    }

    record Member(String userId, String name, boolean owner) {}

    record JoinRequest(String userId, String name) {}

    record ManageActions(
            Consumer<List<String>> invite,
            Consumer<String> approve,
            Consumer<String> reject,
            Consumer<String> remove,
            Runnable leave) {}

    private enum MemberTab { MEMBERS, REQUESTS, INVITE }

    private record Hit(int x, int y, int w, int h, Runnable action) {
        boolean contains(double mx, double my) {
            return mx >= x && mx < x + w && my >= y && my < y + h;
        }
    }

    private final List<Hit> hits = new ArrayList<>();
    private final Map<String, PlayerOption> selected = new LinkedHashMap<>();
    private final Runnable close;
    private final Consumer<Group> saveGroup;
    private final ChatPlayerPicker playerPicker;
    private EditBox name;
    private Access access;
    private boolean fullHistory, editing, second, isOwner;
    private MemberTab memberTab = MemberTab.MEMBERS;
    private List<Member> members = List.of();
    private List<JoinRequest> requests = List.of();
    private ManageActions manageActions;
    private int icon, x, y, w = MAX_WIDTH, h = MAX_HEIGHT, mouseX, mouseY, listScroll;
    private Font font;

    ChatMenus(Runnable close,
              Consumer<Group> saveGroup,
              Function<String, CompletableFuture<JsonObject>> searchPlayers,
              BooleanSupplier sessionCurrent,
              Consumer<Throwable> searchErrorHandler) {
        this.close = close;
        this.saveGroup = saveGroup;
        this.playerPicker = new ChatPlayerPicker(true, searchPlayers, sessionCurrent, searchErrorHandler, this::toggleSelected);
    }

    private static void loadSettings() {
        try {
            if (!Files.isRegularFile(SETTINGS_FILE)) return;
            var saved = JsonParser.parseString(Files.readString(SETTINGS_FILE)).getAsJsonObject();
            if (saved.has("chatScale")) chatScale = Mth.clamp(saved.get("chatScale").getAsInt(), CHAT_SCALE_MIN, CHAT_SCALE_MAX);
            if (saved.has("stickerScale")) stickerScale = Mth.clamp(saved.get("stickerScale").getAsInt(), STICKER_SCALE_MIN, STICKER_SCALE_MAX);
            if (saved.has("useChatShell") && saved.get("useChatShell").isJsonPrimitive()
                    && saved.get("useChatShell").getAsJsonPrimitive().isBoolean()) {
                useChatShell = saved.get("useChatShell").getAsBoolean();
            }
            if (saved.has("showPingNumbers") && saved.get("showPingNumbers").isJsonPrimitive()
                    && saved.get("showPingNumbers").getAsJsonPrimitive().isBoolean()) {
                showPingNumbers = saved.get("showPingNumbers").getAsBoolean();
            }
            if (saved.get("enabled") instanceof JsonArray enabled) {
                settings = EnumSet.noneOf(Setting.class);
                for (Setting setting : Setting.values()) {
                    if (enabled.contains(new JsonPrimitive(setting.name()))) settings.add(setting);
                }
            }
        } catch (IOException | RuntimeException error) {
            LoggerFactory.getLogger(ChatMenus.class).warn("Не удалось прочитать настройки MediaChat.", error);
        }
    }

    private void toggleSelected(PlayerOption player) {
        if (player == null || player.id().isEmpty()) return;
        if (selected.remove(player.id()) == null) {
            selected.put(player.id(), player);
        }
    }

    List<String> selectedPlayerIds() {
        return List.copyOf(selected.keySet());
    }

    void cancelPendingSearch() {
        playerPicker.cancel();
    }

    boolean enabled(Setting setting) {
        return settings.contains(setting);
    }

    static boolean isEnabled(Setting setting) {
        return settings.contains(setting);
    }

    static boolean useChatShell() {
        return useChatShell;
    }

    static boolean showPingNumbers() {
        return showPingNumbers;
    }

    static EnumSet<Setting> copySettings() {
        return settings.clone();
    }

    float chatScale() { return chatScale / 100f; }

    float stickerScale() { return stickerScale / 100f; }

    static int chatScalePercent() { return chatScale; }

    static int stickerScalePercent() { return stickerScale; }

    static int stickerSizeForHud(int base) {
        return Math.max(1, Math.round(base * (stickerScale / 100f)));
    }

    int stickerSize(int base) {
        return Math.max(1, Math.round(base * stickerScale()));
    }

    void allowCustom() { settings.add(Setting.CUSTOM); }

    static void saveSettings(Set<Setting> nextSettings, int nextChatScale, int nextStickerScale) {
        saveSettings(nextSettings, nextChatScale, nextStickerScale, useChatShell);
    }

    static void saveSettings(Set<Setting> nextSettings, int nextChatScale, int nextStickerScale,
                             boolean nextUseChatShell) {
        saveSettings(nextSettings, nextChatScale, nextStickerScale, nextUseChatShell, showPingNumbers);
    }

    static void saveSettings(Set<Setting> nextSettings, int nextChatScale, int nextStickerScale,
                             boolean nextUseChatShell, boolean nextShowPingNumbers) {
        int boundedStickerScale = Mth.clamp(nextStickerScale, STICKER_SCALE_MIN, STICKER_SCALE_MAX);
        boolean nativeLayoutChanged = stickerScale != boundedStickerScale
                || settings.contains(Setting.AVATARS) != nextSettings.contains(Setting.AVATARS)
                || settings.contains(Setting.CUSTOM) != nextSettings.contains(Setting.CUSTOM)
                || settings.contains(Setting.SERVER) != nextSettings.contains(Setting.SERVER)
                || settings.contains(Setting.GROUP) != nextSettings.contains(Setting.GROUP)
                || settings.contains(Setting.PERSONAL) != nextSettings.contains(Setting.PERSONAL);
        settings = nextSettings.isEmpty() ? EnumSet.noneOf(Setting.class) : EnumSet.copyOf(nextSettings);
        chatScale = Mth.clamp(nextChatScale, CHAT_SCALE_MIN, CHAT_SCALE_MAX);
        stickerScale = boundedStickerScale;
        useChatShell = nextUseChatShell;
        showPingNumbers = nextShowPingNumbers;
        if (nativeLayoutChanged) ChatHud.reflowNativeMessages();
        JsonArray enabled = new JsonArray();
        settings.forEach(setting -> enabled.add(setting.name()));
        JsonObject saved = new JsonObject();
        saved.add("enabled", enabled);
        saved.addProperty("chatScale", chatScale);
        saved.addProperty("stickerScale", stickerScale);
        saved.addProperty("useChatShell", useChatShell);
        saved.addProperty("showPingNumbers", showPingNumbers);
        try {
            Files.createDirectories(SETTINGS_FILE.getParent());
            Files.writeString(SETTINGS_FILE, saved.toString());
        } catch (IOException error) {
            LoggerFactory.getLogger(ChatMenus.class).warn("Не удалось сохранить настройки MediaChat.", error);
        }
    }

    private EditBox createNameField() {
        EditBox field = new EditBox(font, 0, 0, w - 28, 12, Component.literal("Название"));
        field.setMaxLength(48);
        field.setBordered(false);
        field.setCanLoseFocus(true);
        field.setFocused(true);
        return field;
    }

    private boolean isPickerVisible() {
        return second && (!editing || (isOwner && memberTab == MemberTab.INVITE));
    }

    private void syncFocus() {
        boolean nameEditable = !second && (!editing || isOwner);
        boolean pickerActive = isPickerVisible();
        if (name != null) name.setFocused(nameEditable);
        playerPicker.setFocused(pickerActive);
        if (pickerActive && !playerPicker.isOpen() && font != null) {
            playerPicker.open(font, "@ник", currentMemberIds(), selected.keySet());
        }
    }

    private Set<String> currentMemberIds() {
        if (members.isEmpty()) return Set.of();
        return members.stream().map(Member::userId).collect(java.util.stream.Collectors.toUnmodifiableSet());
    }

    void openGroup(Font font, Group group) {
        this.font = font;
        editing = group != null;
        isOwner = !editing;
        manageActions = null;
        members = List.of();
        requests = List.of();
        memberTab = MemberTab.MEMBERS;
        second = false;
        listScroll = 0;
        name = createNameField();
        selected.clear();
        icon = editing ? group.icon : 0;
        access = editing ? group.access : Access.INVITE;
        fullHistory = !editing || group.fullHistory;
        if (editing) {
            name.setValue(group.title);
        }
        playerPicker.open(font, "@ник", Set.of(), selected.keySet());
        syncFocus();
        hits.clear();
    }

    void openManageGroup(Font font, Group group, boolean owner, List<Member> currentMembers,
                         List<JoinRequest> pendingRequests, Set<String> memberIds, ManageActions actions) {
        this.font = font;
        editing = true;
        isOwner = owner;
        members = List.copyOf(currentMembers);
        requests = List.copyOf(pendingRequests);
        manageActions = actions;
        memberTab = owner && !pendingRequests.isEmpty() ? MemberTab.REQUESTS : MemberTab.MEMBERS;
        second = false;
        listScroll = 0;
        name = createNameField();
        selected.clear();
        icon = group.icon;
        access = group.access;
        fullHistory = group.fullHistory;
        name.setValue(group.title);
        playerPicker.open(font, "@ник", memberIds, selected.keySet());
        syncFocus();
        hits.clear();
    }

    void updateManageData(List<Member> currentMembers, List<JoinRequest> pendingRequests, Set<String> memberIds) {
        members = List.copyOf(currentMembers);
        requests = List.copyOf(pendingRequests);
        selected.keySet().removeIf(memberIds::contains);
        playerPicker.setExcludedIds(memberIds);
    }

    void scroll(double vertical) {
        if (isPickerVisible()) {
            playerPicker.mouseScrolled(mouseX, mouseY, vertical);
            return;
        }
        if (!second) return;
        listScroll = Math.max(0, listScroll - (int) Math.signum(vertical));
    }

    void cancel() {
        playerPicker.cancel();
        hits.clear();
        close.run();
    }

    private void confirm() {
        if (editing && !isOwner) {
            cancel();
            return;
        }
        if (name.getValue().isBlank()) return;
        saveGroup.accept(new Group(name.getValue().strip(), icon, access, fullHistory, Set.of()));
        cancel();
    }

    private void switchTab(boolean toMembers) {
        second = toMembers;
        listScroll = 0;
        syncFocus();
    }

    private void switchMemberTab(MemberTab tab) {
        memberTab = tab;
        listScroll = 0;
        syncFocus();
    }

    private boolean target(int left, int top, int bw, int bh, Runnable action) {
        Hit hit = new Hit(left, top, bw, bh, action);
        hits.add(hit);
        return hit.contains(mouseX, mouseY);
    }

    private void action(GuiGraphics g, int left, int top, int bw, String label, int color, boolean accent, Runnable run) {
        boolean hover = target(left, top, bw, 18, run);
        drawGlassButton(g, font, left, top, bw, 18, label, color, hover, true, accent);
    }

    private void smallAction(GuiGraphics g, int left, int top, int bw, int bh, String label, int color, boolean accent, Runnable run) {
        boolean hover = target(left, top, bw, bh, run);
        drawGlassButton(g, font, left, top, bw, bh, label, color, hover, true, accent);
    }

    void draw(GuiGraphics g, int width, int height, int right, int bottom, int mx, int my, float tick) {
        w = Mth.clamp(width - 8, MIN_WIDTH, MAX_WIDTH);
        h = Mth.clamp(height - 6, MIN_HEIGHT, MAX_HEIGHT);
        boolean beside = right + w + 8 <= width;
        x = beside ? right + 4 : (width - w) / 2;
        y = beside ? Mth.clamp(bottom - h, 3, height - h - 3) : (height - h) / 2;
        mouseX = mx;
        mouseY = my;
        hits.clear();

        if (isPickerVisible()) playerPicker.tick();

        if (!beside) g.fill(0, 0, width, height, MODAL_SCRIM);
        drawModalFrame(g, x, y, w, h);

        int tabY = y + 5;
        int tab1W = Math.min(104, (w - 38) / 2);
        int tab2W = Math.min(118, w - tab1W - 38);
        drawTab(g, false, x + 7, tabY, tab1W, editing ? "Группа" : "Новая группа", BOOK);
        String secondLabel = editing && isOwner && !requests.isEmpty() ? "Люди (" + requests.size() + ")" : "Участники";
        drawTab(g, true, x + 10 + tab1W, tabY, tab2W, secondLabel, PLAYERS);

        boolean closeHover = target(x + w - 23, tabY + 1, 17, 17, this::cancel);
        closeButton(g, x + w - 23, tabY + 1, 17, closeHover);

        g.hLine(x + 6, x + w - 7, y + 26, 0x669da7b7);

        if (second) drawMembers(g, tick);
        else drawGroup(g, tick);

        int footerLineY = y + h - 29;
        g.hLine(x + 6, x + w - 7, footerLineY, 0x669da7b7);
        int footerY = y + h - 24;
        int cancelW = 84;
        int confirmX = x + 7 + cancelW + 5;
        int confirmW = x + w - 7 - confirmX;
        action(g, x + 7, footerY, cancelW, editing && !isOwner ? "Закрыть" : "Отмена", TEXT_WHITE, false, this::cancel);
        String label = editing ? (isOwner ? "Сохранить" : "Готово") : "Создать группу";
        boolean canConfirm = !(isOwner && name.getValue().isBlank());
        if (!canConfirm) {
            drawGlassButton(g, font, confirmX, footerY, confirmW, 18, label, TEXT_WHITE, false, false, true);
        } else {
            action(g, confirmX, footerY, confirmW, label, TEXT_WHITE, true, this::confirm);
        }
    }

    private void drawTab(GuiGraphics g, boolean other, int left, int top, int tabW, String label, ItemStack item) {
        boolean active = second == other;
        boolean hover = target(left, top, tabW, 19, () -> switchTab(other));
        int fill = active ? 0xe8355059 : hover ? 0xd8354252 : 0xc81d242e;
        int border = active ? 0xbb7be088 : hover ? 0xb0a9b9ca : 0x668b99ab;
        g.fill(left + 1, top + 1, left + tabW - 1, top + 18, fill);
        g.renderOutline(left, top, tabW, 19, border);
        g.renderItem(item, left + 3, top + 1);
        g.drawString(font, font.plainSubstrByWidth(label, tabW - 24), left + 21, top + 6, active ? TEXT_WHITE : TEXT_MUTED, false);
    }

    private void drawNameField(GuiGraphics g, int top, float tick) {
        int fx = x + 8, fw = w - 16;
        glassSlot(g, fx, top, fw, 18, FIELD_FILL);
        if (name.isFocused()) g.renderOutline(fx, top, fw, 18, 0xaa7be088);
        name.setPosition(fx + 5, top + 5);
        name.setWidth(fw - 10);
        name.setSuggestion(name.getValue().isEmpty() ? "Название группы" : null);
        name.render(g, mouseX, mouseY, tick);
    }

    private void drawGroup(GuiGraphics g, float tick) {
        int contentTop = y + 32;
        if (editing) {
            g.drawString(font, "Название", x + 9, contentTop, TEXT_MUTED, false);
            String total = "Участников: " + members.size();
            g.drawString(font, total, x + w - 9 - font.width(total), contentTop, TEXT_MUTED, false);
            if (isOwner) {
                drawNameField(g, contentTop + 12, tick);
            } else {
                glassSlot(g, x + 8, contentTop + 12, w - 16, 18, 0xd0232b36);
                g.drawString(font, font.plainSubstrByWidth(name.getValue(), w - 26), x + 13, contentTop + 17, TEXT_WHITE, false);
            }
            int row1Y = contentTop + 40;
            int btnX = x + 86;
            int btnW = w - 94;
            g.drawString(font, "Вступление", x + 9, row1Y + 5, TEXT_MUTED, false);
            if (isOwner) {
                action(g, btnX, row1Y, btnW, access.label, TEXT_WHITE, false,
                        () -> access = Access.values()[(access.ordinal() + 1) % Access.values().length]);
            } else {
                glassSlot(g, btnX, row1Y, btnW, 18, 0xd0232b36);
                g.drawCenteredString(font, access.label, btnX + btnW / 2, row1Y + 5, TEXT_WHITE);
            }
            int row2Y = row1Y + 25;
            g.drawString(font, "История", x + 9, row2Y + 5, TEXT_MUTED, false);
            String histLabel = fullHistory ? "Вся переписка" : "С момента вступления";
            if (isOwner) {
                action(g, btnX, row2Y, btnW, histLabel, TEXT_WHITE, false, () -> fullHistory = !fullHistory);
            } else {
                glassSlot(g, btnX, row2Y, btnW, 18, 0xd0232b36);
                g.drawCenteredString(font, histLabel, btnX + btnW / 2, row2Y + 5, TEXT_WHITE);
            }
            if (manageActions != null) {
                action(g, x + 8, row2Y + 33, w - 16, "Выйти из группы", 0xffffaaaa, false, () -> {
                    manageActions.leave().run();
                    cancel();
                });
            }
            return;
        }
        g.drawString(font, "Название", x + 9, contentTop, TEXT_MUTED, false);
        String total = "Игроков: " + (selected.size() + 1);
        g.drawString(font, total, x + w - 9 - font.width(total), contentTop, TEXT_GOLD, false);
        drawNameField(g, contentTop + 12, tick);

        int iconLabelY = contentTop + 36;
        g.drawString(font, "Значок группы", x + 9, iconLabelY, TEXT_MUTED, false);
        int iconRowY = iconLabelY + 12;
        int cellSize = 24;
        int totalIconsW = ICONS.size() * cellSize + (ICONS.size() - 1) * 2;
        int startX = x + Math.max(8, (w - totalIconsW) / 2);
        int step = (w - 16) / ICONS.size();
        for (int i = 0; i < ICONS.size(); i++) {
            int index = i;
            int left = totalIconsW <= w - 16 ? startX + i * (cellSize + 2) : x + 8 + i * step;
            int size = Math.min(cellSize, Math.max(20, step - 1));
            boolean hover = target(left, iconRowY, size, size, () -> icon = index);
            glassSlot(g, left, iconRowY, size, size, icon == i ? 0xe8355059 : hover ? 0xd8354252 : 0xc81e2631);
            if (icon == i) g.renderOutline(left, iconRowY, size, size, 0xffffcf76);
            g.renderItem(ICONS.get(i), left + (size - 16) / 2, iconRowY + (size - 16) / 2);
        }

        int btnX = x + 86;
        int btnW = w - 94;
        int row1Y = iconRowY + 32;
        g.drawString(font, "Вступление", x + 9, row1Y + 5, TEXT_MUTED, false);
        action(g, btnX, row1Y, btnW, access.label, TEXT_WHITE, false,
                () -> access = Access.values()[(access.ordinal() + 1) % Access.values().length]);
        int row2Y = row1Y + 24;
        g.drawString(font, "История", x + 9, row2Y + 5, TEXT_MUTED, false);
        action(g, btnX, row2Y, btnW, fullHistory ? "Вся переписка" : "С момента вступления",
                TEXT_WHITE, false, () -> fullHistory = !fullHistory);
    }

    private void drawMembers(GuiGraphics g, float tick) {
        int contentBottom = y + h - 32;
        if (!editing) {
            drawLivePickerSection(g, y + 31, contentBottom, tick, false);
            return;
        }
        int barY = y + 30;
        if (isOwner) {
            int gap = 3;
            int bw = (w - 16 - gap * 2) / 3;
            smallAction(g, x + 8, barY, bw, 17, "Состав (" + members.size() + ")",
                    memberTab == MemberTab.MEMBERS ? TEXT_GOLD : TEXT_WHITE,
                    memberTab == MemberTab.MEMBERS, () -> switchMemberTab(MemberTab.MEMBERS));
            smallAction(g, x + 8 + bw + gap, barY, bw, 17, "Заявки (" + requests.size() + ")",
                    memberTab == MemberTab.REQUESTS ? TEXT_GOLD : TEXT_WHITE,
                    memberTab == MemberTab.REQUESTS, () -> switchMemberTab(MemberTab.REQUESTS));
            int lastX = x + 8 + (bw + gap) * 2;
            smallAction(g, lastX, barY, x + w - 8 - lastX, 17, "Пригласить",
                    memberTab == MemberTab.INVITE ? TEXT_GOLD : TEXT_WHITE,
                    memberTab == MemberTab.INVITE, () -> switchMemberTab(MemberTab.INVITE));
        } else {
            g.drawString(font, "Участники: " + members.size(), x + 9, barY + 4, TEXT_MUTED, false);
        }
        int bodyY = y + 51;
        if (memberTab == MemberTab.REQUESTS && isOwner) {
            drawRequestsList(g, bodyY, contentBottom);
        } else if (memberTab == MemberTab.INVITE && isOwner) {
            drawLivePickerSection(g, bodyY, contentBottom, tick, true);
        } else {
            drawCurrentMembers(g, bodyY, contentBottom);
        }
    }

    private void drawCurrentMembers(GuiGraphics g, int startY, int contentBottom) {
        int rowStep = 26;
        int maxRows = Math.max(1, (contentBottom - startY) / rowStep);
        int limit = Math.max(0, members.size() - maxRows);
        listScroll = Mth.clamp(listScroll, 0, limit);
        if (members.isEmpty()) {
            glassSlot(g, x + 8, startY, w - 16, Math.max(28, contentBottom - startY), 0xd8131921);
            g.drawCenteredString(font, "Нет участников", x + w / 2, startY + 14, TEXT_MUTED);
            return;
        }
        int row = startY;
        for (int i = listScroll; i < Math.min(members.size(), listScroll + maxRows); i++) {
            Member member = members.get(i);
            glassSlot(g, x + 8, row, w - 16, 24, ROW_FILL);
            String label = member.owner() ? member.name() + " (владелец)" : member.name();
            int maxW = w - (isOwner && !member.owner() ? 78 : 28);
            g.drawString(font, font.plainSubstrByWidth(label, maxW), x + 14, row + 8, member.owner() ? TEXT_GOLD : TEXT_WHITE, false);
            if (isOwner && !member.owner() && manageActions != null) {
                String uid = member.userId();
                smallAction(g, x + w - 60, row + 3, 50, 18, "Убрать", 0xffffaaaa, false,
                        () -> manageActions.remove().accept(uid));
            }
            row += rowStep;
        }
    }

    private void drawRequestsList(GuiGraphics g, int startY, int contentBottom) {
        int rowStep = 26;
        int maxRows = Math.max(1, (contentBottom - startY) / rowStep);
        int limit = Math.max(0, requests.size() - maxRows);
        listScroll = Mth.clamp(listScroll, 0, limit);
        if (requests.isEmpty()) {
            glassSlot(g, x + 8, startY, w - 16, Math.max(28, contentBottom - startY), 0xd8131921);
            g.drawCenteredString(font, "Новых заявок нет", x + w / 2, startY + 14, TEXT_MUTED);
            return;
        }
        int row = startY;
        for (int i = listScroll; i < Math.min(requests.size(), listScroll + maxRows); i++) {
            JoinRequest req = requests.get(i);
            glassSlot(g, x + 8, row, w - 16, 24, ROW_FILL);
            g.drawString(font, font.plainSubstrByWidth(req.name(), w - 122), x + 14, row + 8, TEXT_WHITE, false);
            if (manageActions != null) {
                String uid = req.userId();
                smallAction(g, x + w - 104, row + 3, 54, 18, "Принять", ONLINE_COLOR, true,
                        () -> manageActions.approve().accept(uid));
                smallAction(g, x + w - 48, row + 3, 38, 18, "Откл.", 0xffffaaaa, false,
                        () -> manageActions.reject().accept(uid));
            }
            row += rowStep;
        }
    }

    private void drawLivePickerSection(GuiGraphics g, int searchY, int contentBottom, float tick, boolean showInviteBtn) {
        playerPicker.setSelectedIds(selected.keySet());
        playerPicker.drawSearchField(g, font, x + 8, searchY, w - 16, 18, mouseX, mouseY, tick, "@ник");

        int metaY = searchY + 22;
        String countText = "Выбрано: " + selected.size();
        g.drawString(font, countText, x + 9, metaY + 3, selected.isEmpty() ? TEXT_MUTED : ONLINE_COLOR, false);

        int rightCursor = x + w - 8;
        if (showInviteBtn && !selected.isEmpty() && manageActions != null) {
            String inviteLabel = "Пригласить (" + selected.size() + ")";
            int btnW = Math.max(84, font.width(inviteLabel) + 12);
            smallAction(g, rightCursor - btnW, metaY - 1, btnW, 15, inviteLabel,
                    TEXT_WHITE, true, () -> manageActions.invite().accept(selectedPlayerIds()));
            rightCursor -= btnW + 4;
        } else if (!selected.isEmpty()) {
            int clearW = 54;
            smallAction(g, rightCursor - clearW, metaY - 1, clearW, 15, "Сбросить", TEXT_MUTED, false, selected::clear);
            rightCursor -= clearW + 4;
        }

        String status = playerPicker.statusSummary();
        if (!status.isEmpty() && status.endsWith("...")) {
            int leftEdge = x + 14 + font.width(countText);
            int maxStatusW = Math.max(0, rightCursor - leftEdge);
            if (maxStatusW >= 32) {
                String clipped = font.plainSubstrByWidth(status, maxStatusW);
                g.drawString(font, clipped, rightCursor - font.width(clipped), metaY + 3, TEXT_MUTED, false);
            }
        }

        int listY = searchY + 39;
        int summaryReserve = (!showInviteBtn && !selected.isEmpty() && contentBottom - listY >= 110) ? 13 : 0;
        int availableH = Math.max(ROW_HEIGHT, contentBottom - listY - summaryReserve);
        int maxRows = Mth.clamp((availableH + ROW_GAP) / ROW_STEP, 1, 4);
        playerPicker.drawList(g, font, Minecraft.getInstance(), x + 8, listY, w - 16, maxRows, mouseX, mouseY);

        if (summaryReserve > 0) {
            int sy = listY + maxRows * ROW_STEP + 2;
            String names = selected.values().stream()
                    .map(PlayerOption::displayName)
                    .collect(java.util.stream.Collectors.joining(", "));
            g.drawString(font, font.plainSubstrByWidth("Выбраны: " + names, w - 18), x + 9, sy, TEXT_MUTED, false);
        }
    }

    void click(double mx, double my, int button) {
        if (button != 0) return;
        if (!second && (!editing || isOwner) && name.mouseClicked(mx, my, 0)) {
            name.setFocused(true);
            playerPicker.setFocused(false);
            return;
        }
        if (isPickerVisible() && playerPicker.mouseClicked(mx, my, 0)) {
            if (name != null) name.setFocused(false);
            return;
        }
        for (Hit hit : hits) {
            if (hit.contains(mx, my)) {
                hit.action.run();
                return;
            }
        }
    }

    boolean mouseDragged(double mx, double my) {
        return isPickerVisible() && playerPicker.mouseDragged(mx, my);
    }

    void mouseReleased() {
        playerPicker.mouseReleased();
    }

    boolean key(int key, int scan, int mods) {
        if (key == GLFW.GLFW_KEY_TAB) {
            if (!editing || isOwner) {
                switchTab(!second);
                return true;
            }
        }
        if (isPickerVisible()) {
            if ((key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) && (mods & GLFW.GLFW_MOD_CONTROL) != 0) {
                if (!editing) {
                    confirm();
                    return true;
                }
                if (!selected.isEmpty() && manageActions != null) {
                    manageActions.invite().accept(selectedPlayerIds());
                    return true;
                }
            }
            return playerPicker.keyPressed(key, scan, mods);
        }
        if (key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) {
            if (!second && !editing) switchTab(true);
            else confirm();
            return true;
        }
        if (!second && (!editing || isOwner)) return name.keyPressed(key, scan, mods);
        return false;
    }

    boolean type(char c, int mods) {
        if (!second && (!editing || isOwner)) return name.charTyped(c, mods);
        if (isPickerVisible()) return playerPicker.charTyped(c, mods);
        return false;
    }
}
