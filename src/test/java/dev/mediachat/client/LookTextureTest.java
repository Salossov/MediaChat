package dev.mediachat.client;

import dev.mediachat.game.WaypointText;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferByte;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Random;

public final class LookTextureTest {
    public static void main(String[] args) throws IOException {
        var image = new BufferedImage(1024, 512, BufferedImage.TYPE_BYTE_GRAY);
        new Random(23).nextBytes(((DataBufferByte) image.getRaster().getDataBuffer()).getData());
        var output = new ByteArrayOutputStream();
        ImageIO.write(image, "PNG", output);
        byte[] png = output.toByteArray();
        require(png.length > 64 * 1024 && png.length <= LookTexture.MAX_BYTES, "HD fixture exceeds the LWJGL stack");

        for (long size : new long[]{png.length, -1}) {
            try (var decoded = LookTexture.read(new ByteArrayInputStream(png), size, LookTexture.Part.CAPE)) {
                require(decoded.getWidth() == 1024 && decoded.getHeight() == 512, "HD cape dimensions");
            }
        }
        expectInvalid(png, LookTexture.MAX_BYTES + 1, LookTexture.Part.CAPE);
        expectInvalid(png, png.length - 1, LookTexture.Part.CAPE);
        expectInvalid(png, png.length, LookTexture.Part.WINGS);
        ByteBuffer.wrap(png).putInt(16, 4096).putInt(20, 2048);
        expectInvalid(png, png.length, LookTexture.Part.CAPE);

        require(WaypointText.isShare("xaero-waypoint:Home Base:H:30:64:-22:5:false:0:Internal-overworld-waypoints"),
                "Xaero waypoint");
        require(WaypointText.isShare("My base [name:\"Home Base\", z:-22, dim:minecraft:overworld, x:30, y:64]"),
                "JourneyMap waypoint");
        require(!WaypointText.isShare("[name:Home, x:30]"), "Incomplete coordinate pair");
        require(!WaypointText.isShare("xaero-waypoint:Home:H:30:64:-22"), "Incomplete Xaero payload");
        System.out.println("HD cape streaming, size and dimension guards, and waypoint formats passed");
    }

    private static void expectInvalid(byte[] bytes, long size, LookTexture.Part part) throws IOException {
        var input = new ByteArrayInputStream(bytes);
        try (var ignored = LookTexture.read(input, size, part)) {
            throw new AssertionError("Invalid texture accepted");
        } catch (IOException expected) {
            return;
        }
    }

    private static void require(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
    }
}
