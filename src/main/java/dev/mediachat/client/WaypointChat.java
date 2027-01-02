package dev.mediachat.client;

import dev.mediachat.game.WaypointText;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.neoforged.fml.ModList;
import net.neoforged.neoforge.client.ClientHooks;

import java.util.LinkedHashMap;

final class WaypointChat {
    private static final LinkedHashMap<String, Component> formatted = new LinkedHashMap<>(16, 0.75f, true);

    private WaypointChat() {}

    static void clear() {
        formatted.clear();
    }

    static Component format(String id, String text) {
        if (id.isEmpty()) return null;
        Component cached = formatted.get(id);
        if (cached != null) return cached;
        if (!WaypointText.isShare(text)) return null;

        Component original = Component.literal(text);
        Component result = ClientHooks.onClientSystemChat(original, false);
        if (result == null || result.equals(original)) {
            String name = WaypointText.xaeroName(text);
            if (name != null && ModList.get().isLoaded("xaerominimap")) {
                String payload = text.substring("xaero-waypoint:".length());
                result = Component.literal(name + " [+]").withStyle(style -> style.withColor(0x55ffff)
                        .withUnderlined(true)
                        .withHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT, original))
                        .withClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND, "/xaero_waypoint_add:" + payload)));
            } else {
                result = original;
            }
        }
        formatted.put(id, result);
        if (formatted.size() > 256) formatted.pollFirstEntry();
        return result;
    }
}
