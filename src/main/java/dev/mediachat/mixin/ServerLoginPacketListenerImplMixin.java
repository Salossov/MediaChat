package dev.mediachat.mixin;

import com.mojang.authlib.GameProfile;
import dev.mediachat.game.GameMixedLogin;
import javax.annotation.Nullable;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.login.ServerboundCustomQueryAnswerPacket;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.network.ServerLoginPacketListenerImpl;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ServerLoginPacketListenerImpl.class)
public abstract class ServerLoginPacketListenerImplMixin {
    @Shadow
    @Final
    MinecraftServer server;

    @Shadow
    @Final
    Connection connection;

    @Shadow
    @Nullable
    private GameProfile authenticatedProfile;

    @Shadow
    public abstract void disconnect(Component message);

    @Unique
    @Nullable
    private volatile GameMixedLogin.State mediachat$loginState;

    @Inject(method = "verifyLoginAndFinishConnectionSetup", at = @At("HEAD"), cancellable = true)
    private void mediachat$verifyLogin(GameProfile profile, CallbackInfo ci) {
        if (!GameMixedLogin.shouldIntercept(this.server, this.connection)) {
            return;
        }
        if (!GameMixedLogin.hasServerKey()) {
            this.disconnect(GameMixedLogin.KEY_MISSING);
            ci.cancel();
            return;
        }
        GameMixedLogin.State state = this.mediachat$loginState;
        if (state != null && state.isVerified()) {
            if (state.matchesProfile(profile)) {
                return;
            }
            state.failIfPending();
            this.disconnect(Component.literal("MediaChat: профиль входа не совпал."));
            ci.cancel();
            return;
        }
        if (state == null) {
            GameMixedLogin.State created = GameMixedLogin.createState();
            this.mediachat$loginState = created;
            GameMixedLogin.begin(
                    this.server,
                    this.connection,
                    (ServerLoginPacketListenerImpl) (Object) this,
                    created,
                    this::disconnect);
            ci.cancel();
            return;
        }
        if (state.isExpired() && state.failIfPending()) {
            this.disconnect(GameMixedLogin.timedOutMessage());
        }
        ci.cancel();
    }

    @Inject(method = "handleCustomQueryPacket", at = @At("HEAD"), cancellable = true)
    private void mediachat$handleCustomQueryAnswer(ServerboundCustomQueryAnswerPacket packet, CallbackInfo ci) {
        GameMixedLogin.State state = this.mediachat$loginState;
        if (state == null || packet.transactionId() != state.transactionId()) {
            return;
        }
        ci.cancel();
        GameMixedLogin.handleAnswer(
                this.server,
                this.connection,
                (ServerLoginPacketListenerImpl) (Object) this,
                state,
                profile -> this.authenticatedProfile = profile,
                this::disconnect);
    }
}
