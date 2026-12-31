package dev.mediachat.client;

import com.lowdragmc.lowdraglib2.gui.holder.ModularUIScreen;
import com.lowdragmc.lowdraglib2.gui.ui.ModularUI;
import com.lowdragmc.lowdraglib2.gui.ui.UI;
import com.lowdragmc.lowdraglib2.gui.ui.UIElement;
import com.lowdragmc.lowdraglib2.utils.XmlUtils;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.blaze3d.systems.RenderSystem;
import dev.mediachat.client.ChatMenus.Setting;
import dev.mediachat.client.MediaPicker.CustomItem;
import dev.mediachat.client.MediaPicker.CustomPack;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.network.chat.Style;
import net.minecraft.util.FormattedCharSequence;
import dev.mediachat.client.InlineEmoji.Span;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import org.lwjgl.glfw.GLFW;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static dev.mediachat.client.InventoryStyle.*;

public final class ChatPreview extends ModularUIScreen {
    private enum Popup { NONE, MENU, CHANNELS, PERMISSION, PICKER, ATTACH, PHOTO, DIRECT, GROUPS, REACTION, PERSON, MESSAGE_MENU }
    private record Box(int x, int y, int w, int h) {
        int right() { return x + w; }
        int bottom() { return y + h; }
        Box clippedTo(Box area) {
            int top = Math.max(y, area.y);
            return new Box(x, top, w, Math.max(0, Math.min(bottom(), area.bottom()) - top));
        }
        boolean contains(double mx, double my) {
            return mx >= x && mx < right() && my >= y && my < bottom();
        }
    }
    private record Target(Box bounds, Runnable action) {}
    private record SenderTarget(Box bounds, Message message, boolean own) {}
    private record MenuAction(String label, boolean accent, Runnable action) {}
    private record Reply(String id, String senderName, String text) {}
    private record PlayerInfo(boolean available, boolean online, String serverName, boolean hasStats,
                              long playtimeSec, int sessionsCount, int deaths) {
        static final PlayerInfo UNAVAILABLE = new PlayerInfo(false, false, "", false, 0, 0, 0);
    }
    private record SystemLine(Box bounds, FormattedCharSequence text, boolean isPrivate) {}
    private record PendingUpload(String mediaId, String channelId, String name, int width, int height) {}
    private record MessageMedia(String kind, String refId, String packId, String packName,
                                String ownerName, String name, boolean official, int width, int height) {
        boolean isImage() { return kind.equals("image"); }
        boolean isPackSticker() { return kind.equals("pack_sticker"); }
        boolean isPackEmoji() { return kind.equals("pack_emoji"); }
        boolean isPackMedia() { return isPackSticker() || isPackEmoji(); }
        String imagePath() { return "/api/chat/media/" + refId; }
        String imageCacheKey() { return "media:" + refId; }
        String packPath(String channelId, String messageId) {
            return "/api/chat/pack-items/" + encode(refId)
                    + "?channelId=" + encode(channelId)
                    + "&messageId=" + encode(messageId);
        }
        String packCacheKey(String channelId, String messageId) {
            return "packmsg:" + refId + ":" + channelId + ":" + messageId;
        }
        private static String encode(String value) {
            return URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8);
        }
    }
    private record Sender(String id, String avatar, String skin, UUID profileId, String minecraftName, String handle) {
        static final Sender UNKNOWN = new Sender("", "", "", null, "", "");

        String label(String fallback) {
            String name = minecraftName.isEmpty() ? fallback : minecraftName;
            return handle.isEmpty() ? name : name + " @" + handle;
        }
    }
    private record Message(int avatar, String text, String image, String id, String clientId,
                           String author, MessageMedia media, boolean pending, List<Span<MessageMedia>> inline,
                           Sender sender, long createdAt, String replyToId, Reply reply) {
        String header() { return sender.label(author.isEmpty() ? NAMES[avatar] : author) + ":"; }
    }
    private record Reaction(String emoji, int count, boolean mine) {}
    private record ReactionChoice(String key, String glyph, String label) {}
    private static final List<ReactionChoice> REACTION_CHOICES = List.of(
            new ReactionChoice(":heart:", ":красное_сердце:", "Сердце"),
            new ReactionChoice(":smile:", ":улыбка:", "Улыбка"),
            new ReactionChoice(":laugh:", ":смех:", "Смех"),
            new ReactionChoice(":surprised:", ":удивление:", "Удивление"),
            new ReactionChoice(":sad:", ":грусть:", "Грусть"),
            new ReactionChoice(":angry:", ":злость:", "Злость"));
    private static final ResourceLocation INLINE_FONT = ResourceLocation.fromNamespaceAndPath("mediachat", "inline");
    private static final int INLINE_BASE = 0xe200;
    private record MessageMetrics(List<net.minecraft.util.FormattedCharSequence> lines, int iconWidth,
                                  String waterUri, int mediaButtonHeight, boolean linkAttachment,
                                  ChatImageCache.Entry readyImage, int imageDrawW, int imageDrawH,
                                  boolean packVisible, int richHeight, int extra, int height, String replyText) {}
    private static final String[] NAMES = {"Runa", "Skye", "Timber", "Вы"};
    private static final int[] COLORS = {0xffbc76, 0xb9c0ff, 0x83ead1, 0xffafd0};
    private static final int GOLD = 0xffcf76;
    private static final int MUTED = 0xadc2cf;
    private static final int WHITE = 0xf3f6fa;
    private static final int LINE = 10;
    private static final int ROW = 30;
    private static final int DEFAULT_PANEL_WIDTH = 360;
    private static final int DEFAULT_PANEL_HEIGHT = 212;
    private static final int PRIVATE_SYSTEM_COLOR = 0x9aa3ae;
    private static final int SERVICE_BAR_COLOR = 0x88adc2cf;
    private static final int SERVICE_LABEL_COLOR = 0x9fb4c4;
    private static final int HISTORY_PAGE_SIZE = 60;
    private static final int HISTORY_TOP_BAR = 18;
    private static final int HISTORY_SCROLLBAR_W = 8;
    private static final int HISTORY_AUTOLOAD_MARGIN = 24;
    private static final long LIVE_FALLBACK_REFRESH_MS = 30_000L;
    private static final long FALLBACK_REFRESH_MS = 2_000L;
    private static final long MESSAGE_APPEAR_NS = 180_000_000L;
    private static final long PLAYER_INFO_TTL_MS = 30_000L;
    private static final long PLAYER_INFO_RETRY_MS = 15_000L;
    private static final int UNREAD_DIVIDER_H = 12;
    private static final Pattern MENTION_PATTERN = Pattern.compile("@([A-Za-z0-9_]{3,16})");

    private static final class Chat {
        String title;
        String remoteId;
        String kind = "";
        long channelGen;
        ChatMenus.Group group;
        boolean isGroup;
        boolean isOwner;
        String access = "invite";
        boolean fullHistory = true;
        int memberCount;
        int requestCount;
        boolean openedPhotos;
        final String icon;
        final List<Message> messages;
        final Map<String, List<Reaction>> reactions = new HashMap<>();
        final Map<String, Long> arriving = new HashMap<>();
        boolean historyInitialized;
        boolean hasMoreHistory;
        boolean historyLoading;
        String historyCursor;
        String newerHistoryCursor = "";
        boolean newerHistoryLoading;
        String historyError = "";
        String time;
        String draft = "";
        final InlineEmoji<MessageMedia> emoji = new InlineEmoji<>();
        int unread;
        int scroll;
        String firstUnreadId = "";
        String lastReadId = "";
        String readTargetId = "";
        String readQueuedId = "";
        boolean readPending;
        long readRetryAtMs;
        boolean initialJumpDone;
        String pendingScrollId = "";
        String aroundLoadingId = "";

        Chat(String title, String icon, String time, int unread, Message... messages) {
            this.title = title;
            this.icon = icon;
            this.time = time;
            this.unread = unread;
            this.messages = new ArrayList<>(List.of(messages));
            this.remoteId = icon.equals("server") && title.equals("Общий") ? "global" : "";
            this.kind = icon.equals("server") ? (title.equals("Общий") ? "global" : "server") : "";
        }

        String channelKind() {
            if (!kind.isEmpty()) return kind;
            if (isGroup || group != null) return "group";
            if (!remoteId.isEmpty()) return remoteId.startsWith("group:") ? "group" : "dm";
            return "server";
        }

        void resetMessages(boolean clearDraft) {
            channelGen++;
            messages.clear();
            reactions.clear();
            arriving.clear();
            historyInitialized = false;
            hasMoreHistory = false;
            historyLoading = false;
            historyCursor = null;
            newerHistoryCursor = "";
            newerHistoryLoading = false;
            historyError = "";
            time = "";
            unread = 0;
            scroll = 0;
            firstUnreadId = "";
            lastReadId = "";
            readTargetId = "";
            readQueuedId = "";
            readPending = false;
            readRetryAtMs = 0L;
            initialJumpDone = false;
            pendingScrollId = "";
            aroundLoadingId = "";
            kind = "";
            openedPhotos = false;
            if (clearDraft) {
                draft = "";
                emoji.clear();
            }
        }

        String preview() {
            if (!draft.isBlank()) return "Черновик: " + draft;
            if (messages.isEmpty()) return isGroup || group != null ? "Группа создана" : "Нет сообщений";
            Message last = messages.getLast();
            String body = !last.text.isBlank() ? last.text : last.media != null ? switch (last.media.kind()) {
                case "image" -> "Изображение";
                case "pack_sticker" -> "Стикер";
                case "pack_emoji" -> "Эмодзи";
                default -> "Вложение";
            } : switch (last.image) {
                case "gallery" -> "Фотографии";
                case "hidden", "fox" -> "Стикер";
                default -> last.image.startsWith("sticker/") ? "Стикер" : "Эмодзи";
            };
            return (last.author.isEmpty() ? NAMES[last.avatar] : last.author) + ": " + body;
        }
    }

    private final Screen parent;
    private final ItemStack serverIcon = new ItemStack(Items.GRASS_BLOCK);
    private final ItemStack editIcon = new ItemStack(Items.FEATHER);
    private final Map<String, UIElement> elements = new HashMap<>();
    private final List<Target> targets = new ArrayList<>();
    private final List<Target> messageTargets = new ArrayList<>();
    private final List<SenderTarget> senderTargets = new ArrayList<>();
    private final List<SystemLine> systemLines = new ArrayList<>();
    private final Map<String, PlayerInfo> playerInfos = new HashMap<>();
    private final Map<String, Long> playerInfoRequested = new HashMap<>();
    private ChatHud.Notice pendingNotice;
    private Message menuMessage;
    private int menuX, menuY;
    private Message replyTarget;
    private final ChatPlayerPicker directPicker;
    private List<JsonObject> publicGroups = List.of();
    private int groupsScroll;
    private final Chat local = new Chat("Сервер", "server", "", 0);
    private final Chat global = new Chat("Общий", "server", "", 0);
    private final List<Chat> conversations = new ArrayList<>();
    private final boolean separateChannels;
    private final boolean unifiedChat;
    private boolean localAvailable;
    private boolean globalAvailable = true;
    private boolean userSelectedServer;
    private String serverStatus = "legacy";
    private Chat managingChat;
    private Chat current;
    private Chat server;
    private EditBox input;
    private ChatVanillaBridge vanilla;
    private long systemEpoch = -1;
    private long systemSequence = -1;
    private List<ChatVanillaBridge.SystemMessage> systemMessages = List.of();
    private int draftScroll;
    private record DraftIcon(int start, int end, MessageMedia media) {}
    private Popup popup = Popup.NONE;
    private final MediaPicker picker = new MediaPicker(
            this::sendCustomItem,
            this::toggleCollectPack,
            () -> popup = Popup.NONE);
    private final ChatMenus menus;
    private final Set<String> trustedPackIds = new HashSet<>();
    private final Map<String, String> packItemRevisions = new HashMap<>();
    private final Set<String> allowedPackIds = new HashSet<>();
    private final Set<String> allowedMessageIds = new HashSet<>();
    private boolean canViewPacks = true;
    private boolean canAddPacks;
    private boolean packsPending;
    private long nextPacksRefresh;
    private MessageMedia permissionMedia;
    private String permissionMessageId = "";
    private PendingUpload pendingUpload;
    private boolean uploadingMedia;
    private String statusText = "";
    private long statusUntilMs;
    private String photo = "lake";
    private String photoCacheKey;
    private String photoTitle = "";
    private String playerName = "Вы";
    private Sender playerSender = Sender.UNKNOWN;
    private Message reactionMessage;
    private Message personMessage;
    private int personX, personY;
    private boolean reactionPending;
    private int maxScroll, listScroll, customWidth, customHeight, lastHistoryAreaH;
    private Box historyTrackBox;
    private Box jumpBottomBox;
    private boolean expanded, dragging, scrolling, historyScrolling, showOnce, allowPack, listing, refreshPending, refreshQueued, attachLink;
    private boolean screenClosed;
    private long sessionEpoch;
    private ChatNetwork.SessionStamp activeSession = new ChatNetwork.SessionStamp(null, null);
    private ChatNetwork.SessionStamp revokedSession;
    private long nextRefresh;
    private int mouseX, mouseY;
    private final ClientEvents.ChatListener eventListener = new ClientEvents.ChatListener() {
        @Override
        public void onChatInvalidated(String channelId, String action) {
            if (!screenClosed && syncSession()) requestRefresh();
        }

        @Override
        public void onResync() {
            if (!screenClosed && syncSession()) requestRefresh();
        }
    };

    public ChatPreview(Screen parent) {
        this(parent, 2, false);
    }

    ChatPreview(Screen parent, int serverCount, boolean unifiedChat) {
        super(ModularUI.of(UI.of(Objects.requireNonNull(XmlUtils.loadXml(
                ResourceLocation.fromNamespaceAndPath("mediachat", "ui/chat.xml"))))), Component.literal("MediaChat"));
        this.parent = parent;
        this.directPicker = new ChatPlayerPicker(
                false,
                ChatNetwork::searchPlayers,
                this::isPlayerPickerSessionCurrent,
                this::handlePlayerPickerError,
                this::startDirect);
        this.menus = new ChatMenus(
                this::closeMenu,
                this::saveGroup,
                ChatNetwork::searchPlayers,
                this::isPlayerPickerSessionCurrent,
                this::handlePlayerPickerError);
        separateChannels = serverCount > 1 && !unifiedChat;
        this.unifiedChat = unifiedChat;
        current = server = global;
        for (UIElement element : modularUI.ui.rootElement.getFlattenChildren()) {
            if (!element.getId().isEmpty()) elements.put(element.getId(), element);
        }
        elements.get("conversations").setDisplay(false);
        picker.setItemAction(this::editPackItem);
    }

    @Override
    public void init() {
        layoutPanel();
        super.init();
        if (input != null) current.draft = input.getValue();
        input = new EditBox(font, 0, 0, 100, 12, Component.literal("Сообщение"));
        input.setBordered(false);
        input.setMaxLength(2000);
        input.setFocused(true);
        input.setValue(current.draft);
        vanilla = new ChatVanillaBridge(minecraft, this, input, font);
        screenClosed = false;
        syncSession();
        ClientEvents.setChatListener(eventListener);
        refresh();
        refreshPacks(true);
    }

    private boolean syncSession() {
        ChatNetwork.SessionStamp now = ChatNetwork.sessionStamp();
        if (!Objects.equals(now, activeSession)) {
            boolean hadData = !local.messages.isEmpty() || !global.messages.isEmpty()
                    || !conversations.isEmpty() || !publicGroups.isEmpty() || directPicker.isOpen()
                    || pendingUpload != null || !trustedPackIds.isEmpty();
            activeSession = now;
            sessionEpoch++;
            refreshPending = false;
            refreshQueued = false;
            packsPending = false;
            uploadingMedia = false;
            resetAllChatData(false);
            ChatImageCache.ensureSession();
            if (!now.equals(revokedSession)) revokedSession = null;
            if (hadData && !now.valid()) setStatus("Сеанс завершен", 4000);
            if (now.valid() && !now.equals(revokedSession)) {
                nextRefresh = 0L;
                nextPacksRefresh = 0L;
            }
        }
        return activeSession.valid() && !activeSession.equals(revokedSession);
    }

    private boolean isRequestCurrent(long expectedEpoch, ChatNetwork.SessionStamp expectedSession) {
        return !screenClosed
                && expectedEpoch == sessionEpoch
                && expectedSession != null
                && expectedSession.valid()
                && expectedSession.equals(ChatNetwork.sessionStamp())
                && !expectedSession.equals(revokedSession);
    }

    private boolean isChannelRequestCurrent(long expectedEpoch, ChatNetwork.SessionStamp expectedSession,
                                            Chat target, String channelId, long expectedChannelGen) {
        return isRequestCurrent(expectedEpoch, expectedSession)
                && target != null
                && expectedChannelGen == target.channelGen
                && channelId != null
                && !channelId.isEmpty()
                && channelId.equals(target.remoteId)
                && (target == local ? localAvailable : target == global ? globalAvailable : conversations.contains(target));
    }

    private boolean isPlayerPickerSessionCurrent() {
        return !screenClosed
                && activeSession != null
                && activeSession.valid()
                && activeSession.equals(ChatNetwork.sessionStamp())
                && !activeSession.equals(revokedSession);
    }

    private void handlePlayerPickerError(Throwable failure) {
        if (ChatNetwork.statusCode(failure) == 401 && activeSession != null && activeSession.valid()) {
            revokeCurrentSession(activeSession, "Сеанс отозван. Войдите снова");
        }
    }

    private boolean handleGlobalAuthFailure(Throwable failure, long expectedEpoch, ChatNetwork.SessionStamp expectedSession) {
        if (!isRequestCurrent(expectedEpoch, expectedSession)) return true;
        if (ChatNetwork.statusCode(failure) == 401) {
            revokeCurrentSession(expectedSession, "Сеанс отозван. Войдите снова");
            return true;
        }
        return false;
    }

    private void revokeCurrentSession(ChatNetwork.SessionStamp session, String message) {
        revokedSession = session;
        sessionEpoch++;
        refreshPending = false;
        refreshQueued = false;
        packsPending = false;
        uploadingMedia = false;
        resetAllChatData(true);
        ChatImageCache.clear();
        setStatus(message, 0);
    }

    private void resetAllChatData(boolean clearDrafts) {
        local.resetMessages(clearDrafts);
        local.remoteId = "";
        local.title = "Сервер";
        local.kind = "server";
        global.resetMessages(clearDrafts);
        global.remoteId = "global";
        global.title = "Общий";
        global.kind = "global";
        for (Chat chat : conversations) chat.resetMessages(clearDrafts);
        conversations.clear();
        directPicker.cancel();
        menus.cancelPendingSearch();
        publicGroups = List.of();
        groupsScroll = 0;
        localAvailable = false;
        globalAvailable = true;
        userSelectedServer = false;
        serverStatus = "legacy";
        managingChat = null;
        current = server = global;
        if (input != null) input.setValue(clearDrafts ? "" : current.draft);
        trustedPackIds.clear();
        packItemRevisions.clear();
        allowedPackIds.clear();
        allowedMessageIds.clear();
        canViewPacks = false;
        canAddPacks = false;
        picker.setCustomPacks(false, false, List.of());
        permissionMedia = null;
        permissionMessageId = "";
        pendingUpload = null;
        ChatMediaInput.setMaxImageBytes(ChatMediaInput.DEFAULT_MAX_IMAGE_BYTES);
        photo = "lake";
        photoCacheKey = null;
        photoTitle = "";
        playerName = "Вы";
        playerSender = Sender.UNKNOWN;
        reactionMessage = null;
        reactionPending = false;
        menuMessage = null;
        replyTarget = null;
        pendingNotice = null;
        playerInfos.clear();
        playerInfoRequested.clear();
        messageTargets.clear();
        senderTargets.clear();
        packItemPending = false;
        maxScroll = 0;
        listScroll = 0;
        historyTrackBox = null;
        jumpBottomBox = null;
        historyScrolling = false;
        showOnce = false;
        allowPack = false;
        attachLink = false;
        popup = Popup.NONE;
        nextRefresh = 0L;
        nextPacksRefresh = 0L;
    }

    private void requestRefresh() {
        if (!syncSession()) return;
        if (refreshPending) {
            refreshQueued = true;
            return;
        }
        refresh();
    }

    private void setStatus(String text, long durationMs) {
        statusText = text == null ? "" : text;
        statusUntilMs = durationMs <= 0 ? 0 : System.currentTimeMillis() + durationMs;
    }

    private void refreshPacks(boolean force) {
        if (!syncSession() || packsPending) return;
        long now = System.currentTimeMillis();
        if (!force && now < nextPacksRefresh) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        packsPending = true;
        nextPacksRefresh = now + 15_000L;
        ChatNetwork.packs().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            packsPending = false;
            try {
                canViewPacks = !result.has("canViewPacks") || result.get("canViewPacks").getAsBoolean();
                canAddPacks = result.has("canAddPacks") && result.get("canAddPacks").getAsBoolean();
                List<CustomPack> packs = new ArrayList<>();
                trustedPackIds.clear();
                packItemRevisions.clear();
                if (result.has("packs")) {
                    for (JsonElement element : result.getAsJsonArray("packs")) {
                        JsonObject obj = element.getAsJsonObject();
                        String packId = obj.get("id").getAsString();
                        boolean sticker = obj.get("kind").getAsString().equals("sticker");
                        boolean official = obj.get("official").getAsBoolean();
                        boolean visible = obj.get("visible").getAsBoolean();
                        boolean trusted = obj.get("trusted").getAsBoolean();
                        boolean added = obj.get("added").getAsBoolean();
                        if (trusted || official) trustedPackIds.add(packId);
                        List<CustomItem> items = new ArrayList<>();
                        if (obj.has("items")) {
                            for (JsonElement itemEl : obj.getAsJsonArray("items")) {
                                JsonObject itemObj = itemEl.getAsJsonObject();
                                String itemId = itemObj.get("id").getAsString();
                                String revision = jsonString(itemObj, "revision", "");
                                packItemRevisions.put(itemId, revision);
                                items.add(new CustomItem(
                                        itemId,
                                        packId,
                                        itemObj.get("name").getAsString(),
                                        itemObj.get("url").getAsString(),
                                        revision,
                                        official,
                                        sticker,
                                        jsonBool(itemObj, "hidden")));
                            }
                        }
                        packs.add(new CustomPack(
                                packId,
                                obj.get("name").getAsString(),
                                obj.get("ownerName").getAsString(),
                                sticker,
                                official,
                                visible,
                                trusted,
                                added,
                                obj.get("itemCount").getAsInt(),
                                items,
                                jsonBool(obj, "canEdit"),
                                jsonInt(obj, "used", 0),
                                jsonBool(obj, "canExceed") ? 0 : jsonInt(obj, "limit", 0)));
                    }
                }
                picker.setCustomPacks(canViewPacks, canAddPacks, packs);
            } catch (RuntimeException ignored) {}
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                packsPending = false;
                if (ChatNetwork.statusCode(error) == 403) {
                    canViewPacks = false;
                    canAddPacks = false;
                    trustedPackIds.clear();
                    packItemRevisions.clear();
                    picker.setCustomPacks(false, false, List.of());
                }
            });
            return null;
        });
    }

    private void toggleCollectPack(String packId, boolean added) {
        if (!syncSession()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.collectPack(packId, added).thenAccept(ignored -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            setStatus(added ? "Набор добавлен" : "Набор убран", 3000);
            refreshPacks(true);
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось обновить набор"), 4500);
            });
            return null;
        });
    }

    private boolean packItemPending;

    private void editPackItem(String packId, String itemId, String action, String targetPackId) {
        if (!syncSession() || packItemPending) return;
        packItemPending = true;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.editPackItem(packId, itemId, action, targetPackId).whenComplete((result, error) -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            packItemPending = false;
            if (error == null) {
                setStatus("Набор обновлен", 2500);
                refreshPacks(true);
            } else if (!handleGlobalAuthFailure(error, epoch, stamp)) {
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось изменить стикер"), 4500);
            }
        }));
    }

    private void refresh() {
        if (!syncSession() || refreshPending) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        refreshPending = true;
        ChatNetwork.list().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            refreshPending = false;
            try {
                JsonObject user = result.getAsJsonObject("user");
                playerName = user.get("name").getAsString();
                playerSender = new Sender(jsonString(user, "id", ""), jsonString(user, "avatarUrl", ""),
                        user.has("look") ? jsonString(user.getAsJsonObject("look"), "skin", "") : "", null,
                        jsonString(user, "minecraftName", ""), jsonString(user, "handle", ""));
                ChatHud.setSelf(playerSender.id(), playerSender.handle(), playerSender.minecraftName(), playerName);
                serverStatus = jsonString(result, "serverStatus", "legacy");
                if (result.has("chatMediaMaxBytes") && result.get("chatMediaMaxBytes").isJsonPrimitive()) {
                    try {
                        long maxBytes = result.get("chatMediaMaxBytes").getAsLong();
                        if (maxBytes > 0) ChatMediaInput.setMaxImageBytes(maxBytes);
                    } catch (RuntimeException ignored) {}
                }
                boolean sawLocal = false;
                boolean sawGlobal = false;
                Set<String> seenConversations = new HashSet<>();
                for (JsonElement element : result.getAsJsonArray("channels")) {
                    JsonObject entry = element.getAsJsonObject();
                    JsonObject channel = entry.getAsJsonObject("channel");
                    String id = channel.get("id").getAsString();
                    String kind = channel.get("kind").getAsString();
                    String title = channel.get("title").getAsString();
                    Chat target;
                    boolean resetTarget = false;
                    if (kind.equals("server")) {
                        sawLocal = true;
                        target = local;
                        if (!local.remoteId.equals(id)) {
                            if (!local.remoteId.isEmpty() && pendingUpload != null
                                    && pendingUpload.channelId().equals(local.remoteId)) {
                                clearPendingUpload(true);
                            }
                            resetTarget = true;
                            local.resetMessages(false);
                        }
                        target.kind = "server";
                    } else if (kind.equals("global")) {
                        sawGlobal = true;
                        target = global;
                        target.kind = "global";
                        if (!global.remoteId.equals(id)) {
                            resetTarget = true;
                            global.resetMessages(false);
                            global.kind = "global";
                        }
                    } else {
                        seenConversations.add(id);
                        target = conversations.stream().filter(chat -> id.equals(chat.remoteId)).findFirst().orElse(null);
                        if (target == null) {
                            target = new Chat(title, kind.equals("group") ? "group" : "avatar0", "", 0);
                            conversations.add(target);
                            resetTarget = true;
                        }
                        if (kind.equals("group")) {
                            target.isGroup = true;
                            target.isOwner = channel.has("isOwner") && channel.get("isOwner").getAsBoolean();
                            target.access = jsonString(channel, "access", "invite");
                            boolean nextFullHistory = !channel.has("fullHistory") || channel.get("fullHistory").getAsBoolean();
                            if (target.fullHistory && !nextFullHistory) {
                                resetTarget = true;
                                target.resetMessages(false);
                            }
                            target.fullHistory = nextFullHistory;
                            target.memberCount = jsonInt(channel, "memberCount", target.memberCount);
                            target.requestCount = jsonInt(channel, "requestCount", 0);
                            int icon = target.group != null ? target.group.icon() : 0;
                            target.group = new ChatMenus.Group(title, icon, accessFromString(target.access),
                                    target.fullHistory, target.group != null ? target.group.players() : Set.of());
                        }
                    }
                    target.remoteId = id;
                    target.title = title;
                    target.kind = kind;
                    String snapshotLastRead = jsonString(channel, "lastReadId", "");
                    String snapshotFirstUnread = jsonString(channel, "firstUnreadId", "");
                    boolean hasSnapshotUnread = channel.has("unreadCount") && !channel.get("unreadCount").isJsonNull();
                    int snapshotUnread = hasSnapshotUnread ? Math.max(0, jsonInt(channel, "unreadCount", 0)) : 0;
                    mergeSnapshot(target, entry.getAsJsonArray("messages"), resetTarget || !target.historyInitialized);
                    applySnapshotReadState(target, snapshotLastRead, snapshotFirstUnread, snapshotUnread, hasSnapshotUnread);
                }
                localAvailable = sawLocal;
                globalAvailable = sawGlobal || !sawLocal;
                if (!sawLocal) {
                    if (!local.remoteId.isEmpty() && pendingUpload != null && pendingUpload.channelId().equals(local.remoteId)) {
                        clearPendingUpload(true);
                    }
                    local.remoteId = "";
                    local.resetMessages(false);
                    if (server == local) server = global;
                    if (current == local) {
                        current = global;
                        input.setValue(current.draft);
                    }
                } else if (!unifiedChat && !userSelectedServer && current == global && server == global) {
                    current = server = local;
                    input.setValue(current.draft);
                }
                for (var iterator = conversations.iterator(); iterator.hasNext(); ) {
                    Chat chat = iterator.next();
                    if (!chat.remoteId.isEmpty() && !seenConversations.contains(chat.remoteId)) {
                        if (pendingUpload != null && pendingUpload.channelId().equals(chat.remoteId)) {
                            clearPendingUpload(false);
                        }
                        chat.resetMessages(true);
                        iterator.remove();
                    }
                }
                if (!listing && current != local && current != global && !seenConversations.contains(current.remoteId)) {
                    current = server;
                    input.setValue(current.draft);
                    showList(true);
                }
            } catch (RuntimeException ignored) {
            }
            if (!listing && isRequestCurrent(epoch, stamp) && current.historyInitialized
                    && !current.initialJumpDone) {
                current.initialJumpDone = true;
                if (current.unread > 0 && !current.firstUnreadId.isEmpty()) {
                    jumpToMessage(current, current.firstUnreadId);
                }
            }
            if (pendingNotice != null && isRequestCurrent(epoch, stamp)) {
                ChatHud.Notice notice = pendingNotice;
                pendingNotice = null;
                if (!openNoticeNow(notice)) {
                    if (refreshQueued) pendingNotice = notice;
                    else setStatus("Чат недоступен", 3500);
                }
            }
            if (refreshQueued && isRequestCurrent(epoch, stamp)) {
                refreshQueued = false;
                refresh();
            }
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                refreshPending = false;
                if (ChatNetwork.statusCode(error) == 403) {
                    refreshQueued = false;
                    sessionEpoch++;
                    resetAllChatData(true);
                    ChatImageCache.clear();
                    setStatus("Нет доступа к чату", 0);
                    nextRefresh = System.currentTimeMillis() + 5_000L;
                    return;
                }
                if (refreshQueued) {
                    refreshQueued = false;
                    nextRefresh = Math.min(nextRefresh, System.currentTimeMillis() + 500L);
                }
            });
            return null;
        });
    }

    private void loadOlderHistory(Chat target) {
        if (!syncSession() || target == null || target.remoteId.isEmpty()
                || !target.hasMoreHistory || target.historyLoading) {
            return;
        }
        String cursor = target.historyCursor != null ? target.historyCursor : firstServerId(target.messages);
        if (cursor == null || cursor.isEmpty()) {
            target.hasMoreHistory = false;
            return;
        }
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        target.historyLoading = true;
        target.historyError = "";
        ChatNetwork.history(channelId, cursor).thenAccept(result -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            target.historyLoading = false;
            try {
                JsonArray rows = result.getAsJsonArray("messages");
                Boolean serverHasMore = result.has("hasMore") && !result.get("hasMore").isJsonNull()
                        ? result.get("hasMore").getAsBoolean() : null;
                String serverNextBefore = result.has("nextBefore") && !result.get("nextBefore").isJsonNull()
                        ? result.get("nextBefore").getAsString() : null;
                prependHistoryPage(target, rows, serverHasMore, serverNextBefore);
            } catch (RuntimeException ignored) {
                target.historyError = "Ошибка загрузки истории";
            }
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                target.historyLoading = false;
                int status = ChatNetwork.statusCode(error);
                if (status == 403 || status == 404) {
                    target.resetMessages(false);
                    setStatus("Нет доступа к истории канала", 4500);
                    requestRefresh();
                } else if (status == 400) {
                    target.historyCursor = null;
                    target.historyError = "Не удалось загрузить историю";
                } else {
                    target.historyError = "Ошибка загрузки истории";
                }
            });
            return null;
        });
    }

    private static void applySnapshotReadState(Chat target, String snapshotLastRead, String snapshotFirstUnread,
                                               int snapshotUnread, boolean hasSnapshotUnread) {
        String snapLast = snapshotLastRead == null ? "" : snapshotLastRead;
        if (target.readPending || snapLast.isEmpty() && !target.lastReadId.isEmpty()) return;
        int snapshotIndex = indexOfMessage(target.messages, snapLast);
        if (snapshotIndex >= 0 && indexOfMessage(target.messages, target.lastReadId) > snapshotIndex) return;
        target.lastReadId = snapLast;
        target.firstUnreadId = snapshotFirstUnread == null ? "" : snapshotFirstUnread;
        if (hasSnapshotUnread) target.unread = Math.max(0, snapshotUnread);
    }

    private static boolean isNewerMessageId(Chat target, String candidate, String reference) {
        if (candidate == null || candidate.isEmpty()) return false;
        if (reference == null || reference.isEmpty()) return true;
        if (candidate.equals(reference)) return false;
        int candidateIndex = indexOfMessage(target.messages, candidate);
        int referenceIndex = indexOfMessage(target.messages, reference);
        if (candidateIndex < 0) return false;
        if (referenceIndex < 0) return true;
        return candidateIndex > referenceIndex;
    }

    private static int indexOfMessage(List<Message> messages, String id) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            if (!messages.get(i).id.isEmpty() && messages.get(i).id.equals(id)) return i;
        }
        return -1;
    }

    private void jumpToMessage(Chat target, String messageId) {
        if (target == null || messageId == null || messageId.isEmpty()) return;
        target.pendingScrollId = messageId;
        if (indexOfMessage(target.messages, messageId) < 0 && target.historyInitialized) {
            loadAroundHistory(target, messageId);
        }
    }

    private void loadAroundHistory(Chat target, String messageId) {
        if (!syncSession() || target == null || target.remoteId.isEmpty() || messageId == null || messageId.isEmpty()
                || !target.aroundLoadingId.isEmpty() || target.historyLoading || target.newerHistoryLoading) {
            return;
        }
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        target.aroundLoadingId = messageId;
        ChatNetwork.historyAround(channelId, messageId).thenAccept(result -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            if (messageId.equals(target.aroundLoadingId)) target.aroundLoadingId = "";
            try {
                JsonArray rows = result.getAsJsonArray("messages");
                Boolean serverHasMore = result.has("hasMore") && !result.get("hasMore").isJsonNull()
                        ? result.get("hasMore").getAsBoolean() : null;
                String serverNextBefore = result.has("nextBefore") && !result.get("nextBefore").isJsonNull()
                        ? result.get("nextBefore").getAsString() : null;
                applyAnchorPage(target, rows, serverHasMore, serverNextBefore, messageId);
                String last = lastServerId(target.messages);
                target.newerHistoryCursor = result.has("hasNewer") && result.get("hasNewer").getAsBoolean() && last != null
                        ? last : "";
                ChatHud.observeChannel(minecraft, target.remoteId, target.channelKind(), target.title, rows);
                target.pendingScrollId = messageId;
            } catch (RuntimeException ignored) {
                target.pendingScrollId = "";
                setStatus("Не удалось загрузить сообщение", 4000);
            }
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                if (messageId.equals(target.aroundLoadingId)) target.aroundLoadingId = "";
                target.pendingScrollId = "";
                int status = ChatNetwork.statusCode(error);
                if (status == 400 || status == 404) {
                    setStatus("Сообщение не найдено", 3500);
                    requestRefresh();
                } else {
                    setStatus(ChatMediaInput.friendlyError(error, "Не удалось загрузить сообщение"), 4000);
                }
            });
            return null;
        });
    }

    private void loadNewerHistory(Chat target) {
        if (!syncSession() || target.newerHistoryCursor.isEmpty() || target.newerHistoryLoading
                || !target.aroundLoadingId.isEmpty() || target.historyLoading) return;
        String cursor = target.newerHistoryCursor;
        String channelId = target.remoteId;
        long epoch = sessionEpoch, channelGen = target.channelGen;
        ChatNetwork.SessionStamp stamp = activeSession;
        target.newerHistoryLoading = true;
        ChatNetwork.historyAfter(channelId, cursor).whenComplete((result, failure) -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            target.newerHistoryLoading = false;
            if (failure != null) {
                if (!handleGlobalAuthFailure(failure, epoch, stamp)) setStatus("Не удалось загрузить историю", 3500);
                return;
            }
            JsonArray rows = result.getAsJsonArray("messages");
            if (rows == null) return;
            Set<String> pageIds = new HashSet<>();
            List<Message> newer = new ArrayList<>();
            for (JsonElement row : rows) {
                Message message = parseMessage(row.getAsJsonObject(), target.reactions);
                if (!message.id.isEmpty() && pageIds.add(message.id)) newer.add(message);
            }
            target.messages.removeIf(message -> pageIds.contains(message.id));
            int position = 0;
            while (position < target.messages.size() && !target.messages.get(position).id.equals(cursor)) position++;
            target.messages.addAll(Math.min(position + 1, target.messages.size()), newer);
            target.newerHistoryCursor = result.has("hasNewer") && result.get("hasNewer").getAsBoolean() && !newer.isEmpty()
                    ? newer.getLast().id : "";
            if (!newer.isEmpty()) target.pendingScrollId = newer.getFirst().id;
        }));
    }

    private void applyAnchorPage(Chat target, JsonArray rows, Boolean serverHasMore, String serverNextBefore,
                                 String anchorId) {
        List<Message> incoming = new ArrayList<>(rows.size());
        Map<String, List<Reaction>> incomingReactions = new HashMap<>();
        Set<String> incomingIds = new HashSet<>();
        Set<String> incomingClientIds = new HashSet<>();
        for (JsonElement item : rows) {
            Message msg = parseMessage(item.getAsJsonObject(), incomingReactions);
            if ((!msg.id.isEmpty() && !incomingIds.add(msg.id))
                    || (!msg.clientId.isEmpty() && !incomingClientIds.add(msg.clientId))) {
                continue;
            }
            incoming.add(msg);
        }
        List<Message> pendingLocal = new ArrayList<>();
        for (Message existing : target.messages) {
            if (existing.pending && existing.id.isEmpty()
                    && (existing.clientId.isEmpty() || !incomingClientIds.contains(existing.clientId))) {
                pendingLocal.add(existing);
            }
        }
        target.messages.clear();
        target.messages.addAll(incoming);
        target.messages.addAll(pendingLocal);
        target.reactions.clear();
        target.reactions.putAll(incomingReactions);
        target.historyInitialized = true;
        target.hasMoreHistory = serverHasMore != null ? serverHasMore : incoming.size() >= HISTORY_PAGE_SIZE;
        target.historyCursor = serverNextBefore != null && !serverNextBefore.isBlank()
                ? serverNextBefore : firstServerId(target.messages);
        target.historyError = "";
        target.time = target.messages.isEmpty() ? "" : "сейчас";
        target.pendingScrollId = anchorId;
        target.initialJumpDone = true;
    }

    private Chat findChannel(String channelId) {
        if (channelId == null || channelId.isEmpty()) return null;
        if (channelId.equals(local.remoteId)) return local;
        if (channelId.equals(global.remoteId)) return global;
        for (Chat chat : conversations) {
            if (channelId.equals(chat.remoteId)) return chat;
        }
        return null;
    }

    private void openNotice(ChatHud.Notice notice) {
        if (notice == null || !syncSession()) return;
        if (!openNoticeNow(notice)) {
            pendingNotice = notice;
            requestRefresh();
        }
    }

    private boolean openNoticeNow(ChatHud.Notice notice) {
        if (notice == null) return true;
        Chat target = findChannel(notice.channelId());
        if (target == null) return false;
        if (target == local && !localAvailable) return true;
        select(target, false);
        jumpToMessage(target, notice.messageId());
        return true;
    }

    private void requestRead(Chat target, String messageId) {
        if (!syncSession() || target == null || target.remoteId.isEmpty() || messageId == null || messageId.isEmpty()) return;
        if (target.unread == 0 && !target.lastReadId.isEmpty()) return;
        if (System.currentTimeMillis() < target.readRetryAtMs) return;
        if (!isNewerMessageId(target, messageId, target.lastReadId)) return;
        if (!isNewerMessageId(target, messageId, target.readTargetId)) return;
        target.readTargetId = messageId;
        if (target.readPending) {
            target.readQueuedId = messageId;
            return;
        }
        sendRead(target, messageId);
    }

    private void sendRead(Chat target, String messageId) {
        if (!syncSession() || target.remoteId.isEmpty() || messageId == null || messageId.isEmpty()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        target.readPending = true;
        ChatNetwork.read(channelId, messageId).thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp) || target.channelGen != channelGen) return;
            target.readPending = false;
            applyReadPosition(target, result, messageId);
            String queued = target.readQueuedId;
            target.readQueuedId = "";
            if (!queued.isEmpty() && isNewerMessageId(target, queued, target.lastReadId)) {
                target.readTargetId = queued;
                sendRead(target, queued);
            }
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (!isRequestCurrent(epoch, stamp) || target.channelGen != channelGen) return;
                target.readPending = false;
                target.readQueuedId = "";
                target.readTargetId = target.lastReadId;
                target.readRetryAtMs = System.currentTimeMillis() + 3_000L;
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
            });
            return null;
        });
    }

    private static void applyReadPosition(Chat target, JsonObject result, String fallbackId) {
        String serverLast = result.has("lastReadId") ? jsonString(result, "lastReadId", "") : "";
        if (!serverLast.isEmpty()) {
            target.lastReadId = serverLast;
        } else {
            if (isNewerMessageId(target, fallbackId, target.lastReadId)) target.lastReadId = fallbackId;
        }
        target.firstUnreadId = result.has("firstUnreadId") ? jsonString(result, "firstUnreadId", "") : "";
        if (result.has("unreadCount") && !result.get("unreadCount").isJsonNull()) {
            target.unread = Math.max(0, jsonInt(result, "unreadCount", 0));
        } else {
            target.unread = 0;
        }
        target.readTargetId = fallbackId;
    }

    private boolean mentionsMe(Message message) {
        if (message == null || message.pending || message.avatar == 3) return false;
        if (!message.sender.id().isEmpty() && message.sender.id().equals(playerSender.id())) return false;
        String text = message.text;
        if (text == null || text.indexOf('@') < 0) return false;
        String handle = playerSender.handle() == null ? "" : playerSender.handle().strip().toLowerCase(Locale.ROOT);
        while (handle.startsWith("@")) handle = handle.substring(1);
        String minecraftName = playerSender.minecraftName() == null ? ""
                : playerSender.minecraftName().strip().toLowerCase(Locale.ROOT);
        String name = playerName == null ? "" : playerName.strip().toLowerCase(Locale.ROOT);
        Matcher matcher = MENTION_PATTERN.matcher(text);
        while (matcher.find()) {
            String token = matcher.group(1).toLowerCase(Locale.ROOT);
            if (!handle.isEmpty() && handle.equals(token)) return true;
            if (!minecraftName.isEmpty() && minecraftName.equals(token)) return true;
            if (!name.isEmpty() && name.equals(token)) return true;
        }
        return false;
    }

    private static String replySender(Message message) {
        if (message == null) return "";
        if (!message.sender.minecraftName().isEmpty()) return message.sender.minecraftName();
        return message.author.isEmpty() ? "?" : message.author;
    }

    private static String replyBarLabel(Message message) {
        String body = message.text == null ? "" : message.text.strip().replaceAll("\\s+", " ");
        if (body.isEmpty()) body = tr("screen.mediachat.hud.attachment");
        if (body.length() > 90) body = body.substring(0, 87) + "…";
        return tr("screen.mediachat.hud.reply") + " " + replySender(message) + ": " + body;
    }

    private static String replyDisplay(Reply reply) {
        String who = reply.senderName() == null || reply.senderName().isBlank() ? "?" : reply.senderName();
        String text = reply.text() == null ? "" : reply.text().strip().replaceAll("\\s+", " ");
        if (text.isEmpty()) text = tr("screen.mediachat.hud.attachment");
        if (text.length() > 140) text = text.substring(0, 137) + "…";
        return who + ": " + text;
    }

    private void requestPlayerInfo(Sender sender) {
        if (sender == null || sender.id().isEmpty()) return;
        long now = System.currentTimeMillis();
        PlayerInfo cached = playerInfos.get(sender.id());
        Long fetchedAt = playerInfoRequested.get(sender.id());
        if (fetchedAt != null) {
            long ttl = cached != null && !cached.available() ? PLAYER_INFO_RETRY_MS : PLAYER_INFO_TTL_MS;
            if (now - fetchedAt < ttl) return;
        }
        if (!syncSession()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        playerInfoRequested.put(sender.id(), now);
        ChatNetwork.player(sender.id()).thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            try {
                boolean online = jsonBool(result, "online");
                String serverName = jsonString(result, "serverName", "");
                boolean hasStats = result.has("stats") && result.get("stats").isJsonObject();
                long playtime = 0;
                int sessions = 0;
                int deaths = 0;
                if (hasStats) {
                    JsonObject stats = result.getAsJsonObject("stats");
                    playtime = stats.has("playtimeSec") && !stats.get("playtimeSec").isJsonNull()
                            ? stats.get("playtimeSec").getAsLong() : 0L;
                    sessions = jsonInt(stats, "sessionsCount", 0);
                    deaths = jsonInt(stats, "deaths", 0);
                }
                playerInfos.put(sender.id(), new PlayerInfo(true, online, serverName, hasStats,
                        Math.max(0L, playtime), Math.max(0, sessions), Math.max(0, deaths)));
            } catch (RuntimeException ignored) {
                playerInfos.put(sender.id(), PlayerInfo.UNAVAILABLE);
            }
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (isRequestCurrent(epoch, stamp)) playerInfos.put(sender.id(), PlayerInfo.UNAVAILABLE);
            });
            return null;
        });
    }

    private void drawSenderTooltip(GuiGraphics g, Message message, int viewportW, int viewportH) {
        Sender sender = message.sender;
        String minecraftName = sender.minecraftName().isEmpty() ? message.author : sender.minecraftName();
        String handle = sender.handle().isEmpty() ? "" : "@" + sender.handle();
        String display = message.author;
        boolean showDisplay = !display.isEmpty() && !display.equals(minecraftName);
        PlayerInfo info = playerInfos.get(sender.id());
        int headerLines = 2 + (showDisplay ? 1 : 0);
        int headerH = Math.max(20, headerLines * 10);
        int restH = 10;
        if (info != null) {
            restH = !info.available() ? 10 : info.hasStats() ? 30 : 0;
        }
        int w = 218;
        int h = 8 + headerH + 2 + 5 + 10 + 3 + restH + 6;
        int x = Mth.clamp(mouseX + 12, 4, Math.max(4, viewportW - w - 4));
        int y = Mth.clamp(mouseY + 12, 4, Math.max(4, viewportH - h - 4));
        glassFrame(g, x, y, w, h);
        ChatPlayerPicker.drawAvatar(g, minecraft, sender.avatar(), sender.skin(), sender.profileId(),
                "avatar" + message.avatar, message.pending, x + 8, y + 8, 20);
        int textX = x + 32;
        int ty = y + 7;
        g.drawString(font, font.plainSubstrByWidth(minecraftName, w - 40), textX, ty, WHITE, true);
        ty += 10;
        if (!handle.isEmpty()) {
            g.drawString(font, font.plainSubstrByWidth(handle, w - 40), textX, ty, MUTED, false);
        }
        ty += 10;
        if (showDisplay) {
            g.drawString(font, font.plainSubstrByWidth(display, w - 40), textX, ty, 0xffe5edf5, false);
        }
        int sepY = y + 8 + headerH + 2;
        g.hLine(x + 7, x + w - 8, sepY, 0x559da7b7);
        int ly = sepY + 5;
        if (info == null) {
            g.drawString(font, tr("screen.mediachat.player.loading"), x + 8, ly, MUTED, false);
            return;
        }
        String presence = info.online() ? tr("screen.mediachat.player.online") : tr("screen.mediachat.player.offline");
        int presenceColor = info.online() ? 0xff7be088 : 0xff8f9aa8;
        g.fill(x + 8, ly + 2, x + 12, ly + 6, presenceColor);
        String presenceLine = presence + (info.online() && !info.serverName().isBlank() ? " · " + info.serverName() : "");
        g.drawString(font, font.plainSubstrByWidth(presenceLine, w - 30), x + 16, ly, presenceColor, false);
        ly += 13;
        if (!info.available()) {
            g.drawString(font, tr("screen.mediachat.player.unavailable"), x + 8, ly, MUTED, false);
        } else if (info.hasStats()) {
            g.drawString(font, tr("screen.mediachat.player.playtime", formatPlaytime(info.playtimeSec())),
                    x + 8, ly, 0xffe5edf5, false);
            ly += 10;
            g.drawString(font, tr("screen.mediachat.player.sessions", info.sessionsCount()),
                    x + 8, ly, 0xffe5edf5, false);
            ly += 10;
            g.drawString(font, tr("screen.mediachat.player.deaths", info.deaths()),
                    x + 8, ly, 0xffe5edf5, false);
        }
    }

    private static String formatPlaytime(long seconds) {
        long total = Math.max(0L, seconds);
        long hours = total / 3600L;
        long minutes = (total % 3600L) / 60L;
        if (hours > 0) return hours + " ч " + minutes + " мин";
        if (minutes > 0) return minutes + " мин";
        return total + " с";
    }

    private static String tr(String key, Object... args) {
        return Component.translatable(key, args).getString();
    }

    private Message parseMessage(JsonObject row, Map<String, List<Reaction>> reactionTarget) {
        String media = "";
        MessageMedia rich = null;
        String text = row.get("text").getAsString();
        List<Span<MessageMedia>> inline = new ArrayList<>();
        if (row.has("media") && !row.get("media").isJsonNull()) {
            try {
                JsonObject attachment = JsonParser.parseString(row.get("media").getAsString()).getAsJsonObject();
                String kind = attachment.get("kind").getAsString();
                if (attachment.has("inline")) {
                    int cursor = 0;
                    for (var element : attachment.getAsJsonArray("inline")) {
                        JsonObject part = element.getAsJsonObject();
                        int start = part.get("start").getAsInt(), end = part.get("end").getAsInt();
                        if (start < cursor || end <= start || end > text.length() || inline.size() >= InlineEmoji.LIMIT) break;
                        inline.add(new Span<>(start, end, packItem("pack_emoji", part)));
                        cursor = end;
                    }
                }
                switch (kind) {
                    case "sticker" -> media = attachment.get("code").getAsString();
                    case "link" -> media = "link:" + attachment.get("url").getAsString();
                    case "image" -> rich = new MessageMedia(
                            "image",
                            attachment.get("mediaId").getAsString(),
                            "",
                            "",
                            "",
                            jsonString(attachment, "name", "Изображение"),
                            true,
                            jsonInt(attachment, "width", 0),
                            jsonInt(attachment, "height", 0));
                    case "pack_sticker", "pack_emoji" -> rich = packItem(kind, attachment);
                    default -> {}
                }
            } catch (RuntimeException ignored) {}
        }
        String id = row.get("id").getAsString();
        String clientId = jsonString(row, "clientId", "");
        String author = row.get("senderName").getAsString();
        if (row.has("reactions")) storeReactions(reactionTarget, id, row.getAsJsonArray("reactions"));
        String senderId = jsonString(row, "senderId", "");
        UUID profileId = null;
        try {
            String profile = jsonString(row, "senderProfileId", "");
            if (!profile.isEmpty()) profileId = UUID.fromString(profile);
        } catch (IllegalArgumentException ignored) {}
        Sender sender = new Sender(senderId, jsonString(row, "senderAvatarUrl", ""),
                jsonString(row, "senderSkinUrl", ""), profileId, jsonString(row, "senderMinecraftName", ""),
                jsonString(row, "senderHandle", ""));
        boolean self = !senderId.isEmpty() ? senderId.equals(playerSender.id()) : author.equals(playerName);
        long createdAt = 0;
        try {
            createdAt = Instant.parse(jsonString(row, "createdAt", "")).toEpochMilli();
        } catch (DateTimeParseException ignored) {}
        String replyToId = jsonString(row, "replyToId", "");
        Reply reply = null;
        if (row.has("reply") && row.get("reply").isJsonObject()) {
            JsonObject replyObj = row.getAsJsonObject("reply");
            String replyId = jsonString(replyObj, "id", replyToId);
            String replyName = jsonString(replyObj, "senderName", "");
            String replyText = jsonString(replyObj, "text", "");
            if (!replyId.isEmpty() || !replyName.isEmpty() || !replyText.isEmpty()) {
                reply = new Reply(replyId, replyName, replyText);
            }
            if (replyToId.isEmpty()) replyToId = replyId;
        }
        return new Message(self ? 3 : 0, text, media, id, clientId, author, rich, false, List.copyOf(inline),
                sender, createdAt, replyToId, reply);
    }

    private static void storeReactions(Map<String, List<Reaction>> target, String id, JsonArray rows) {
        List<Reaction> reactions = new ArrayList<>();
        for (JsonElement element : rows) {
            JsonObject row = element.getAsJsonObject();
            int count = jsonInt(row, "count", 0);
            if (count > 0) reactions.add(new Reaction(jsonString(row, "emoji", ""), count, jsonInt(row, "me", 0) > 0));
        }
        reactions.sort(java.util.Comparator.comparing(Reaction::emoji));
        if (reactions.isEmpty()) target.remove(id);
        else target.put(id, List.copyOf(reactions));
    }

    private static boolean jsonBool(JsonObject obj, String key) {
        return obj.has(key) && !obj.get(key).isJsonNull() && obj.get(key).getAsBoolean();
    }

    private static MessageMedia packItem(String kind, JsonObject item) {
        return new MessageMedia(kind, item.get("itemId").getAsString(), item.get("packId").getAsString(),
                jsonString(item, "packName", "Набор"), jsonString(item, "ownerName", ""),
                jsonString(item, "itemName", "Элемент"), item.has("official") && item.get("official").getAsBoolean(), 0, 0);
    }

    private void mergeSnapshot(Chat target, JsonArray rows, boolean initialReset) {
        List<Message> incoming = new ArrayList<>(rows.size());
        Map<String, List<Reaction>> incomingReactions = new HashMap<>();
        Set<String> incomingIds = new HashSet<>();
        Set<String> incomingClientIds = new HashSet<>();
        for (JsonElement item : rows) {
            Message msg = parseMessage(item.getAsJsonObject(), incomingReactions);
            if ((!msg.id.isEmpty() && !incomingIds.add(msg.id))
                    || (!msg.clientId.isEmpty() && !incomingClientIds.add(msg.clientId))) {
                continue;
            }
            incoming.add(msg);
        }
        ChatHud.observeChannel(minecraft, target.remoteId, target.channelKind(), target.title, rows);
        if (!target.newerHistoryCursor.isEmpty()) return;
        if (!initialReset && target.historyInitialized) {
            long now = System.nanoTime();
            target.arriving.values().removeIf(start -> now - start >= MESSAGE_APPEAR_NS);
            Set<String> existing = new HashSet<>();
            for (Message message : target.messages) existing.add(appearanceKey(message));
            for (Message message : incoming) {
                String key = appearanceKey(message);
                if (!key.isEmpty() && !existing.contains(key)) target.arriving.put(key, now);
            }
        }

        List<Message> pendingLocal = new ArrayList<>();
        for (Message existing : target.messages) {
            if (existing.pending && existing.id.isEmpty()
                    && (existing.clientId.isEmpty() || !incomingClientIds.contains(existing.clientId))) {
                pendingLocal.add(existing);
            }
        }

        int scrollAdded = 0;
        boolean trackScroll = target == current && target.scroll > 0 && !initialReset && target.historyInitialized;
        String prevLastServerId = lastServerId(target.messages);

        if (initialReset || !target.historyInitialized || target.messages.isEmpty()) {
            target.messages.clear();
            target.messages.addAll(incoming);
            target.messages.addAll(pendingLocal);
            target.reactions.clear();
            target.reactions.putAll(incomingReactions);
            target.historyInitialized = true;
            target.hasMoreHistory = incoming.size() >= HISTORY_PAGE_SIZE;
            target.historyCursor = firstServerId(target.messages);
            target.historyError = "";
        } else {
            int overlapIndex = -1;
            if (!incoming.isEmpty()) {
                String firstIncomingId = incoming.getFirst().id;
                for (int i = 0; i < target.messages.size(); i++) {
                    Message existing = target.messages.get(i);
                    if (!existing.id.isEmpty() && (existing.id.equals(firstIncomingId) || incomingIds.contains(existing.id))) {
                        overlapIndex = i;
                        break;
                    }
                }
            }

            List<Message> merged = new ArrayList<>();
            Map<String, List<Reaction>> mergedReactions = new HashMap<>();
            if (overlapIndex >= 0) {
                Set<String> seenIds = new HashSet<>(incomingIds);
                Set<String> seenClientIds = new HashSet<>(incomingClientIds);
                for (int i = 0; i < overlapIndex; i++) {
                    Message older = target.messages.get(i);
                    if (older.pending) continue;
                    if (!older.id.isEmpty() && !seenIds.add(older.id)) continue;
                    if (!older.clientId.isEmpty() && !seenClientIds.add(older.clientId)) continue;
                    merged.add(older);
                    List<Reaction> count = target.reactions.get(older.id);
                    if (count != null) mergedReactions.put(older.id, count);
                }
                merged.addAll(incoming);
                mergedReactions.putAll(incomingReactions);
                merged.addAll(pendingLocal);
                if (target.historyCursor == null) {
                    target.historyCursor = firstServerId(merged);
                }
            } else {
                merged.addAll(incoming);
                mergedReactions.putAll(incomingReactions);
                merged.addAll(pendingLocal);
                target.hasMoreHistory = incoming.size() >= HISTORY_PAGE_SIZE;
                target.historyCursor = firstServerId(merged);
                target.historyError = "";
            }

            target.messages.clear();
            target.messages.addAll(merged);
            target.reactions.clear();
            target.reactions.putAll(mergedReactions);

            if (trackScroll && prevLastServerId != null) {
                int prevIndex = -1;
                for (int i = 0; i < target.messages.size(); i++) {
                    if (prevLastServerId.equals(target.messages.get(i).id)) {
                        prevIndex = i;
                        break;
                    }
                }
                if (prevIndex >= 0 && prevIndex + 1 < target.messages.size()) {
                    int spacing = menus.enabled(Setting.SPACED) ? 3 : 0;
                    for (int i = prevIndex + 1; i < target.messages.size(); i++) {
                        Message appended = target.messages.get(i);
                        if (appended.pending) continue;
                        scrollAdded += measureMessageHeight(target, appended) + spacing;
                    }
                }
            }
        }
        if (scrollAdded > 0) target.scroll += scrollAdded;
        target.time = target.messages.isEmpty() ? "" : "сейчас";
    }

    private void prependHistoryPage(Chat target, JsonArray rows, Boolean serverHasMore, String serverNextBefore) {
        Set<String> existingIds = new HashSet<>();
        Set<String> existingClientIds = new HashSet<>();
        for (Message existing : target.messages) {
            if (!existing.id.isEmpty()) existingIds.add(existing.id);
            if (!existing.clientId.isEmpty()) existingClientIds.add(existing.clientId);
        }
        List<Message> older = new ArrayList<>();
        Map<String, List<Reaction>> olderReactions = new HashMap<>();
        for (JsonElement item : rows) {
            Message msg = parseMessage(item.getAsJsonObject(), olderReactions);
            if ((!msg.id.isEmpty() && !existingIds.add(msg.id))
                    || (!msg.clientId.isEmpty() && !existingClientIds.add(msg.clientId))) {
                continue;
            }
            older.add(msg);
        }
        if (!older.isEmpty()) {
            target.messages.addAll(0, older);
            for (Message msg : older) {
                List<Reaction> count = olderReactions.get(msg.id);
                if (count != null) target.reactions.put(msg.id, count);
            }
            target.time = "сейчас";
        }
        if (serverHasMore != null) {
            target.hasMoreHistory = serverHasMore && !older.isEmpty();
        } else {
            target.hasMoreHistory = !older.isEmpty() && rows.size() >= HISTORY_PAGE_SIZE;
        }
        if (serverNextBefore != null && !serverNextBefore.isBlank()) {
            target.historyCursor = serverNextBefore;
        } else {
            target.historyCursor = firstServerId(target.messages);
        }
        target.historyError = "";
    }

    private static String firstServerId(List<Message> messages) {
        for (Message message : messages) {
            if (!message.id.isEmpty()) return message.id;
        }
        return null;
    }

    private static String lastServerId(List<Message> messages) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            if (!messages.get(i).id.isEmpty()) return messages.get(i).id;
        }
        return null;
    }

    private int findMessageIndex(List<Message> messages, String id, String clientId) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            Message m = messages.get(i);
            if (!id.isEmpty() && id.equals(m.id)) return i;
            if (!clientId.isEmpty() && clientId.equals(m.clientId)) return i;
        }
        return -1;
    }

    private void reconcileSentMessage(Chat target, Message confirmed) {
        int existingIndex = findMessageIndex(target.messages, confirmed.id, confirmed.clientId);
        if (existingIndex >= 0) {
            Message prev = target.messages.get(existingIndex);
            Message resolved = new Message(
                    confirmed.avatar,
                    prev.id.isEmpty() ? confirmed.text : prev.text,
                    prev.id.isEmpty() ? confirmed.image : prev.image,
                    confirmed.id,
                    confirmed.clientId,
                    confirmed.author,
                    confirmed.media != null ? confirmed.media : prev.media,
                    false, confirmed.inline, confirmed.sender, confirmed.createdAt,
                    !confirmed.replyToId.isEmpty() ? confirmed.replyToId : prev.replyToId,
                    confirmed.reply != null ? confirmed.reply : prev.reply);
            target.messages.set(existingIndex, resolved);
            for (int i = target.messages.size() - 1; i >= 0; i--) {
                if (i == existingIndex) continue;
                Message other = target.messages.get(i);
                if ((!confirmed.id.isEmpty() && confirmed.id.equals(other.id))
                        || (!confirmed.clientId.isEmpty() && confirmed.clientId.equals(other.clientId))) {
                    target.messages.remove(i);
                    if (i < existingIndex) existingIndex--;
                }
            }
        } else {
            target.messages.add(confirmed);
        }
        target.time = "сейчас";
    }

    private static String jsonString(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }

    private static int jsonInt(JsonObject obj, String key, int fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsInt() : fallback;
    }

    private void layoutPanel() {
        int vw = virtualWidth(), vh = virtualHeight();
        modularUI.ui.rootElement.layout(l -> l.width(vw).height(vh));
        int w = expanded ? vw - 14 - sidebarOffset() : customWidth > 0 ? customWidth : DEFAULT_PANEL_WIDTH;
        int h = expanded ? vh - 14 : customHeight > 0 ? customHeight : DEFAULT_PANEL_HEIGHT;
        elements.get("panel").layout(l -> l.width(Math.min(vw - 14, w)).height(Math.min(vh - 14, h)));
    }

    private boolean splitView() { return expanded && !listing && virtualWidth() >= 316; }

    private int sidebarWidth() { return Mth.clamp(virtualWidth() / 3, 104, 196); }

    private int sidebarOffset() { return splitView() ? sidebarWidth() + 6 : 0; }

    private float screenScale() {
        int minWidth = expanded ? 316 : 252;
        return Math.min(menus.chatScale(), Math.max(0.5f, Math.min(width / (float) minWidth, height / 200f)));
    }

    private int virtualWidth() { return (int) (width / screenScale()); }
    private int virtualHeight() { return (int) (height / screenScale()); }

    private void closeMenu() {
        popup = Popup.NONE;
        layoutPanel();
    }

    private Box box(String id) {
        var e = elements.get(id);
        return new Box(Math.round(e.getPositionX()) + sidebarOffset(), Math.round(e.getPositionY()),
                Math.round(e.getSizeWidth()), Math.round(e.getSizeHeight()));
    }

    private Box listArea() {
        if (!splitView()) return box("conversations");
        Box panel = box("panel");
        return new Box(panel.x - sidebarOffset(), panel.y + 28, sidebarWidth(), panel.h - 28);
    }

    private boolean hasChatList() { return listing || splitView(); }

    private void showList(boolean value) {
        listing = value;
        elements.get("conversations").setDisplay(value);
        elements.get("messages").setDisplay(!value);
        elements.get("composer").setDisplay(!value);
        elements.get("back").setDisplay(!value);
        popup = Popup.NONE;
        historyScrolling = false;
        historyTrackBox = null;
        jumpBottomBox = null;
        targets.clear();
        layoutPanel();
    }

    private void back() {
        current.draft = input.getValue();
        showOnce = false;
        showList(true);
    }

    private void select(Chat next) {
        select(next, true);
    }

    private void select(Chat next, boolean jumpUnread) {
        if (next == local && !localAvailable) return;
        if (next == local || next == global) userSelectedServer = true;
        if (current != next) {
            current.draft = input.getValue();
            showOnce = false;
            if (pendingUpload != null && !pendingUpload.channelId().equals(next.remoteId)) {
                clearPendingUpload(true);
            }
            replyTarget = null;
            current = next;
            input.setValue(current.draft);
        }
        if (next == local || next == global) server = next;
        showList(false);
        if (jumpUnread && next.historyInitialized && next.unread > 0 && !next.firstUnreadId.isEmpty()) {
            next.initialJumpDone = true;
            jumpToMessage(next, next.firstUnreadId);
        }
    }

    private void clearPendingUpload(boolean deleteRemote) {
        PendingUpload old = pendingUpload;
        pendingUpload = null;
        if (deleteRemote && old != null && activeSession.valid()
                && !activeSession.equals(revokedSession)
                && activeSession.equals(ChatNetwork.sessionStamp())) {
            ChatNetwork.deleteMedia(old.mediaId());
        }
    }

    private void beginImagePick() {
        if (!syncSession() || current.remoteId.isEmpty()) {
            setStatus("Чат доступен только в сети", 4000);
            return;
        }
        if (uploadingMedia) return;
        Chat target = current;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        popup = Popup.NONE;
        setStatus("Выбор изображения...", 15_000);
        ChatMediaInput.pickFileAsync().whenComplete((selected, failure) -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            if (failure != null) {
                setStatus(ChatMediaInput.friendlyError(failure, "Не удалось открыть файл"), 5000);
                return;
            }
            if (selected == null) {
                setStatus("", 0);
                return;
            }
            uploadSelectedImage(target, channelId, channelGen, epoch, stamp, selected);
        }));
    }

    private void beginClipboardPaste() {
        if (!syncSession() || current.remoteId.isEmpty()) {
            setStatus("Чат доступен только в сети", 4000);
            return;
        }
        if (uploadingMedia) return;
        Chat target = current;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        popup = Popup.NONE;
        setStatus("Чтение буфера обмена...", 10_000);
        ChatMediaInput.readClipboardImageAsync().whenComplete((selected, failure) -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            if (failure != null) {
                setStatus(ChatMediaInput.friendlyError(failure, "В буфере нет изображения"), 4500);
                return;
            }
            if (selected != null) uploadSelectedImage(target, channelId, channelGen, epoch, stamp, selected);
        }));
    }

    private void uploadSelectedImage(Chat target, String channelId, long channelGen,
                                     long epoch, ChatNetwork.SessionStamp stamp,
                                     ChatMediaInput.SelectedImage selected) {
        if (uploadingMedia || !isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
        uploadingMedia = true;
        setStatus("Загрузка изображения...", 30_000);
        ChatNetwork.uploadImage(channelId, selected.fileName(), selected.bytes()).whenComplete((response, failure) -> minecraft.execute(() -> {
            boolean sameSession = isRequestCurrent(epoch, stamp);
            if (sameSession) uploadingMedia = false;
            if (failure != null) {
                if (handleGlobalAuthFailure(failure, epoch, stamp)) return;
                if (!sameSession) return;
                if (ChatNetwork.statusCode(failure) == 413) refresh();
                setStatus(ChatMediaInput.friendlyError(failure, "Не удалось загрузить изображение"), 5000);
                return;
            }
            if (!sameSession) return;
            try {
                JsonObject m = response.getAsJsonObject("media");
                String mediaId = m.get("id").getAsString();
                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)
                        || target != current || !channelId.equals(current.remoteId)) {
                    ChatNetwork.deleteMedia(mediaId);
                    return;
                }
                clearPendingUpload(true);
                pendingUpload = new PendingUpload(
                        mediaId,
                        channelId,
                        jsonString(m, "name", selected.fileName()),
                        jsonInt(m, "width", 0),
                        jsonInt(m, "height", 0));
                setStatus("", 0);
            } catch (RuntimeException error) {
                setStatus("Ошибка ответа сервера", 4500);
            }
        }));
    }

    private void sendCustomItem(CustomItem item) {
        if (!syncSession() || current.remoteId.isEmpty()) return;
        if (!item.sticker()) {
            if (attachLink || input.getValue().stripLeading().startsWith("/")) {
                setStatus("Эмодзи доступны в тексте сообщения", 3000);
                return;
            }
            MessageMedia emoji = new MessageMedia("pack_emoji", item.id(), item.packId(), "", "", item.name(), item.official(), 0, 0);
            String code = current.emoji.bind(item.name(), emoji, input.getValue());
            if (input.getValue().length() - input.getHighlighted().length() + code.length() > 2000) {
                setStatus("Недостаточно места для эмодзи", 3000);
                return;
            }
            input.insertText(code);
            input.setFocused(true);
            return;
        }
        String kind = "pack_sticker";
        JsonObject media = new JsonObject();
        media.addProperty("kind", kind);
        media.addProperty("packId", item.packId());
        media.addProperty("itemId", item.id());
        MessageMedia rich = new MessageMedia(kind, item.id(), item.packId(), "", "", item.name(), item.official(), 0, 0);
        startSend(current, "", "", media, rich, "", replyTarget);
    }

    private void send(String image) {
        String text = input.getValue().strip();
        if (text.isEmpty() && image.isEmpty() && pendingUpload == null) return;
        if (current == local && text.startsWith("/") && pendingUpload == null) {
            if (text.length() > 1 && minecraft.player != null) {
                vanilla.recordCommand(text);
                minecraft.player.connection.sendCommand(text.substring(1));
            }
            input.setValue("");
            popup = Popup.NONE;
            return;
        }
        if (syncSession() && !current.remoteId.isEmpty()) {
            if (current.emoji.spans(text).size() > InlineEmoji.LIMIT) {
                setStatus("До 24 эмодзи из наборов в одном сообщении", 4000);
                return;
            }
            JsonObject attachment = null;
            MessageMedia rich = null;
            String retryDraft = text;
            if (pendingUpload != null && pendingUpload.channelId().equals(current.remoteId)) {
                PendingUpload upload = pendingUpload;
                pendingUpload = null;
                attachment = new JsonObject();
                attachment.addProperty("kind", "image");
                attachment.addProperty("mediaId", upload.mediaId());
                rich = new MessageMedia("image", upload.mediaId(), "", "", "", upload.name(), true, upload.width(), upload.height());
            } else if (attachLink) {
                if (!text.startsWith("https://")) return;
                attachment = new JsonObject();
                attachment.addProperty("kind", "link");
                attachment.addProperty("url", text);
                attachment.addProperty("name", "Медиа");
                retryDraft = text;
                text = "";
            }
            startSend(current, text, image, attachment, rich, retryDraft, replyTarget);
            input.setValue("");
            popup = Popup.NONE;
        }
    }

    private void startSend(Chat target, String text, String image, JsonObject media, MessageMedia rich,
                           String retryDraft, Message replySource) {
        String clientId = java.util.UUID.randomUUID().toString();
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        String replyToId = replySource != null && !replySource.id.isEmpty() ? replySource.id : "";
        Reply pendingReply = replySource != null
                ? new Reply(replySource.id, replySender(replySource), replySource.text)
                : null;
        List<Span<MessageMedia>> inline = target.emoji.spans(text);
        if (!inline.isEmpty()) {
            if (media == null) {
                media = new JsonObject();
                media.addProperty("kind", "inline_emoji");
            }
            JsonArray spans = new JsonArray();
            for (var span : inline) {
                JsonObject part = new JsonObject();
                part.addProperty("start", span.start());
                part.addProperty("end", span.end());
                part.addProperty("packId", span.item().packId());
                part.addProperty("itemId", span.item().refId());
                spans.add(part);
            }
            media.add("inline", spans);
        }
        target.messages.add(new Message(3, text, image, "", clientId, playerName, rich, true, inline, playerSender,
                System.currentTimeMillis(), replyToId, pendingReply));
        target.arriving.put(clientId, System.nanoTime());
        target.time = "сейчас";
        target.scroll = 0;
        attachLink = false;
        replyTarget = null;
        submit(target, channelId, channelGen, epoch, stamp, text, image, media, rich, retryDraft, clientId,
                replyToId, replySource, 0);
    }

    private void submit(Chat target, String channelId, long channelGen, long epoch, ChatNetwork.SessionStamp stamp,
                        String text, String image, JsonObject media, MessageMedia rich,
                        String retryDraft, String clientId, String replyToId, Message replySource, int attempt) {
        ChatNetwork.send(channelId, clientId, text, media, replyToId).whenComplete((response, failure) -> minecraft.execute(() -> {
            if (failure != null && handleGlobalAuthFailure(failure, epoch, stamp)) return;
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            if (failure != null) {
                if (attempt < 3 && !ChatNetwork.isClientError(failure)) {
                    long delay = 350L << attempt;
                    java.util.concurrent.CompletableFuture.delayedExecutor(delay, java.util.concurrent.TimeUnit.MILLISECONDS)
                            .execute(() -> minecraft.execute(() -> {
                                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                                submit(target, channelId, channelGen, epoch, stamp, text, image, media, rich,
                                        retryDraft, clientId, replyToId, replySource, attempt + 1);
                            }));
                    return;
                }
                target.messages.removeIf(m -> m.pending && m.id.isEmpty() && clientId.equals(m.clientId));
                if (ChatNetwork.statusCode(failure) == 403) {
                    requestRefresh();
                }
                if (target == current && !listing && input.getValue().isEmpty() && !retryDraft.isEmpty()) {
                    input.setValue(retryDraft);
                }
                if (target == current && !listing && replyTarget == null && replySource != null) {
                    replyTarget = replySource;
                }
                setStatus(ChatMediaInput.friendlyError(failure, "Не удалось отправить сообщение"), 4500);
                return;
            }
            try {
                JsonObject row = response.getAsJsonObject("message");
                Message saved = parseMessage(row, target.reactions);
                reconcileSentMessage(target, saved);
                ChatHud.observe(minecraft, row);
            } catch (RuntimeException error) {
                setStatus("Ошибка ответа сервера", 4500);
            }
        }));
    }

    @Override
    public void renderBackground(GuiGraphics g, int x, int y, float partialTick) {
        if (minecraft.level == null) renderPanorama(g, partialTick);
    }

    @Override
    public void render(GuiGraphics g, int x, int y, float partialTick) {
        float scale = screenScale();
        int scaledX = (int) (x / scale), scaledY = (int) (y / scale);
        g.pose().pushPose();
        g.pose().scale(scale, scale, 1);
        try {
            renderChat(g, scaledX, scaledY, partialTick);
        } finally {
            g.pose().popPose();
        }
    }

    private void renderChat(GuiGraphics g, int x, int y, float partialTick) {
        mouseX = x;
        mouseY = y;
        targets.clear();
        messageTargets.clear();
        senderTargets.clear();
        systemLines.clear();
        super.render(g, x, y, partialTick);
        boolean sessionReady = syncSession();
        long now = System.currentTimeMillis();
        if (sessionReady && now >= nextRefresh) {
            nextRefresh = now + (ClientEvents.isConnected() ? LIVE_FALLBACK_REFRESH_MS : FALLBACK_REFRESH_MS);
            ChatImageCache.ensureSession();
            refresh();
        }
        if (sessionReady) refreshPacks(false);
        if (!statusText.isEmpty() && statusUntilMs > 0 && System.currentTimeMillis() >= statusUntilMs) {
            statusText = "";
            statusUntilMs = 0;
        }
        Box panel = box("panel");
        vanilla.setActive(popup == Popup.NONE && !listing && current == local && !attachLink && pendingUpload == null);
        glassFrame(g, panel.x, panel.y, panel.w, panel.h);
        if (splitView()) drawSidebar(g);
        if (listing) {
            drawList(g, listArea());
        } else {
            drawHistory(g);
            drawComposer(g, x, y, partialTick);
        }
        drawHeader(g, panel);
        if (!expanded) {
            for (int i = 0; i < 3; i++) g.hLine(panel.right() - 2 - i * 2, panel.right() - 1, panel.y + i * 2, 0xff656565);
        }
        if (popup == Popup.NONE && box("settings").contains(x, y)) {
            g.renderTooltip(font, Component.literal("Настройки чата"), x, y);
        } else if (popup == Popup.NONE && !listing && box("attach").contains(x, y)) {
            g.renderTooltip(font, Component.literal("Изображение (до "
                    + ChatMediaInput.formatLimit(ChatMediaInput.effectiveMaxImageBytes()) + ") или ссылка"), x, y);
        } else if (popup == Popup.NONE && !listing && current == local && !vanilla.isSuggestionAt(x, y)
                && systemLineAt(x, y) != null) {
            renderSystemHover(g, x, y);
        } else if (popup == Popup.NONE && !listing) {
            SenderTarget hover = null;
            for (SenderTarget target : senderTargets) {
                if (target.bounds.contains(x, y)) {
                    hover = target;
                    break;
                }
            }
            if (hover != null && !hover.message.sender.id().isEmpty()) {
                requestPlayerInfo(hover.message.sender);
                drawSenderTooltip(g, hover.message, virtualWidth(), virtualHeight());
            }
        }
        if (!listing && current == local && popup == Popup.NONE) {
            g.pose().pushPose();
            g.pose().translate(0, 0, 200);
            vanilla.render(g, x, y, virtualWidth(), virtualHeight(), box("field").y);
            g.pose().popPose();
        }
        if (popup != Popup.NONE) {
            targets.clear();
            g.flush();
            g.pose().pushPose();
            g.pose().translate(0, 0, 200);
            if (popup == Popup.MENU) menus.draw(g, virtualWidth(), virtualHeight(), panel.right(), panel.bottom(), x, y, partialTick);
            else if (popup == Popup.CHANNELS) drawChannels(g);
            else if (popup == Popup.PICKER) {
                picker.setStickerScale(menus.stickerScale());
                picker.draw(g, font, virtualWidth(), virtualHeight(), panel.y, panel.right(), panel.bottom(), x, y, partialTick);
                if (!statusText.isEmpty()) g.drawCenteredString(font, statusText, virtualWidth() / 2, 8, WHITE);
            } else drawPopup(g, partialTick);
            g.pose().popPose();
        }
        ChatHud.renderNotifications(g, virtualWidth(), virtualHeight(), x, y);
    }

    private void drawHeader(GuiGraphics g, Box panel) {
        Box title = box("title");
        int cy = title.y + title.h / 2;
        if (listing) {
            g.drawString(font, "Чаты", panel.x + 9, cy - 4, WHITE, true);
            menuButton(g, new Box(title.right() - 154, title.y, 48, 18), "Группы", this::openGroups);
            menuButton(g, new Box(title.right() - 103, title.y, 34, 18), "ЛС +", this::openDirect);
            menuButton(g, new Box(title.right() - 66, title.y, 66, 18), "+ Группа", () -> openGroup(null));
        } else {
            Box back = box("back");
            menuButton(g, back, "", this::back);
            int left = back.x + 5;
            g.fill(left, cy - 1, left + 10, cy + 1, -1);
            for (int i = 1; i <= 4; i++) {
                g.fill(left + i, cy - i - 1, left + i + 2, cy - i + 1, -1);
                g.fill(left + i, cy + i - 1, left + i + 2, cy + i + 1, -1);
            }
            int x = title.x + 3;
            drawBadge(g, current, x, cy - 8);
            x += 20;
            if (current == server && separateChannels && localAvailable && !splitView()) {
                g.drawString(font, "Чат", x, cy - 4, WHITE, true);
                Box channel = new Box(title.right() - 88, title.y, 88, title.h);
                button(g, channel.x, channel.y, channel.w, channel.h, title.contains(mouseX, mouseY));
                targets.add(new Target(channel, () -> popup = Popup.CHANNELS));
                g.drawCenteredString(font, font.plainSubstrByWidth(server.title, 66), channel.x + 38, cy - 4, 0xffff99);
                for (int i = 0; i < 3; i++) g.hLine(channel.right() - 11 + i, channel.right() - 7 - i, cy - 1 + i, -1);
            } else {
                String label = current == server ? server.title : current.title;
                boolean group = current.isGroup || current.group != null;
                int available = title.right() - x - (group ? 22 : 2);
                g.drawString(font, font.plainSubstrByWidth(label, available), x, cy - 4, WHITE, true);
                if (group) {
                    Box edit = new Box(title.right() - 18, title.y, 18, 18);
                    menuButton(g, edit, "", () -> {
                        if (current.isGroup && !current.remoteId.isEmpty()) openManageGroup(current);
                        else openGroup(current.group);
                    });
                    g.renderItem(editIcon, edit.x + 1, edit.y + 1);
                    if (current.isOwner && current.requestCount > 0) {
                        g.fill(edit.right() - 7, edit.y, edit.right(), edit.y + 7, 0xffaa2222);
                        g.drawCenteredString(font, current.requestCount > 9 ? "+" : Integer.toString(current.requestCount),
                                edit.right() - 3, edit.y, 0xffffdd55);
                    }
                }
            }
        }
        Box settings = box("settings");
        menuButton(g, settings, "", () -> minecraft.setScreen(new ChatSettingsScreen(this)));
        drawGear(g, settings.x + 3, settings.y + 3);
        Box expand = box("expand");
        menuButton(g, expand, "", this::expand);
        expandIcon(g, expand);
    }

    private void drawBadge(GuiGraphics g, Chat chat, int x, int y) {
        if (chat == local || chat == global) g.renderItem(serverIcon, x, y);
        else if (chat.group != null) g.renderItem(chat.group.badge(), x, y);
        else sprite(g, chat.icon, x, y, 16, 16);
    }

    private static final int[] GEAR = {
            0x0f0, 0x6f6, 0x7fe, 0x3fc, 0xf0f, 0xf0f,
            0xf0f, 0xf0f, 0x3fc, 0x7fe, 0x6f6, 0x0f0
    };

    private static void drawGear(GuiGraphics g, int x, int y) {
        for (int d = 1; d >= 0; d--) {
            for (int row = 0; row < GEAR.length; row++) {
                for (int col = 0; col < 12; col++) {
                    if ((GEAR[row] & (1 << col)) == 0) continue;
                    g.fill(x + col, y + row + d, x + col + 1, y + row + 1 + d, d == 1 ? 0xff404040 : -1);
                }
            }
        }
    }

    private static ChatMenus.Access accessFromString(String access) {
        return switch (access) {
            case "request" -> ChatMenus.Access.REQUEST;
            case "open" -> ChatMenus.Access.OPEN;
            default -> ChatMenus.Access.INVITE;
        };
    }

    private static String accessToString(ChatMenus.Access access) {
        return switch (access) {
            case INVITE -> "invite";
            case REQUEST -> "request";
            case OPEN -> "open";
        };
    }

    private void openGroups() {
        if (!syncSession()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.groups().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            try {
                publicGroups = new ArrayList<>();
                for (JsonElement element : result.getAsJsonArray("groups")) {
                    publicGroups.add(element.getAsJsonObject());
                }
                groupsScroll = 0;
                popup = Popup.GROUPS;
            } catch (RuntimeException ignored) {}
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось загрузить группы"), 4500);
            });
            return null;
        });
    }

    private void joinPublicGroup(JsonObject obj) {
        if (!syncSession()) return;
        String id = obj.get("id").getAsString();
        boolean joined = obj.has("joined") && obj.get("joined").getAsBoolean();
        if (joined) {
            Chat existing = conversations.stream().filter(chat -> id.equals(chat.remoteId)).findFirst().orElse(null);
            if (existing != null) {
                select(existing);
                return;
            }
            refresh();
            popup = Popup.NONE;
            return;
        }
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.joinGroup(id).thenAccept(res -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            boolean requested = res.has("requested") && res.get("requested").getAsBoolean();
            setStatus(requested ? "Заявка отправлена" : "Вы вступили в группу", 3500);
            refresh();
            if (requested) openGroups();
            else popup = Popup.NONE;
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось вступить в группу"), 4500);
            });
            return null;
        });
    }

    private void openGroup(ChatMenus.Group group) {
        if (!syncSession()) return;
        managingChat = null;
        menus.openGroup(font, group);
        popup = Popup.MENU;
    }

    private void openManageGroup(Chat chat) {
        String channelId = chat.remoteId;
        if (!syncSession() || channelId.isEmpty()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        long channelGen = chat.channelGen;
        managingChat = chat;
        ChatNetwork.groupDetails(channelId)
                .thenAccept(details -> minecraft.execute(() -> {
                    if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                    try {
                        JsonObject channel = details.getAsJsonObject("channel");
                        boolean owner = details.has("isOwner") && details.get("isOwner").getAsBoolean();
                        chat.title = channel.get("title").getAsString();
                        chat.isOwner = owner;
                        chat.access = jsonString(channel, "access", "invite");
                        chat.fullHistory = !channel.has("fullHistory") || channel.get("fullHistory").getAsBoolean();

                        List<ChatMenus.Member> members = new ArrayList<>();
                        Set<String> memberIds = new HashSet<>();
                        for (JsonElement el : details.getAsJsonArray("members")) {
                            JsonObject m = el.getAsJsonObject();
                            String uid = m.get("userId").getAsString();
                            memberIds.add(uid);
                            members.add(new ChatMenus.Member(uid, m.get("name").getAsString(),
                                    m.has("isOwner") && m.get("isOwner").getAsBoolean()));
                        }
                        List<ChatMenus.JoinRequest> requests = new ArrayList<>();
                        if (details.has("requests")) {
                            for (JsonElement el : details.getAsJsonArray("requests")) {
                                JsonObject r = el.getAsJsonObject();
                                requests.add(new ChatMenus.JoinRequest(r.get("userId").getAsString(), r.get("name").getAsString()));
                            }
                        }
                        chat.memberCount = members.size();
                        chat.requestCount = requests.size();

                        int icon = chat.group != null ? chat.group.icon() : 0;
                        chat.group = new ChatMenus.Group(chat.title, icon, accessFromString(chat.access), chat.fullHistory, Set.of());
                        ChatMenus.ManageActions actions = new ChatMenus.ManageActions(
                                ids -> inviteMembers(chat, ids),
                                uid -> handleGroupRequest(chat, uid, true),
                                uid -> handleGroupRequest(chat, uid, false),
                                uid -> removeMember(chat, uid),
                                () -> leaveGroup(chat));
                        menus.openManageGroup(font, chat.group, owner, members, requests, memberIds, actions);
                        popup = Popup.MENU;
                    } catch (RuntimeException ignored) {}
                })).exceptionally(error -> {
                    minecraft.execute(() -> {
                        if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                        if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                        if (ChatNetwork.statusCode(error) == 403 || ChatNetwork.statusCode(error) == 404) requestRefresh();
                        setStatus(ChatMediaInput.friendlyError(error, "Не удалось открыть группу"), 4500);
                    });
                    return null;
                });
    }

    private void reloadManageData(Chat chat) {
        if (!syncSession()) return;
        String channelId = chat.remoteId;
        long channelGen = chat.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.groupDetails(channelId)
                .thenAccept(details -> minecraft.execute(() -> {
                    if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                    try {
                        List<ChatMenus.Member> members = new ArrayList<>();
                        Set<String> memberIds = new HashSet<>();
                        for (JsonElement el : details.getAsJsonArray("members")) {
                            JsonObject m = el.getAsJsonObject();
                            String uid = m.get("userId").getAsString();
                            memberIds.add(uid);
                            members.add(new ChatMenus.Member(uid, m.get("name").getAsString(),
                                    m.has("isOwner") && m.get("isOwner").getAsBoolean()));
                        }
                        List<ChatMenus.JoinRequest> requests = new ArrayList<>();
                        if (details.has("requests")) {
                            for (JsonElement el : details.getAsJsonArray("requests")) {
                                JsonObject r = el.getAsJsonObject();
                                requests.add(new ChatMenus.JoinRequest(r.get("userId").getAsString(), r.get("name").getAsString()));
                            }
                        }
                        chat.memberCount = members.size();
                        chat.requestCount = requests.size();
                        menus.updateManageData(members, requests, memberIds);
                    } catch (RuntimeException ignored) {}
                })).exceptionally(error -> {
                    minecraft.execute(() -> {
                        if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                        if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                        if (ChatNetwork.statusCode(error) == 403 || ChatNetwork.statusCode(error) == 404) requestRefresh();
                    });
                    return null;
                });
    }

    private void inviteMembers(Chat chat, List<String> userIds) {
        if (userIds.isEmpty() || !syncSession()) return;
        String channelId = chat.remoteId;
        long channelGen = chat.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        JsonArray arr = new JsonArray();
        userIds.forEach(arr::add);
        ChatNetwork.inviteToGroup(channelId, arr).thenAccept(res -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
            setStatus("Приглашение отправлено", 3000);
            reloadManageData(chat);
            refresh();
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось пригласить игрока"), 4500);
            });
            return null;
        });
    }

    private void handleGroupRequest(Chat chat, String userId, boolean approve) {
        if (!syncSession()) return;
        String channelId = chat.remoteId;
        long channelGen = chat.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        var call = approve
                ? ChatNetwork.approveGroupRequest(channelId, userId)
                : ChatNetwork.rejectGroupRequest(channelId, userId);
        call.thenAccept(res -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
            setStatus(approve ? "Заявка одобрена" : "Заявка отклонена", 3000);
            reloadManageData(chat);
            refresh();
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось обработать заявку"), 4500);
            });
            return null;
        });
    }

    private void removeMember(Chat chat, String userId) {
        if (!syncSession()) return;
        String channelId = chat.remoteId;
        long channelGen = chat.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.removeGroupMember(channelId, userId).thenAccept(res -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
            setStatus("Участник удален", 3000);
            reloadManageData(chat);
            refresh();
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось удалить участника"), 4500);
            });
            return null;
        });
    }

    private void leaveGroup(Chat chat) {
        if (!syncSession()) return;
        String channelId = chat.remoteId;
        long channelGen = chat.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.leaveGroup(channelId).thenAccept(res -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
            chat.resetMessages(true);
            conversations.remove(chat);
            if (current == chat) {
                current = server;
                input.setValue(current.draft);
            }
            managingChat = null;
            setStatus("Вы вышли из группы", 3500);
            showList(true);
            refresh();
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось выйти из группы"), 4500);
            });
            return null;
        });
    }

    private void openDirect() {
        if (!syncSession()) return;
        directPicker.open(font, "@ник", Set.of(), Set.of());
        popup = Popup.DIRECT;
    }

    private void closeDirect() {
        directPicker.cancel();
        popup = Popup.NONE;
    }

    private void startDirect(ChatPlayerPicker.PlayerOption player) {
        if (player == null || player.id().isEmpty()) return;
        startDirect(player.id(), player.displayName());
    }

    private void startDirect(String id, String name) {
        if (!syncSession()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.direct(id).thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            JsonObject channel = result.getAsJsonObject("channel");
            String remoteId = channel.get("id").getAsString();
            Chat target = conversations.stream().filter(chat -> remoteId.equals(chat.remoteId)).findFirst().orElse(null);
            boolean fresh = target == null || !target.historyInitialized;
            if (target == null) {
                target = new Chat(jsonString(channel, "title", name), "avatar0", "", 0);
                target.remoteId = remoteId;
                conversations.addFirst(target);
            }
            target.kind = "dm";
            mergeSnapshot(target, result.getAsJsonArray("messages"), fresh);
            directPicker.cancel();
            select(target);
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                String message = ChatMediaInput.friendlyError(error, "Не удалось открыть переписку");
                if (popup == Popup.DIRECT) directPicker.setError(message);
                setStatus(message, 4500);
            });
            return null;
        });
    }

    private void saveGroup(ChatMenus.Group group) {
        if (listing) {
            if (!syncSession()) return;
            long epoch = sessionEpoch;
            ChatNetwork.SessionStamp stamp = activeSession;
            JsonArray members = new JsonArray();
            menus.selectedPlayerIds().forEach(members::add);
            String access = accessToString(group.access());
            ChatNetwork.group(group.title(), access, group.fullHistory(), members).thenAccept(response -> minecraft.execute(() -> {
                if (!isRequestCurrent(epoch, stamp)) return;
                JsonObject channel = response.getAsJsonObject("channel");
                Chat created = new Chat(channel.get("title").getAsString(), "group", "сейчас", 0);
                created.remoteId = channel.get("id").getAsString();
                created.kind = "group";
                created.isGroup = true;
                created.isOwner = true;
                created.access = access;
                created.fullHistory = group.fullHistory();
                created.memberCount = members.size() + 1;
                created.group = group;
                conversations.addFirst(created);
                listScroll = 0;
                select(created);
            })).exceptionally(error -> {
                minecraft.execute(() -> {
                    if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                    if (!isRequestCurrent(epoch, stamp)) return;
                    setStatus(ChatMediaInput.friendlyError(error, "Не удалось создать группу"), 4500);
                });
                return null;
            });
        } else if (managingChat != null && managingChat.isGroup && managingChat.isOwner && syncSession()) {
            Chat target = managingChat;
            String channelId = target.remoteId;
            long channelGen = target.channelGen;
            long epoch = sessionEpoch;
            ChatNetwork.SessionStamp stamp = activeSession;
            String access = accessToString(group.access());
            ChatNetwork.updateGroup(channelId, group.title(), access, group.fullHistory())
                    .thenAccept(response -> minecraft.execute(() -> {
                        if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                        target.group = group;
                        target.title = group.title();
                        target.access = access;
                        target.fullHistory = group.fullHistory();
                        setStatus("Настройки группы сохранены", 3000);
                        refresh();
                    })).exceptionally(error -> {
                        minecraft.execute(() -> {
                            if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                            setStatus(ChatMediaInput.friendlyError(error, "Не удалось сохранить группу"), 4500);
                        });
                        return null;
                    });
        } else {
            current.group = group;
            current.title = group.title();
        }
    }

    private void expandIcon(GuiGraphics g, Box expand) {
        int cx = expand.x + expand.w / 2;
        int cy = expand.y + expand.h / 2;
        for (int dx = -1; dx <= 1; dx += 2) for (int dy = -1; dy <= 1; dy += 2) {
            int offset = expanded ? 2 : 5;
            int end = expanded ? 5 : 2;
            g.hLine(cx + dx * offset, cx + dx * end, cy + dy * offset, 0xfff0f3f7);
            g.vLine(cx + dx * offset, cy + dy * offset, cy + dy * end, 0xfff0f3f7);
        }
    }

    private void drawChannels(GuiGraphics g) {
        List<Chat> options = new ArrayList<>();
        if (localAvailable) options.add(local);
        if (globalAvailable) options.add(global);
        if (options.isEmpty()) return;
        Box title = box("title");
        int x = title.right() - 104;
        int y = box("header").bottom();
        frame(g, x - 5, y, 124, 9 + options.size() * 21);
        y += 5;
        for (Chat channel : options) {
            Box item = new Box(x, y, 114, 20);
            button(g, x, y, item.w, item.h, item.contains(mouseX, mouseY));
            targets.add(new Target(item, () -> select(channel)));
            g.drawString(font, font.plainSubstrByWidth(channel.title, item.w - 22), x + 7, y + 6, channel == server ? 0xffff55 : WHITE);
            if (server == channel) g.drawString(font, "✔", item.right() - 14, y + 6, 0xffff55);
            y += 21;
        }
    }

    private List<Chat> displayedChats() {
        List<Chat> chats = new ArrayList<>();
        if (expanded && separateChannels) {
            if (localAvailable) chats.add(local);
            if (globalAvailable) chats.add(global);
        }
        if (chats.isEmpty()) chats.add(server);
        chats.addAll(conversations);
        return chats;
    }

    private int listLimit(Box area) {
        return Math.max(0, displayedChats().size() - (area.h - 8) / ROW);
    }

    private int thumbHeight(Box area) {
        int track = area.h - 8;
        return Math.max(12, track * (track / ROW) / displayedChats().size());
    }

    private void scrollList(double y) {
        Box area = listArea();
        int thumb = thumbHeight(area);
        double fraction = (y - area.y - 1 - thumb / 2.0) / (area.h - 8 - thumb);
        listScroll = (int)Math.round(Mth.clamp(fraction, 0.0, 1.0) * listLimit(area));
    }

    private void drawSidebar(GuiGraphics g) {
        Box area = listArea();
        glassFrame(g, area.x, area.y - 28, area.w, area.h + 28);
        g.drawString(font, "Чаты", area.x + 9, area.y - 18, WHITE, true);
        menuButton(g, new Box(area.right() - 37, area.y - 22, 31, 17), "ЛС +", this::openDirect);
        if (area.w >= 132) menuButton(g, new Box(area.right() - 83, area.y - 22, 43, 17), "Группы", this::openGroups);
        drawList(g, area);
    }

    private void drawList(GuiGraphics g, Box area) {
        var chats = displayedChats();
        int x = area.x + 6, w = area.w - 12;
        int rows = (area.h - 8) / ROW;
        int limit = listLimit(area);
        listScroll = Math.min(listScroll, limit);
        int track = area.h - 8;
        if (limit > 0) {
            w -= 9;
            int thumb = thumbHeight(area);
            int pos = (track - thumb) * listScroll / limit;
            slot(g, x + w + 1, area.y, 8, track + 2, 0xff444444);
            button(g, x + w + 2, area.y + 1 + pos, 6, thumb, false);
        }
        glassSlot(g, x, area.y, w, track + 2, 0x7a161c25);
        Box inner = new Box(x + 1, area.y + 1, w - 2, track);
        scissor(g, inner.x, inner.y, inner.right(), inner.bottom());
        for (int i = listScroll; i < Math.min(listScroll + rows, chats.size()); i++) {
            Chat chat = chats.get(i);
            int y = inner.y + ROW * (i - listScroll);
            Box row = new Box(inner.x, y, inner.w, ROW);
            boolean hovered = row.contains(mouseX, mouseY);
            int fill = chat == current ? 0xb73d5265 : hovered ? 0xa7394759 : 0x6026303d;
            glassSlot(g, row.x, row.y, row.w, row.h, fill);
            targets.add(new Target(row, () -> select(chat)));
            int left = row.x + 5;
            slot(g, left, y + 4, 22, 22, 0xff575757);
            drawBadge(g, chat, left + 3, y + 7);
            int right = row.right() - 7;
            String name = chat == server ? server.title : chat.title;
            g.drawString(font, font.plainSubstrByWidth(name, row.w - 47 - font.width(chat.time)), left + 28, y + 5, chat == current ? 0xffff55 : WHITE);
            g.drawString(font, chat.time, right - font.width(chat.time), y + 5, 0xe9e9e9);
            if (chat.unread > 0) {
                g.fill(right - 12, y + 15, right, y + 26, 0xff303030);
                g.drawString(font, Integer.toString(chat.unread), right - 9, y + 17, 0xffff55);
            }
            String text = font.plainSubstrByWidth(chat.preview(), row.w - 59);
            g.drawString(font, text, left + 28, y + 17, chat.draft.isBlank() ? 0xe5e5e5 : 0xffdd97);
        }
        g.disableScissor();
    }

    private void drawComposer(GuiGraphics g, int x, int y, float partialTick) {
        Box attach = box("attach");
        int barX = attach.x;
        int barW = box("send").right() - attach.x;
        if (pendingUpload != null || !statusText.isEmpty()) {
            int barY = attach.y - 16 - (replyTarget != null ? 16 : 0);
            slot(g, barX, barY, barW, 14, 0xff2a2a2a);
            if (pendingUpload != null) {
                String label = "Файл: " + pendingUpload.name();
                g.drawString(font, font.plainSubstrByWidth(label, barW - 22), barX + 4, barY + 3, 0xffa5ff88, false);
                Box clear = new Box(barX + barW - 14, barY + 1, 13, 12);
                control(g, clear, "×", 0xffffaaaa, () -> clearPendingUpload(true));
            } else {
                g.drawString(font, font.plainSubstrByWidth(statusText, barW - 8), barX + 4, barY + 3, 0xffffcf76, false);
            }
        }
        if (replyTarget != null) {
            int barY = attach.y - 16;
            slot(g, barX, barY, barW, 14, 0xff2a2a2a);
            String label = replyBarLabel(replyTarget);
            g.drawString(font, font.plainSubstrByWidth(label, barW - 22), barX + 4, barY + 3, 0xffffcf76, false);
            Box clear = new Box(barX + barW - 14, barY + 1, 13, 12);
            control(g, clear, "×", 0xffffaaaa, () -> replyTarget = null);
        }
        menuButton(g, attach, "+", () -> popup = Popup.ATTACH);
        Box emoji = box("emoji");
        menuButton(g, emoji, "", () -> {
            refreshPacks(false);
            picker.open(font);
            popup = Popup.PICKER;
        });
        image(g, "smile", new Box(emoji.x + 3, emoji.y + 3, 12, 12));
        menuButton(g, box("send"), "➤", () -> send(""));
        Box field = box("field");
        glassSlot(g, field.x, field.y, field.w, field.h, 0xa5141820);
        boolean writing = popup == Popup.NONE;
        if (input.isFocused() != writing) input.setFocused(writing);
        input.setPosition(field.x + 4, field.y + (field.h - 8) / 2);
        input.setWidth(Math.max(10, field.w - 8));
        String hint = current == server && !separateChannels ? server.title : current.title;
        vanilla.applyPlaceholder(" " + hint + (current == server && separateChannels && localAvailable ? " чат" : ""));
        if (!renderDraft(g, writing)) input.render(g, x, y, partialTick);
    }

    private List<DraftIcon> draftIcons() {
        String text = input.getValue();
        if (text.indexOf(':') < 0 || text.startsWith("/") || attachLink) return List.of();
        List<DraftIcon> icons = new ArrayList<>();
        var spans = current.emoji.spans(text);
        int next = 0;
        for (int i = 0; i < text.length();) {
            if (next < spans.size() && spans.get(next).start() == i) {
                var span = spans.get(next++);
                icons.add(new DraftIcon(i, span.end(), span.item()));
                i = span.end();
            } else {
                int end = text.charAt(i) == ':' ? MediaPicker.builtinEnd(text, i) : i;
                if (end > i && (next == spans.size() || end <= spans.get(next).start())) {
                    icons.add(new DraftIcon(i, end, null));
                    i = end;
                } else i++;
            }
        }
        return icons;
    }

    private boolean renderDraft(GuiGraphics g, boolean writing) {
        List<DraftIcon> icons = draftIcons();
        if (icons.isEmpty() || !input.getHighlighted().isEmpty()) {
            draftScroll = 0;
            return false;
        }
        String text = input.getValue();
        int cursor = input.getCursorPosition(), caret = 0, pos = 0;
        for (var icon : icons) {
            if (icon.start >= cursor) break;
            if (icon.end > cursor) return false;
            caret += font.width(text.substring(pos, icon.start)) + 11;
            pos = icon.end;
        }
        caret += font.width(text.substring(pos, cursor));
        int left = input.getX(), y = input.getY(), right = left + input.getWidth();
        draftScroll = Mth.clamp(draftScroll, Math.max(0, caret - input.getWidth() + 2), caret);
        int x = left - draftScroll;
        scissor(g, left, y - 2, right, y + 11);
        pos = 0;
        for (var icon : icons) {
            String plain = text.substring(pos, icon.start);
            g.drawString(font, plain, x, y, WHITE);
            x += font.width(plain);
            if (x + 10 >= left && x < right) {
                if (icon.media == null) {
                    g.drawString(font, MediaPicker.format(text.substring(icon.start, icon.end), WHITE), x, y, WHITE);
                } else if (canViewPacks) {
                    var entry = ChatImageCache.getOrFetch(packCacheKey(icon.media.refId()), "/api/chat/pack-items/" + icon.media.refId());
                    if (entry != null) MediaPicker.drawCachedImage(g, entry, x, y - 1, 10);
                    else g.drawString(font, "·", x + 3, y, MUTED);
                }
            }
            x += 11;
            pos = icon.end;
        }
        g.drawString(font, text.substring(pos), x, y, WHITE);
        if (writing && (net.minecraft.Util.getMillis() / 400 % 2 == 0)) {
            int cx = left - draftScroll + caret;
            g.fill(cx, y - 1, cx + 1, y + 9, 0xffeeeeee);
        }
        g.disableScissor();
        return true;
    }

    private boolean clickDraft(double mouseX, double mouseY, int button) {
        var icons = draftIcons();
        if (icons.isEmpty() || !input.getHighlighted().isEmpty() || button != 0) return input.mouseClicked(mouseX, mouseY, button);
        String text = input.getValue();
        int x = input.getX() - draftScroll, pos = 0, next = 0;
        while (pos < text.length()) {
            int end, width;
            if (next < icons.size() && icons.get(next).start == pos) {
                end = icons.get(next++).end;
                width = 11;
            } else {
                end = text.offsetByCodePoints(pos, 1);
                width = font.width(text.substring(pos, end));
            }
            if (mouseX < x + width / 2.0) break;
            x += width;
            pos = end;
        }
        input.moveCursorTo(pos, hasShiftDown());
        return true;
    }

    private boolean editDraft(int key, int scan, int mods) {
        boolean back = key == GLFW.GLFW_KEY_LEFT || key == GLFW.GLFW_KEY_BACKSPACE;
        boolean delete = key == GLFW.GLFW_KEY_BACKSPACE || key == GLFW.GLFW_KEY_DELETE;
        if ((back || delete || key == GLFW.GLFW_KEY_RIGHT) && !hasControlDown()
                && (input.getHighlighted().isEmpty() || !delete)) {
            int cursor = input.getCursorPosition();
            for (var icon : draftIcons()) {
                if (cursor != (back ? icon.end : icon.start)) continue;
                int target = back ? icon.start : icon.end;
                if (delete) input.deleteCharsToPos(target);
                else input.moveCursorTo(target, hasShiftDown());
                return true;
            }
        }
        return input.keyPressed(key, scan, mods);
    }

    private void control(GuiGraphics g, Box b, String label, int color, Runnable action) {
        if (b.contains(mouseX, mouseY)) g.fill(b.x, b.y, b.right(), b.bottom(), 0x30ffffff);
        g.drawCenteredString(font, label, b.x + b.w / 2, b.y + (b.h - 8) / 2, color);
        targets.add(new Target(b, action));
    }

    private static void image(GuiGraphics g, String id, Box b) {
        sprite(g, id, b.x, b.y, b.w, b.h);
    }

    private boolean personalConversation(Chat chat) {
        return chat != local && chat != global;
    }

    private int messageLineWidth(Chat chat, int areaWidth, int inset) {
        int available = areaWidth - inset - 6;
        return Math.max(50, personalConversation(chat) ? available * 4 / 5 : available);
    }

    private int measureMessageHeight(Chat target, Message m) {
        Box bounds = box("messages");
        int inset = menus.enabled(Setting.AVATARS) ? 16 : 4;
        int lineWidth = messageLineWidth(target, Math.max(20, bounds.w - 14 - (maxScroll > 0 ? HISTORY_SCROLLBAR_W + 2 : 0)), inset);
        boolean reactions = menus.enabled(Setting.REACTIONS) && target.reactions.containsKey(m.id);
        boolean load = target.openedPhotos || menus.enabled(!personalConversation(target) ? Setting.SERVER
                : target.isGroup || target.group != null ? Setting.GROUP : Setting.PERSONAL);
        return measureMessage(m, lineWidth, load, reactions, false, personalConversation(target)).height();
    }

    private MessageMetrics measureMessage(Message m, int lineWidth, boolean load, boolean reactions, boolean fetchImages,
                                          boolean splitMessages) {
        String name = m.header();
        int nameColor = m.pending ? MUTED : (menus.enabled(Setting.COLORS) ? COLORS[m.avatar] : WHITE);
        var heading = Component.literal(name + " ").withColor(nameColor);
        int cursor = 0;
        int textColor = m.pending ? MUTED : WHITE;
        for (int i = 0; i < m.inline.size(); i++) {
            var span = m.inline.get(i);
            heading.append(MediaPicker.format(m.text.substring(cursor, span.start()), textColor));
            int glyph = INLINE_BASE + i;
            heading.append(Component.literal(Character.toString(glyph)).withStyle(style -> style.withFont(INLINE_FONT)));
            cursor = span.end();
        }
        heading.append(MediaPicker.format(m.text.substring(cursor), textColor));
        int iconWidth = switch (m.image) {
            case "heart", "gem", "star" -> 13;
            default -> 0;
        };
        var lines = font.split(heading, lineWidth - iconWidth);
        String waterUri = WaterMediaBridge.extractRemoteUri(m.text);
        int mediaButtonHeight = waterUri != null ? 15 : 0;
        boolean linkAttachment = m.image.startsWith("link:");
        int galleryWidth = Math.min(lineWidth, expanded ? 240 : menus.enabled(Setting.LARGE) ? 196 : 140);
        int galleryHeight = galleryWidth / 3;
        int richHeight = 0;
        ChatImageCache.Entry readyImage = null;
        int imageDrawW = 0, imageDrawH = 0;
        boolean packVisible = false;
        if (m.media != null) {
            if (m.media.isImage()) {
                if (load) {
                    readyImage = fetchImages
                            ? ChatImageCache.getOrFetch(m.media.imageCacheKey(), m.media.imagePath())
                            : null;
                    if (readyImage != null) {
                        int maxW = Math.min(lineWidth, expanded ? 220 : menus.enabled(Setting.LARGE) ? 176 : 128);
                        int maxH = expanded ? 140 : menus.enabled(Setting.LARGE) ? 112 : 84;
                        float scale = Math.min(1f, Math.min((float) maxW / readyImage.width(), (float) maxH / readyImage.height()));
                        imageDrawW = Math.max(16, Math.round(readyImage.width() * scale));
                        imageDrawH = Math.max(16, Math.round(readyImage.height() * scale));
                        richHeight = imageDrawH + 4;
                    } else {
                        richHeight = 14;
                    }
                } else {
                    richHeight = 15;
                }
            } else if (m.media.isPackMedia()) {
                packVisible = canViewPacks && isPackMediaVisible(m, m.media);
                if (!canViewPacks || !packVisible) richHeight = 14;
                else richHeight = m.media.isPackEmoji() ? 18 : Math.min(lineWidth, menus.stickerSize(32)) + 4;
            }
        }
        String replyText = m.reply != null
                ? font.plainSubstrByWidth("↪ " + replyDisplay(m.reply), Math.max(24, lineWidth - 8))
                : null;
        int extra = switch (m.image) {
            case "gallery" -> load ? galleryHeight + 4 : 14;
            case "hidden" -> visible() ? Math.min(lineWidth, menus.stickerSize(38)) + 2 : 0;
            default -> m.image.startsWith("sticker/") ? Math.min(lineWidth, menus.stickerSize(32)) + 2 : 0;
        } + richHeight + mediaButtonHeight + (linkAttachment ? 15 : 0) + (reactions ? 11 : 0)
                + (replyText != null ? LINE + 2 : 0);
        return new MessageMetrics(lines, iconWidth, waterUri, mediaButtonHeight, linkAttachment,
                readyImage, imageDrawW, imageDrawH, packVisible, richHeight, extra,
                lines.size() * LINE + extra + (splitMessages ? 7 : 0), replyText);
    }

    private int bubbleContentWidth(Message message, MessageMetrics metrics, List<Reaction> reactions, int limit, int galleryWidth) {
        int width = 24;
        for (var line : metrics.lines()) width = Math.max(width, font.width(line) + metrics.iconWidth());
        int media = 0;
        if (metrics.waterUri() != null || metrics.linkAttachment()) media = 98;
        if (message.media != null) {
            int attached = message.media.isImage()
                    ? Math.max(112, metrics.imageDrawW())
                    : metrics.packVisible() ? metrics.richHeight() : 94;
            media = Math.max(media, attached);
        }
        if (message.image.equals("gallery")) media = Math.max(media, galleryWidth);
        if (message.image.startsWith("sticker/")) media = Math.max(media, menus.stickerSize(32));
        if (message.image.equals("hidden")) media = Math.max(media, menus.stickerSize(38));
        if (metrics.replyText() != null) width = Math.max(width, font.width(metrics.replyText()) + 8);
        int reactionWidth = 0;
        for (Reaction reaction : reactions) reactionWidth += 17 + font.width(Integer.toString(reaction.count()));
        return Math.min(limit, Math.max(Math.max(width, media), reactionWidth));
    }

    private int historyThumbHeight(Box area) {
        if (maxScroll <= 0 || area.h <= 0) return area.h;
        return Math.max(12, area.h * area.h / (area.h + maxScroll));
    }

    private void scrollHistoryTo(double pointerY) {
        if (historyTrackBox == null || maxScroll <= 0) return;
        int thumb = historyThumbHeight(historyTrackBox);
        int travel = Math.max(1, historyTrackBox.h - thumb);
        double fraction = (pointerY - historyTrackBox.y - thumb / 2.0) / travel;
        double clamped = Mth.clamp(fraction, 0.0, 1.0);
        current.scroll = (int) Math.round((1.0 - clamped) * maxScroll);
        maybeAutoLoadOlder();
    }

    private void maybeAutoLoadOlder() {
        if (maxScroll > 0 && current.scroll >= maxScroll - HISTORY_AUTOLOAD_MARGIN
                && current.hasMoreHistory && !current.historyLoading && current.aroundLoadingId.isEmpty()
                && current.historyError.isEmpty()) {
            loadOlderHistory(current);
        }
    }

    private List<ChatVanillaBridge.SystemMessage> serverOutput() {
        long epoch = ChatVanillaBridge.connectionEpoch();
        long sequence = ChatVanillaBridge.latestSequence();
        if (epoch != systemEpoch || sequence != systemSequence) {
            systemEpoch = epoch;
            systemSequence = sequence;
            systemMessages = ChatVanillaBridge.systemMessages();
        }
        return systemMessages;
    }

    private static String appearanceKey(Message message) {
        return message.clientId.isEmpty() ? message.id : message.clientId;
    }

    static int entranceOffset(long elapsedNanos) {
        float progress = Mth.clamp(elapsedNanos / (float) MESSAGE_APPEAR_NS, 0, 1);
        float remaining = 1 - progress;
        return Math.round(8 * remaining * remaining);
    }

    private void drawHistory(GuiGraphics g) {
        Box bounds = box("messages");
        int barCount = !listing
                ? (replyTarget != null ? 1 : 0) + (pendingUpload != null || !statusText.isEmpty() ? 1 : 0) : 0;
        int barReserve = barCount * 16;
        int frameH = Math.max(10, bounds.h - barReserve);
        boolean showScrollbar = maxScroll > 0;
        int contentRightPad = showScrollbar ? HISTORY_SCROLLBAR_W + 2 : 0;
        glassSlot(g, bounds.x + 6, bounds.y, bounds.w - 12, frameH, 0x9c131921);
        Box area = new Box(bounds.x + 7, bounds.y + 1, Math.max(20, bounds.w - 14 - contentRightPad), Math.max(8, frameH - 2));
        lastHistoryAreaH = area.h;
        historyTrackBox = null;
        jumpBottomBox = null;
        boolean avatars = menus.enabled(Setting.AVATARS);
        boolean reactions = menus.enabled(Setting.REACTIONS);
        boolean splitMessages = personalConversation(current);
        boolean load = current.openedPhotos || menus.enabled(!splitMessages ? Setting.SERVER
                : current.isGroup || current.group != null ? Setting.GROUP : Setting.PERSONAL);
        int inset = avatars ? 16 : 4;
        int scroll = current.scroll;
        int lineWidth = messageLineWidth(current, area.w, inset);
        int galleryWidth = Math.min(lineWidth, expanded ? 240 : menus.enabled(Setting.LARGE) ? 196 : 140);
        int galleryHeight = galleryWidth / 3;
        var messages = current.messages;
        List<ChatVanillaBridge.SystemMessage> system = current == local ? serverOutput() : List.of();
        int systemIndex = system.size() - 1;
        int y = area.bottom() - 3 + scroll;
        int firstTarget = targets.size();
        long renderTime = System.nanoTime();
        Map<String, int[]> messagePositions = new HashMap<>();
        current.arriving.values().removeIf(start -> renderTime - start >= MESSAGE_APPEAR_NS);
        scissor(g, area.x, area.y, area.right(), area.bottom());
        if (!current.newerHistoryCursor.isEmpty()) {
            y -= HISTORY_TOP_BAR;
            if (y + HISTORY_TOP_BAR > area.y && y < area.bottom()) {
                int bw = Math.min(155, area.w - 8);
                int bx = area.x + (area.w - bw) / 2;
                if (current.newerHistoryLoading)
                    g.drawCenteredString(font, "Загрузка истории...", area.x + area.w / 2, y + 5, MUTED);
                else menuButton(g, new Box(bx, y + 2, bw, 14), tr("screen.mediachat.hud.load_newer"), () -> loadNewerHistory(current));
            }
        }
        if (messages.isEmpty() && current.group != null) {
            int cx = area.x + area.w / 2, cy = area.y + area.h / 2;
            g.renderItem(current.group.badge(), cx - 8, cy - 25);
            g.drawCenteredString(font, "Группа создана", cx, cy - 4, 0xffff99);
            g.drawCenteredString(font, "Участников: " + (current.group.players().size() + 1), cx, cy + 10, MUTED);
        }
        for (int i = messages.size() - 1; i >= 0 || systemIndex >= 0;) {
            if (systemIndex >= 0 && (i < 0 || system.get(systemIndex).receivedAtMs() >= messages.get(i).createdAt())) {
                var entry = system.get(systemIndex--);
                int systemLineWidth = Math.max(50, area.w - 10);
                int left = area.x + 4 - entranceOffset((System.currentTimeMillis() - entry.receivedAtMs()) * 1_000_000);
                if (entry.isPublicService()) {
                    var content = Component.empty().withColor(WHITE).append(entry.message());
                    var lines = font.split(content, Math.max(46, systemLineWidth - 4));
                    int rowHeight = LINE + lines.size() * LINE + 4;
                    y -= rowHeight;
                    if (y + rowHeight > area.y && y < area.bottom()) {
                        g.fill(area.x + 2, y + 2, area.x + 4, y + rowHeight - 2, SERVICE_BAR_COLOR);
                        int top = y + 2;
                        g.drawString(font, ChatVanillaBridge.SERVICE_LABEL, left + 2, top, SERVICE_LABEL_COLOR, false);
                        top += LINE;
                        for (var line : lines) {
                            g.drawString(font, line, left + 2, top, WHITE);
                            Box lineBounds = new Box(left + 2, top, Math.min(systemLineWidth - 4, font.width(line)), LINE).clippedTo(area);
                            if (lineBounds.h > 0) systemLines.add(new SystemLine(lineBounds, line, false));
                            top += LINE;
                        }
                    }
                } else {
                    var content = Component.empty().withColor(PRIVATE_SYSTEM_COLOR).append(entry.message());
                    var lines = font.split(content, systemLineWidth);
                    int rowHeight = lines.size() * LINE + 2;
                    y -= rowHeight;
                    if (y + rowHeight > area.y && y < area.bottom()) {
                        int top = y + 1;
                        for (var line : lines) {
                            g.drawString(font, line, left, top, PRIVATE_SYSTEM_COLOR);
                            Box lineBounds = new Box(left, top, Math.min(systemLineWidth, font.width(line)), LINE).clippedTo(area);
                            if (lineBounds.h > 0) systemLines.add(new SystemLine(lineBounds, line, true));
                            top += LINE;
                        }
                    }
                }
                continue;
            }
            Message m = messages.get(i);
            List<Reaction> displayed = reactions ? current.reactions.getOrDefault(m.id, List.of()) : List.of();
            MessageMetrics metrics = measureMessage(m, lineWidth, load, !displayed.isEmpty(), true, splitMessages);
            int h = metrics.height();
            if (i < messages.size() - 1 && menus.enabled(Setting.SPACED)) y -= 3;
            i--;
            y -= h;
            int msgTop = y;
            int msgBottom = y + h;
            if (!m.id.isEmpty()) messagePositions.put(m.id, new int[]{msgTop, msgBottom});
            boolean firstUnread = current.unread > 0 && !current.firstUnreadId.isEmpty()
                    && current.firstUnreadId.equals(m.id);
            if (msgBottom > area.y && msgTop < area.bottom()) {
                boolean own = m.avatar == 3;
                boolean mentioned = mentionsMe(m);
                Long appeared = current.arriving.get(appearanceKey(m));
                int slide = appeared == null ? 0 : entranceOffset(renderTime - appeared);
                int contentLeft = area.x + inset - slide;
                int contentWidth = lineWidth;
                int bubbleLeft = 0;
                int bubbleWidth = 0;
                if (splitMessages) {
                    contentWidth = bubbleContentWidth(m, metrics, displayed, lineWidth, galleryWidth);
                    bubbleWidth = contentWidth + inset + 5;
                    bubbleLeft = own ? area.right() - bubbleWidth - 3 + slide : area.x + 3 - slide;
                    contentLeft = bubbleLeft + inset;
                    glassSlot(g, bubbleLeft, y + 1, bubbleWidth, h - 2, own ? 0xb7355059 : 0xb32c3543);
                }
                if (mentioned) {
                    int backdropLeft = splitMessages ? bubbleLeft : area.x + 1;
                    int backdropRight = splitMessages ? bubbleLeft + bubbleWidth : area.right() - 1;
                    g.fill(backdropLeft, y + 1, backdropRight, y + h - 1, 0x3dffd84d);
                    g.fill(backdropLeft, y + 1, backdropLeft + 2, y + h - 1, 0xccffd84d);
                }
                Box rowBox = (splitMessages
                        ? new Box(bubbleLeft, y, bubbleWidth, h)
                        : new Box(area.x, y, area.w, h)).clippedTo(area);
                if (rowBox.h > 0) messageTargets.add(new Target(rowBox, () -> openMessageMenu(m)));
                int left = contentLeft;
                int top = y + (splitMessages ? 4 : 1);
                if (metrics.replyText() != null) {
                    g.fill(left, top, left + 2, top + LINE - 1, 0xffffcf76);
                    g.drawString(font, metrics.replyText(), left + 5, top, 0xffc7d3df, false);
                    if (m.reply != null && !m.reply.id().isEmpty()) {
                        Box replyBox = new Box(left, top - 1,
                                Math.min(contentWidth, font.width(metrics.replyText()) + 6), LINE).clippedTo(area);
                        if (replyBox.h > 0) targets.add(new Target(replyBox, () -> jumpToMessage(current, m.reply.id())));
                    }
                    top += LINE + 2;
                }
                if (avatars) drawSender(g, m, left - inset + 3, top - 1);
                if (!m.sender.id().isEmpty()) {
                    int senderX = avatars ? left - inset + 3 : left;
                    int senderWidth = Math.min(contentWidth, font.width(m.header()));
                    Box senderBounds = new Box(senderX, top - 1, left - senderX + senderWidth, LINE).clippedTo(area);
                    if (senderBounds.h > 0) senderTargets.add(new SenderTarget(senderBounds, m, own));
                }
                for (var line : metrics.lines()) {
                    g.drawString(font, line, left, top, m.pending ? MUTED : WHITE);
                    if (!m.inline.isEmpty()) drawInline(g, m, line, left, top);
                    top += LINE;
                }
                if (metrics.waterUri() != null) {
                    menuButton(g, new Box(left, top, 98, 13), "Открыть медиа",
                            () -> openMedia(metrics.waterUri()));
                    top += metrics.mediaButtonHeight();
                }
                if (metrics.linkAttachment()) {
                    menuButton(g, new Box(left, top, 98, 13), "Открыть медиа",
                            () -> net.minecraft.Util.getPlatform().openUri(java.net.URI.create(m.image.substring("link:".length()))));
                    top += 15;
                }
                if (m.media != null) {
                    if (m.media.isImage()) {
                        if (!load) {
                            menuButton(g, new Box(left, top, 112, 13), "Показать картинки", () -> current.openedPhotos = true);
                        } else if (metrics.readyImage() != null) {
                            Box imgBox = new Box(left, top + 1, metrics.imageDrawW(), metrics.imageDrawH());
                            slot(g, imgBox.x - 1, imgBox.y - 1, imgBox.w + 2, imgBox.h + 2, 0xff222222);
                            RenderSystem.enableBlend();
                            g.blit(metrics.readyImage().texture(), imgBox.x, imgBox.y, imgBox.w, imgBox.h,
                                    0, 0, metrics.readyImage().width(), metrics.readyImage().height(),
                                    metrics.readyImage().width(), metrics.readyImage().height());
                            MessageMedia clicked = m.media;
                            targets.add(new Target(imgBox, () -> {
                                photo = "";
                                photoCacheKey = clicked.imageCacheKey();
                                photoTitle = clicked.name();
                                popup = Popup.PHOTO;
                            }));
                        } else {
                            ChatImageCache.State st = ChatImageCache.state(m.media.imageCacheKey());
                            String label = switch (st) {
                                case FORBIDDEN -> "Нет доступа к фото";
                                case FAILED -> "Ошибка загрузки фото";
                                default -> "Загрузка фото...";
                            };
                            g.drawString(font, label, left, top + 2, MUTED, false);
                        }
                        top += metrics.richHeight();
                    } else if (m.media.isPackMedia()) {
                        if (!canViewPacks) {
                            g.drawString(font, "Нет прав на наборы", left, top + 2, MUTED, false);
                        } else if (!metrics.packVisible()) {
                            String hiddenLabel = m.media.isPackEmoji() ? "Эмодзи скрыт  >" : "Стикер скрыт  >";
                            Box b = new Box(left, top + 1, font.width(hiddenLabel) + 10, 12);
                            g.fill(b.x, b.y, b.right(), b.bottom(), 0xff555555);
                            MessageMedia pending = m.media;
                            String msgId = m.id;
                            control(g, b, hiddenLabel, MUTED, () -> {
                                permissionMedia = pending;
                                permissionMessageId = msgId;
                                popup = Popup.PERMISSION;
                            });
                        } else {
                            int size = m.media.isPackEmoji() ? 14 : Math.min(lineWidth, menus.stickerSize(32));
                            String key = mediaKey(m, m.media);
                            ChatImageCache.Entry entry = fetchItem(m, m.media);
                            if (entry != null) {
                                MediaPicker.drawCachedImage(g, entry, left, top + 1, size);
                            } else {
                                ChatImageCache.State st = ChatImageCache.state(key);
                                String label = st == ChatImageCache.State.FORBIDDEN ? "Нет доступа" : "Загрузка...";
                                g.drawString(font, label, left, top + 2, MUTED, false);
                            }
                        }
                        top += metrics.richHeight();
                    }
                }
                if (metrics.iconWidth() > 0) {
                    image(g, m.image, new Box(left + font.width(metrics.lines().getLast()) + 2, top - LINE - 1, 10, 10));
                } else if (m.image.equals("gallery") && !load) {
                    menuButton(g, new Box(left, top, 112, 13), "Показать картинки", () -> current.openedPhotos = true);
                } else if (m.image.equals("gallery")) {
                    int first = galleryWidth * 3 / 5;
                    thumbnail(g, "lake", new Box(left, top + 1, first, galleryHeight));
                    thumbnail(g, "cabin", new Box(left + first + 2, top + 1, galleryWidth - first - 2, galleryHeight));
                } else if (m.image.equals("hidden") && !visible()) {
                    String name = m.header();
                    int start = left + font.width(name) + 5;
                    Box b = new Box(start, y, font.width("Стикер скрыт  >") + 10, LINE);
                    g.fill(b.x, b.y, b.right(), b.bottom(), 0xff555555);
                    control(g, b, "Стикер скрыт  >", MUTED, () -> {
                        permissionMedia = null;
                        permissionMessageId = "";
                        popup = Popup.PERMISSION;
                    });
                } else if (m.image.startsWith("sticker/")) {
                    MediaPicker.drawSticker(g, m.image, left, top, Math.min(lineWidth, menus.stickerSize(32)));
                } else if (m.image.equals("hidden")) {
                    int size = Math.min(lineWidth, menus.stickerSize(38));
                    image(g, "fox", new Box(left, top, size, size));
                }
                if (reactions && !m.id.isEmpty()) {
                    Box row = splitMessages
                            ? new Box(left - inset, y, contentWidth + inset + 5, h).clippedTo(area)
                            : new Box(area.x, y, area.w, h).clippedTo(area);
                    int actionX = splitMessages
                            ? (own ? Math.max(area.x, row.x - 15) : Math.min(area.right() - 14, row.right() + 2))
                            : area.right() - 14;
                    Box add = new Box(actionX, Math.max(y, area.y), 13, 10);
                    if (popup == Popup.NONE && (row.contains(mouseX, mouseY) || add.contains(mouseX, mouseY))) {
                        g.fill(add.x, add.y, add.right(), add.bottom(), 0xff494949);
                        g.drawCenteredString(font, "+", add.x + 6, add.y + 1, WHITE);
                        targets.add(new Target(add, () -> openReactionPicker(m)));
                    }
                    drawReactionChips(g, m, displayed, left, y + h - (splitMessages ? 13 : 10),
                            splitMessages ? left + contentWidth : area.right());
                }
            }
            if (firstUnread) {
                y -= UNREAD_DIVIDER_H;
                if (y + UNREAD_DIVIDER_H > area.y && y < area.bottom()) {
                    String label = tr("screen.mediachat.hud.new_messages");
                    int labelW = font.width(label);
                    int cx = area.x + area.w / 2;
                    int cy = y + UNREAD_DIVIDER_H / 2;
                    g.fill(cx - labelW / 2 - 5, y + 1, cx + labelW / 2 + 5, y + UNREAD_DIVIDER_H - 1, 0xcc1b222b);
                    g.drawCenteredString(font, label, cx, y + 2, 0xffffcf76);
                    g.fill(area.x + 4, cy, cx - labelW / 2 - 8, cy + 1, 0x88ffcf76);
                    g.fill(cx + labelW / 2 + 8, cy, area.right() - 4, cy + 1, 0x88ffcf76);
                }
            }
        }
        boolean showTopBar = current.historyLoading || !current.aroundLoadingId.isEmpty()
                || !current.historyError.isEmpty() || current.hasMoreHistory;
        if (showTopBar) {
            y -= HISTORY_TOP_BAR;
            if (y + HISTORY_TOP_BAR > area.y && y < area.bottom()) {
                int bw = Math.min(138, area.w - 8);
                int bx = area.x + (area.w - bw) / 2;
                int by = y + 2;
                if (current.historyLoading || !current.aroundLoadingId.isEmpty()) {
                    g.drawCenteredString(font, "Загрузка истории...", area.x + area.w / 2, by + 3, MUTED);
                } else if (!current.historyError.isEmpty()) {
                    menuButton(g, new Box(bx, by, bw, 14), "Повторить загрузку", () -> loadOlderHistory(current));
                } else {
                    menuButton(g, new Box(bx, by, bw, 14), "Загрузить раньше", () -> loadOlderHistory(current));
                }
            }
        }
        g.disableScissor();
        targets.subList(firstTarget, targets.size()).replaceAll(t -> new Target(t.bounds.clippedTo(area), t.action));
        maxScroll = Math.max(0, area.y + scroll - y + 2);
        int layoutScroll = scroll;
        scroll = Math.min(maxScroll, scroll);
        current.scroll = scroll;
        int scrollDelta = scroll - layoutScroll;
        boolean wasJumping = !current.pendingScrollId.isEmpty() || !current.aroundLoadingId.isEmpty();
        if (!current.pendingScrollId.isEmpty()) {
            String targetId = current.pendingScrollId;
            current.pendingScrollId = "";
            int[] pos = messagePositions.get(targetId);
            if (pos != null) {
                int desiredTop = area.y + 6;
                int delta = desiredTop - (pos[0] + scrollDelta);
                if (pos[1] - pos[0] <= area.h - 8 && pos[1] + scrollDelta + delta > area.bottom() - 4) {
                    delta = area.bottom() - 4 - (pos[1] + scrollDelta);
                }
                int nextScroll = Mth.clamp(scroll + delta, 0, maxScroll);
                scrollDelta += nextScroll - scroll;
                scroll = nextScroll;
                current.scroll = scroll;
            }
        }
        String latestVisibleId = "";
        for (int i = current.messages.size() - 1; i >= 0; i--) {
            Message visibleMessage = current.messages.get(i);
            if (visibleMessage.id.isEmpty() || !current.newerHistoryCursor.isEmpty()
                    && isNewerMessageId(current, visibleMessage.id, current.newerHistoryCursor)) continue;
            int[] pos = messagePositions.get(visibleMessage.id);
            if (pos == null) continue;
            int top = pos[0] + scrollDelta;
            int bottom = pos[1] + scrollDelta;
            if (bottom > area.y && top < area.bottom()) {
                latestVisibleId = visibleMessage.id;
                break;
            }
        }
        if (!wasJumping && !latestVisibleId.isEmpty()) requestRead(current, latestVisibleId);
        if (maxScroll > 0) {
            int trackX = bounds.right() - 7 - HISTORY_SCROLLBAR_W;
            historyTrackBox = new Box(trackX, area.y, HISTORY_SCROLLBAR_W, area.h);
            int thumb = historyThumbHeight(historyTrackBox);
            int py = historyTrackBox.bottom() - thumb - (historyTrackBox.h - thumb) * scroll / maxScroll;
            slot(g, historyTrackBox.x, historyTrackBox.y, historyTrackBox.w, historyTrackBox.h, 0xff444444);
            boolean hovered = historyScrolling || historyTrackBox.contains(mouseX, mouseY);
            button(g, historyTrackBox.x + 1, py, historyTrackBox.w - 2, thumb, hovered);
        }
        if (popup == Popup.NONE && current.scroll > 24) {
            jumpBottomBox = new Box(area.right() - 20, area.bottom() - 17, 17, 14);
            button(g, jumpBottomBox.x, jumpBottomBox.y, jumpBottomBox.w, jumpBottomBox.h,
                    jumpBottomBox.contains(mouseX, mouseY));
            g.drawCenteredString(font, "↓", jumpBottomBox.x + jumpBottomBox.w / 2, jumpBottomBox.y + 3, WHITE);
        }
    }

    private boolean visible() { return showOnce || allowPack || menus.enabled(Setting.CUSTOM); }
    private boolean isPackMediaVisible(Message m, MessageMedia item) {
        return m.pending || trustedPackIds.contains(item.packId())
                || allowedPackIds.contains(item.packId())
                || allowedMessageIds.contains(m.id + ":" + item.refId())
                || menus.enabled(Setting.CUSTOM);
    }

    private String mediaKey(Message m, MessageMedia item) {
        return m.pending || trustedPackIds.contains(item.packId())
                ? packCacheKey(item.refId()) : item.packCacheKey(current.remoteId, m.id);
    }

    private String packCacheKey(String itemId) {
        return CustomItem.packCacheKey(itemId, packItemRevisions.get(itemId));
    }

    private ChatImageCache.Entry fetchItem(Message m, MessageMedia item) {
        String path = m.pending ? "/api/chat/pack-items/" + item.refId() : item.packPath(current.remoteId, m.id);
        return ChatImageCache.getOrFetch(mediaKey(m, item), path);
    }

    private void drawInline(GuiGraphics g, Message m, FormattedCharSequence line, int left, int top) {
        int[] x = {left};
        line.accept((index, style, codepoint) -> {
            int slot = codepoint - INLINE_BASE;
            if (slot >= 0 && slot < m.inline.size() && INLINE_FONT.equals(style.getFont())) {
                MessageMedia item = m.inline.get(slot).item();
                Box box = new Box(x[0], top - 1, 10, 10);
                if (!canViewPacks) {
                    g.drawString(font, "×", box.x + 2, top, MUTED, false);
                } else if (!isPackMediaVisible(m, item)) {
                    g.fill(box.x, box.y, box.right(), box.bottom(), 0x88374856);
                    control(g, box, "?", MUTED, () -> {
                        permissionMedia = item;
                        permissionMessageId = m.id;
                        popup = Popup.PERMISSION;
                    });
                } else {
                    ChatImageCache.Entry entry = fetchItem(m, item);
                    if (entry != null) MediaPicker.drawCachedImage(g, entry, box.x, box.y, box.w);
                    else {
                        var status = ChatImageCache.state(mediaKey(m, item));
                        boolean failed = status == ChatImageCache.State.FAILED || status == ChatImageCache.State.FORBIDDEN;
                        g.drawString(font, failed ? "×" : "·", box.x + 2, top, MUTED, false);
                    }
                }
            }
            x[0] += font.width(FormattedCharSequence.codepoint(codepoint, style));
            return true;
        });
    }
    private void drawSender(GuiGraphics g, Message message, int x, int y) {
        Sender sender = message.sender;
        ChatPlayerPicker.drawAvatar(g, minecraft, sender.avatar(), sender.skin(), sender.profileId(),
                "avatar" + message.avatar, message.pending, x, y, 10);
    }

    private void drawReactionGlyph(GuiGraphics g, String emoji, int x, int y) {
        for (ReactionChoice choice : REACTION_CHOICES) {
            if (choice.key().equals(emoji)) {
                g.drawString(font, MediaPicker.format(choice.glyph(), WHITE), x, y, WHITE, false);
                return;
            }
        }
        g.drawString(font, "•", x + 2, y, WHITE, false);
    }

    private void drawReactionChips(GuiGraphics g, Message message, List<Reaction> reactions, int left, int top, int right) {
        for (int i = 0; i < reactions.size(); i++) {
            Reaction reaction = reactions.get(i);
            String number = Integer.toString(reaction.count());
            int width = 15 + font.width(number);
            if (left + width + (i + 1 < reactions.size() ? 14 : 0) > right) {
                Box overflow = new Box(left, top, 12, 10);
                g.drawCenteredString(font, "…", overflow.x + 6, top + 1, WHITE);
                targets.add(new Target(overflow, () -> openReactionPicker(message)));
                break;
            }
            Box chip = new Box(left, top, width, 10);
            g.fill(chip.x, chip.y, chip.right(), chip.bottom(), reaction.mine() ? 0xff325c59 : 0xff454545);
            drawReactionGlyph(g, reaction.emoji(), left + 2, top + 1);
            g.drawString(font, number, left + 13, top + 1, WHITE, false);
            targets.add(new Target(chip, () -> toggleReaction(message, reaction.emoji())));
            left = chip.right() + 2;
        }
    }

    private void openReactionPicker(Message message) {
        reactionMessage = message;
        popup = Popup.REACTION;
    }

    private void openPersonMenu(Message message) {
        personMessage = message;
        personX = mouseX;
        personY = mouseY;
        popup = Popup.PERSON;
    }

    private void openMessageMenu(Message message) {
        menuMessage = message;
        menuX = mouseX;
        menuY = mouseY;
        popup = Popup.MESSAGE_MENU;
    }

    private void drawMessageMenu(GuiGraphics g, int viewportW, int viewportH) {
        Message message = menuMessage;
        if (message == null) {
            popup = Popup.NONE;
            return;
        }
        boolean own = message.avatar == 3;
        List<MenuAction> items = new ArrayList<>();
        if (!message.id.isEmpty()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.reply"), true, () -> {
                replyTarget = message;
                input.setFocused(true);
            }));
        }
        if (message.reply != null && !message.reply.id().isEmpty()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.jump_reply"), false,
                    () -> jumpToMessage(current, message.reply.id())));
        }
        if (!message.id.isEmpty()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.react"), false, () -> openReactionPicker(message)));
        }
        if (!message.text.isBlank()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.copy"), false, () -> {
                minecraft.keyboardHandler.setClipboard(message.text);
                setStatus("Текст скопирован", 2200);
            }));
        }
        if (!message.sender.handle().isEmpty()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.copy_handle"), false, () -> {
                minecraft.keyboardHandler.setClipboard("@" + message.sender.handle());
                setStatus("Ник скопирован", 2200);
            }));
        }
        if (!own && !message.sender.id().isEmpty()) {
            items.add(new MenuAction(tr("screen.mediachat.msg.message"), false, () -> {
                popup = Popup.NONE;
                startDirect(message.sender.id(), message.sender.minecraftName().isEmpty()
                        ? message.author : message.sender.minecraftName());
            }));
        }
        if (items.isEmpty()) {
            popup = Popup.NONE;
            return;
        }
        String header = font.plainSubstrByWidth(message.header(), 200);
        int w = Math.max(168, font.width(header) + 20);
        for (MenuAction item : items) w = Math.max(w, font.width(item.label()) + 32);
        w = Math.min(w, Math.max(150, Math.min(230, viewportW - 8)));
        int h = 23 + items.size() * 20 + 5;
        int x = Mth.clamp(menuX, 4, Math.max(4, viewportW - w - 4));
        int y = Mth.clamp(menuY, 4, Math.max(4, viewportH - h - 4));
        glassFrame(g, x, y, w, h);
        g.drawString(font, header, x + 8, y + 8, WHITE, true);
        g.hLine(x + 6, x + w - 7, y + 20, 0x559da7b7);
        int iy = y + 24;
        for (MenuAction item : items) {
            glassMenuButton(g, new Box(x + 6, iy, w - 12, 18), item.label(), WHITE, item.accent(), () -> {
                popup = Popup.NONE;
                item.action().run();
            });
            iy += 20;
        }
    }

    private void drawPersonMenu(GuiGraphics g, int viewportW, int viewportH) {
        Message message = personMessage;
        if (message == null) return;
        int w = Math.min(196, Math.max(132, font.width(message.header()) + 16));
        int h = message.sender.handle().isEmpty() ? 48 : 68;
        int x = Mth.clamp(personX, 4, viewportW - w - 4), y = Mth.clamp(personY, 4, viewportH - h - 4);
        glassFrame(g, x, y, w, h);
        g.drawString(font, font.plainSubstrByWidth(message.sender.label(message.author), w - 16), x + 8, y + 9, WHITE, true);
        menuButton(g, new Box(x + 7, y + 23, w - 14, 18), "Написать", () -> {
            popup = Popup.NONE;
            startDirect(message.sender.id(), message.sender.minecraftName().isEmpty() ? message.author : message.sender.minecraftName());
        });
        if (!message.sender.handle().isEmpty()) {
            menuButton(g, new Box(x + 7, y + 43, w - 14, 18), "Скопировать @ник", () -> {
                minecraft.keyboardHandler.setClipboard("@" + message.sender.handle());
                popup = Popup.NONE;
                setStatus("Ник скопирован", 2500);
            });
        }
    }

    private void drawReactionPicker(GuiGraphics g) {
        int width = REACTION_CHOICES.size() * 24 + 14;
        int x = (virtualWidth() - width) / 2;
        int y = (virtualHeight() - 51) / 2;
        Message message = reactionMessage;
        if (message == null) {
            popup = Popup.NONE;
            return;
        }
        frame(g, x, y, width, 51);
        g.drawString(font, "Выбрать реакцию", x + 8, y + 9, TEXT, false);
        menuButton(g, new Box(x + width - 25, y + 6, 18, 15), "×", () -> popup = Popup.NONE);
        int left = x + 7;
        for (ReactionChoice choice : REACTION_CHOICES) {
            Box cell = new Box(left, y + 24, 22, 19);
            button(g, cell.x, cell.y, cell.w, cell.h, cell.contains(mouseX, mouseY));
            drawReactionGlyph(g, choice.key(), left + 6, y + 30);
            targets.add(new Target(cell, () -> {
                popup = Popup.NONE;
                toggleReaction(message, choice.key());
            }));
            if (cell.contains(mouseX, mouseY)) g.renderTooltip(font, Component.literal(choice.label()), mouseX, mouseY);
            left += 24;
        }
    }

    private void toggleReaction(Message message, String emoji) {
        if (message.id.isEmpty() || !syncSession() || reactionPending) return;
        reactionPending = true;
        Chat target = current;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.react(message.id, emoji).thenAccept(result -> minecraft.execute(() -> {
            if (isRequestCurrent(epoch, stamp)) reactionPending = false;
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            storeReactions(target.reactions, message.id, result.getAsJsonArray("reactions"));
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (isRequestCurrent(epoch, stamp)) reactionPending = false;
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                if (ChatNetwork.statusCode(error) == 403 || ChatNetwork.statusCode(error) == 404) requestRefresh();
            });
            return null;
        });
    }
    private void thumbnail(GuiGraphics g, String id, Box b) {
        image(g, id, b);
        targets.add(new Target(b, () -> {
            photo = id;
            photoCacheKey = null;
            photoTitle = "";
            popup = Popup.PHOTO;
        }));
    }

    private void drawPopup(GuiGraphics g, float partialTick) {
        int width = virtualWidth(), height = virtualHeight();
        if (popup == Popup.PERSON) {
            drawPersonMenu(g, width, height);
            return;
        }
        if (popup == Popup.MESSAGE_MENU) {
            drawMessageMenu(g, width, height);
            return;
        }
        if (popup == Popup.DIRECT) {
            drawDirectPopup(g, width, height, partialTick);
            return;
        }
        g.fill(0, 0, width, height, 0x99000000);
        if (popup == Popup.REACTION) {
            drawReactionPicker(g);
            return;
        }
        if (popup == Popup.GROUPS) {
            int maxRows = 5;
            int limit = Math.max(0, publicGroups.size() - maxRows);
            groupsScroll = Mth.clamp(groupsScroll, 0, limit);
            int shown = Math.min(publicGroups.size(), maxRows);
            int h = Math.max(76, 52 + shown * 26);
            int x = width / 2 - 122, y = height / 2 - h / 2;
            frame(g, x, y, 244, h);
            g.drawString(font, "Группы сервера", x + 9, y + 8, TEXT, false);
            if (shown == 0) {
                g.drawString(font, "Открытых групп пока нет", x + 10, y + 30, MUTED, false);
            }
            for (int i = 0; i < shown; i++) {
                JsonObject grp = publicGroups.get(groupsScroll + i);
                int row = y + 25 + i * 26;
                slot(g, x + 7, row, 230, 23, 0xff444444);
                String title = jsonString(grp, "title", "Группа");
                String access = jsonString(grp, "access", "open");
                boolean joined = grp.has("joined") && grp.get("joined").getAsBoolean();
                boolean requested = grp.has("requested") && grp.get("requested").getAsBoolean();
                int count = jsonInt(grp, "memberCount", 0);
                String meta = (access.equals("open") ? "Свободно" : access.equals("request") ? "Заявка" : "Приглашение") + " · " + count;
                g.drawString(font, font.plainSubstrByWidth(title, 146), x + 12, row + 4, WHITE, false);
                g.drawString(font, meta, x + 12, row + 13, MUTED, false);
                Box btn = new Box(x + 170, row + 3, 62, 17);
                if (joined) {
                    menuButton(g, btn, "Открыть", () -> joinPublicGroup(grp));
                } else if (requested) {
                    slot(g, btn.x, btn.y, btn.w, btn.h, 0xff363636);
                    g.drawCenteredString(font, "Ожидает", btn.x + btn.w / 2, btn.y + 5, 0xffffcf76);
                } else {
                    menuButton(g, btn, access.equals("open") ? "Войти" : "Заявка", () -> joinPublicGroup(grp));
                }
            }
            menuButton(g, new Box(x + 7, y + h - 22, 230, 18), "Закрыть", () -> popup = Popup.NONE);
            return;
        }
        if (popup == Popup.PHOTO) {
            if (photoCacheKey != null) {
                ChatImageCache.Entry entry = ChatImageCache.getOrFetch(photoCacheKey, "/api/chat/media/" + photoCacheKey.substring("media:".length()));
                int maxW = Math.max(80, width - 36);
                int maxH = Math.max(80, height - 64);
                int drawW = entry != null ? entry.width() : 200;
                int drawH = entry != null ? entry.height() : 120;
                float scale = Math.min(1f, Math.min((float) maxW / Math.max(1, drawW), (float) maxH / Math.max(1, drawH)));
                int w = Math.max(80, Math.round(drawW * scale));
                int h = Math.max(60, Math.round(drawH * scale));
                int x = (width - w) / 2, y = (height - h - 24) / 2;
                frame(g, x - 6, y - 16, w + 12, h + 46);
                if (!photoTitle.isEmpty()) {
                    g.drawString(font, font.plainSubstrByWidth(photoTitle, w), x, y - 12, TEXT, false);
                }
                slot(g, x - 1, y - 1, w + 2, h + 2, 0xff222222);
                if (entry != null) {
                    com.mojang.blaze3d.systems.RenderSystem.enableBlend();
                    g.blit(entry.texture(), x, y, w, h, 0, 0, entry.width(), entry.height(), entry.width(), entry.height());
                } else {
                    g.drawCenteredString(font, "Загрузка...", x + w / 2, y + h / 2 - 4, MUTED);
                }
                menuButton(g, new Box(x, y + h + 4, w, 19), "Готово", () -> popup = Popup.NONE);
                return;
            }
            int w = Math.min(width - 28, (height - 46) * 5 / 3);
            int h = w * 3 / 5;
            int x = (width - w) / 2, y = (height - h - 22) / 2;
            frame(g, x - 6, y - 6, w + 12, h + 35);
            slot(g, x - 1, y - 1, w + 2, h + 2, 0xff333333);
            image(g, photo, new Box(x, y, w, h));
            menuButton(g, new Box(x, y + h + 4, w / 2 - 1, 19), "Другой снимок",
                    () -> photo = photo.equals("lake") ? "cabin" : "lake");
            menuButton(g, new Box(x + w / 2 + 1, y + h + 4, w / 2 - 1, 19), "Готово", () -> popup = Popup.NONE);
            return;
        }
        boolean permission = popup == Popup.PERMISSION;
        int popupH = permission ? 130 : 144;
        int x = width / 2 - 111, y = height / 2 - popupH / 2;
        frame(g, x, y, 222, popupH);
        g.drawString(font, permission ? "Показать вложение?" : "Вложения", x + 9, y + 8, TEXT, false);
        if (permission) {
            String packLabel = permissionMedia != null
                    ? "Набор \"" + permissionMedia.packName() + "\""
                    + (permissionMedia.ownerName().isEmpty() ? "" : " (" + permissionMedia.ownerName() + ")")
                    : "Набор не проверен";
            g.drawString(font, font.plainSubstrByWidth(packLabel, 204), x + 9, y + 22, TEXT, false);
            option(g, x, y + 35, "Показать один раз", () -> {
                if (permissionMedia != null && !permissionMessageId.isEmpty()) allowedMessageIds.add(permissionMessageId + ":" + permissionMedia.refId());
                else showOnce = true;
            });
            option(g, x, y + 57, "Разрешить этот набор", () -> {
                if (permissionMedia != null) allowedPackIds.add(permissionMedia.packId());
                else allowPack = true;
            });
            option(g, x, y + 79, "Разрешить все наборы", menus::allowCustom);
            option(g, x, y + 101, "Отмена", () -> {});
        } else {
            String hint = "Изображение (до " + ChatMediaInput.formatLimit(ChatMediaInput.effectiveMaxImageBytes()) + ") или ссылка";
            g.drawString(font, font.plainSubstrByWidth(hint, 204), x + 9, y + 22, TEXT, false);
            option(g, x, y + 38, "Выбрать файл...", this::beginImagePick);
            option(g, x, y + 60, "Вставить из буфера", this::beginClipboardPaste);
            option(g, x, y + 82, "HTTPS-ссылка на медиа", () -> {
                attachLink = true;
                input.setSuggestion(" HTTPS-ссылка");
                input.setFocused(true);
            });
            option(g, x, y + 108, "Отмена", () -> {});
        }
    }

    private void openMedia(String uri) {
        popup = Popup.NONE;
        minecraft.setScreen(new WaterMediaScreen(this, uri));
    }

    private void drawDirectPopup(GuiGraphics g, int width, int height, float partialTick) {
        g.fill(0, 0, width, height, ChatPlayerPicker.MODAL_SCRIM);
        int w = Mth.clamp(width - 12, 236, 272);
        int h = Mth.clamp(height - 10, 178, 220);
        int x = (width - w) / 2;
        int y = (height - h) / 2;
        ChatPlayerPicker.drawModalFrame(g, x, y, w, h);

        g.drawString(font, "Новая переписка", x + 9, y + 9, WHITE, true);
        Box close = new Box(x + w - 23, y + 5, 17, 17);
        closeButton(g, close.x, close.y, close.w, close.contains(mouseX, mouseY));
        targets.add(new Target(close, this::closeDirect));
        g.hLine(x + 6, x + w - 7, y + 25, 0x669da7b7);

        directPicker.tick();
        directPicker.drawSearchField(g, font, x + 8, y + 29, w - 16, 18, mouseX, mouseY, partialTick, "@ник");

        String status = directPicker.statusSummary();
        String error = directPicker.errorMessage();
        String hint = "Выберите игрока (можно и не в сети)";
        int metaY = y + 51;
        if (!error.isEmpty()) {
            g.drawString(font, font.plainSubstrByWidth(error, w - 18), x + 9, metaY, 0xffffa6a6, false);
        } else if (status.endsWith("...")) {
            int sw = font.width(status);
            g.drawString(font, status, x + w - 8 - sw, metaY, MUTED, false);
            g.drawString(font, font.plainSubstrByWidth(hint, Math.max(40, w - 24 - sw)), x + 9, metaY, MUTED, false);
        } else {
            g.drawString(font, font.plainSubstrByWidth(hint, w - 18), x + 9, metaY, MUTED, false);
        }

        int listY = y + 63;
        int footerLineY = y + h - 29;
        int availableH = Math.max(ChatPlayerPicker.ROW_HEIGHT, footerLineY - listY - 4);
        int maxRows = Mth.clamp((availableH + ChatPlayerPicker.ROW_GAP) / ChatPlayerPicker.ROW_STEP, 2, 4);
        directPicker.drawList(g, font, minecraft, x + 8, listY, w - 16, maxRows, mouseX, mouseY);

        g.hLine(x + 6, x + w - 7, footerLineY, 0x669da7b7);
        glassMenuButton(g, new Box(x + 8, y + h - 24, w - 16, 18), "Отмена", WHITE, false, this::closeDirect);
    }

    private void glassMenuButton(GuiGraphics g, Box b, String text, int color, boolean accent, Runnable click) {
        ChatPlayerPicker.drawGlassButton(g, font, b.x, b.y, b.w, b.h, text, color, b.contains(mouseX, mouseY), true, accent);
        targets.add(new Target(b, click));
    }

    private void menuButton(GuiGraphics g, Box b, String text, Runnable click) {
        button(g, b.x, b.y, b.w, b.h, b.contains(mouseX, mouseY));
        g.drawCenteredString(font, text, b.x + b.w / 2, b.y + (b.h - 8) / 2, WHITE);
        targets.add(new Target(b, click));
    }

    private void option(GuiGraphics g, int x, int y, String text, Runnable action) {
        menuButton(g, new Box(x + 8, y, 206, 20), text, () -> {
            action.run();
            popup = Popup.NONE;
        });
    }

    private void expand() {
        expanded = !expanded;
        if (expanded) back();
        else layoutPanel();
    }

    @Override
    public boolean mouseClicked(double x, double y, int button) {
        float scale = screenScale();
        x /= scale;
        y /= scale;
        mouseX = (int) x;
        mouseY = (int) y;
        ChatHud.Notice notice = button == 0 ? ChatHud.consumeNotification(x, y, virtualWidth(), virtualHeight()) : null;
        if (notice != null) {
            popup = Popup.NONE;
            openNotice(notice);
            return true;
        }
        if (vanilla.mouseClicked(x, y, button)) return true;
        if (popup == Popup.DIRECT && directPicker.mouseClicked(x, y, button)) return true;
        if (popup == Popup.MENU) {
            menus.click(x, y, button);
            return true;
        }
        if (popup == Popup.PICKER) {
            picker.click(x, y, button);
            return true;
        }
        if (button == GLFW.GLFW_MOUSE_BUTTON_RIGHT && popup == Popup.MESSAGE_MENU) {
            popup = Popup.NONE;
            return true;
        }
        if (button == GLFW.GLFW_MOUSE_BUTTON_RIGHT && popup == Popup.NONE && !listing) {
            for (SenderTarget target : senderTargets) {
                if (target.bounds.contains(x, y) && !target.own) {
                    openPersonMenu(target.message);
                    return true;
                }
            }
            for (Target target : messageTargets) {
                if (target.bounds.contains(x, y)) {
                    target.action.run();
                    return true;
                }
            }
        }
        if (button != 0) return false;
        if (popup == Popup.NONE) {
            Box panel = box("panel");
            if (!expanded && x >= panel.right() - 6 && x <= panel.right() + 2
                    && y >= panel.y - 2 && y < panel.y + 6) {
                dragging = true;
                return true;
            }
            if (hasChatList()) {
                Box area = listArea();
                int limit = listLimit(area);
                if (limit > 0 && x >= area.right() - 14 && x < area.right() - 6 && area.contains(x, y)) {
                    scrolling = true;
                    scrollList(y);
                    return true;
                }
            }
            if (!listing && historyTrackBox != null && historyTrackBox.contains(x, y)) {
                historyScrolling = true;
                scrollHistoryTo(y);
                return true;
            }
            if (!listing && jumpBottomBox != null && jumpBottomBox.contains(x, y)) {
                current.scroll = 0;
                return true;
            }
            if (!listing && box("field").contains(x, y)) return clickDraft(x, y, button);
            if (!listing && current == local) {
                Style clickedStyle = systemStyleAt(x, y);
                if (handleComponentClicked(clickedStyle)) {
                    if (clickedStyle != null && clickedStyle.getClickEvent() != null
                            && clickedStyle.getClickEvent().getAction() == ClickEvent.Action.COPY_TO_CLIPBOARD) {
                        setStatus("Скопировано в буфер", 2000);
                    }
                    return true;
                }
            }
        }
        for (Target t : targets) {
            if (t.bounds.contains(x, y)) {
                t.action.run();
                return true;
            }
        }
        if (popup == Popup.PHOTO || popup == Popup.CHANNELS || popup == Popup.REACTION || popup == Popup.PERSON
                || popup == Popup.MESSAGE_MENU) {
            popup = Popup.NONE;
        }
        return true;
    }

    private SystemLine systemLineAt(double x, double y) {
        for (SystemLine line : systemLines) {
            if (line.bounds.contains(x, y)) {
                return line;
            }
        }
        return null;
    }

    private Style systemStyleAt(double x, double y) {
        SystemLine line = systemLineAt(x, y);
        return line == null ? null : font.getSplitter().componentStyleAtWidth(line.text, (int) (x - line.bounds.x));
    }

    private void renderSystemHover(GuiGraphics g, int x, int y) {
        SystemLine line = systemLineAt(x, y);
        if (line == null) return;
        Style style = font.getSplitter().componentStyleAtWidth(line.text, x - line.bounds.x);
        HoverEvent hover = style != null ? style.getHoverEvent() : null;
        if (hover != null) {
            if (hover.getAction() == HoverEvent.Action.SHOW_TEXT && line.isPrivate) {
                Component inner = hover.getValue(HoverEvent.Action.SHOW_TEXT);
                List<Component> tooltip = new ArrayList<>();
                if (inner != null) tooltip.add(inner);
                tooltip.add(Component.literal(ChatVanillaBridge.PRIVATE_TOOLTIP).withColor(PRIVATE_SYSTEM_COLOR));
                g.renderTooltip(font, tooltip, java.util.Optional.empty(), x, y);
            } else {
                g.renderComponentHoverEffect(font, style, x, y);
            }
            return;
        }
        if (line.isPrivate) {
            g.renderTooltip(font, Component.literal(ChatVanillaBridge.PRIVATE_TOOLTIP), x, y);
        }
    }

    @Override
    protected void insertText(String text, boolean replace) {
        if (replace) {
            input.setValue(text);
            input.moveCursorToEnd(false);
        } else {
            input.insertText(text);
        }
        input.setFocused(true);
        if (replace) vanilla.onProgrammaticInputChanged();
        else vanilla.onInputChanged();
    }

    @Override
    public boolean mouseDragged(double x, double y, int button, double dx, double dy) {
        float scale = screenScale();
        x /= scale;
        y /= scale;
        if (popup == Popup.DIRECT && directPicker.mouseDragged(x, y)) return true;
        if (popup == Popup.MENU && menus.mouseDragged(x, y)) return true;
        if (scrolling) {
            scrollList(y);
            return true;
        }
        if (historyScrolling) {
            scrollHistoryTo(y);
            return true;
        }
        if (!dragging) return false;
        customWidth = Mth.clamp((int)x - 7, 222, virtualWidth() - 14);
        customHeight = Mth.clamp(virtualHeight() - (int)y - 7, 130, virtualHeight() - 14);
        layoutPanel();
        return true;
    }

    @Override
    public boolean mouseReleased(double x, double y, int button) {
        dragging = scrolling = historyScrolling = false;
        directPicker.mouseReleased();
        menus.mouseReleased();
        return true;
    }

    @Override
    public boolean mouseScrolled(double x, double y, double horizontal, double vertical) {
        float scale = screenScale();
        x /= scale;
        y /= scale;
        if (vanilla.mouseScrolled(x, y, vertical)) return true;
        if (popup == Popup.DIRECT) {
            directPicker.mouseScrolled(x, y, vertical);
            return true;
        }
        if (popup == Popup.MENU) {
            menus.scroll(vertical);
            return true;
        }
        if (popup == Popup.GROUPS) {
            groupsScroll = Math.max(0, groupsScroll - (int) Math.signum(vertical));
            return true;
        }
        if (popup == Popup.PICKER) picker.scroll(vertical);
        if (popup != Popup.NONE) return true;
        if (hasChatList() && listArea().contains(x, y)) {
            listScroll = Mth.clamp(listScroll - (int)Math.signum(vertical), 0, listLimit(listArea()));
        } else if (!listing && box("messages").contains(x, y)) {
            current.scroll = Mth.clamp(current.scroll + (int)(vertical * LINE * 2), 0, maxScroll);
            if (vertical > 0) maybeAutoLoadOlder();
        }
        return true;
    }

    @Override
    public boolean keyPressed(int key, int scan, int mods) {
        if (vanilla.keyPressed(key, scan, mods)) return true;
        if (key == GLFW.GLFW_KEY_ESCAPE || key == GLFW.GLFW_KEY_F8) {
            if (popup == Popup.MENU) menus.cancel();
            else if (popup == Popup.DIRECT) closeDirect();
            else if (popup != Popup.NONE) popup = Popup.NONE;
            else onClose();
        } else if (popup == Popup.MENU) {
            return menus.key(key, scan, mods);
        } else if (popup == Popup.PICKER) {
            return picker.key(key, scan, mods);
        } else if (popup == Popup.DIRECT) {
            return directPicker.keyPressed(key, scan, mods);
        } else if (popup == Popup.NONE && !listing) {
            int pageStep = Math.max(LINE * 4, lastHistoryAreaH - LINE * 2);
            if (key == GLFW.GLFW_KEY_ENTER || key == GLFW.GLFW_KEY_KP_ENTER) send("");
            else if (key == GLFW.GLFW_KEY_PAGE_UP) {
                current.scroll = Mth.clamp(current.scroll + pageStep, 0, maxScroll);
                maybeAutoLoadOlder();
            } else if (key == GLFW.GLFW_KEY_PAGE_DOWN) {
                current.scroll = Mth.clamp(current.scroll - pageStep, 0, maxScroll);
            } else if (key == GLFW.GLFW_KEY_HOME && input.getValue().isEmpty()) {
                current.scroll = maxScroll;
                maybeAutoLoadOlder();
            } else if (key == GLFW.GLFW_KEY_END && input.getValue().isEmpty()) {
                current.scroll = 0;
            } else if (key == GLFW.GLFW_KEY_V && (mods & GLFW.GLFW_MOD_CONTROL) != 0
                    && ((mods & GLFW.GLFW_MOD_SHIFT) != 0 || minecraft.keyboardHandler.getClipboard().isEmpty())) {
                beginClipboardPaste();
            } else {
                boolean edited = editDraft(key, scan, mods);
                vanilla.onInputChanged();
                return edited;
            }
        }
        return true;
    }

    @Override
    public boolean charTyped(char character, int mods) {
        if (popup == Popup.MENU) return menus.type(character, mods);
        if (popup == Popup.PICKER) return picker.type(character, mods);
        if (popup == Popup.DIRECT) return directPicker.charTyped(character, mods);
        if (listing || popup != Popup.NONE || !input.charTyped(character, mods)) return false;
        vanilla.onInputChanged();
        return true;
    }

    @Override
    public void removed() {
        if (vanilla != null) vanilla.close();
        directPicker.cancel();
        menus.cancelPendingSearch();
        screenClosed = true;
        sessionEpoch++;
        refreshPending = false;
        refreshQueued = false;
        packsPending = false;
        uploadingMedia = false;
        historyScrolling = false;
        ClientEvents.clearChatListener(eventListener);
        super.removed();
    }

    @Override
    public void onClose() {
        screenClosed = true;
        sessionEpoch++;
        refreshPending = false;
        refreshQueued = false;
        packsPending = false;
        uploadingMedia = false;
        historyScrolling = false;
        ClientEvents.clearChatListener(eventListener);
        directPicker.cancel();
        menus.cancelPendingSearch();
        clearPendingUpload(true);
        minecraft.setScreen(parent);
    }
}
