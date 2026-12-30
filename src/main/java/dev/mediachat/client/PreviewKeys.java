package dev.mediachat.client;

import com.mojang.blaze3d.platform.InputConstants;
import java.lang.reflect.Field;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.client.event.RegisterKeyMappingsEvent;
import net.neoforged.neoforge.client.event.ScreenEvent;
import net.neoforged.neoforge.client.settings.KeyConflictContext;
import org.lwjgl.glfw.GLFW;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class PreviewKeys {
    private static final AccountPreview.Profile profile = new AccountPreview.Profile();
    private static final Field CHAT_INITIAL = findChatInitialField();
    private static final KeyMapping CHAT = new KeyMapping("key.mediachat.chat", KeyConflictContext.IN_GAME,
            InputConstants.Type.KEYSYM, GLFW.GLFW_KEY_F8, "key.categories.mediachat");

    @SubscribeEvent
    public static void register(RegisterKeyMappingsEvent event) {
        event.register(CHAT);
    }

    @SubscribeEvent
    public static void onChatKey(ClientTickEvent.Post event) {
        var client = Minecraft.getInstance();
        while (CHAT.consumeClick()) {
            if (client.screen != null || client.player == null || client.level == null) continue;
            if (ChatNetwork.available()) {
                client.setScreen(new ChatPreview(null));
            } else {
                String hint = client.hasSingleplayerServer()
                        ? "Чат MediaChat доступен на сервере этой сети. В одиночной игре используй обычный чат."
                        : GameSession.hasGameSession()
                                ? "Этот сервер не подключен к сети MediaChat."
                                : "Войди в MediaChat из главного меню и подключись к серверу заново.";
                client.player.displayClientMessage(Component.literal(hint), true);
            }
        }
    }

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
    public static void onMenu(ScreenEvent.Init.Post event) {
        if (event.getScreen() instanceof TitleScreen menu) {
            Component label = Component.literal(profile.signedIn ? profile.name : "Войти в MediaChat");
            int width = Math.max(108, Minecraft.getInstance().font.width(label) + 16);
            event.addListener(Button.builder(label, button ->
                    Minecraft.getInstance().setScreen(new AccountPreview(menu, profile)))
                    .bounds(menu.width - width - 6, 6, width, 20).build());
        } else if (event.getScreen() instanceof PauseScreen menu) {
            Component label = Component.translatable("screen.mediachat.settings");
            int width = Math.min(menu.width - 12, Minecraft.getInstance().font.width(label) + 16);
            event.addListener(Button.builder(label, button ->
                    Minecraft.getInstance().setScreen(new ChatSettingsScreen(menu)))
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
