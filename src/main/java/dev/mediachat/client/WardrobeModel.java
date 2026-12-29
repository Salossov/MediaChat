package dev.mediachat.client;

import com.mojang.blaze3d.platform.Lighting;
import com.mojang.blaze3d.platform.NativeImage;
import com.mojang.math.Axis;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.model.ElytraModel;
import net.minecraft.client.model.PlayerModel;
import net.minecraft.client.model.geom.ModelLayers;
import net.minecraft.client.renderer.RenderType;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.client.renderer.texture.OverlayTexture;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.entity.LivingEntity;

import java.util.ArrayList;
import java.util.List;

final class WardrobeModel {
    static final String[] SKINS = {"kai", "alex", "ari", "noor"};
    private static final int[][] PALETTES = {
            {0x112237, 0x185475, 0x2fbeb1, 0xb9ffee},
            {0x2d183f, 0x613486, 0xc387ff, 0xffedf9},
            {0x481d29, 0xad3827, 0xff912e, 0xffef99}
    };
    private static final String[] CLOAK = {
            "2222222222", "2111111112", "1100330011", "1003223001",
            "0032112300", "0321001230", "3210330123", "0321001230",
            "0032112300", "1003223001", "1100330011", "2110000112",
            "2211001122", "0322112230", "0033223300", "0000330000"
    };
    private final PlayerModel<?> wide, slim;
    private final ElytraModel<?> wings;
    private final List<ResourceLocation> samples = new ArrayList<>();
    private final Minecraft client;

    WardrobeModel(Minecraft client) {
        this.client = client;
        var models = client.getEntityModels();
        wide = new PlayerModel<>(models.bakeLayer(ModelLayers.PLAYER), false);
        slim = new PlayerModel<>(models.bakeLayer(ModelLayers.PLAYER_SLIM), true);
        var layer = models.bakeLayer(ModelLayers.ELYTRA);
        layer.getChild("left_wing").zRot = -0.39f;
        layer.getChild("right_wing").zRot = 0.39f;
        wings = new ElytraModel<LivingEntity>(layer);
        wide.young = slim.young = wings.young = false;
        for (var palette : PALETTES) {
            var image = new NativeImage(64, 32, true);
            for (int y = 0; y < 32; y++) {
                for (int x = 0; x < 64; x++) {
                    int color = 0;
                    if (x >= 1 && x <= 10 && y >= 1 && y <= 16) {
                        color = CLOAK[y - 1].charAt(x - 1) - '0';
                    } else if ((x >= 24 && x < 34 || x >= 36 && x < 46) && y >= 2 && y < 22) {
                        int row = y - 2, col = x >= 36 ? 45 - x : x - 24;
                        int band = Math.floorMod(row - col / 2, 6);
                        color = (col == 0 || col == 9 || row == 19) ? 2 :
                                (band == 0 ? 3 : band < 3 ? 2 : band == 3 ? 1 : 0);
                    }
                    int rgb = palette[color];
                    image.setPixelRGBA(x, y, 0xff000000 | (rgb & 255) << 16 | (rgb & 0xff00) | rgb >> 16);
                }
            }
            samples.add(client.getTextureManager().register("mediachat/cloth", new DynamicTexture(image)));
        }
    }

    void release() {
        samples.forEach(client.getTextureManager()::release);
    }

    ResourceLocation sample(int index) {
        return samples.get(index - 1);
    }

    static ResourceLocation skin(int index, boolean slim) {
        return ResourceLocation.withDefaultNamespace("textures/entity/player/" +
                (slim ? "slim/" : "wide/") + SKINS[index] + ".png");
    }

    void draw(GuiGraphics g, int cx, int floor, float angle, ResourceLocation skin,
              boolean thin, ResourceLocation cape, ResourceLocation elytra) {
        var pose = g.pose();
        pose.pushPose();
        pose.translate(cx, floor, 100);
        float scale = elytra == null ? 54 : 51;
        pose.scale(scale, scale, scale);
        var tilt = Axis.XP.rotationDegrees(-6);
        pose.rotateAround(tilt, 0, -1, 0);
        pose.mulPose(Axis.YP.rotationDegrees(angle));
        pose.scale(1, 1, -1);
        pose.translate(0, -1.5, 0);
        g.flush();
        Lighting.setupForEntityInInventory(tilt);
        var player = thin ? slim : wide;
        player.renderToBuffer(pose, g.bufferSource().getBuffer(player.renderType(skin)),
                0xf000f0, OverlayTexture.NO_OVERLAY);
        pose.translate(0, 0, 0.125);
        if (elytra != null) {
            wings.renderToBuffer(pose, g.bufferSource().getBuffer(RenderType.entityCutoutNoCull(elytra)),
                    0xf000f0, OverlayTexture.NO_OVERLAY);
        } else if (cape != null) {
            pose.mulPose(Axis.XP.rotationDegrees(10));
            pose.mulPose(Axis.YP.rotationDegrees(180));
            player.renderCloak(pose, g.bufferSource().getBuffer(RenderType.entitySolid(cape)),
                    0xf000f0, OverlayTexture.NO_OVERLAY);
        }
        g.flush();
        Lighting.setupFor3DItems();
        pose.popPose();
    }
}
