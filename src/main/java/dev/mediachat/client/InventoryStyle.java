package dev.mediachat.client;

import com.mojang.blaze3d.systems.RenderSystem;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.resources.ResourceLocation;
import org.joml.Vector3f;

final class InventoryStyle {
    static final int PAPER = 0xffc6c6c6;
    static final int TEXT = 0xff404040;
    private static final ResourceLocation BUTTON = ResourceLocation.withDefaultNamespace("widget/button");
    private static final ResourceLocation HOVER = ResourceLocation.withDefaultNamespace("widget/button_highlighted");

    static void frame(GuiGraphics g, int x, int y, int w, int h) {
        g.fill(x + 2, y, x + w - 2, y + h, 0xff090909);
        g.fill(x, y + 2, x + w, y + h - 2, 0xff090909);
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, 0xff090909);
        g.fill(x + 2, y + 1, x + w - 2, y + h - 1, 0xff555555);
        g.fill(x + 1, y + 2, x + w - 1, y + h - 2, 0xff555555);
        g.fill(x + 2, y + 1, x + w - 3, y + h - 3, -1);
        g.fill(x + 1, y + 2, x + w - 3, y + h - 3, -1);
        g.fill(x + 3, y + 3, x + w - 3, y + h - 3, PAPER);
        g.fill(x + 3, y + h - 3, x + 4, y + h - 2, PAPER);
        g.fill(x + w - 3, y + 3, x + w - 2, y + 4, PAPER);
    }

    static void slot(GuiGraphics g, int x, int y, int w, int h, int color) {
        g.fill(x, y, x + w, y + h, -1);
        g.fill(x, y, x + w - 1, y + h - 1, 0xff373737);
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, color);
    }

    static void glassFrame(GuiGraphics g, int x, int y, int w, int h) {
        glassSlot(g, x, y, w, h, 0x681b222b);
        g.renderOutline(x, y, w, h, 0xe5131820);
    }

    static void glassSlot(GuiGraphics g, int x, int y, int w, int h, int color) {
        g.fill(x + 1, y + 1, x + w - 1, y + h - 1, color);
        g.renderOutline(x, y, w, h, 0x889da7b7);
    }

    static void closeButton(GuiGraphics g, int x, int y, int size, boolean hovered) {
        glassSlot(g, x, y, size, size, hovered ? 0xeb3d495b : 0xb0242c38);
        int center = size / 2;
        for (int i = -3; i <= 3; i++) {
            g.fill(x + center + i, y + center + i, x + center + i + 1, y + center + i + 1, 0xfff3f6fa);
            g.fill(x + center - i, y + center + i, x + center - i + 1, y + center + i + 1, 0xfff3f6fa);
        }
    }

    static void tabBackground(GuiGraphics g, int x, int y, int width, boolean active, boolean first, boolean hover) {
        if (!active) {
            button(g, x, y + 2, width - 1, 20, hover);
            return;
        }
        frame(g, x, y, width, 25);
        g.fill(x + 3, y + 20, x + width - 3, y + 25, PAPER);
        if (first) {
            g.fill(x, y + 20, x + 1, y + 26, 0xff090909);
            g.fill(x + 1, y + 20, x + 3, y + 26, -1);
        }
    }

    static void sprite(GuiGraphics g, String id, int x, int y, int w, int h) {
        var texture = ResourceLocation.fromNamespaceAndPath("mediachat", "textures/gui/" + id + ".png");
        RenderSystem.enableBlend();
        g.blit(texture, x, y, w, h, 0, 0, 1, 1, 1, 1);
    }

    static void button(GuiGraphics g, int x, int y, int w, int h, boolean hovered) {
        g.blitSprite(hovered ? HOVER : BUTTON, x, y, w, h);
    }

    static void scissor(GuiGraphics g, int left, int top, int right, int bottom) {
        var pose = g.pose().last().pose();
        var from = pose.transformPosition(new Vector3f(left, top, 0));
        var to = pose.transformPosition(new Vector3f(right, bottom, 0));
        g.enableScissor((int) Math.floor(from.x), (int) Math.floor(from.y),
                (int) Math.ceil(to.x), (int) Math.ceil(to.y));
    }
}
