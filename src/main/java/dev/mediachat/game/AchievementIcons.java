package dev.mediachat.game;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.util.Base64;
import java.util.Collection;
import java.util.concurrent.CompletableFuture;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.fml.ModList;

final class AchievementIcons {
    private static final int MAX_BYTES = 64 * 1024;
    private static final int MAX_BATCH = 5;

    private AchievementIcons() { }

    static void publish(Collection<ResourceLocation> items, String serverKey) {
        CompletableFuture.runAsync(() -> {
            JsonArray batch = new JsonArray();
            for (var item : items) {
                byte[] png = findSprite(item);
                if (png == null) continue;
                var row = new JsonObject();
                row.addProperty("itemId", item.toString());
                row.addProperty("data", Base64.getEncoder().encodeToString(png));
                batch.add(row);
                if (batch.size() == MAX_BATCH) {
                    if (!send(batch, serverKey)) return;
                    batch = new JsonArray();
                }
            }
            if (!batch.isEmpty()) send(batch, serverKey);
        });
    }

    private static boolean send(JsonArray batch, String serverKey) {
        var body = new JsonObject();
        body.add("icons", batch);
        return GameApi.post("/api/game/servers/achievement-icons", body, serverKey)
                .handle((reply, failure) -> failure == null).join();
    }

    private static byte[] findSprite(ResourceLocation item) {
        var mod = ModList.get().getModFileById(item.getNamespace());
        if (mod == null) return null;
        for (String type : new String[] {"item", "block"}) {
            try {
                var path = mod.getFile().findResource("assets", item.getNamespace(), "textures", type, item.getPath() + ".png");
                if (!Files.isRegularFile(path) || Files.size(path) > MAX_BYTES) continue;
                try (var stream = Files.newInputStream(path)) {
                    byte[] data = stream.readNBytes(MAX_BYTES + 1);
                    if (isSmallPng(data)) return data;
                }
            } catch (IOException | RuntimeException ignored) { }
        }
        return null;
    }

    private static boolean isSmallPng(byte[] data) {
        if (data.length < 33 || data.length > MAX_BYTES) return false;
        var header = ByteBuffer.wrap(data);
        if (header.getLong() != 0x89504e470d0a1a0aL || header.getInt(12) != 0x49484452) return false;
        int width = header.getInt(16);
        int height = header.getInt(20);
        return width > 0 && width <= 128 && height > 0 && height <= 128;
    }
}
