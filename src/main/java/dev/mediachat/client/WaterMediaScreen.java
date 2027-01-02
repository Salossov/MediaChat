package dev.mediachat.client;

import com.mojang.blaze3d.systems.RenderSystem;
import com.mojang.blaze3d.vertex.BufferBuilder;
import com.mojang.blaze3d.vertex.BufferUploader;
import com.mojang.blaze3d.vertex.DefaultVertexFormat;
import com.mojang.blaze3d.vertex.Tesselator;
import com.mojang.blaze3d.vertex.VertexFormat;
import dev.mediachat.client.WaterMediaBridge.Playback;
import dev.mediachat.client.WaterMediaBridge.PlaybackState;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.renderer.GameRenderer;
import net.minecraft.network.chat.Component;
import org.joml.Matrix4f;
import org.lwjgl.glfw.GLFW;

import static dev.mediachat.client.InventoryStyle.*;

final class WaterMediaScreen extends Screen {
    private static final int PAD = 8;
    private static final int MAX_PANEL_W = 460;
    private static final int MAX_PANEL_H = 300;
    private final Screen parent;
    private final String initialUri;
    private EditBox urlBox;
    private Button toggleButton;
    private Button muteButton;
    private Button stopButton;
    private Playback playback;
    private boolean autoOpened;
    private int panelX, panelY, panelW, panelH;
    private int viewX, viewY, viewW, viewH;

    WaterMediaScreen(Screen parent, String initialUri) {
        super(Component.literal("Медиа"));
        this.parent = parent;
        this.initialUri = initialUri == null ? "" : initialUri;
    }

    @Override
    protected void init() {
        panelW = Math.min(width - 20, MAX_PANEL_W);
        panelH = Math.min(height - 20, MAX_PANEL_H);
        panelX = (width - panelW) / 2;
        panelY = (height - panelH) / 2;

        String previousText = urlBox != null ? urlBox.getValue() : initialUri;
        int openW = 68;
        urlBox = addRenderableWidget(new EditBox(
                font, panelX + PAD, panelY + 22, panelW - PAD * 2 - openW - 4, 20,
                Component.literal("Ссылка WaterMedia или плейлист MediaChat")));
        urlBox.setMaxLength(512);
        urlBox.setValue(previousText);
        urlBox.setHint(Component.literal("Ссылка WaterMedia или плейлист"));
        setInitialFocus(urlBox);

        addRenderableWidget(Button.builder(Component.literal("Открыть"), b -> openCurrent())
                .bounds(panelX + panelW - PAD - openW, panelY + 22, openW, 20)
                .build());

        viewX = panelX + PAD;
        viewY = panelY + 48;
        viewW = panelW - PAD * 2;
        viewH = Math.max(60, panelH - 96);

        int barY = panelY + panelH - 28;
        int gap = 4;
        int btnW = (panelW - PAD * 2 - gap * 3) / 4;
        toggleButton = addRenderableWidget(Button.builder(Component.literal("Пауза"), b -> {
            if (playback != null) playback.togglePlay();
            syncButtons();
        }).bounds(panelX + PAD, barY, btnW, 20).build());

        muteButton = addRenderableWidget(Button.builder(Component.literal("Звук: вкл"), b -> {
            if (playback != null) playback.toggleMute();
            syncButtons();
        }).bounds(panelX + PAD + (btnW + gap), barY, btnW, 20).build());

        stopButton = addRenderableWidget(Button.builder(Component.literal("Стоп"), b -> {
            if (playback != null) playback.stop();
            syncButtons();
        }).bounds(panelX + PAD + (btnW + gap) * 2, barY, btnW, 20).build());

        addRenderableWidget(Button.builder(Component.literal("Закрыть"), b -> onClose())
                .bounds(panelX + PAD + (btnW + gap) * 3, barY, panelW - PAD * 2 - (btnW + gap) * 3, 20)
                .build());

        if (!autoOpened && !initialUri.isBlank()) {
            autoOpened = true;
            openUri(initialUri);
        } else {
            syncButtons();
        }
    }

    private void openCurrent() {
        openUri(urlBox.getValue());
    }

    private void openUri(String rawUri) {
        closePlayback();
        String normalized = WaterMediaBridge.normalizePlaybackUri(rawUri);
        if (normalized != null && urlBox != null) {
            urlBox.setValue(normalized);
        }
        playback = WaterMediaBridge.openPlayback(rawUri);
        syncButtons();
    }

    private void closePlayback() {
        Playback active = playback;
        playback = null;
        if (active != null) {
            active.close();
        }
    }

    private void syncButtons() {
        if (toggleButton == null || muteButton == null || stopButton == null) return;
        PlaybackState state = playback != null ? playback.state() : null;
        boolean hasPlayer = state != null && state.hasPlayer();
        toggleButton.active = hasPlayer;
        toggleButton.setMessage(Component.literal(state != null && state.paused() ? "Играть" : "Пауза"));
        muteButton.active = hasPlayer && !state.isImage();
        muteButton.setMessage(Component.literal(state != null && state.muted() ? "Звук: выкл" : "Звук: вкл"));
        stopButton.active = playback != null;
    }

    @Override
    public void tick() {
        if (playback != null) {
            playback.tick();
        }
        syncButtons();
    }

    @Override
    public void renderBackground(GuiGraphics g, int mx, int my, float partialTick) {
        if (minecraft.level == null) renderPanorama(g, partialTick);
        g.fill(0, 0, width, height, 0x99000000);
        frame(g, panelX, panelY, panelW, panelH);
        slot(g, viewX, viewY, viewW, viewH, 0xff000000);
    }

    @Override
    public void render(GuiGraphics g, int mx, int my, float partialTick) {
        super.render(g, mx, my, partialTick);
        g.drawString(font, "Медиа WaterMedia", panelX + PAD, panelY + 8, TEXT, false);

        PlaybackState state = playback != null ? playback.state() : null;
        String meta = formatMeta(state);
        if (!meta.isEmpty()) {
            g.drawString(font, meta, panelX + panelW - PAD - font.width(meta), panelY + 8, TEXT, false);
        }

        if (state != null && state.textureId() > 0L) {
            drawMediaTexture(g, state.textureId(), state.width(), state.height());
        } else {
            String message = state != null ? state.statusText()
                    : WaterMediaBridge.isAvailable() ? "Введите ссылку water://remote/<id>"
                    : "WaterMedia 3.0.3 не установлен";
            int color = state != null && state.failed() ? 0xffff8888 : 0xffe0e0e0;
            String trimmed = font.plainSubstrByWidth(message, viewW - 16);
            g.drawCenteredString(font, trimmed, viewX + viewW / 2, viewY + (viewH - 8) / 2, color);
        }

        String status = state != null ? state.statusText() : "";
        if (!status.isEmpty()) {
            int color = state.failed() ? 0x9c2020 : TEXT;
            g.drawString(font, font.plainSubstrByWidth(status, viewW), viewX, viewY + viewH + 5, color, false);
        }
    }

    private void drawMediaTexture(GuiGraphics g, long textureId, int mediaW, int mediaH) {
        int innerX = viewX + 1;
        int innerY = viewY + 1;
        int innerW = Math.max(1, viewW - 2);
        int innerH = Math.max(1, viewH - 2);
        float drawW = innerW;
        float drawH = innerH;
        float offsetX = 0f;
        float offsetY = 0f;
        if (mediaW > 0 && mediaH > 0) {
            float srcAspect = (float) mediaW / mediaH;
            float boxAspect = (float) innerW / innerH;
            if (srcAspect > boxAspect) {
                drawH = innerW / srcAspect;
                offsetY = (innerH - drawH) / 2f;
            } else {
                drawW = innerH * srcAspect;
                offsetX = (innerW - drawW) / 2f;
            }
        }
        float x0 = innerX + offsetX;
        float y0 = innerY + offsetY;
        float x1 = x0 + drawW;
        float y1 = y0 + drawH;

        g.flush();
        RenderSystem.setShader(GameRenderer::getPositionTexShader);
        RenderSystem.setShaderTexture(0, (int) textureId);
        RenderSystem.setShaderColor(1.0F, 1.0F, 1.0F, 1.0F);
        RenderSystem.enableBlend();
        RenderSystem.defaultBlendFunc();
        Matrix4f matrix = g.pose().last().pose();
        BufferBuilder buffer = Tesselator.getInstance()
                .begin(VertexFormat.Mode.QUADS, DefaultVertexFormat.POSITION_TEX);
        buffer.addVertex(matrix, x0, y0, 0f).setUv(0f, 0f);
        buffer.addVertex(matrix, x0, y1, 0f).setUv(0f, 1f);
        buffer.addVertex(matrix, x1, y1, 0f).setUv(1f, 1f);
        buffer.addVertex(matrix, x1, y0, 0f).setUv(1f, 0f);
        BufferUploader.drawWithShader(buffer.buildOrThrow());
    }

    private static String formatMeta(PlaybackState state) {
        if (state == null || !state.hasPlayer()) return "";
        String size = state.width() > 0 && state.height() > 0
                ? state.width() + "×" + state.height() : "";
        if (state.isImage()) return size;
        String time = formatDuration(state.timeMs());
        String total = state.durationMs() > 0 ? " / " + formatDuration(state.durationMs()) : "";
        return size.isEmpty() ? time + total : time + total + " · " + size;
    }

    private static String formatDuration(long ms) {
        long seconds = Math.max(0L, ms / 1000L);
        long minutes = seconds / 60L;
        long hours = minutes / 60L;
        if (hours > 0) return String.format("%d:%02d:%02d", hours, minutes % 60L, seconds % 60L);
        return String.format("%02d:%02d", minutes, seconds % 60L);
    }

    @Override
    public boolean keyPressed(int key, int scan, int mods) {
        if (key == GLFW.GLFW_KEY_ESCAPE) {
            onClose();
            return true;
        }
        if ((key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) && urlBox != null && urlBox.isFocused()) {
            openCurrent();
            return true;
        }
        return super.keyPressed(key, scan, mods);
    }

    @Override
    public void removed() {
        closePlayback();
        super.removed();
    }

    @Override
    public void onClose() {
        closePlayback();
        minecraft.setScreen(parent);
    }
}
