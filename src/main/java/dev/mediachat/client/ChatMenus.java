package dev.mediachat.client;

import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import org.lwjgl.glfw.GLFW;

import java.util.ArrayList;
import java.util.EnumSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.function.Consumer;

import static dev.mediachat.client.InventoryStyle.*;

final class ChatMenus {
    private static final int WIDTH = 242, HEIGHT = 192;
    private static final List<ItemStack> ICONS = List.of(
            new ItemStack(Items.CRAFTING_TABLE), new ItemStack(Items.DIAMOND_PICKAXE),
            new ItemStack(Items.CAMPFIRE), new ItemStack(Items.CHERRY_SAPLING),
            new ItemStack(Items.ENDER_PEARL), new ItemStack(Items.GOLDEN_APPLE),
            new ItemStack(Items.SPYGLASS), new ItemStack(Items.RED_BED), new ItemStack(Items.AMETHYST_SHARD));
    private static final ItemStack BOOK = new ItemStack(Items.WRITABLE_BOOK);
    private static final ItemStack PLAYERS = new ItemStack(Items.PLAYER_HEAD);
    private static final ItemStack SETTINGS = new ItemStack(Items.COMPARATOR);
    private static final ItemStack MEDIA = new ItemStack(Items.PAINTING);

    enum Setting {
        COLORS("Цветные имена"), AVATARS("Аватары"), REACTIONS("Реакции"),
        SPACED("Отступы между сообщениями"), LARGE("Крупные превью"),
        SERVER("Картинки на сервере"), GROUP("Картинки в группах"),
        PERSONAL("Картинки в ЛС"), CUSTOM("Паки игроков");
        final String label;
        Setting(String label) { this.label = label; }
    }

    private static final List<Setting> STYLE_OPTIONS = List.of(Setting.COLORS, Setting.AVATARS,
            Setting.REACTIONS, Setting.SPACED);
    private static final List<Setting> MEDIA_OPTIONS = List.of(Setting.SERVER, Setting.GROUP,
            Setting.PERSONAL, Setting.CUSTOM, Setting.LARGE);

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
    private final Set<Integer> selected = new LinkedHashSet<>();
    private String[] players;
    private String[] playerIds;
    private final Runnable close;
    private final Consumer<Group> saveGroup;
    private EnumSet<Setting> settings = EnumSet.of(Setting.COLORS, Setting.REACTIONS, Setting.SERVER,
            Setting.GROUP, Setting.PERSONAL);
    private EnumSet<Setting> draft;
    private EditBox name, search;
    private Access access;
    private boolean fullHistory, editing, options, second, isOwner;
    private MemberTab memberTab = MemberTab.MEMBERS;
    private List<Member> members = List.of();
    private List<JoinRequest> requests = List.of();
    private ManageActions manageActions;
    private int icon, x, y, mouseX, mouseY, listScroll;
    private Font font;

    ChatMenus(String[] players, Runnable close, Consumer<Group> saveGroup) {
        this.players = players;
        this.playerIds = new String[players.length];
        this.close = close;
        this.saveGroup = saveGroup;
    }

    void setPlayers(String[] names, String[] ids) {
        players = names.clone();
        playerIds = ids.clone();
    }

    List<String> selectedPlayerIds() {
        return selected.stream().filter(index -> index >= 0 && index < playerIds.length)
                .map(index -> playerIds[index]).toList();
    }

    boolean enabled(Setting setting) {
        return (draft != null ? draft : settings).contains(setting);
    }

    void allowCustom() { settings.add(Setting.CUSTOM); }

    void openSettings(Font font) {
        this.font = font;
        options = true;
        second = false;
        draft = settings.clone();
        hits.clear();
    }

    private EditBox field(String hint, int limit) {
        EditBox field = new EditBox(font, 0, 0, WIDTH - 28, 12, Component.literal(hint));
        field.setMaxLength(limit);
        field.setBordered(false);
        field.setFocused(true);
        field.setCanLoseFocus(false);
        return field;
    }

    void openGroup(Font font, Group group) {
        this.font = font;
        editing = group != null;
        isOwner = !editing;
        manageActions = null;
        members = List.of();
        requests = List.of();
        memberTab = MemberTab.MEMBERS;
        options = second = false;
        listScroll = 0;
        name = field("Название", 48);
        search = field("Поиск игрока", 24);
        selected.clear();
        icon = editing ? group.icon : 0;
        access = editing ? group.access : Access.INVITE;
        fullHistory = !editing || group.fullHistory;
        if (editing) {
            name.setValue(group.title);
            selected.addAll(group.players);
        }
        hits.clear();
    }

    void openManageGroup(Font font, Group group, boolean owner, List<Member> currentMembers,
                         List<JoinRequest> pendingRequests, ManageActions actions) {
        this.font = font;
        editing = true;
        isOwner = owner;
        members = List.copyOf(currentMembers);
        requests = List.copyOf(pendingRequests);
        manageActions = actions;
        memberTab = owner && !pendingRequests.isEmpty() ? MemberTab.REQUESTS : MemberTab.MEMBERS;
        options = false;
        listScroll = 0;
        name = field("Название", 48);
        search = field("Поиск игрока", 24);
        selected.clear();
        icon = group.icon;
        access = group.access;
        fullHistory = group.fullHistory;
        name.setValue(group.title);
        hits.clear();
    }

    void updateManageData(List<Member> currentMembers, List<JoinRequest> pendingRequests,
                          String[] inviteNames, String[] inviteIds) {
        members = List.copyOf(currentMembers);
        requests = List.copyOf(pendingRequests);
        setPlayers(inviteNames, inviteIds);
        selected.clear();
        listScroll = 0;
    }

    void scroll(double vertical) {
        if (options || !second) return;
        listScroll = Math.max(0, listScroll - (int) Math.signum(vertical));
    }

    void cancel() {
        draft = null;
        hits.clear();
        close.run();
    }

    private void confirm() {
        if (options) {
            settings = draft;
        } else if (editing && !isOwner) {
            cancel();
            return;
        } else {
            if (name.getValue().isBlank()) return;
            saveGroup.accept(new Group(name.getValue().strip(), icon, access, fullHistory, selected));
        }
        cancel();
    }

    private boolean target(int left, int top, int w, int h, Runnable action) {
        Hit hit = new Hit(left, top, w, h, action);
        hits.add(hit);
        return hit.contains(mouseX, mouseY);
    }

    private void action(GuiGraphics g, int left, int top, int w, String label, int color, Runnable run) {
        button(g, left, top, w, 19, target(left, top, w, 19, run));
        g.drawCenteredString(font, label, left + w / 2, top + 6, color);
    }

    private void smallAction(GuiGraphics g, int left, int top, int w, int h, String label, int color, Runnable run) {
        button(g, left, top, w, h, target(left, top, w, h, run));
        g.drawCenteredString(font, label, left + w / 2, top + (h - 8) / 2, color);
    }

    void draw(GuiGraphics g, int width, int height, int right, int bottom, int mx, int my, float tick) {
        boolean beside = right + WIDTH + 8 <= width;
        x = beside ? right + 4 : (width - WIDTH) / 2;
        y = beside ? Mth.clamp(bottom - HEIGHT, 3, height - HEIGHT - 3) : (height - HEIGHT) / 2;
        mouseX = mx;
        mouseY = my;
        hits.clear();
        if (!beside) g.fill(0, 0, width, height, 0x90000000);
        frame(g, x, y + 21, WIDTH, HEIGHT - 21);
        tab(g, false, options ? "Оформление" : editing ? "Группа" : "Новая группа", options ? SETTINGS : BOOK);
        String secondLabel = options ? "Медиа"
                : editing && isOwner && !requests.isEmpty() ? "Люди (" + requests.size() + ")" : "Участники";
        tab(g, true, secondLabel, options ? MEDIA : PLAYERS);
        action(g, x + WIDTH - 21, y + 2, 20, "×", -1, this::cancel);
        if (options) drawSettings(g);
        else if (second) drawMembers(g, tick);
        else drawGroup(g, tick);
        g.hLine(x + 8, x + WIDTH - 9, y + 159, 0xff777777);
        g.hLine(x + 8, x + WIDTH - 9, y + 160, -1);
        action(g, x + 8, y + 165, 88, editing && !isOwner ? "Закрыть" : "Отмена", -1, this::cancel);
        String label = options ? "Готово" : editing ? (isOwner ? "Сохранить" : "Готово") : "Создать группу";
        if (!options && isOwner && name.getValue().isBlank()) {
            g.blitSprite(ResourceLocation.withDefaultNamespace("widget/button_disabled"), x + 99, y + 165, 135, 19);
            g.drawCenteredString(font, label, x + 166, y + 171, 0xaaaaaa);
        } else action(g, x + 99, y + 165, 135, label, -1, this::confirm);
    }

    private void tab(GuiGraphics g, boolean other, String label, ItemStack item) {
        int left = x + (other ? 108 : 0);
        boolean hover = target(left, y, 108, 23, () -> {
            second = other;
            listScroll = 0;
        });
        tabBackground(g, left, y, 109, second == other, !other, hover);
        g.renderItem(item, left + 6, y + 4);
        g.drawString(font, font.plainSubstrByWidth(label, 78), left + 26, y + 9, second == other ? TEXT : -1, second != other);
    }

    private void drawField(GuiGraphics g, EditBox field, int top, String hint, float tick) {
        slot(g, x + 8, top, WIDTH - 16, 18, 0xff101010);
        field.setPosition(x + 13, top + 5);
        field.setSuggestion(field.getValue().isEmpty() ? " " + hint : null);
        field.render(g, mouseX, mouseY, tick);
    }

    private void drawGroup(GuiGraphics g, float tick) {
        if (editing) {
            g.drawString(font, "Название", x + 9, y + 30, TEXT, false);
            String total = "Участников: " + members.size();
            g.drawString(font, total, x + WIDTH - 9 - font.width(total), y + 30, TEXT, false);
            if (isOwner) {
                drawField(g, name, y + 41, "Название группы", tick);
            } else {
                slot(g, x + 8, y + 41, WIDTH - 16, 18, 0xff3a3a3a);
                g.drawString(font, font.plainSubstrByWidth(name.getValue(), WIDTH - 26), x + 13, y + 46, -1, false);
            }
            g.drawString(font, "Вступление", x + 9, y + 73, TEXT, false);
            if (isOwner) {
                action(g, x + 90, y + 67, 144, access.label, -1,
                        () -> access = Access.values()[(access.ordinal() + 1) % Access.values().length]);
            } else {
                slot(g, x + 90, y + 67, 144, 19, 0xff3a3a3a);
                g.drawCenteredString(font, access.label, x + 162, y + 73, -1);
            }
            g.drawString(font, "История", x + 9, y + 99, TEXT, false);
            String histLabel = fullHistory ? "Вся переписка" : "С момента вступления";
            if (isOwner) {
                action(g, x + 90, y + 93, 144, histLabel, -1, () -> fullHistory = !fullHistory);
            } else {
                slot(g, x + 90, y + 93, 144, 19, 0xff3a3a3a);
                g.drawCenteredString(font, histLabel, x + 162, y + 99, -1);
            }
            if (manageActions != null) {
                action(g, x + 8, y + 128, WIDTH - 16, "Выйти из группы", 0xffffaaaa, () -> {
                    manageActions.leave().run();
                    cancel();
                });
            }
            return;
        }
        g.drawString(font, "Название", x + 9, y + 30, TEXT, false);
        String total = "Игроков: " + (selected.size() + 1);
        g.drawString(font, total, x + WIDTH - 9 - font.width(total), y + 30, TEXT, false);
        drawField(g, name, y + 41, "Название группы", tick);
        g.drawString(font, "Значок группы", x + 9, y + 65, TEXT, false);
        for (int i = 0; i < ICONS.size(); i++) {
            int index = i, left = x + 9 + i * 25;
            boolean hover = target(left, y + 77, 24, 24, () -> icon = index);
            slot(g, left, y + 77, 24, 24, icon == i ? 0xff555555 : 0xff8b8b8b);
            if (icon == i) g.renderOutline(left + 1, y + 78, 22, 22, 0xffffe586);
            g.renderItem(ICONS.get(i), left + 4, y + 81);
            if (hover) g.fill(left + 1, y + 78, left + 23, y + 100, 0x55ffffff);
        }
        g.drawString(font, "Вступление", x + 9, y + 113, TEXT, false);
        action(g, x + 90, y + 107, 144, access.label, -1,
                () -> access = Access.values()[(access.ordinal() + 1) % Access.values().length]);
        g.drawString(font, "История", x + 9, y + 137, TEXT, false);
        action(g, x + 90, y + 131, 144, fullHistory ? "Вся переписка" : "С момента вступления",
                -1, () -> fullHistory = !fullHistory);
    }

    private void drawMembers(GuiGraphics g, float tick) {
        if (!editing) {
            drawInvitePicker(g, y + 29, y + 66, 3, tick, false);
            return;
        }
        int barY = y + 27;
        if (isOwner) {
            smallAction(g, x + 8, barY, 74, 17, "Состав (" + members.size() + ")",
                    memberTab == MemberTab.MEMBERS ? 0xffff55 : -1, () -> {
                        memberTab = MemberTab.MEMBERS;
                        listScroll = 0;
                    });
            smallAction(g, x + 84, barY, 74, 17, "Заявки (" + requests.size() + ")",
                    memberTab == MemberTab.REQUESTS ? 0xffff55 : -1, () -> {
                        memberTab = MemberTab.REQUESTS;
                        listScroll = 0;
                    });
            smallAction(g, x + 160, barY, 74, 17, "Пригласить",
                    memberTab == MemberTab.INVITE ? 0xffff55 : -1, () -> {
                        memberTab = MemberTab.INVITE;
                        listScroll = 0;
                    });
        } else {
            g.drawString(font, "Участники: " + members.size(), x + 9, barY + 5, TEXT, false);
        }
        if (memberTab == MemberTab.REQUESTS && isOwner) {
            drawRequestsList(g, y + 48);
        } else if (memberTab == MemberTab.INVITE && isOwner) {
            drawInvitePicker(g, y + 48, y + 83, 2, tick, true);
        } else {
            drawCurrentMembers(g, y + 48);
        }
    }

    private void drawCurrentMembers(GuiGraphics g, int startY) {
        int maxRows = 4;
        int limit = Math.max(0, members.size() - maxRows);
        listScroll = Mth.clamp(listScroll, 0, limit);
        if (members.isEmpty()) {
            g.drawString(font, "Нет участников", x + 9, startY + 6, TEXT, false);
            return;
        }
        int row = startY;
        for (int i = listScroll; i < Math.min(members.size(), listScroll + maxRows); i++) {
            Member member = members.get(i);
            slot(g, x + 8, row, WIDTH - 16, 24, 0xff444444);
            String label = member.owner() ? member.name() + " (владелец)" : member.name();
            int maxW = WIDTH - (isOwner && !member.owner() ? 78 : 28);
            g.drawString(font, font.plainSubstrByWidth(label, maxW), x + 14, row + 8, member.owner() ? 0xffff99 : -1, false);
            if (isOwner && !member.owner() && manageActions != null) {
                String uid = member.userId();
                smallAction(g, x + WIDTH - 60, row + 3, 50, 18, "Убрать", 0xffffaaaa,
                        () -> manageActions.remove().accept(uid));
            }
            row += 26;
        }
    }

    private void drawRequestsList(GuiGraphics g, int startY) {
        int maxRows = 4;
        int limit = Math.max(0, requests.size() - maxRows);
        listScroll = Mth.clamp(listScroll, 0, limit);
        if (requests.isEmpty()) {
            g.drawString(font, "Новых заявок нет", x + 9, startY + 6, TEXT, false);
            return;
        }
        int row = startY;
        for (int i = listScroll; i < Math.min(requests.size(), listScroll + maxRows); i++) {
            JoinRequest req = requests.get(i);
            slot(g, x + 8, row, WIDTH - 16, 24, 0xff444444);
            g.drawString(font, font.plainSubstrByWidth(req.name(), WIDTH - 122), x + 14, row + 8, -1, false);
            if (manageActions != null) {
                String uid = req.userId();
                smallAction(g, x + WIDTH - 104, row + 3, 54, 18, "Принять", 0xffa5ff88,
                        () -> manageActions.approve().accept(uid));
                smallAction(g, x + WIDTH - 48, row + 3, 38, 18, "Откл.", 0xffffaaaa,
                        () -> manageActions.reject().accept(uid));
            }
            row += 26;
        }
    }

    private void drawInvitePicker(GuiGraphics g, int searchY, int listY, int maxRows, float tick, boolean showInviteBtn) {
        drawField(g, search, searchY, "Поиск игрока", tick);
        g.drawString(font, "Выбрано: " + selected.size(), x + 9, searchY + 23, TEXT, false);
        if (showInviteBtn && !selected.isEmpty() && manageActions != null) {
            smallAction(g, x + WIDTH - 94, searchY + 19, 86, 15, "Пригласить (" + selected.size() + ")", 0xffa5ff88,
                    () -> manageActions.invite().accept(selectedPlayerIds()));
        }
        String query = search.getValue().strip().toLowerCase(Locale.ROOT);
        List<Integer> matches = new ArrayList<>();
        for (int i = 0; i < players.length; i++) {
            if (players[i].toLowerCase(Locale.ROOT).contains(query)) matches.add(i);
        }
        int limit = Math.max(0, matches.size() - maxRows);
        listScroll = Mth.clamp(listScroll, 0, limit);
        if (matches.isEmpty()) {
            g.drawString(font, "Игрок не найден", x + 9, listY + 5, TEXT, false);
            return;
        }
        int row = listY;
        int rowH = showInviteBtn ? 24 : 28;
        for (int k = listScroll; k < Math.min(matches.size(), listScroll + maxRows); k++) {
            int id = matches.get(k);
            boolean checked = selected.contains(id);
            boolean hover = target(x + 8, row, WIDTH - 16, rowH, () -> {
                if (!selected.add(id)) selected.remove(id);
            });
            button(g, x + 8, row, WIDTH - 16, rowH, hover);
            if (!showInviteBtn) {
                slot(g, x + 13, row + 4, 20, 20, 0xff444444);
                sprite(g, "avatar" + (id % 3), x + 15, row + 6, 16, 16);
                g.drawString(font, font.plainSubstrByWidth(players[id], WIDTH - 80), x + 39, row + 10, checked ? 0xffff55 : -1);
                slot(g, x + WIDTH - 31, row + 6, 16, 16, 0xff363636);
                if (checked) g.drawCenteredString(font, "✔", x + WIDTH - 23, row + 10, 0xff98ff74);
            } else {
                g.drawString(font, font.plainSubstrByWidth(players[id], WIDTH - 54), x + 14, row + 8, checked ? 0xffff55 : -1);
                slot(g, x + WIDTH - 31, row + 4, 16, 16, 0xff363636);
                if (checked) g.drawCenteredString(font, "✔", x + WIDTH - 23, row + 8, 0xff98ff74);
            }
            row += rowH + 1;
        }
    }

    private void drawSettings(GuiGraphics g) {
        int top = y + 31;
        for (Setting setting : second ? MEDIA_OPTIONS : STYLE_OPTIONS) {
            boolean on = draft.contains(setting);
            g.drawString(font, setting.label, x + 9, top + 6, TEXT, false);
            action(g, x + WIDTH - 70, top, 62, on ? "Вкл" : "Выкл",
                    on ? 0xffa5ff88 : 0xfff0f0f0, () -> {
                        if (!draft.add(setting)) draft.remove(setting);
                    });
            top += 25;
        }
        if (!second) g.drawString(font, "Предпросмотр в чате", x + 9, top + 6, TEXT, false);
    }

    void click(double mx, double my) {
        if (!options && !second && (!editing || isOwner) && name.mouseClicked(mx, my, 0)) return;
        if (!options && second && (!editing || (isOwner && memberTab == MemberTab.INVITE)) && search.mouseClicked(mx, my, 0)) return;
        for (Hit hit : hits) {
            if (hit.contains(mx, my)) {
                hit.action.run();
                return;
            }
        }
    }

    boolean key(int key, int scan, int mods) {
        if (key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) {
            if (!options && !second && !editing) second = true;
            else confirm();
            return true;
        }
        if (!options && !second && (!editing || isOwner)) return name.keyPressed(key, scan, mods);
        if (!options && second && (!editing || (isOwner && memberTab == MemberTab.INVITE))) return search.keyPressed(key, scan, mods);
        return false;
    }

    boolean type(char c, int mods) {
        if (!options && !second && (!editing || isOwner)) return name.charTyped(c, mods);
        if (!options && second && (!editing || (isOwner && memberTab == MemberTab.INVITE))) return search.charTyped(c, mods);
        return false;
    }
}
