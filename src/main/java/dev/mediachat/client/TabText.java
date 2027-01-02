package dev.mediachat.client;

import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

public final class TabText {
    private static final Pattern TAG = Pattern.compile("\\[(?:([bius])|color=#([a-f0-9]{6})|/(b|i|u|s|color))\\]", Pattern.CASE_INSENSITIVE);

    private TabText() {}

    public static Component parse(String text) {
        MutableComponent result = Component.empty();
        List<Layer> layers = new ArrayList<>();
        var matcher = TAG.matcher(text);
        int offset = 0;
        while (matcher.find()) {
            String closing = matcher.group(3);
            int index = closing == null ? -1 : lastLayer(layers, closing.toLowerCase(Locale.ROOT));
            if (closing != null && index < 0) continue;
            append(result, text.substring(offset, matcher.start()), layers);
            if (index >= 0) {
                layers.remove(index);
            } else if (matcher.group(2) != null) {
                layers.add(new Layer("color", Integer.parseInt(matcher.group(2), 16)));
            } else {
                layers.add(new Layer(matcher.group(1).toLowerCase(Locale.ROOT), 0));
            }
            offset = matcher.end();
        }
        append(result, text.substring(offset), layers);
        return result;
    }

    private static int lastLayer(List<Layer> layers, String tag) {
        for (int i = layers.size() - 1; i >= 0; i--) {
            if (layers.get(i).tag().equals(tag)) return i;
        }
        return -1;
    }

    private static void append(MutableComponent result, String text, List<Layer> layers) {
        if (text.isEmpty()) return;
        Style style = Style.EMPTY;
        for (Layer layer : layers) {
            style = switch (layer.tag()) {
                case "b" -> style.withBold(true);
                case "i" -> style.withItalic(true);
                case "u" -> style.withUnderlined(true);
                case "s" -> style.withStrikethrough(true);
                default -> style.withColor(layer.color());
            };
        }
        result.append(Component.literal(text).setStyle(style));
    }

    private record Layer(String tag, int color) {}
}
