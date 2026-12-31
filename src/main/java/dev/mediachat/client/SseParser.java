package dev.mediachat.client;

import java.util.function.Consumer;
import java.util.function.LongConsumer;

public final class SseParser {
    public static final int MAX_LINE_BYTES = 8 * 1024;
    public static final int MAX_EVENT_DATA_BYTES = 16 * 1024;
    public static final long MIN_RETRY_MS = 1_000L;
    public static final long MAX_RETRY_MS = 30_000L;

    private final Consumer<SseEvent> onEvent;
    private final Runnable onActivity;
    private final LongConsumer onRetry;

    private String eventType = "";
    private String eventId = null;
    private final StringBuilder data = new StringBuilder();
    private boolean dataOverflow;

    public SseParser(Consumer<SseEvent> onEvent, Runnable onActivity, LongConsumer onRetry) {
        this.onEvent = onEvent;
        this.onActivity = onActivity;
        this.onRetry = onRetry;
    }

    public void feedLine(String line) {
        onActivity.run();
        if (line.isEmpty()) {
            dispatch();
            return;
        }
        if (line.charAt(0) == ':') {
            return;
        }
        int colon = line.indexOf(':');
        String field = colon < 0 ? line : line.substring(0, colon);
        String value = colon < 0 ? "" : line.substring(colon + 1);
        if (value.startsWith(" ")) {
            value = value.substring(1);
        }
        switch (field) {
            case "event" -> eventType = value;
            case "id" -> {
                if (value.indexOf('\0') < 0 && value.length() <= 128) {
                    eventId = value;
                }
            }
            case "data" -> {
                if (dataOverflow) return;
                int extra = data.isEmpty() ? value.length() : value.length() + 1;
                if (data.length() + extra > MAX_EVENT_DATA_BYTES) {
                    dataOverflow = true;
                    data.setLength(0);
                    return;
                }
                if (!data.isEmpty()) data.append('\n');
                data.append(value);
            }
            case "retry" -> parseRetry(value);
            default -> {
            }
        }
    }

    private void parseRetry(String value) {
        if (value.isEmpty() || value.length() > 9) return;
        try {
            long ms = Long.parseLong(value);
            if (ms > 0) {
                long clamped = Math.max(MIN_RETRY_MS, Math.min(MAX_RETRY_MS, ms));
                onRetry.accept(clamped);
            }
        } catch (NumberFormatException ignored) {
        }
    }

    private void dispatch() {
        String type = eventType.isEmpty() ? "message" : eventType;
        String id = eventId;
        String payload = data.toString();
        boolean overflow = dataOverflow;
        eventType = "";
        data.setLength(0);
        dataOverflow = false;
        if (!overflow && !payload.isEmpty()) {
            onEvent.accept(new SseEvent(id, type, payload));
        }
    }

    public record SseEvent(String id, String event, String data) {
    }
}
