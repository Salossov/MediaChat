package dev.mediachat.mixin;

import com.mojang.authlib.GameProfile;
import dev.mediachat.client.LooksSync;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.client.resources.PlayerSkin;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(PlayerInfo.class)
public abstract class PlayerInfoMixin {
    @Shadow
    @Final
    private GameProfile profile;

    @Inject(method = "getSkin", at = @At("RETURN"), cancellable = true)
    private void mediachat$applyLook(CallbackInfoReturnable<PlayerSkin> cir) {
        PlayerSkin base = cir.getReturnValue();
        PlayerSkin updated = LooksSync.applyLook(this.profile.getId(), base);
        if (updated != base) {
            cir.setReturnValue(updated);
        }
    }
}
