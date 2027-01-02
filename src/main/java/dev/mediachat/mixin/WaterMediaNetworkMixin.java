package dev.mediachat.mixin;

import dev.mediachat.client.WaterMediaBridge;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

import java.net.HttpURLConnection;
import java.net.URL;

@Pseudo
@Mixin(targets = "org.watermedia.api.network.NetworkAPI", remap = false)
public abstract class WaterMediaNetworkMixin {
    @Inject(method = "remoteUrl()Ljava/lang/String;", at = @At("RETURN"), cancellable = true, remap = false, require = 0)
    private static void mediachat$defaultToMediaChatStorage(CallbackInfoReturnable<String> result) {
        String configured = result.getReturnValue();
        String effective = WaterMediaBridge.effectiveRemoteStorage(configured);
        if (!effective.equals(configured)) result.setReturnValue(effective);
    }

    @Redirect(
            method = "upload(Ljava/io/File;Lorg/watermedia/api/network/NetworkAPI$UploadStatus;)V",
            at = @At(
                    value = "INVOKE",
                    target = "Ljava/net/HttpURLConnection;setRequestProperty(Ljava/lang/String;Ljava/lang/String;)V"
            ),
            remap = false,
            require = 0
    )
    private static void mediachat$accountScopedToken(
            HttpURLConnection connection, String header, String currentToken) {
        if (!"X-WaterMedia-Token".equalsIgnoreCase(header)) {
            connection.setRequestProperty(header, currentToken);
            return;
        }
        URL requestUrl = connection.getURL();
        if (WaterMediaBridge.targetsMediaChatUpload(requestUrl)) {
            connection.setInstanceFollowRedirects(false);
        }
        String token = WaterMediaBridge.uploadToken(requestUrl, header, currentToken);
        connection.setRequestProperty(header, token);
    }
}
