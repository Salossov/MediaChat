package dev.mediachat.mixin;

import dev.mediachat.client.ChatVanillaBridge;
import net.minecraft.client.gui.components.toasts.Toast;
import net.minecraft.client.gui.components.toasts.ToastComponent;
import net.minecraft.client.multiplayer.ClientPacketListener;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

@Mixin(ClientPacketListener.class)
public abstract class ClientChatWarningMixin {
    @Redirect(method = "handleLogin", at = @At(value = "INVOKE", target =
            "Lnet/minecraft/client/gui/components/toasts/ToastComponent;addToast(Lnet/minecraft/client/gui/components/toasts/Toast;)V"))
    private void mediachat$skipTrustedServerChatWarning(ToastComponent toasts, Toast toast) {
        var connection = ((ClientPacketListener) (Object) this).getConnection();
        if (!ChatVanillaBridge.hideServerChatWarning(connection)) toasts.addToast(toast);
    }
}
