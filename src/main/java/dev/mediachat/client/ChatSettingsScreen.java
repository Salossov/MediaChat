package dev.mediachat.client;

import dev.mediachat.client.ChatMenus.Setting;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.AbstractSliderButton;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.ContainerObjectSelectionList;
import net.minecraft.client.gui.components.CycleButton;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.layouts.HeaderAndFooterLayout;
import net.minecraft.client.gui.layouts.LinearLayout;
import net.minecraft.client.gui.narration.NarratableEntry;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import net.minecraft.util.Mth;
import org.lwjgl.glfw.GLFW;

import java.util.EnumSet;
import java.util.List;
import java.util.function.IntConsumer;

final class ChatSettingsScreen extends Screen {
    private static final int ROW_HEIGHT = 25;
    private static final int MAX_ROW_WIDTH = 310;
    private static final int MIN_ROW_WIDTH = 120;

    private final Screen parent;
    private final ChatMenus menus;
    private final EnumSet<Setting> draftSettings;
    private int draftChatScale;
    private int draftStickerScale;

    private HeaderAndFooterLayout layout;
    private SettingsList list;

    ChatSettingsScreen(Screen parent, ChatMenus menus) {
        super(Component.literal("Настройки чата"));
        this.parent = parent;
        this.menus = menus;
        this.draftSettings = menus.copySettings();
        this.draftChatScale = menus.chatScalePercent();
        this.draftStickerScale = menus.stickerScalePercent();
    }

    @Override
    protected void init() {
        double previousScroll = list != null ? list.getScrollAmount() : 0.0;

        layout = new HeaderAndFooterLayout(this);
        layout.addTitleHeader(title, font);

        list = layout.addToContents(new SettingsList(minecraft, width, layout.getContentHeight(), layout.getHeaderHeight()));
        int initialRowWidth = list.getRowWidth();

        list.addSection("Оформление");
        for (Setting setting : ChatMenus.STYLE_OPTIONS) {
            list.addOption(createToggle(setting, initialRowWidth));
        }
        list.addOption(new ScaleSlider(
                initialRowWidth,
                "Масштаб чата",
                draftChatScale,
                ChatMenus.CHAT_SCALE_MIN,
                ChatMenus.CHAT_SCALE_MAX,
                ChatMenus.SCALE_STEP,
                value -> draftChatScale = value
        ));
        list.addOption(new ScaleSlider(
                initialRowWidth,
                "Размер стикеров",
                draftStickerScale,
                ChatMenus.STICKER_SCALE_MIN,
                ChatMenus.STICKER_SCALE_MAX,
                ChatMenus.SCALE_STEP,
                value -> draftStickerScale = value
        ));

        list.addSection("Медиа");
        for (Setting setting : ChatMenus.MEDIA_OPTIONS) {
            list.addOption(createToggle(setting, initialRowWidth));
        }

        int buttonWidth = Math.min(150, Math.max(70, (width - 28) / 2));
        LinearLayout footer = layout.addToFooter(LinearLayout.horizontal().spacing(8));
        footer.addChild(Button.builder(Component.literal("Отмена"), button -> onClose())
                .width(buttonWidth)
                .build());
        footer.addChild(Button.builder(Component.literal("Сохранить"), button -> saveAndClose())
                .width(buttonWidth)
                .build());

        layout.visitWidgets(this::addRenderableWidget);
        repositionElements();
        list.setScrollAmount(previousScroll);
    }

    @Override
    protected void repositionElements() {
        if (layout != null) {
            layout.arrangeElements();
        }
        if (list != null && layout != null) {
            list.updateSize(width, layout);
        }
    }

    private CycleButton<Boolean> createToggle(Setting setting, int rowWidth) {
        return CycleButton.booleanBuilder(Component.literal("Вкл"), Component.literal("Выкл"))
                .withInitialValue(draftSettings.contains(setting))
                .create(0, 0, rowWidth, 20, Component.literal(setting.label), (button, enabled) -> {
                    if (enabled) draftSettings.add(setting);
                    else draftSettings.remove(setting);
                });
    }

    private void saveAndClose() {
        menus.saveSettings(draftSettings, draftChatScale, draftStickerScale);
        onClose();
    }

    @Override
    public void onClose() {
        if (minecraft != null) {
            minecraft.setScreen(parent);
        }
    }

    private static final class ScaleSlider extends AbstractSliderButton {
        private final String label;
        private final int min;
        private final int max;
        private final int step;
        private final IntConsumer onChange;
        private int current;

        ScaleSlider(int width, String label, int initial, int min, int max, int step, IntConsumer onChange) {
            super(0, 0, width, 20, Component.empty(),
                    (Mth.clamp(initial, min, max) - min) / (double) (max - min));
            this.label = label;
            this.min = min;
            this.max = max;
            this.step = step;
            this.onChange = onChange;
            this.current = Mth.clamp(initial, min, max);
            updateMessage();
        }

        @Override
        protected void updateMessage() {
            setMessage(Component.literal(label + ": " + current + "%"));
        }

        @Override
        protected void applyValue() {
            int raw = min + (int) Math.round(value * (max - min));
            int snapped = Mth.clamp(min + Math.round((raw - min) / (float) step) * step, min, max);
            if (snapped != current) {
                current = snapped;
                onChange.accept(current);
            }
            value = (current - min) / (double) (max - min);
            updateMessage();
        }

        @Override
        public boolean keyPressed(int keyCode, int scanCode, int modifiers) {
            if (keyCode == GLFW.GLFW_KEY_LEFT || keyCode == GLFW.GLFW_KEY_RIGHT) {
                int delta = keyCode == GLFW.GLFW_KEY_LEFT ? -step : step;
                int next = Mth.clamp(current + delta, min, max);
                if (next != current) {
                    current = next;
                    value = (current - min) / (double) (max - min);
                    onChange.accept(current);
                    updateMessage();
                }
                return true;
            }
            return super.keyPressed(keyCode, scanCode, modifiers);
        }
    }

    private final class SettingsList extends ContainerObjectSelectionList<SettingsList.Entry> {
        SettingsList(Minecraft minecraft, int width, int height, int y) {
            super(minecraft, width, height, y, ROW_HEIGHT);
        }

        void addSection(String title) {
            addEntry(new HeaderEntry(Component.literal(title)));
        }

        void addOption(AbstractWidget widget) {
            addEntry(new OptionEntry(widget));
        }

        @Override
        public int getRowWidth() {
            return Math.min(MAX_ROW_WIDTH, Math.max(MIN_ROW_WIDTH, width - 28));
        }

        @Override
        protected int getScrollbarPosition() {
            return Math.min(width - 6, getRowRight() + 6);
        }

        abstract static class Entry extends ContainerObjectSelectionList.Entry<Entry> {}

        private final class HeaderEntry extends Entry {
            private final Component title;

            HeaderEntry(Component title) {
                this.title = title;
            }

            @Override
            public void render(GuiGraphics graphics, int index, int top, int left, int width, int height,
                               int mouseX, int mouseY, boolean hovered, float partialTick) {
                graphics.drawCenteredString(font, title, left + width / 2, top + height - 9 - 2, 0xFFFFFF);
            }

            @Override
            public List<? extends GuiEventListener> children() {
                return List.of();
            }

            @Override
            public List<? extends NarratableEntry> narratables() {
                return List.of();
            }
        }

        private static final class OptionEntry extends Entry {
            private final AbstractWidget widget;
            private final List<AbstractWidget> children;

            OptionEntry(AbstractWidget widget) {
                this.widget = widget;
                this.children = List.of(widget);
            }

            @Override
            public void render(GuiGraphics graphics, int index, int top, int left, int width, int height,
                               int mouseX, int mouseY, boolean hovered, float partialTick) {
                int widgetWidth = Math.max(MIN_ROW_WIDTH, Math.min(MAX_ROW_WIDTH, width));
                widget.setX(left + (width - widgetWidth) / 2);
                widget.setY(top);
                widget.setWidth(widgetWidth);
                widget.render(graphics, mouseX, mouseY, partialTick);
            }

            @Override
            public List<? extends GuiEventListener> children() {
                return children;
            }

            @Override
            public List<? extends NarratableEntry> narratables() {
                return children;
            }
        }
    }
}
