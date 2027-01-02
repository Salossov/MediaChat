package dev.mediachat.game;

import java.util.regex.Pattern;

public final class WaypointText {
    private static final String COORDINATE = "(?:-?\\d+|~-?\\d*)";
    private static final Pattern XAERO = Pattern.compile("^xaero-waypoint:([^:\\r\\n]+):[^:\\r\\n]*:"
            + COORDINATE + ":" + COORDINATE + ":" + COORDINATE + ":\\d{1,2}:"
            + "(?:true|false):-?\\d+(?:\\.\\d+)?:[\\w.%+:\\-]*$");
    private static final Pattern JOURNEY = Pattern.compile("\\[([^\\[\\]\\r\\n]{1,2048})]");
    private static final Pattern JOURNEY_X = Pattern.compile("(?:^|,)\\s*x\\s*:\\s*-?\\d+(?:\\.\\d+)?\\s*(?=,|$)");
    private static final Pattern JOURNEY_Z = Pattern.compile("(?:^|,)\\s*z\\s*:\\s*-?\\d+(?:\\.\\d+)?\\s*(?=,|$)");

    private WaypointText() {}

    public static String xaeroName(String text) {
        var match = XAERO.matcher(text);
        return match.matches() ? match.group(1) : null;
    }

    public static boolean isShare(String text) {
        if (xaeroName(text) != null) return true;
        var match = JOURNEY.matcher(text);
        while (match.find()) {
            String fields = match.group(1);
            if (JOURNEY_X.matcher(fields).find() && JOURNEY_Z.matcher(fields).find()) return true;
        }
        return false;
    }
}
