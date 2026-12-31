package dev.mediachat.mixin;

import dev.mediachat.client.ChatNameStyle;
import dev.mediachat.client.ClientTabMetrics;
import dev.mediachat.client.ChatVanillaBridge;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.PlayerTabOverlay;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.numbers.NumberFormat;
import net.minecraft.network.chat.numbers.StyledFormat;
import net.minecraft.world.scores.Objective;
import net.minecraft.world.scores.ReadOnlyScoreInfo;
import net.minecraft.world.scores.ScoreHolder;
import net.minecraft.world.scores.Scoreboard;
import net.minecraft.world.scores.criteria.ObjectiveCriteria;
import net.minecraft.ChatFormatting;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Constant;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.ModifyConstant;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(PlayerTabOverlay.class)
public abstract class PlayerTabOverlayMixin {
    @Shadow private Component header;
    @Shadow private Component footer;
    @Shadow @Final private Minecraft minecraft;
    @Unique private Component mediachat$baseHeader;
    @Unique private Component mediachat$baseFooter;
    @Unique private boolean mediachat$footerDecorated;
    @Unique private boolean mediachat$numericPingFits;
    @Unique private int mediachat$pingSlotWidth = 13;

    @Inject(method = "getNameForDisplay", at = @At("RETURN"), cancellable = true)
    private void mediachat$applyTabName(PlayerInfo info, CallbackInfoReturnable<Component> cir) {
        Component base = cir.getReturnValue();
        Component updated = ChatNameStyle.applyToTabName(info, base);
        if (updated != base) {
            cir.setReturnValue(updated);
        }
    }

    @Inject(method = "render", at = @At("HEAD"))
    private void mediachat$prepareServerMetrics(GuiGraphics graphics, int width, Scoreboard scoreboard,
                                                 Objective objective, CallbackInfo ci) {
        mediachat$calculatePingColumn(width, scoreboard, objective);
        if (mediachat$footerDecorated) {
            header = mediachat$baseHeader;
            footer = mediachat$baseFooter;
            mediachat$footerDecorated = false;
        }
        ClientTabMetrics.Snapshot state = ClientTabMetrics.current();
        if (state == null) return;
        boolean hasHeader = !state.header().isEmpty();
        boolean hasFooter = !state.footer().isEmpty();
        boolean hasMetrics = state.metricsEnabled() && state.metricsPresent() && !state.metricsText().isEmpty();
        if (!hasHeader && !hasFooter && !hasMetrics) return;
        mediachat$baseHeader = header;
        mediachat$baseFooter = footer;
        if (hasHeader) header = Component.literal(state.header());
        if (hasFooter) footer = Component.literal(state.footer());
        if (hasMetrics) {
            Component status = Component.literal(state.metricsText());
            Component currentFooter = hasFooter ? footer : mediachat$baseFooter;
            footer = currentFooter == null ? status
                    : Component.empty().append(currentFooter).append(Component.literal("\n")).append(status);
        }
        mediachat$footerDecorated = true;
    }

    @Shadow public abstract Component getNameForDisplay(PlayerInfo info);

    @org.spongepowered.asm.mixin.injection.Redirect(
            method = "render",
            at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Minecraft;isLocalServer()Z"))
    private boolean mediachat$includeTrustedServerHeads(Minecraft client) {
        return client.isLocalServer() || ChatVanillaBridge.isCurrentServerTrusted();
    }

    private void mediachat$calculatePingColumn(int screenWidth, Scoreboard scoreboard, Objective objective) {
        mediachat$numericPingFits = false;
        mediachat$pingSlotWidth = 13;
        if (!ClientTabMetrics.showPingNumbers() || minecraft.player == null || minecraft.player.connection == null) return;

        var players = minecraft.player.connection.getListedOnlinePlayers().stream().limit(80L).toList();
        int rowsPerColumn = players.size();
        int columns = 1;
        while (rowsPerColumn > 20) {
            columns++;
            rowsPerColumn = (players.size() + columns - 1) / columns;
        }

        int nameWidth = 0;
        int scoreSpace = 0;
        int pingWidth = 0;
        int spaceWidth = minecraft.font.width(" ");
        for (PlayerInfo info : players) {
            nameWidth = Math.max(nameWidth, minecraft.font.width(getNameForDisplay(info)));
            String ping = info.getLatency() < 0 ? "?" : info.getLatency() + "ms";
            pingWidth = Math.max(pingWidth, minecraft.font.width(ping));
            if (objective == null) continue;
            if (objective.getRenderType() == ObjectiveCriteria.RenderType.HEARTS) {
                scoreSpace = 90;
                continue;
            }
            var score = scoreboard.getPlayerScoreInfo(ScoreHolder.fromGameProfile(info.getProfile()), objective);
            NumberFormat format = objective.numberFormatOrDefault(StyledFormat.PLAYER_LIST_DEFAULT);
            Component formatted = ReadOnlyScoreInfo.safeFormatValue(score, format);
            int formattedWidth = minecraft.font.width(formatted);
            if (formattedWidth > 0) scoreSpace = Math.max(scoreSpace, spaceWidth + formattedWidth);
        }

        int headWidth = minecraft.isLocalServer() || minecraft.getConnection().getConnection().isEncrypted() ? 9 : 0;
        mediachat$pingSlotWidth = pingWidth + 2;
        int requiredColumnWidth = headWidth + nameWidth + scoreSpace + mediachat$pingSlotWidth;
        int availableColumnWidth = Math.max(0, screenWidth - 50) / columns;
        mediachat$numericPingFits = availableColumnWidth >= requiredColumnWidth;
    }

    @ModifyConstant(method = "render", constant = @Constant(intValue = 13))
    private int mediachat$reserveNumericPingColumn(int vanillaWidth) {
        return mediachat$numericPingFits ? mediachat$pingSlotWidth : vanillaWidth;
    }

    @Inject(method = "render", at = @At("TAIL"))
    private void mediachat$restoreServerFooter(GuiGraphics graphics, int width, Scoreboard scoreboard,
                                                Objective objective, CallbackInfo ci) {
        if (!mediachat$footerDecorated) return;
        header = mediachat$baseHeader;
        footer = mediachat$baseFooter;
        mediachat$footerDecorated = false;
    }

    @Inject(method = "renderPingIcon", at = @At("HEAD"), cancellable = true)
    private void mediachat$renderNumericPing(GuiGraphics graphics, int columnWidth, int x, int y,
                                              PlayerInfo info, CallbackInfo ci) {
        if (!ClientTabMetrics.showPingNumbers() || !mediachat$numericPingFits) return;
        String label = info.getLatency() < 0 ? "?" : info.getLatency() + "ms";
        graphics.pose().pushPose();
        graphics.pose().translate(0.0F, 0.0F, 100.0F);
        int color = info.getLatency() < 0 ? ChatFormatting.GRAY.getColor()
                : info.getLatency() < 100 ? ChatFormatting.GREEN.getColor()
                : info.getLatency() < 200 ? ChatFormatting.YELLOW.getColor() : ChatFormatting.RED.getColor();
        graphics.drawString(this.minecraft.font, label, x + columnWidth - this.minecraft.font.width(label) - 1, y, color, true);
        graphics.pose().popPose();
        ci.cancel();
    }
}
