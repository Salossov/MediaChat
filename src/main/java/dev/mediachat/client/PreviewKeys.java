package dev.mediachat.client;

import com.mojang.blaze3d.platform.InputConstants;
import dev.mediachat.client.ChatConnectionStatus.ChatOpenDecision;
import dev.mediachat.mixin.ChatScreenInputAccessor;
import java.lang.ref.WeakReference;
import java.lang.reflect.Field;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.InBedChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen;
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
    private static final KeyMapping VANILLA_CHAT = new KeyMapping("key.mediachat.vanilla_chat", KeyConflictContext.IN_GAME,
            InputConstants.Type.KEYSYM, GLFW.GLFW_KEY_F9, "key.categories.mediachat");

    private static boolean openingVanillaExplicitly;
    private static boolean initialAccountCheck;
    private static ChatNetwork.SessionStamp switchSession;
    private static ChatPreview pausedMediaChat;
    private static String pausedVanillaDraft = "";
    private static boolean mediaChatSwitchKeyDown;
    private static long lastChatKeyNanos;
    private static long lastCommandKeyNanos;
    private static WeakReference<PauseScreen> pauseScreenRef = new WeakReference<>(null);
    private static WeakReference<Button> pauseChatButtonRef = new WeakReference<>(null);
    private static ChatConnectionStatus.StatusInfo lastPauseStatus;

    @SubscribeEvent
    public static void register(RegisterKeyMappingsEvent event) {
        event.register(CHAT);
        event.register(VANILLA_CHAT);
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
    public static void onChatSwitchKey(ScreenEvent.KeyPressed.Pre event) {
        var client = Minecraft.getInstance();
        if (client.level == null || client.player == null) return;
        boolean mediaChatKey = matchesMediaChat(event.getKeyCode(), event.getScanCode());
        if (client.screen instanceof ChatPreview chat) {
            if (mediaChatKey && mediaChatSwitchKeyDown) {
                event.setCanceled(true);
            } else if (VANILLA_CHAT.matches(event.getKeyCode(), event.getScanCode())) {
                syncChatSwitch();
                chat.pauseForVanilla();
                pausedMediaChat = chat;
                openVanillaChat(client);
                event.setCanceled(true);
            }
        } else if (client.screen != null && client.screen.getClass() == ChatScreen.class && mediaChatKey) {
            if (ChatNetwork.available()) {
                syncChatSwitch();
                var input = ((ChatScreenInputAccessor) client.screen).mediachat$input();
                pausedVanillaDraft = input == null ? "" : input.getValue();
                mediaChatSwitchKeyDown = true;
                openMediaChat(client);
            } else {
                showUnavailableHint(client, "switch");
            }
            event.setCanceled(true);
        }
    }

    @SubscribeEvent
    public static void onChatSwitchRelease(ScreenEvent.KeyReleased.Pre event) {
        if (matchesMediaChat(event.getKeyCode(), event.getScanCode())) mediaChatSwitchKeyDown = false;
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
                openMediaChat(client);
            } else {
                showUnavailableHint(client, "hotkey");
            }
        }
        while (VANILLA_CHAT.consumeClick()) {
            if (client.screen != null || client.player == null || client.level == null) continue;
            openVanillaChat(client);
        }
    }

    static boolean matchesMediaChat(int key, int scanCode) {
        return CHAT.matches(key, scanCode);
    }

    static void clearChatSwitch() {
        switchSession = null;
        pausedMediaChat = null;
        pausedVanillaDraft = "";
        mediaChatSwitchKeyDown = false;
    }

    private static void syncChatSwitch() {
        var current = ChatNetwork.sessionStamp();
        if (!current.equals(switchSession)) {
            clearChatSwitch();
            switchSession = current;
        }
    }

    private static void openMediaChat(Minecraft client) {
        syncChatSwitch();
        var chat = pausedMediaChat;
        pausedMediaChat = null;
        client.setScreen(chat == null ? new ChatPreview(null) : chat);
    }

    private static void openVanillaChat(Minecraft client) {
        syncChatSwitch();
        String text = pausedVanillaDraft;
        pausedVanillaDraft = "";
        openingVanillaExplicitly = true;
        try {
            client.setScreen(new ChatScreen(text));
        } finally {
            openingVanillaExplicitly = false;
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
            if (!initialAccountCheck) {
                initialAccountCheck = true;
                GameSession.loginAutomatically().exceptionally(error -> null);
            }
            event.addListener(new AccountButton(menu.width, false, () ->
                    Minecraft.getInstance().setScreen(new AccountPreview(menu, profile))));
        } else if (event.getScreen() instanceof PauseScreen menu) {
            Component chatLabel = Component.literal("Чат MediaChat");
            int width = Math.min(menu.width - 12, Math.max(120, font.width(chatLabel) + 16));
            int x = menu.width - width - 6;
            ChatConnectionStatus.StatusInfo info = ChatConnectionStatus.current();

            event.addListener(new AccountButton(menu.width, true, () ->
                    Minecraft.getInstance().setScreen(new AccountPreview(menu, profile))));
            Button chatButton = Button.builder(chatLabel, button -> {
                var client = Minecraft.getInstance();
                if (ChatNetwork.available()) {
                    client.setScreen(new ChatPreview(menu));
                } else {
                    showUnavailableHint(client, "pause_menu");
                    client.setScreen(null);
                }
            }).bounds(x, 28, width, 20).tooltip(Tooltip.create(Component.literal(info.message()))).build();
            event.addListener(chatButton);

            pauseScreenRef = new WeakReference<>(menu);
            pauseChatButtonRef = new WeakReference<>(chatButton);
            lastPauseStatus = info;
        } else if (event.getScreen() instanceof JoinMultiplayerScreen menu) {
            TrustedServerList.addMissing(menu);
        }
    }

    private static final class AccountButton extends Button {
        private final boolean inGame;
        private boolean signedIn;

        AccountButton(int screenWidth, boolean inGame, Runnable open) {
            super(screenWidth - Math.min(120, screenWidth - 12) - 6, 6,
                    Math.min(120, screenWidth - 12), 20,
                    Component.empty(), button -> open.run(), DEFAULT_NARRATION);
            this.inGame = inGame;
            updateStatus();
        }

        private void updateStatus() {
            boolean next = inGame ? GameSession.connectedToNetwork() : GameSession.hasGameSession();
            if (next == signedIn && !getMessage().getString().isEmpty()) return;
            signedIn = next;
            Component status = Component.translatable(signedIn
                    ? "screen.mediachat.login.signed_in" : "screen.mediachat.login.signed_out");
            setMessage(status);
            setTooltip(Tooltip.create(status));
        }

        @Override
        protected void renderWidget(GuiGraphics graphics, int mouseX, int mouseY, float partialTick) {
            updateStatus();
            super.renderWidget(graphics, mouseX, mouseY, partialTick);
        }

        @Override
        public void renderString(GuiGraphics graphics, Font font, int color) {
            Component label = Component.translatable("screen.mediachat.login");
            int labelWidth = font.width(label);
            int left = getX() + (getWidth() - labelWidth - 13) / 2;
            int top = getY() + (getHeight() - font.lineHeight) / 2;
            graphics.drawString(font, label, left, top, color);
            int x = left + labelWidth + 5;
            int y = top + 1;
            int markColor = signedIn ? 0xff7be088 : 0xffff8f8f;
            if (signedIn) {
                for (int i = 0; i < 3; i++)
                    graphics.fill(x + i, y + 3 + i, x + i + 2, y + 5 + i, markColor);
                for (int i = 1; i < 6; i++)
                    graphics.fill(x + 2 + i, y + 5 - i, x + 3 + i, y + 7 - i, markColor);
            } else {
                for (int i = 0; i < 6; i++) {
                    graphics.fill(x + 1 + i, y + i, x + 3 + i, y + i + 2, markColor);
                    graphics.fill(x + 6 - i, y + i, x + 8 - i, y + i + 2, markColor);
                }
            }
        }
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
    }

    @SubscribeEvent
    public static void onChatOpen(ScreenEvent.Opening event) {
        var client = Minecraft.getInstance();
        boolean hasWorld = client.level != null && client.player != null;
        boolean isChatScreen = event.getNewScreen() instanceof ChatScreen;
        if (!hasWorld || !isChatScreen) return;
        if (openingVanillaExplicitly) {
            openingVanillaExplicitly = false;
            return;
        }
        if (!ChatMenus.useChatShell()) {
            lastChatKeyNanos = 0L;
            lastCommandKeyNanos = 0L;
            return;
        }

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
