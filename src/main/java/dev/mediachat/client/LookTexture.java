package dev.mediachat.client;

import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.resources.ResourceLocation;
import org.lwjgl.system.MemoryUtil;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;

final class LookTexture {
    enum Part {
        SKIN, CAPE, WINGS
    }

    static final int MAX_BYTES = 1024 * 1024;
    static final ResourceLocation DEFAULT_WINGS = ResourceLocation.withDefaultNamespace("textures/entity/elytra.png");
    private static final int HEADER_BYTES = 24;
    private static final long PNG_SIGNATURE = 0x89504e470d0a1a0aL;
    private static final int IHDR_TYPE = 0x49484452;

    private LookTexture() {}

    static NativeImage readResponse(HttpResponse<InputStream> response, Part part) {
        try (InputStream input = response.body()) {
            if (response.statusCode() != 200) {
                throw new IOException("MediaChat HTTP " + response.statusCode());
            }
            return read(input, response.headers().firstValueAsLong("Content-Length").orElse(-1), part);
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    static NativeImage read(InputStream input, long size, Part part) throws IOException {
        if (size > MAX_BYTES || size >= 0 && size < HEADER_BYTES) {
            throw new IOException("Invalid texture size");
        }
        byte[] header = input.readNBytes(HEADER_BYTES);
        if (header.length != HEADER_BYTES || !validHeader(ByteBuffer.wrap(header), part)) {
            throw new IOException("Invalid PNG dimensions");
        }

        ByteBuffer data = MemoryUtil.memAlloc(size >= 0 ? (int) size : MAX_BYTES);
        try {
            data.put(header);
            byte[] chunk = new byte[8192];
            while (data.hasRemaining()) {
                int count = input.read(chunk, 0, Math.min(chunk.length, data.remaining()));
                if (count < 0) break;
                data.put(chunk, 0, count);
            }
            if (size >= 0 && data.position() != size || input.read() != -1) {
                throw new IOException("Invalid texture size");
            }
            data.flip();
            return NativeImage.read(data);
        } finally {
            MemoryUtil.memFree(data);
        }
    }

    private static boolean validHeader(ByteBuffer header, Part part) {
        if (header.getLong() != PNG_SIGNATURE || header.getInt() != 13 || header.getInt() != IHDR_TYPE) {
            return false;
        }
        int width = header.getInt();
        int height = header.getInt();
        if (part == Part.CAPE) {
            return width >= 64 && width <= 1024 && height >= 32 && height <= 512 && width == height * 2;
        }
        return width == 64 && height == (part == Part.SKIN ? 64 : 32);
    }
}
