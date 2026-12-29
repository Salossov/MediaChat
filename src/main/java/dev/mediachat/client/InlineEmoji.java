package dev.mediachat.client;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

final class InlineEmoji<T> {
    static final int LIMIT = 24;
    private static final Pattern CODE = Pattern.compile(":[\\p{L}\\p{N}_-]{1,48}:");
    private final Map<String, T> codes = new HashMap<>();
    record Span<T>(int start, int end, T item) {}

    String bind(String name, T item, String draft) {
        String base = name.replaceAll("[^\\p{L}\\p{N}_-]+", "_");
        if (base.isBlank() || base.equals("_")) base = "emoji";
        base = base.substring(0, base.offsetByCodePoints(0, Math.min(32, base.codePointCount(0, base.length()))));
        for (int suffix = 1; ; suffix++) {
            String code = ":_" + base + (suffix == 1 ? "" : "_" + suffix) + ":";
            if (item.equals(codes.get(code))) return code;
            if (!codes.containsKey(code) && !draft.contains(code)) {
                codes.put(code, item);
                return code;
            }
        }
    }

    List<Span<T>> spans(String text) {
        if (codes.isEmpty()) return List.of();
        var matches = CODE.matcher(text);
        List<Span<T>> spans = new ArrayList<>();
        int cursor = 0;
        while (matches.find(cursor)) {
            T item = codes.get(matches.group());
            if (item != null) spans.add(new Span<>(matches.start(), matches.end(), item));
            cursor = item == null ? matches.end() - 1 : matches.end();
        }
        return List.copyOf(spans);
    }

    void clear() { codes.clear(); }
}
