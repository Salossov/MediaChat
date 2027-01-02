package dev.mediachat.client;

import com.mojang.brigadier.ParseResults;
import com.mojang.brigadier.suggestion.Suggestion;
import java.lang.reflect.Field;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import javax.annotation.Nullable;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.CommandSuggestions;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.renderer.Rect2i;
import net.minecraft.commands.SharedSuggestionProvider;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.contents.TranslatableContents;
import net.minecraft.util.Mth;
import net.minecraft.util.FormattedCharSequence;
import org.lwjgl.glfw.GLFW;

/**
 * Bridges vanilla Minecraft 1.21.1 {@link CommandSuggestions} (adapted for virtual/scaled
 * viewports) and a bounded, local-only, connection-scoped buffer of non-overlay system chat
 * messages into {@link ChatPreview}.
 */
public final class ChatVanillaBridge {
    /** Tooltip shown on hover for private (client-only) system/command outputs. */
    public static final Component PRIVATE_TOOLTIP = Component.translatable("screen.mediachat.chat.private_output");
    public static final Component SERVER_TOOLTIP = Component.translatable("screen.mediachat.chat.server_output");
    /** Separate label shown on public vanilla service announcements (death, advancement, join/leave). */
    public static final Component SERVICE_LABEL = Component.translatable("screen.mediachat.chat.service_output");
    public static final int MAX_SYSTEM_MESSAGES = 128;
    public static final int MAX_SYSTEM_MESSAGE_LENGTH = 2048;

    public enum SystemMessageKind {
        PRIVATE,
        PUBLIC_SERVICE
    }

    enum NativeSource { CLIENT, SERVER, PLAYER }

    public interface NativeChatLayout {
        void mediachat$addMessage(Component content);
        void mediachat$removeMessages(java.util.function.Predicate<Component> match);
        void mediachat$drawPlayerTooltip(GuiGraphics graphics, int x, int y);
    }

    public static boolean isMediaChatMessage(Component content) {
        return ChatHud.isNativeMessage(content);
    }

    public static boolean isMediaChatMarker(String marker) {
        return ChatHud.isNativeMarker(marker);
    }

    public static boolean hideChatIndicator(net.minecraft.client.GuiMessageTag tag) {
        return tag != null && GameSession.connectedToNetwork()
                && (tag == net.minecraft.client.GuiMessageTag.chatNotSecure()
                || tag.icon() == net.minecraft.client.GuiMessageTag.Icon.CHAT_MODIFIED);
    }

    public static boolean hideServerChatWarning(Connection connection) {
        return GameSession.isTrustedConnection(connection);
    }

    public static boolean isCurrentServerTrusted() {
        return GameSession.connectedToNetwork();
    }

    public static void drawMediaChatPlayer(GuiGraphics graphics, FormattedCharSequence line, int textX, int mouseX, int mouseY) {
        var client = Minecraft.getInstance();
        var player = ChatHud.nativePlayerAt(client.font, line, textX);
        if (player != null) ChatPlayerTooltip.draw(graphics, client, player, mouseX, mouseY, graphics.guiWidth(), graphics.guiHeight());
    }

    public static Component layoutMediaChatMessage(Component content, Font font, int width, int lineHeight) {
        return ChatHud.layoutNativeMessage(content, font, width, lineHeight);
    }

    public static boolean drawMediaChatRow(GuiGraphics graphics, Font font, FormattedCharSequence text,
                                           int x, int lineTop, int width, int lineHeight, int textOffset, double scale, int alpha) {
        return ChatHud.drawNativeRow(graphics, font, text, x, lineTop, width, lineHeight, textOffset, scale, alpha);
    }

    private static final int SUGGESTION_LINE_LIMIT = 10;
    private static final int SUGGESTION_FILL_COLOR = -805306368; // vanilla ChatScreen 0xD0000000
    private static final int VIEWPORT_MARGIN = 2;

    private static final ReflectionAccess REFLECTION = ReflectionAccess.create();

    private static final Object SYSTEM_LOCK = new Object();
    private static final Deque<SystemMessage> SYSTEM_BUFFER = new ArrayDeque<>();
    private static final Map<Component, NativeSource> NATIVE_SOURCES = new IdentityHashMap<>();
    private static int nativeSourceTick = -1;
    private static Connection systemConnection;
    private static long systemConnectionEpoch;
    private static long nextSystemSequence = 1L;
    private static long latestSystemSequence;

    /**
     * One captured non-overlay vanilla system/command message.
     */
    public record SystemMessage(long sequence, Component message, String plainText, long receivedAtMs,
                                SystemMessageKind kind, NativeSource source) {
        public boolean isPrivate() {
            return source == NativeSource.CLIENT;
        }

        public boolean isPublicService() {
            return kind == SystemMessageKind.PUBLIC_SERVICE;
        }
    }

    /** Classifies public vanilla broadcasts separately from private command/system outputs. */
    public static SystemMessageKind classifySystemMessage(@Nullable Component message) {
        if (message == null) {
            return SystemMessageKind.PRIVATE;
        }
        if (message.getContents() instanceof TranslatableContents translatable) {
            String key = translatable.getKey();
            if (isPublicServiceTranslationKey(key)) {
                return SystemMessageKind.PUBLIC_SERVICE;
            }
        }
        return SystemMessageKind.PRIVATE;
    }

    static boolean isPublicServiceTranslationKey(@Nullable String key) {
        if (key == null || key.isEmpty()) {
            return false;
        }
        return key.startsWith("death.")
                || key.startsWith("chat.type.advancement.")
                || key.equals("multiplayer.player.joined")
                || key.equals("multiplayer.player.joined.renamed")
                || key.equals("multiplayer.player.left")
                || key.equals("chat.type.announcement")
                || key.equals("chat.type.emote")
                || key.equals("sleep.skipping_night")
                || key.equals("sleep.players_sleeping");
    }

    private final Minecraft minecraft;
    private final EditBox input;
    private final Font font;
    private final VirtualScreen virtualScreen;
    private final CommandSuggestions suggestions;

    private boolean active = true;
    private boolean commandMode;
    private int virtualWidth = 320;
    private int virtualHeight = 240;
    private int anchorBottom = 228;
    private String lastText = "";
    private int lastCursor = -1;
    private int historyOffset;
    private String historyDraft = "";
    private String recalledCommand;

    /**
     * Constructs a bridge backed by vanilla {@link CommandSuggestions}.
     *
     * @param minecraft    active Minecraft client instance
     * @param parentScreen owning screen (kept for signature symmetry; suggestions use an internal
     *                     virtual-viewport {@link Screen} proxy so layout never leaks unscaled coordinates)
     * @param input        composer {@link EditBox}; vanilla's syntax formatter is installed on it
     * @param font         font renderer used for measurement and drawing
     */
    public ChatVanillaBridge(Minecraft minecraft, Screen parentScreen, EditBox input, Font font) {
        this.minecraft = minecraft;
        this.input = input;
        this.font = font;
        this.virtualScreen = new VirtualScreen();
        this.virtualScreen.width = this.virtualWidth;
        this.virtualScreen.height = this.anchorBottom + 13;
        this.suggestions = new CommandSuggestions(
                minecraft,
                this.virtualScreen,
                input,
                font,
                false,
                false,
                1,
                SUGGESTION_LINE_LIMIT,
                true,
                SUGGESTION_FILL_COLOR);
        this.suggestions.setAllowHiding(false);
    }

    /** Enables or pauses command autocomplete (e.g. pass {@code popup == Popup.NONE && !listing}). */
    public void setActive(boolean active) {
        if (this.active == active) {
            return;
        }
        this.active = active;
        if (!active) {
            resetCommandHistory();
            this.virtualScreen.setFocusedElement(null);
            this.suggestions.setAllowSuggestions(false);
            this.suggestions.hide();
        } else {
            this.lastCursor = -1;
            syncCommandState();
        }
    }

    /** Updates the virtual (pre-scale) viewport dimensions and bottom anchor Y (typically {@code field.y}). */
    public void setViewport(int virtualWidth, int virtualHeight, int anchorBottom) {
        this.virtualWidth = Math.max(40, virtualWidth);
        this.virtualHeight = Math.max(40, virtualHeight);
        this.anchorBottom = Mth.clamp(anchorBottom, 16, this.virtualHeight);
        this.virtualScreen.width = this.virtualWidth;
        // CommandSuggestions computes:
        //   suggestions list bottom = (screen.height - 12) - 3 = screen.height - 15
        //   usage row 0 top         = screen.height - 14 - 13 = screen.height - 27 (height 12 -> bottom -15)
        // Setting screen.height = anchorBottom + 13 aligns both cleanly at (anchorBottom - 2).
        this.virtualScreen.height = this.anchorBottom + 13;
        alignSuggestionsRect();
        clampUsageBounds();
    }

    /** Call after any programmatic or user edit to {@link #input} (or from {@code input.setResponder}). */
    public void onInputChanged() {
        syncCommandState();
    }

    /** Call after programmatic replacement (e.g. clicking /locate coordinates) to reset history and refresh suggestions. */
    public void onProgrammaticInputChanged() {
        resetCommandHistory();
        this.lastCursor = -1;
        syncCommandState();
    }

    /** Returns {@code true} when the input currently starts with {@code '/'} and autocomplete is allowed. */
    public boolean isCommandMode() {
        return this.active && this.commandMode && hasConnection();
    }

    /** Returns {@code true} while the vanilla suggestion dropdown is currently visible. */
    public boolean isSuggestionsVisible() {
        return this.active && this.suggestions.isVisible();
    }

    boolean isSuggestionAt(double x, double y) {
        if (!isSuggestionsVisible()) return false;
        alignSuggestionsRect();
        Rect2i rect = REFLECTION.getSuggestionsRect(this.suggestions);
        return rect != null && rect.contains((int) x, (int) y);
    }

    /**
     * Convenience helper for {@code ChatPreview.drawComposer}: sets the placeholder hint only when
     * input is empty, clears suggestion for non-command text, and leaves vanilla's inline ghost
     * suffix untouched during command mode.
     */
    public void applyPlaceholder(String emptyHint) {
        if (this.input.getValue().isEmpty()) {
            this.input.setSuggestion(emptyHint);
        } else if (!isCommandMode()) {
            this.input.setSuggestion(null);
        }
    }

    /** Handles keyboard input (Tab, Shift+Tab, Up, Down, Escape) in vanilla order. */
    public boolean keyPressed(int keyCode, int scanCode, int modifiers) {
        if (!this.active || !hasConnection()) {
            return false;
        }
        syncCommandState();
        boolean handled = this.commandMode && this.suggestions.keyPressed(keyCode, scanCode, modifiers);
        if (this.commandMode && !handled && keyCode == GLFW.GLFW_KEY_TAB && !this.suggestions.isVisible()) {
            this.suggestions.showSuggestions(true);
            if (!this.suggestions.isVisible()) {
                this.suggestions.updateCommandInfo();
                this.suggestions.showSuggestions(true);
            }
            handled = this.suggestions.isVisible();
        }
        if (handled) {
            if (keyCode == GLFW.GLFW_KEY_TAB && this.recalledCommand != null) {
                resetCommandHistory();
            }
            // Remember the post-completion state so render() does not call updateCommandInfo()
            // and accidentally reset vanilla's tabCycles flag.
            this.lastText = this.input.getValue();
            this.lastCursor = this.input.getCursorPosition();
            this.commandMode = isCommandText(this.lastText);
            alignSuggestionsRect();
            clampUsageBounds();
            return true;
        }
        if (keyCode == GLFW.GLFW_KEY_UP || keyCode == GLFW.GLFW_KEY_DOWN) {
            moveCommandHistory(keyCode == GLFW.GLFW_KEY_UP ? 1 : -1);
            return true;
        }
        return false;
    }

    void recordCommand(String command) {
        minecraft.gui.getChat().addRecentChat(command);
        resetCommandHistory();
    }

    private void resetCommandHistory() {
        historyOffset = 0;
        historyDraft = "";
        recalledCommand = null;
    }

    private void moveCommandHistory(int direction) {
        var commands = minecraft.gui.getChat().getRecentChat().stream().filter(ChatVanillaBridge::isCommandText).toList();
        int next = Mth.clamp(historyOffset + direction, 0, commands.size());
        if (next == historyOffset) return;
        if (historyOffset == 0) historyDraft = input.getValue();
        historyOffset = next;
        recalledCommand = next == 0 ? null : commands.get(commands.size() - next);
        input.setValue(recalledCommand == null ? historyDraft : recalledCommand);
        lastCursor = -1;
        syncCommandState();
    }

    /** Handles mouse click in virtual/scaled coordinates. Returns {@code true} if consumed. */
    public boolean mouseClicked(double virtualX, double virtualY, int button) {
        if (!this.active || button != GLFW.GLFW_MOUSE_BUTTON_LEFT || !this.suggestions.isVisible() || !hasConnection()) {
            return false;
        }
        alignSuggestionsRect();
        Rect2i rect = REFLECTION.getSuggestionsRect(this.suggestions);
        if (rect != null) {
            int ix = (int) virtualX;
            int iy = (int) virtualY;
            // Match SuggestionsList.render hover bounds and prevent off-by-one click past the list.
            if (ix < rect.getX() || ix >= rect.getX() + rect.getWidth()
                    || iy < rect.getY() || iy >= rect.getY() + rect.getHeight()) {
                return false;
            }
        }
        boolean handled = this.suggestions.mouseClicked((int) virtualX, (int) virtualY, button);
        if (handled) {
            this.lastText = this.input.getValue();
            this.lastCursor = this.input.getCursorPosition();
            this.commandMode = isCommandText(this.lastText);
            alignSuggestionsRect();
        }
        return handled;
    }

    /**
     * Handles mouse wheel scrolling in virtual/scaled coordinates. Vanilla
     * {@code SuggestionsList.mouseScrolled} reads raw {@code mouseHandler} coords, which do not
     * match {@code ChatPreview}'s scaled viewport, so hit-testing and offset clamping are performed
     * against the virtual coordinates here.
     */
    public boolean mouseScrolled(double virtualX, double virtualY, double verticalDelta) {
        if (!this.active || !this.suggestions.isVisible() || !hasConnection()) {
            return false;
        }
        alignSuggestionsRect();
        double clamped = Mth.clamp(verticalDelta, -1.0, 1.0);
        if (clamped == 0.0) {
            return false;
        }
        if (REFLECTION.scrollSuggestions(this.suggestions, (int) virtualX, (int) virtualY, clamped, SUGGESTION_LINE_LIMIT)) {
            return true;
        }
        return false;
    }

    /**
     * Renders vanilla suggestions or command usage/parse-error lines in virtual coordinates.
     * Caller should push pose and translate Z (e.g. {@code g.pose().translate(0, 0, 200)}) so the
     * popup draws above panel contents, matching vanilla {@code ChatScreen}.
     */
    public void render(GuiGraphics graphics, int virtualMouseX, int virtualMouseY,
                       int virtualWidth, int virtualHeight, int anchorBottom) {
        if (!this.active || !hasConnection()) {
            if (this.suggestions.isVisible()) {
                this.suggestions.hide();
            }
            return;
        }
        setViewport(virtualWidth, virtualHeight, anchorBottom);
        syncCommandState();
        if (!this.commandMode) {
            return;
        }
        alignSuggestionsRect();
        clampUsageBounds();
        this.suggestions.render(graphics, virtualMouseX, virtualMouseY);
    }

    /** Clears transient suggestion state when closing or recreating the screen. */
    public void close() {
        this.active = false;
        this.commandMode = false;
        this.virtualScreen.setFocusedElement(null);
        this.suggestions.setAllowSuggestions(false);
        this.suggestions.hide();
        REFLECTION.clearCommandState(this.suggestions);
    }

    private void syncCommandState() {
        if (!this.active || !hasConnection()) {
            this.commandMode = false;
            this.virtualScreen.setFocusedElement(null);
            this.suggestions.setAllowSuggestions(false);
            this.suggestions.hide();
            return;
        }
        String text = this.input.getValue();
        int cursor = this.input.getCursorPosition();
        if (recalledCommand != null && !recalledCommand.equals(text)) recalledCommand = null;
        boolean isCommand = isCommandText(text);
        if (!isCommand) {
            if (this.commandMode || this.suggestions.isVisible() || REFLECTION.hasParseState(this.suggestions)) {
                this.commandMode = false;
                this.virtualScreen.setFocusedElement(null);
                this.suggestions.setAllowSuggestions(false);
                this.suggestions.hide();
                REFLECTION.clearCommandState(this.suggestions);
                if (!text.isEmpty()) {
                    this.input.setSuggestion(null);
                }
            }
            this.lastText = text;
            this.lastCursor = cursor;
            return;
        }
        boolean wasCommand = this.commandMode;
        this.commandMode = true;
        this.virtualScreen.setFocusedElement(this.input);
        if (!wasCommand || !text.equals(this.lastText) || cursor != this.lastCursor) {
            this.suggestions.setAllowSuggestions(recalledCommand == null);
            this.lastText = text;
            this.lastCursor = cursor;
            this.suggestions.updateCommandInfo();
            alignSuggestionsRect();
            clampUsageBounds();
        }
    }

    private void alignSuggestionsRect() {
        Rect2i rect = REFLECTION.getSuggestionsRect(this.suggestions);
        if (rect == null) {
            return;
        }
        int height = rect.getHeight();
        int width = rect.getWidth();
        int desiredX = rect.getX();
        Suggestion first = REFLECTION.firstSuggestion(this.suggestions);
        if (first != null) {
            int start = Mth.clamp(first.getRange().getStart(), 0, this.input.getValue().length());
            desiredX = this.input.getScreenX(start) - (this.input.isBordered() ? 0 : 1);
        }
        int maxX = Math.max(VIEWPORT_MARGIN, this.virtualWidth - width - VIEWPORT_MARGIN);
        rect.setX(Mth.clamp(desiredX, VIEWPORT_MARGIN, maxX));
        int desiredY = this.anchorBottom - 2 - height;
        rect.setY(Math.max(VIEWPORT_MARGIN, desiredY));
    }

    private void clampUsageBounds() {
        REFLECTION.clampUsage(this.suggestions, this.virtualWidth, VIEWPORT_MARGIN);
    }

    private boolean hasConnection() {
        return this.minecraft.player != null && this.minecraft.player.connection != null;
    }

    private static boolean isCommandText(@Nullable String text) {
        return text != null && !text.isEmpty() && text.charAt(0) == '/';
    }

    // -------------------------------------------------------------------------
    // Local private system/command message buffer (scoped to active connection)
    // -------------------------------------------------------------------------

    static void markNativeSource(Component message, NativeSource source) {
        if (message == null) return;
        var client = Minecraft.getInstance();
        if (client.gui == null) return;
        synchronized (SYSTEM_LOCK) {
            updateNativeSourceTick(client.gui.getGuiTicks());
            if (NATIVE_SOURCES.size() < MAX_SYSTEM_MESSAGES) NATIVE_SOURCES.put(message, source);
        }
    }

    private static void updateNativeSourceTick(int tick) {
        if (tick != nativeSourceTick) {
            NATIVE_SOURCES.clear();
            nativeSourceTick = tick;
        }
    }

    /** Mirrors only lines actually accepted into the real vanilla chat log. */
    public static void onNativeChatAdded(Component message, boolean signed) {
        Minecraft client = Minecraft.getInstance();
        ClientPacketListener listener = client.getConnection();
        if (message == null || listener == null) return;
        Connection connection = listener.getConnection();
        synchronized (SYSTEM_LOCK) {
            updateNativeSourceTick(client.gui.getGuiTicks());
            NativeSource source = NATIVE_SOURCES.remove(message);
            if (signed || source == NativeSource.PLAYER) return;
            if (systemConnection != connection) {
                resetBufferLocked(connection);
            }
            if (source == null) source = NativeSource.CLIENT;
            Component copy = message.copy();
            String plain = copy.getString(MAX_SYSTEM_MESSAGE_LENGTH);
            if (plain.isBlank()) return;
            SystemMessageKind kind = source == NativeSource.SERVER ? classifySystemMessage(copy) : SystemMessageKind.PRIVATE;
            long seq = nextSystemSequence++;
            latestSystemSequence = seq;
            SYSTEM_BUFFER.addLast(new SystemMessage(seq, copy, plain, System.currentTimeMillis(), kind, source));
            while (SYSTEM_BUFFER.size() > MAX_SYSTEM_MESSAGES) {
                SYSTEM_BUFFER.removeFirst();
            }
        }
    }

    /** Synchronizes buffer scope with the active connection, clearing on disconnect or server swap. */
    public static void syncConnection(@Nullable ClientPacketListener listener) {
        Connection connection = listener == null ? null : listener.getConnection();
        synchronized (SYSTEM_LOCK) {
            if (systemConnection != connection) {
                resetBufferLocked(connection);
            }
        }
    }

    /** Clears the local system message buffer immediately (e.g. on logout). */
    public static void clear() {
        synchronized (SYSTEM_LOCK) {
            resetBufferLocked(null);
        }
    }

    /** Monotonic epoch incremented whenever the active connection changes or clears. */
    public static long connectionEpoch() {
        syncCurrentConnection();
        synchronized (SYSTEM_LOCK) {
            return systemConnectionEpoch;
        }
    }

    /** Latest captured sequence number for the current connection ({@code 0} when empty). */
    public static long latestSequence() {
        syncCurrentConnection();
        synchronized (SYSTEM_LOCK) {
            return latestSystemSequence;
        }
    }

    /** Returns {@code true} if the current connection has any buffered system messages. */
    public static boolean hasSystemMessages() {
        syncCurrentConnection();
        synchronized (SYSTEM_LOCK) {
            return !SYSTEM_BUFFER.isEmpty();
        }
    }

    /** Immutable snapshot of all buffered system messages for the current connection (oldest first). */
    public static List<SystemMessage> systemMessages() {
        syncCurrentConnection();
        synchronized (SYSTEM_LOCK) {
            return SYSTEM_BUFFER.isEmpty() ? List.of() : List.copyOf(SYSTEM_BUFFER);
        }
    }

    /** Immutable snapshot of system messages with {@code sequence > afterSequence} (oldest first). */
    public static List<SystemMessage> systemMessagesSince(long afterSequence) {
        syncCurrentConnection();
        synchronized (SYSTEM_LOCK) {
            if (SYSTEM_BUFFER.isEmpty() || latestSystemSequence <= afterSequence) {
                return List.of();
            }
            List<SystemMessage> out = new ArrayList<>();
            for (SystemMessage entry : SYSTEM_BUFFER) {
                if (entry.sequence() > afterSequence) {
                    out.add(entry);
                }
            }
            return out.isEmpty() ? List.of() : List.copyOf(out);
        }
    }

    private static void syncCurrentConnection() {
        Minecraft mc = Minecraft.getInstance();
        syncConnection(mc == null ? null : mc.getConnection());
    }

    private static void resetBufferLocked(@Nullable Connection nextConnection) {
        SYSTEM_BUFFER.clear();
        NATIVE_SOURCES.clear();
        systemConnection = nextConnection;
        systemConnectionEpoch++;
        latestSystemSequence = 0L;
    }

    private static final class VirtualScreen extends Screen {
        @Nullable
        private GuiEventListener activeFocus;

        VirtualScreen() {
            super(Component.empty());
        }

        void setFocusedElement(@Nullable GuiEventListener listener) {
            this.activeFocus = listener;
        }

        @Override
        @Nullable
        public GuiEventListener getFocused() {
            return this.activeFocus;
        }
    }

    private static final class ReflectionAccess {
        @Nullable private final Field suggestionsField;
        @Nullable private final Field currentParseField;
        @Nullable private final Field pendingSuggestionsField;
        @Nullable private final Field commandUsageField;
        @Nullable private final Field commandUsagePosField;
        @Nullable private final Field commandUsageWidthField;
        @Nullable private final Field listRectField;
        @Nullable private final Field listEntriesField;
        @Nullable private final Field listOffsetField;

        private ReflectionAccess() {
            this.suggestionsField = findField(CommandSuggestions.class, "suggestions");
            this.currentParseField = findField(CommandSuggestions.class, "currentParse");
            this.pendingSuggestionsField = findField(CommandSuggestions.class, "pendingSuggestions");
            this.commandUsageField = findField(CommandSuggestions.class, "commandUsage");
            this.commandUsagePosField = findField(CommandSuggestions.class, "commandUsagePosition");
            this.commandUsageWidthField = findField(CommandSuggestions.class, "commandUsageWidth");
            Class<?> listClass = CommandSuggestions.SuggestionsList.class;
            this.listRectField = findField(listClass, "rect");
            this.listEntriesField = findField(listClass, "suggestionList");
            this.listOffsetField = findField(listClass, "offset");
        }

        static ReflectionAccess create() {
            return new ReflectionAccess();
        }

        @Nullable
        private static Field findField(Class<?> owner, String name) {
            try {
                Field field = owner.getDeclaredField(name);
                field.setAccessible(true);
                return field;
            } catch (ReflectiveOperationException ignored) {
                return null;
            }
        }

        @Nullable
        private Object getSuggestionsList(CommandSuggestions target) {
            if (this.suggestionsField == null) return null;
            try {
                return this.suggestionsField.get(target);
            } catch (IllegalAccessException | RuntimeException ignored) {
                return null;
            }
        }

        @Nullable
        Rect2i getSuggestionsRect(CommandSuggestions target) {
            Object list = getSuggestionsList(target);
            if (list == null || this.listRectField == null) return null;
            try {
                return this.listRectField.get(list) instanceof Rect2i rect ? rect : null;
            } catch (IllegalAccessException | RuntimeException ignored) {
                return null;
            }
        }

        @Nullable
        Suggestion firstSuggestion(CommandSuggestions target) {
            Object list = getSuggestionsList(target);
            if (list == null || this.listEntriesField == null) return null;
            try {
                Object entries = this.listEntriesField.get(list);
                if (entries instanceof List<?> values && !values.isEmpty() && values.getFirst() instanceof Suggestion first) {
                    return first;
                }
            } catch (IllegalAccessException | RuntimeException ignored) {
            }
            return null;
        }

        boolean scrollSuggestions(CommandSuggestions target, int vx, int vy, double clampedDelta, int lineLimit) {
            Object list = getSuggestionsList(target);
            if (list == null || this.listRectField == null || this.listEntriesField == null || this.listOffsetField == null) {
                return target.mouseScrolled(clampedDelta);
            }
            try {
                if (!(this.listRectField.get(list) instanceof Rect2i rect) || !rect.contains(vx, vy)) {
                    return false;
                }
                if (!(this.listEntriesField.get(list) instanceof List<?> entries)) {
                    return false;
                }
                int maxOffset = Math.max(entries.size() - lineLimit, 0);
                int currentOffset = this.listOffsetField.getInt(list);
                this.listOffsetField.setInt(list, Mth.clamp((int) (currentOffset - clampedDelta), 0, maxOffset));
                return true;
            } catch (IllegalAccessException | RuntimeException ignored) {
                return false;
            }
        }

        void clampUsage(CommandSuggestions target, int virtualWidth, int margin) {
            if (this.commandUsagePosField == null || this.commandUsageWidthField == null) return;
            try {
                int maxWidth = Math.max(10, virtualWidth - margin * 2 - 2);
                int width = Math.min(this.commandUsageWidthField.getInt(target), maxWidth);
                int pos = this.commandUsagePosField.getInt(target);
                int maxPos = Math.max(margin, virtualWidth - width - margin - 1);
                this.commandUsageWidthField.setInt(target, width);
                this.commandUsagePosField.setInt(target, Mth.clamp(pos, margin + 1, maxPos));
            } catch (IllegalAccessException | RuntimeException ignored) {
            }
        }

        boolean hasParseState(CommandSuggestions target) {
            if (this.currentParseField != null) {
                try {
                    if (this.currentParseField.get(target) != null) return true;
                } catch (IllegalAccessException | RuntimeException ignored) {
                }
            }
            if (this.commandUsageField != null) {
                try {
                    if (this.commandUsageField.get(target) instanceof List<?> usage && !usage.isEmpty()) {
                        return true;
                    }
                } catch (IllegalAccessException | RuntimeException ignored) {
                }
            }
            return false;
        }

        void clearCommandState(CommandSuggestions target) {
            try {
                if (this.currentParseField != null) this.currentParseField.set(target, (ParseResults<SharedSuggestionProvider>) null);
                if (this.pendingSuggestionsField != null) this.pendingSuggestionsField.set(target, (CompletableFuture<?>) null);
                if (this.suggestionsField != null) this.suggestionsField.set(target, null);
                if (this.commandUsageField != null && this.commandUsageField.get(target) instanceof List<?> usage) {
                    usage.clear();
                }
            } catch (IllegalAccessException | RuntimeException ignored) {
            }
        }
    }
}
