package dev.mediachat.client;

import java.lang.reflect.Field;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ScreenEvent;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class PreviewKeys {
    private static final AccountPreview.Profile profile = new AccountPreview.Profile();
    private static final Field CHAT_INITIAL = findChatInitialField();

    private static Field findChatInitialField() {
        try {
            Field field = ChatScreen.class.getDeclaredField("initial");
            field.setAccessible(true);
            return field;
        } catch (ReflectiveOperationException ignored) {
            return null;
        }
    }

    private static String initialText(ChatScreen screen) {
        if (CHAT_INITIAL == null) return null;
        try {
            Object value = CHAT_INITIAL.get(screen);
            return value instanceof String text ? text : "";
        } catch (IllegalAccessException | RuntimeException ignored) {
            return null;
        }
    }

    @SubscribeEvent
    public static void onMainMenu(ScreenEvent.Init.Post event) {
        if (event.getScreen() instanceof TitleScreen menu) {
            Component label = Component.literal(profile.signedIn ? profile.name : "Войти в MediaChat");
            int width = Math.max(108, Minecraft.getInstance().font.width(label) + 16);
            event.addListener(Button.builder(label, button ->
                    Minecraft.getInstance().setScreen(new AccountPreview(menu, profile)))
                    .bounds(menu.width - width - 6, 6, width, 20).build());
        }
    }

    @SubscribeEvent
    public static void onChatOpen(ScreenEvent.Opening event) {
        var client = Minecraft.getInstance();
        if (client.level == null || client.player == null || !ChatNetwork.available()) return;
        if (!(event.getNewScreen() instanceof ChatScreen chat) || chat.getClass() != ChatScreen.class) return;
        String initial = initialText(chat);
        if (initial != null) {
            if (!initial.isEmpty()) return;
        } else if (!client.options.keyChat.isDown() || client.options.keyCommand.isDown()) {
            return;
        }
        if (event.getCurrentScreen() instanceof ChatPreview) {
            event.setCanceled(true);
            return;
        }
        if (event.getCurrentScreen() == null) {
            event.setNewScreen(new ChatPreview(null));
        }
    }
}
