package dev.mediachat.client;

import com.mojang.blaze3d.platform.Lighting;
import com.mojang.math.Axis;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.model.ElytraModel;
import net.minecraft.client.model.PlayerModel;
import net.minecraft.client.model.geom.ModelLayers;
import net.minecraft.client.renderer.RenderType;
import net.minecraft.client.renderer.texture.OverlayTexture;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.entity.LivingEntity;

final class WardrobeModel {
    private final PlayerModel<?> wide, slim;
    private final ElytraModel<?> wings;

    WardrobeModel(Minecraft client) {
        var models = client.getEntityModels();
        wide = new PlayerModel<>(models.bakeLayer(ModelLayers.PLAYER), false);
        slim = new PlayerModel<>(models.bakeLayer(ModelLayers.PLAYER_SLIM), true);
        var layer = models.bakeLayer(ModelLayers.ELYTRA);
        layer.getChild("left_wing").zRot = -0.39f;
        layer.getChild("right_wing").zRot = 0.39f;
        wings = new ElytraModel<LivingEntity>(layer);
        wide.young = slim.young = wings.young = false;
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
        pose.translate(0, 0, 0.142);
        if (elytra != null) {
            wings.renderToBuffer(pose, g.bufferSource().getBuffer(RenderType.entityCutoutNoCull(elytra)),
                    0xf000f0, OverlayTexture.NO_OVERLAY);
        } else if (cape != null) {
            pose.mulPose(Axis.XP.rotationDegrees(10));
            pose.mulPose(Axis.YP.rotationDegrees(180));
            player.renderCloak(pose, g.bufferSource().getBuffer(RenderType.entityCutoutNoCull(cape)),
                    0xf000f0, OverlayTexture.NO_OVERLAY);
        }
        g.flush();
        Lighting.setupFor3DItems();
        pose.popPose();
    }
}
