package dev.mediachat.client;

import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import org.lwjgl.PointerBuffer;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.util.tinyfd.TinyFileDialogs;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;

import static dev.mediachat.client.InventoryStyle.*;

final class AccountPreview extends Screen {
    private enum Page { LOGIN, MICROSOFT, SITE, WARDROBE, RENAME, WEB_EDIT }
    private enum Tab {
        PROFILE("Профиль", new ItemStack(Items.PLAYER_HEAD)),
        SKIN("Скин", new ItemStack(Items.LEATHER_CHESTPLATE)),
        CAPE("Плащ", new ItemStack(Items.CYAN_BANNER)),
        WINGS("Элитры", new ItemStack(Items.ELYTRA));
        final String label;
        final ItemStack icon;
        Tab(String label, ItemStack icon) { this.label = label; this.icon = icon; }
    }

    static final class Profile {
        String id = "не указан";
        boolean signedIn, linked, thin;
        String name = "Raphtalia";
        final int[] choice = {0, 0, 1, 2};
        final ResourceLocation[] files = new ResourceLocation[4];
        final String[] filenames = new String[4];

        void copyFrom(Profile other) {
            id = other.id;
            name = other.name;
            signedIn = other.signedIn;
            linked = other.linked;
            thin = other.thin;
            System.arraycopy(other.choice, 0, choice, 0, choice.length);
            System.arraycopy(other.files, 0, files, 0, files.length);
            System.arraycopy(other.filenames, 0, filenames, 0, filenames.length);
        }
    }

    private static final String[] SKIN_NAMES = {"Кай", "Алекс", "Ари", "Нур"};
    private static final String[] FABRICS = {"Снять", "Прилив", "Аметист", "Янтарь"};
    private static final int PANEL = 306, SIDE = 129, RIGHT = 169;
    private final Screen parent;
    private final Profile profile;
    private final Profile draft = new Profile();
    private Page page;
    private Tab tab = Tab.PROFILE;
    private WardrobeModel model;
    private EditBox nickname;
    private int x, y;
    private float yaw = 24;
    private boolean rotating;
    private String error = "";
    private boolean loginPending;

    AccountPreview(Screen parent, Profile profile) {
        super(Component.literal("MediaChat"));
        this.parent = parent;
        this.profile = profile;
        draft.copyFrom(profile);
        page = draft.signedIn ? Page.WARDROBE : Page.LOGIN;
    }

    private void show(Page next) {
        rotating = false;
        error = "";
        page = next;
        rebuildWidgets();
    }

    private void select(Tab next) {
        tab = next;
        yaw = next == Tab.WINGS ? 166 : next == Tab.CAPE ? 200 : 24;
        show(Page.WARDROBE);
    }

    @Override
    protected void init() {
        if (model == null) model = new WardrobeModel(minecraft);
        boolean wardrobe = page == Page.WARDROBE;
        x = (width - (wardrobe ? PANEL : 232)) / 2;
        y = (height - (wardrobe ? 210 : page == Page.LOGIN ? 104 : 160)) / 2;
        if (wardrobe) {
            buildWardrobe();
        } else if (page == Page.LOGIN) {
            action(205, 7, 20, "×", this::onClose).setTooltip(Tooltip.create(Component.literal("Закрыть")));
            addLoginButton(45, "Войти через Microsoft", Page.MICROSOFT);
            addLoginButton(70, "Войти через сайт", Page.SITE);
        } else {
            if (page == Page.RENAME) {
                nickname = addRenderableWidget(new EditBox(font, x + 15, y + 55, 202, 20, Component.literal("Ник")));
                nickname.setMaxLength(16);
                nickname.setValue(draft.name);
                nickname.setHint(Component.literal("Игровой ник"));
                nickname.setResponder(value -> error = "");
                setInitialFocus(nickname);
            }
            action(12, 128, 83, "Назад", this::onClose);
            action(99, 128, 121, switch (page) {
                case RENAME -> "Сменить ник";
                case WEB_EDIT -> "Примерить";
                case MICROSOFT -> draft.signedIn ? "Привязать" : "Войти";
                default -> "Войти";
            }, this::confirm);
        }
    }

    private Button action(int left, int top, int w, String label, Runnable click) {
        return addRenderableWidget(Button.builder(Component.literal(label), b -> click.run())
                .bounds(x + left, y + top, w, 20).build());
    }

    private static final int[] GLOBE = {
            0x0f0, 0x30c, 0x492, 0x492, 0x909, 0xfff,
            0x909, 0x909, 0x492, 0x492, 0x30c, 0x0f0
    };

    private void addLoginButton(int top, String label, Page target) {
        addRenderableWidget(new Button(x + 14, y + top, 204, 21, Component.literal(label),
                b -> show(target), text -> text.get()) {
            @Override
            protected void renderWidget(GuiGraphics g, int mx, int my, float tick) {
                super.renderWidget(g, mx, my, tick);
                int l = getX() + 8, t = getY() + 4;
                if (target == Page.MICROSOFT) {
                    g.fill(l, t, l + 6, t + 6, 0xfff25022);
                    g.fill(l + 7, t, l + 13, t + 6, 0xff7fba00);
                    g.fill(l, t + 7, l + 6, t + 13, 0xff00a4ef);
                    g.fill(l + 7, t + 7, l + 13, t + 13, 0xffffb900);
                } else {
                    for (int row = 0; row < GLOBE.length; row++) {
                        for (int col = 0; col < 12; col++) {
                            if ((GLOBE[row] & (1 << col)) == 0) continue;
                            int px = l + col, py = t + row;
                            g.fill(px + 1, py + 1, px + 2, py + 2, 0xff254666);
                            g.fill(px, py, px + 1, py + 1, 0xffb1efff);
                        }
                    }
                }
            }
        });
    }

    private void confirm() {
        if (page == Page.RENAME) {
            String name = nickname.getValue().strip();
            if (!name.matches("[a-zA-Z0-9_]{3,16}")) {
                error = "Нужно 3–16 символов A–Z, 0–9 или _";
                return;
            }
            draft.name = name;
        }
        if (page == Page.WEB_EDIT) {
            int index = tab.ordinal();
            draft.choice[index] = tab == Tab.SKIN ? (draft.choice[index] + 1) % 4
                    : Math.max(0, draft.choice[index]) % 3 + 1;
            show(Page.WARDROBE);
            return;
        }
        if (page == Page.MICROSOFT || page == Page.SITE) {
            if (loginPending) return;
            loginPending = true;
            error = "Ожидание подтверждения в браузере";
            GameSession.login(uri -> net.minecraft.Util.getPlatform().openUri(uri)).whenComplete((user, failure) ->
                    minecraft.execute(() -> {
                        loginPending = false;
                        if (failure != null) {
                            error = "Не удалось выполнить вход";
                            return;
                        }
                        draft.name = user.get("name").getAsString();
                        draft.linked = user.get("linked").getAsBoolean();
                        draft.id = user.get("id").getAsString();
                        draft.signedIn = true;
                        profile.copyFrom(draft);
                        select(Tab.PROFILE);
                    }));
            return;
        }
        select(Tab.PROFILE);
    }

    private void buildWardrobe() {
        for (var entry : Tab.values()) {
            int index = entry.ordinal();
            addRenderableWidget(new Button(x + index * 77, y, index == 3 ? 75 : 77, 22,
                    Component.literal(entry.label), b -> select(entry), text -> text.get()) {
                @Override
                protected void renderWidget(GuiGraphics g, int mx, int my, float tick) {
                    boolean active = entry == tab;
                    tabBackground(g, getX(), getY(), getWidth(), active, index == 0, isHoveredOrFocused());
                    int top = getY() + (active ? 3 : 5);
                    g.renderItem(entry.icon, getX() + 5, top - 1);
                    g.drawString(font, entry.label, getX() + 25, top + 3, active ? TEXT : -1, !active);
                }
            });
        }
        action(11, 153, 22, "<", () -> yaw -= 45);
        action(96, 153, 22, ">", () -> yaw += 45);
        if (tab == Tab.PROFILE) {
            action(SIDE, 51, RIGHT, "Сменить ник в сети", () -> show(Page.RENAME));
            if (!draft.linked) {
                action(SIDE, 103, RIGHT, "Привязать Microsoft", () -> net.minecraft.Util.getPlatform().openUri(java.net.URI.create(System.getenv().getOrDefault("MEDIA_CHAT_URL", "http://127.0.0.1:3210") + "/api/microsoft/start?mode=link")));
            }
            action(SIDE, 153, RIGHT, "Выйти из аккаунта", () -> {
                GameSession.logout();
                profile.signedIn = false;
                releaseDraft();
                draft.copyFrom(profile);
                show(Page.LOGIN);
            });
        } else {
            for (int i = 0; i < 4; i++) addSwatch(i);
            if (tab == Tab.SKIN) {
                action(SIDE, 87, RIGHT, "Руки: " + (draft.thin ? "тонкие" : "обычные"), () -> {
                    draft.thin = !draft.thin;
                    show(Page.WARDROBE);
                });
            }
            action(SIDE, 113, RIGHT, "Выбрать PNG", this::chooseFile);
            action(SIDE, 137, RIGHT, "Изменить на сайте", () -> show(Page.WEB_EDIT));
            int i = tab.ordinal();
            if (draft.files[i] != null && draft.choice[i] >= 0 && error.isEmpty()) {
                action(SIDE, 159, RIGHT, "Вернуть свой PNG", () -> {
                    draft.choice[i] = -1;
                    show(Page.WARDROBE);
                });
            }
        }
        action(8, 182, 113, "Отмена", this::onClose);
        action(SIDE, 182, RIGHT, "Готово", () -> {
            for (int i = 1; i < draft.files.length; i++) {
                if (profile.files[i] != null && !profile.files[i].equals(draft.files[i])) {
                    minecraft.getTextureManager().release(profile.files[i]);
                }
            }
            profile.copyFrom(draft);
            minecraft.setScreen(parent);
        });
    }

    private void addSwatch(int i) {
        String label = tab == Tab.SKIN ? SKIN_NAMES[i] : FABRICS[i];
        var swatch = new Button(x + SIDE + i * 43, y + 46, 40, 35, Component.literal(label),
                b -> { draft.choice[tab.ordinal()] = i; show(Page.WARDROBE); }, text -> text.get()) {
            @Override
            protected void renderWidget(GuiGraphics g, int mx, int my, float tick) {
                int l = getX(), t = getY();
                boolean selected = draft.choice[tab.ordinal()] == i;
                slot(g, l, t, 40, 35, selected ? 0xff224453 : 0xff454545);
                if (selected || isHoveredOrFocused()) {
                    g.renderOutline(l + 1, t + 1, 38, 33, selected ? 0xffffdd75 : -1);
                }
                if (tab == Tab.SKIN) {
                    var skin = WardrobeModel.skin(i, draft.thin);
                    g.blit(skin, l + 8, t + 5, 24, 24, 8, 8, 8, 8, 64, 64);
                    com.mojang.blaze3d.systems.RenderSystem.enableBlend();
                    g.blit(skin, l + 8, t + 5, 24, 24, 40, 8, 8, 8, 64, 64);
                } else if (i == 0) {
                    g.renderItem(new ItemStack(Items.BARRIER), l + 12, t + 9);
                } else if (tab == Tab.CAPE) {
                    g.blit(model.sample(i), l + 12, t + 5, 16, 25, 1, 1, 10, 16, 64, 32);
                } else {
                    for (int row = 0; row < 20; row++) {
                        int gap = row / 4;
                        g.blit(model.sample(i), l + 9 - gap, t + 7 + row, 10, 1, 24, 2 + row, 10, 1, 64, 32);
                        g.blit(model.sample(i), l + 21 + gap, t + 7 + row, 10, 1, 34, 2 + row, -10, 1, 64, 32);
                    }
                }
            }
        };
        swatch.setTooltip(Tooltip.create(Component.literal(label)));
        addRenderableWidget(swatch);
    }

    private void chooseFile() {
        try (MemoryStack stack = MemoryStack.stackPush()) {
            PointerBuffer filters = stack.pointers(stack.UTF8("*.png"));
            String file = TinyFileDialogs.tinyfd_openFileDialog("MediaChat - PNG", "", filters, "PNG", false);
            if (file != null) importFile(Path.of(file));
        }
    }

    @Override
    public void onFilesDrop(List<Path> files) {
        if (page == Page.WARDROBE && tab != Tab.PROFILE && files.size() == 1) importFile(files.getFirst());
    }

    private void importFile(Path path) {
        int i = tab.ordinal();
        int h = tab == Tab.SKIN ? 64 : 32;
        try (var input = Files.newInputStream(path)) {
            byte[] data = input.readNBytes(1024 * 1024 + 1);
            ByteBuffer header = ByteBuffer.wrap(data);
            if (data.length < 24 || data.length > 1024 * 1024 || header.getLong() != 0x89504e470d0a1a0aL
                    || header.getInt() != 13 || header.getInt() != 0x49484452
                    || header.getInt() != 64 || header.getInt() != h) {
                error = "Нужен PNG 64×" + h + " до 1 МБ";
                rebuildWidgets();
                return;
            }
            NativeImage image = NativeImage.read(data);
            discardFile(i);
            draft.files[i] = minecraft.getTextureManager().register("mediachat/preview", new DynamicTexture(image));
            draft.filenames[i] = path.getFileName().toString();
            draft.choice[i] = -1;
            error = "";
        } catch (IOException | RuntimeException e) {
            error = "Не удалось открыть PNG";
        }
        rebuildWidgets();
    }

    private void discardFile(int i) {
        if (draft.files[i] != null && !draft.files[i].equals(profile.files[i])) {
            minecraft.getTextureManager().release(draft.files[i]);
        }
    }

    private void releaseDraft() {
        for (int i = 1; i < draft.files.length; i++) discardFile(i);
    }

    private ResourceLocation texture(Tab part) {
        int i = part.ordinal(), choice = draft.choice[i];
        if (choice < 0) return draft.files[i];
        if (part == Tab.SKIN) return WardrobeModel.skin(choice, draft.thin);
        return choice == 0 ? null : model.sample(choice);
    }

    @Override
    public void removed() {
        releaseDraft();
        model.release();
    }

    @Override
    public void onClose() {
        if (page == Page.LOGIN || page == Page.WARDROBE) minecraft.setScreen(parent);
        else show(draft.signedIn ? Page.WARDROBE : Page.LOGIN);
    }

    @Override
    public boolean mouseClicked(double mx, double my, int button) {
        if (page == Page.WARDROBE && button == 0 && mx >= x + 8 && mx < x + 121
                && my >= y + 30 && my < y + 152) {
            rotating = true;
            return true;
        }
        Page before = page;
        boolean handled = super.mouseClicked(mx, my, button);
        if (before != page && page == Page.RENAME) {
            setFocused(nickname);
        }
        return handled;
    }

    @Override
    public boolean mouseDragged(double mx, double my, int button, double dx, double dy) {
        if (rotating) {
            yaw += (float) dx * 2;
            return true;
        }
        return super.mouseDragged(mx, my, button, dx, dy);
    }

    @Override
    public boolean mouseReleased(double mx, double my, int button) {
        rotating = false;
        return super.mouseReleased(mx, my, button);
    }

    @Override
    public void renderBackground(GuiGraphics g, int mx, int my, float tick) {
        renderPanorama(g, tick);
        g.fill(0, 0, width, height, 0x63081019);
        if (page == Page.WARDROBE) renderWardrobe(g);
        else renderDialog(g);
        g.drawCenteredString(font, "Макет MediaChat   |   Только на этом устройстве", width / 2, height - 13, 0xffe5e5e5);
    }

    private void line(GuiGraphics g, String text, int left, int top, int color) {
        g.drawString(font, text, x + left, y + top, color, false);
    }

    private void renderDialog(GuiGraphics g) {
        frame(g, x, y, 232, page == Page.LOGIN ? 104 : 160);
        String heading = switch (page) {
            case LOGIN -> "Вход в MediaChat";
            case RENAME -> "Смена ника";
            case MICROSOFT -> "Microsoft";
            case SITE -> "Вход через сайт";
            case WEB_EDIT -> "Примерка с сайта";
            default -> throw new IllegalStateException();
        };
        g.renderItem(new ItemStack(switch (page) {
            case RENAME -> Items.NAME_TAG;
            case MICROSOFT -> Items.GRASS_BLOCK;
            case WEB_EDIT -> Items.PAINTING;
            default -> Items.TRIPWIRE_HOOK;
        }), x + 13, y + 10);
        line(g, heading, 34, 15, TEXT);
        if (page == Page.LOGIN) {
            line(g, "Один профиль для всей сети", 14, 30, TEXT);
        } else if (page == Page.RENAME) {
            line(g, "Ник в сети: " + draft.name, 14, 36, TEXT);
            line(g, error.isEmpty() ? "Латиница, цифры и _" : error, 14, 82, error.isEmpty() ? TEXT : 0x9c2020);
            line(g, "UUID и прогресс сохранятся", 14, 104, TEXT);
        } else {
            boolean web = page == Page.WEB_EDIT;
            slot(g, x + 12, y + 34, 208, 43, 0xff303030);
            g.drawCenteredString(font, web ? "Внешний вид" : draft.name, x + 116, y + 43, -1);
            g.drawCenteredString(font, web ? "Новый вариант · " + tab.label : page == Page.MICROSOFT
                    ? "Minecraft Java подтверждена" : "Аккаунт сети", x + 116, y + 60, 0xff96ef99);
            line(g, web ? "Посмотрите новый вариант в игре." : error.isEmpty() ? "Подтвердите вход в браузере." : error, 13, 87, TEXT);
            line(g, web ? "Изменения можно отменить." : page == Page.SITE
                    ? "Войдите на сайте или зарегистрируйтесь." : "Привязка доступна на сайте.", 13, 102, TEXT);
        }
    }

    private void renderWardrobe(GuiGraphics g) {
        frame(g, x, y + 20, PANEL, 190);
        slot(g, x + 8, y + 29, 113, 147, 0xff192839);
        g.fillGradient(x + 9, y + 30, x + 120, y + 175, 0xff172335, 0xff476073);
        g.fill(x + 41, y + 143, x + 88, y + 148, 0x50000000);
        g.fill(x + 47, y + 148, x + 82, y + 150, 0x50000000);
        model.draw(g, x + 64, y + 146, yaw, texture(Tab.SKIN), draft.thin,
                texture(Tab.CAPE), tab == Tab.WINGS ? texture(Tab.WINGS) : null);
        String caption = font.width(draft.name) > 59 ? font.plainSubstrByWidth(draft.name, 52) + "..." : draft.name;
        g.drawCenteredString(font, caption, x + 64, y + 159, -1);
        if (tab == Tab.PROFILE) {
            line(g, draft.name, SIDE, 34, TEXT);
            line(g, "Аккаунт Microsoft", SIDE, 81, TEXT);
            if (draft.linked) {
                slot(g, x + SIDE, y + 95, RIGHT, 22, 0xff344339);
                g.drawCenteredString(font, "Java подтверждена", x + 213, y + 102, 0xffa3f6ac);
            }
            line(g, "UUID сети", SIDE, 128, TEXT);
            String id = draft.id;
            line(g, font.plainSubstrByWidth(id, RIGHT), SIDE, 140, 0x265969);
        } else {
            int i = tab.ordinal(), choice = draft.choice[i];
            String label = choice < 0 ? draft.filenames[i] :
                    tab == Tab.SKIN ? SKIN_NAMES[choice] : choice == 0 ?
                    (tab == Tab.CAPE ? "Без плаща" : "Без элитр") : FABRICS[choice];
            line(g, font.plainSubstrByWidth(label, RIGHT), SIDE, 32, TEXT);
            if (tab != Tab.SKIN) {
                line(g, tab == Tab.WINGS ? "Вид с надетыми элитрами" : "Плащ виден без элитр", SIDE, 94, TEXT);
            }
            String format = tab == Tab.SKIN ? "64×64" : "64×32";
            if (draft.files[i] == null || choice < 0 || !error.isEmpty()) {
                line(g, error.isEmpty() ? "PNG " + format + " до 1 МБ" : error, SIDE, 164, error.isEmpty() ? TEXT : 0x9c2020);
            }
        }
    }
}
