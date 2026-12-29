package dev.mediachat.mixin;

import dev.mediachat.client.WaterMediaBridge;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

import java.net.HttpURLConnection;
import java.net.URL;

@Pseudo
@Mixin(targets = "org.watermedia.api.network.NetworkAPI", remap = false)
public abstract class WaterMediaNetworkMixin {
    @Redirect(
            method = "upload(Ljava/io/File;Lorg/watermedia/api/network/NetworkAPI$UploadStatus;)V",
            at = @At(
                    value = "INVOKE",
                    target = "Ljava/net/HttpURLConnection;setRequestProperty(Ljava/lang/String;Ljava/lang/String;)V",
                    ordinal = 1
            ),
            remap = false
    )
    private static void mediachat$accountScopedToken(
            HttpURLConnection connection, String header, String currentToken) {
        URL requestUrl = connection.getURL();
        if (WaterMediaBridge.targetsMediaChatUpload(requestUrl)) {
            connection.setInstanceFollowRedirects(false);
        }
        String token = WaterMediaBridge.uploadToken(requestUrl, header, currentToken);
        connection.setRequestProperty(header, token);
    }
}
