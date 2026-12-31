package dev.mediachat.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

record ChatNameColor(List<Stop> stops) {
    record Stop(int rgb, int position) {}

    static final ChatNameColor WHITE = solid(0xffffff);
    private static final Pattern HEX = Pattern.compile("#[0-9a-fA-F]{6}");

    static ChatNameColor solid(int rgb) { return new ChatNameColor(List.of(new Stop(rgb & 0xffffff, 0))); }

    static ChatNameColor read(JsonObject object, String key) {
        if (!(object.get(key) instanceof JsonArray values)) return null;
        if (values.isEmpty() || values.size() > 7) return WHITE;
        var parsed = new ArrayList<Stop>(values.size());
        int previous = -1;
        for (var item : values) {
            if (!(item instanceof JsonObject stop)
                    || !(stop.get("color") instanceof com.google.gson.JsonPrimitive color) || !color.isString()
                    || !(stop.get("position") instanceof com.google.gson.JsonPrimitive position) || !position.isNumber()
                    || !HEX.matcher(color.getAsString()).matches()) return WHITE;
            int percent = position.getAsInt();
            if (percent <= previous || percent > 100 || position.getAsDouble() != percent) return WHITE;
            parsed.add(new Stop(Integer.parseInt(color.getAsString().substring(1), 16), percent));
            previous = percent;
        }
        if (parsed.getFirst().position() != 0 || parsed.size() > 1 && previous != 100) return WHITE;
        return new ChatNameColor(List.copyOf(parsed));
    }

    MutableComponent label(String name, String handle, Style style) {
        var display = text(name, style, 100);
        if (!handle.isBlank()) {
            if (!name.isEmpty()) display.append(" ");
            display.append(text("@" + handle, style, 80));
        }
        return display;
    }

    private MutableComponent text(String text, Style style, int brightness) {
        if (stops.size() == 1) {
            int rgb = stops.getFirst().rgb();
            return Component.literal(text).setStyle(style.withColor(blend(rgb, rgb, 0, brightness)));
        }
        var result = Component.empty();
        int length = Math.max(1, text.codePointCount(0, text.length()) - 1);
        for (int offset = 0, index = 0; offset < text.length(); index++) {
            int cp = text.codePointAt(offset);
            int color = at(index * 100.0 / length, brightness);
            result.append(Component.literal(Character.toString(cp)).setStyle(style.withColor(color)));
            offset += Character.charCount(cp);
        }
        return result;
    }

    private int at(double position, int brightness) {
        int index = 1;
        while (index < stops.size() - 1 && position > stops.get(index).position()) index++;
        var first = stops.get(index - 1);
        var last = stops.get(index);
        double progress = (position - first.position()) / (last.position() - first.position());
        return blend(first.rgb(), last.rgb(), progress, brightness);
    }

    private static int blend(int first, int last, double progress, int brightness) {
        int rgb = 0;
        for (int shift = 0; shift <= 16; shift += 8) {
            int start = (first >>> shift) & 255;
            int end = (last >>> shift) & 255;
            int channel = (int) Math.round((start + (end - start) * progress) * brightness / 100);
            rgb |= channel << shift;
        }
        return rgb;
    }
}
