package dev.mediachat;

import net.neoforged.fml.common.Mod;
import net.neoforged.fml.loading.FMLEnvironment;
import net.neoforged.fml.loading.FMLPaths;
import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.file.LinkOption;
import java.nio.file.StandardOpenOption;

@Mod("mediachat")
public final class MediaChat {
    private static FileChannel running;

    public MediaChat() {
        if (!FMLEnvironment.dist.isClient()) return;
        try {
            running = FileChannel.open(FMLPaths.GAMEDIR.get().resolve(".mediachat-running"),
                    StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS);
        } catch (IOException error) {
            System.getLogger("MediaChat").log(System.Logger.Level.WARNING,
                    "Could not mark the game instance as active", error);
        }
    }
}
