package dev.mediachat.client;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;
import javax.imageio.ImageIO;

public final class ChatEmojiTest {
    private static void equal(Object expected, Object actual) {
        if (!Objects.equals(expected, actual)) throw new AssertionError(expected + " != " + actual);
    }

    public static void main(String[] args) throws Exception {
        InlineEmoji<String> emoji = new InlineEmoji<>();
        String a = emoji.bind("Лиса", "first", "");
        String b = emoji.bind("Лиса", "other", a);
        equal(false, a.equals(b));
        equal(a, emoji.bind("Лиса", "first", a + b));
        String prefix = "🌊 :улыбка: ";
        var spans = emoji.spans(prefix + a + b + a);
        equal(3, spans.size());
        equal(prefix.length(), spans.getFirst().start());
        equal(spans.get(0).end(), spans.get(1).start());
        equal("other", spans.get(1).item());
        equal("first", spans.getLast().item());
        equal(0, emoji.spans(a.substring(1)).size());
        equal(0, emoji.spans(":unknown:").size());
        emoji.clear();
        equal(0, emoji.spans(a).size());

        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        ByteBuffer header = ByteBuffer.allocate(16);
        header.putInt(0x4d43414e).putShort((short) 1).putShort((short) 1)
                .putShort((short) 2).putShort((short) 2).putShort((short) 60).putShort((short) 140);
        bytes.write(header.array());
        ImageIO.write(new BufferedImage(2, 1, BufferedImage.TYPE_INT_ARGB), "png", bytes);
        byte[] wire = args.length == 0 ? bytes.toByteArray() : Files.readAllBytes(Path.of(args[0]));
        var atlas = Objects.requireNonNull(AnimatedMedia.parse(wire));
        equal(0, AnimatedMedia.frameAt(atlas.durationsMs(), 59_999_999L));
        equal(1, AnimatedMedia.frameAt(atlas.durationsMs(), 60_000_000L));
        equal(1, AnimatedMedia.frameAt(atlas.durationsMs(), 199_999_999L));
        equal(0, AnimatedMedia.frameAt(atlas.durationsMs(), 200_000_000L));
        equal(null, AnimatedMedia.parse(atlas.png()));
        wire[13] = 0;
        equal(null, AnimatedMedia.parse(wire));
        equal(null, AnimatedMedia.parse(new byte[8]));
        System.out.println("Inline emoji, UTF-16 offsets, atlas bounds and playback timing passed");
    }
}
