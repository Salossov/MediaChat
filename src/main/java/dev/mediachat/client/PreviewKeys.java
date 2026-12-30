package dev.mediachat.client;

import com.mojang.blaze3d.platform.InputConstants;
import dev.mediachat.client.ChatConnectionStatus.ChatOpenDecision;
import java.lang.ref.WeakReference;
import java.lang.reflect.Field;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.StringWidget;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.InBedChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.client.event.InputEvent;
import net.neoforged.neoforge.client.event.RegisterKeyMappingsEvent;
import net.neoforged.neoforge.client.event.ScreenEvent;
import net.neoforged.neoforge.client.settings.KeyConflictContext;
import org.lwjgl.glfw.GLFW;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class PreviewKeys {
    private static final Logger LOGGER = LoggerFactory.getLogger(PreviewKeys.class);
    private static final AccountPreview.Profile profile = new AccountPreview.Profile();
    private static final Field CHAT_INITIAL = findChatInitialField();
    private static final KeyMapping CHAT = new KeyMapping("key.mediachat.chat", KeyConflictContext.IN_GAME,
            InputConstants.Type.KEYSYM, GLFW.GLFW_KEY_F8, "key.categories.mediachat");

    private static long lastChatKeyNanos;
    private static long lastCommandKeyNanos;
    private static WeakReference<PauseScreen> pauseScreenRef = new WeakReference<>(null);
    private static WeakReference<Button> pauseChatButtonRef = new WeakReference<>(null);
    private static WeakReference<StringWidget> pauseStatusRef = new WeakReference<>(null);
    private static ChatConnectionStatus.StatusInfo lastPauseStatus;

    @SubscribeEvent
    public static void register(RegisterKeyMappingsEvent event) {
        event.register(CHAT);
    }

    @SubscribeEvent
    public static void onKeyInput(InputEvent.Key event) {
        if (event.getAction() != GLFW.GLFW_PRESS) return;
        var client = Minecraft.getInstance();
        if (client.screen != null || client.level == null || client.player == null) return;
        long now = System.nanoTime();
        if (client.options.keyChat.matches(event.getKey(), event.getScanCode())) {
            lastChatKeyNanos = now;
        } else if (client.options.keyCommand.matches(event.getKey(), event.getScanCode())) {
            lastCommandKeyNanos = now;
        }
    }

    @SubscribeEvent
    public static void onMouseInput(InputEvent.MouseButton.Post event) {
        if (event.getAction() != GLFW.GLFW_PRESS) return;
        var client = Minecraft.getInstance();
        if (client.screen != null || client.level == null || client.player == null) return;
        long now = System.nanoTime();
        if (client.options.keyChat.matchesMouse(event.getButton())) {
            lastChatKeyNanos = now;
        } else if (client.options.keyCommand.matchesMouse(event.getButton())) {
            lastCommandKeyNanos = now;
        }
    }

    @SubscribeEvent
    public static void onChatKey(ClientTickEvent.Post event) {
        var client = Minecraft.getInstance();
        updatePauseStatus(client);
        while (CHAT.consumeClick()) {
            if (client.screen != null || client.player == null || client.level == null) continue;
            if (ChatNetwork.available()) {
                client.setScreen(new ChatPreview(null));
            } else {
                showUnavailableHint(client, "hotkey");
            }
        }
    }

    private static void showUnavailableHint(Minecraft client, String trigger) {
        ChatConnectionStatus.StatusInfo info = ChatConnectionStatus.current();
        logStatusOnce(client, info, trigger);
        if (client.player != null) {
            client.player.displayClientMessage(Component.literal(info.message()), true);
        }
    }

    private static void logStatusOnce(Minecraft client, ChatConnectionStatus.StatusInfo info, String trigger) {
        var listener = client.getConnection();
        Object connection = listener != null ? listener.getConnection() : null;
        String key = ChatConnectionStatus.formatLogKey(connection, info, trigger);
        if (ChatConnectionStatus.markLoggedOnce(key)) {
            LOGGER.info("MediaChat: opening vanilla/status ({}) -> {}", trigger, info.diagnosticLine());
        }
    }

    private static Field findChatInitialField() {
        try {
            Field field = ChatScreen.class.getDeclaredField("initial");
            field.setAccessible(true);
            return field;
        } catch (ReflectiveOperationException failure) {
            LOGGER.warn("MediaChat: could not locate ChatScreen.initial field ({}); using key-press fallback",
                    failure.getClass().getSimpleName());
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
        var font = Minecraft.getInstance().font;
        if (event.getScreen() instanceof TitleScreen menu) {
            Component label = Component.literal(profile.signedIn ? profile.name : "Войти в MediaChat");
            int width = Math.max(108, font.width(label) + 16);
            event.addListener(Button.builder(label, button ->
                    Minecraft.getInstance().setScreen(new AccountPreview(menu, profile)))
                    .bounds(menu.width - width - 6, 6, width, 20).build());
        } else if (event.getScreen() instanceof PauseScreen menu) {
            Component chatLabel = Component.literal("Чат MediaChat");
            Component settingsLabel = Component.translatable("screen.mediachat.settings");
            int maxWidth = Math.max(88, menu.width - 12);
            int width = Math.min(maxWidth, Math.max(120, Math.max(font.width(chatLabel), font.width(settingsLabel)) + 16));
            int x = menu.width - width - 6;
            ChatConnectionStatus.StatusInfo info = ChatConnectionStatus.current();

            Button chatButton = Button.builder(chatLabel, button -> {
                var client = Minecraft.getInstance();
                if (ChatNetwork.available()) {
                    client.setScreen(new ChatPreview(menu));
                } else {
                    showUnavailableHint(client, "pause_menu");
                    client.setScreen(null);
                }
            }).bounds(x, 6, width, 20).tooltip(Tooltip.create(Component.literal(info.message()))).build();
            event.addListener(chatButton);

            event.addListener(Button.builder(settingsLabel, button ->
                    Minecraft.getInstance().setScreen(new ChatSettingsScreen(menu)))
                    .bounds(x, 28, width, 20).build());

            Component statusText = statusComponent(info);
            int statusWidth = Math.min(maxWidth, Math.max(width, font.width(statusText)));
            StringWidget statusWidget = new StringWidget(
                    menu.width - statusWidth - 6, 51, statusWidth, 10, statusText, font).alignRight();
            event.addListener(statusWidget);

            pauseScreenRef = new WeakReference<>(menu);
            pauseChatButtonRef = new WeakReference<>(chatButton);
            pauseStatusRef = new WeakReference<>(statusWidget);
            lastPauseStatus = info;
        }
    }

    private static Component statusComponent(ChatConnectionStatus.StatusInfo info) {
        return Component.literal("● MediaChat: " + info.shortLabel())
                .withColor(info.state().color() & 0xFFFFFF);
    }

    private static void updatePauseStatus(Minecraft client) {
        PauseScreen pause = pauseScreenRef.get();
        if (pause == null || client.screen != pause) return;
        ChatConnectionStatus.StatusInfo info = ChatConnectionStatus.current();
        if (info.equals(lastPauseStatus)) return;
        lastPauseStatus = info;
        Button chatButton = pauseChatButtonRef.get();
        if (chatButton != null) {
            chatButton.setTooltip(Tooltip.create(Component.literal(info.message())));
        }
        StringWidget statusWidget = pauseStatusRef.get();
        if (statusWidget != null) {
            Component statusText = statusComponent(info);
            int maxWidth = Math.max(88, pause.width - 12);
            int statusWidth = Math.min(maxWidth, client.font.width(statusText));
            statusWidget.setMessage(statusText);
            statusWidget.setWidth(Math.max(1, statusWidth));
            statusWidget.setX(pause.width - statusWidget.getWidth() - 6);
        }
    }

    @SubscribeEvent
    public static void onChatOpen(ScreenEvent.Opening event) {
        var client = Minecraft.getInstance();
        boolean hasWorld = client.level != null && client.player != null;
        boolean isChatScreen = event.getNewScreen() instanceof ChatScreen;
        if (!hasWorld || !isChatScreen) return;

        ChatScreen chat = (ChatScreen) event.getNewScreen();
        boolean isExactChat = chat.getClass() == ChatScreen.class;
        boolean isInBed = chat instanceof InBedChatScreen;
        long now = System.nanoTime();
        boolean chatKeyActive = client.options.keyChat.isDown() || ChatConnectionStatus.isKeyRecent(lastChatKeyNanos, now);
        boolean commandKeyActive = client.options.keyCommand.isDown() || ChatConnectionStatus.isKeyRecent(lastCommandKeyNanos, now);
        lastChatKeyNanos = 0L;
        lastCommandKeyNanos = 0L;

        String initial = initialText(chat);
        boolean available = ChatNetwork.available();
        ChatOpenDecision decision = ChatConnectionStatus.evaluateChatOpen(
                true,
                available,
                true,
                isExactChat,
                isInBed,
                initial,
                chatKeyActive,
                commandKeyActive,
                event.getCurrentScreen() instanceof ChatPreview,
                event.getCurrentScreen() == null);

        if (!isExactChat && !isInBed) {
            String initialDesc = initial == null ? "unknown" : (initial.isEmpty() ? "empty" : "prefilled");
            String key = "subclass:" + chat.getClass().getName() + ":" + decision.name() + ":" + initialDesc;
            if (ChatConnectionStatus.markLoggedOnce(key)) {
                LOGGER.info("MediaChat: ChatScreen subclass {} -> {} (initial={})",
                        chat.getClass().getName(), decision, initialDesc);
            }
        }

        switch (decision) {
            case OPEN_MEDIACHAT -> event.setNewScreen(new ChatPreview(null));
            case CANCEL_DUPLICATE -> event.setCanceled(true);
            case VANILLA_UNAVAILABLE -> logStatusOnce(client, ChatConnectionStatus.current(), "chat_open");
            case VANILLA_KEY_FALLBACK -> {
                String key = "key_fallback:" + chat.getClass().getName();
                if (ChatConnectionStatus.markLoggedOnce(key)) {
                    LOGGER.info("MediaChat: kept vanilla {} because ChatScreen.initial is unavailable (chatKeyActive={}, commandKeyActive={})",
                            chat.getClass().getName(), chatKeyActive, commandKeyActive);
                }
            }
            default -> {
            }
        }
    }
}
