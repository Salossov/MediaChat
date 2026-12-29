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
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;
import dev.mediachat.client.InlineEmoji.Span;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import org.lwjgl.glfw.GLFW;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

import static dev.mediachat.client.InventoryStyle.*;

public final class ChatPreview extends ModularUIScreen {
    private enum Popup { NONE, MENU, CHANNELS, PERMISSION, PICKER, ATTACH, PHOTO, DIRECT, GROUPS }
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
    private record Message(int avatar, String text, String image, String id, String clientId,
                           String author, MessageMedia media, boolean pending, List<Span<MessageMedia>> inline) {}
    private static final ResourceLocation INLINE_FONT = ResourceLocation.fromNamespaceAndPath("mediachat", "inline");
    private static final int INLINE_BASE = 0xe200;
    private record MessageMetrics(List<net.minecraft.util.FormattedCharSequence> lines, int iconWidth,
                                  String waterUri, int mediaButtonHeight, boolean linkAttachment,
                                  ChatImageCache.Entry readyImage, int imageDrawW, int imageDrawH,
                                  boolean packVisible, int richHeight, int extra, int height) {}
    private static final String[] NAMES = {"Runa", "Skye", "Timber", "Вы"};
    private static final int[] COLORS = {0xffbc76, 0xb9c0ff, 0x83ead1, 0xffafd0};
    private static final int GOLD = 0xffcf76;
    private static final int MUTED = 0xadc2cf;
    private static final int WHITE = 0xf3f6fa;
    private static final int LINE = 10;
    private static final int ROW = 30;
    private static final int HISTORY_PAGE_SIZE = 60;
    private static final int HISTORY_TOP_BAR = 18;
    private static final int HISTORY_SCROLLBAR_W = 8;
    private static final int HISTORY_AUTOLOAD_MARGIN = 24;
    private static final long LIVE_FALLBACK_REFRESH_MS = 30_000L;
    private static final long FALLBACK_REFRESH_MS = 2_000L;

    private static final class Chat {
        String title;
        String remoteId;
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
        final Map<String, Integer> reactions = new HashMap<>();
        boolean historyInitialized;
        boolean hasMoreHistory;
        boolean historyLoading;
        String historyCursor;
        String historyError = "";
        String time;
        String draft = "";
        final InlineEmoji<MessageMedia> emoji = new InlineEmoji<>();
        int unread;
        int scroll;

        Chat(String title, String icon, String time, int unread, Message... messages) {
            this.title = title;
            this.icon = icon;
            this.time = time;
            this.unread = unread;
            this.messages = new ArrayList<>(List.of(messages));
            this.remoteId = icon.equals("server") && title.equals("Общий") ? "global" : "";
        }

        void resetMessages(boolean clearDraft) {
            channelGen++;
            messages.clear();
            reactions.clear();
            historyInitialized = false;
            hasMoreHistory = false;
            historyLoading = false;
            historyCursor = null;
            historyError = "";
            time = "";
            unread = 0;
            scroll = 0;
            openedPhotos = false;
            if (clearDraft) {
                draft = "";
                emoji.clear();
            }
        }

        String preview() {
            if (!draft.isBlank()) return "Черновик: " + draft;
            if (messages.isEmpty()) return "Группа создана";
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
    private List<JsonObject> directPlayers = List.of();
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
    private int draftScroll;
    private record DraftIcon(int start, int end, MessageMedia media) {}
    private Popup popup = Popup.NONE;
    private final MediaPicker picker = new MediaPicker(
            code -> input.insertText(code),
            this::sendSticker,
            this::sendCustomItem,
            this::toggleCollectPack,
            () -> popup = Popup.NONE);
    private final ChatMenus menus = new ChatMenus(new String[0],
            () -> popup = Popup.NONE, this::saveGroup);
    private final Set<String> trustedPackIds = new HashSet<>();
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
        separateChannels = serverCount > 1 && !unifiedChat;
        this.unifiedChat = unifiedChat;
        current = server = global;
        for (UIElement element : modularUI.ui.rootElement.getFlattenChildren()) {
            if (!element.getId().isEmpty()) elements.put(element.getId(), element);
        }
        elements.get("conversations").setDisplay(false);
    }

    @Override
    public void init() {
        modularUI.ui.rootElement.layout(l -> l.width(width).height(height));
        layoutPanel();
        super.init();
        if (input != null) current.draft = input.getValue();
        input = new EditBox(font, 0, 0, 100, 12, Component.literal("Сообщение"));
        input.setBordered(false);
        input.setMaxLength(2000);
        input.setFocused(true);
        input.setValue(current.draft);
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
                    || !conversations.isEmpty() || !publicGroups.isEmpty() || !directPlayers.isEmpty()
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
        global.resetMessages(clearDrafts);
        global.remoteId = "global";
        global.title = "Общий";
        for (Chat chat : conversations) chat.resetMessages(clearDrafts);
        conversations.clear();
        directPlayers = List.of();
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
        allowedPackIds.clear();
        allowedMessageIds.clear();
        canViewPacks = false;
        canAddPacks = false;
        picker.setCustomPacks(false, false, List.of());
        permissionMedia = null;
        permissionMessageId = "";
        pendingUpload = null;
        photo = "lake";
        photoCacheKey = null;
        photoTitle = "";
        playerName = "Вы";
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
                                items.add(new CustomItem(
                                        itemObj.get("id").getAsString(),
                                        packId,
                                        itemObj.get("name").getAsString(),
                                        itemObj.get("url").getAsString(),
                                        official,
                                        sticker));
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
                                items));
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

    private void refresh() {
        if (!syncSession() || refreshPending) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        refreshPending = true;
        ChatNetwork.list().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            refreshPending = false;
            try {
                playerName = result.getAsJsonObject("user").get("name").getAsString();
                serverStatus = jsonString(result, "serverStatus", "legacy");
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
                    } else if (kind.equals("global")) {
                        sawGlobal = true;
                        target = global;
                        if (!global.remoteId.equals(id)) {
                            resetTarget = true;
                            global.resetMessages(false);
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
                    mergeSnapshot(target, entry.getAsJsonArray("messages"), resetTarget || !target.historyInitialized);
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

    private Message parseMessage(JsonObject row, Map<String, Integer> reactionTarget) {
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
        if (row.has("reactions")) {
            int heartCount = 0;
            for (JsonElement reactionElement : row.getAsJsonArray("reactions")) {
                JsonObject reaction = reactionElement.getAsJsonObject();
                if (reaction.get("emoji").getAsString().equals(":heart:")) {
                    heartCount = reaction.get("count").getAsInt();
                }
            }
            if (heartCount > 0) reactionTarget.put(id, heartCount);
        }
        return new Message(author.equals(playerName) ? 3 : 0, text,
                media, id, clientId, author, rich, false, List.copyOf(inline));
    }

    private static MessageMedia packItem(String kind, JsonObject item) {
        return new MessageMedia(kind, item.get("itemId").getAsString(), item.get("packId").getAsString(),
                jsonString(item, "packName", "Набор"), jsonString(item, "ownerName", ""),
                jsonString(item, "itemName", "Элемент"), item.has("official") && item.get("official").getAsBoolean(), 0, 0);
    }

    private void mergeSnapshot(Chat target, JsonArray rows, boolean initialReset) {
        List<Message> incoming = new ArrayList<>(rows.size());
        Map<String, Integer> incomingReactions = new HashMap<>();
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
            Map<String, Integer> mergedReactions = new HashMap<>();
            if (overlapIndex >= 0) {
                Set<String> seenIds = new HashSet<>(incomingIds);
                Set<String> seenClientIds = new HashSet<>(incomingClientIds);
                for (int i = 0; i < overlapIndex; i++) {
                    Message older = target.messages.get(i);
                    if (older.pending) continue;
                    if (!older.id.isEmpty() && !seenIds.add(older.id)) continue;
                    if (!older.clientId.isEmpty() && !seenClientIds.add(older.clientId)) continue;
                    merged.add(older);
                    Integer count = target.reactions.get(older.id);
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
        Map<String, Integer> olderReactions = new HashMap<>();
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
                Integer count = olderReactions.get(msg.id);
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
                    false, confirmed.inline);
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
        int w = expanded ? width - 14 : customWidth > 0 ? customWidth : 244;
        int h = expanded ? height - 14 : customHeight > 0 ? customHeight : 192;
        elements.get("panel").layout(l -> l.width(Math.min(width - 14, w)).height(Math.min(height - 14, h)));
    }

    private Box box(String id) {
        var e = elements.get(id);
        return new Box(Math.round(e.getPositionX()), Math.round(e.getPositionY()),
                Math.round(e.getSizeWidth()), Math.round(e.getSizeHeight()));
    }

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
    }

    private void back() {
        current.draft = input.getValue();
        showOnce = false;
        showList(true);
    }

    private void select(Chat next) {
        if (next == local && !localAvailable) return;
        if (next == local || next == global) userSelectedServer = true;
        if (current != next) {
            current.draft = input.getValue();
            showOnce = false;
            if (pendingUpload != null && !pendingUpload.channelId().equals(next.remoteId)) {
                clearPendingUpload(true);
            }
            current = next;
            input.setValue(current.draft);
        }
        if (next == local || next == global) server = next;
        current.unread = 0;
        showList(false);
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

    private void sendSticker(String image) {
        if (!syncSession() || current.remoteId.isEmpty()) return;
        JsonObject media = new JsonObject();
        media.addProperty("kind", "sticker");
        media.addProperty("code", image);
        startSend(current, "", image, media, null, "");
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
        startSend(current, "", "", media, rich, "");
    }

    private void send(String image) {
        String text = input.getValue().strip();
        if (text.isEmpty() && image.isEmpty() && pendingUpload == null) return;
        if (text.startsWith("/") && pendingUpload == null) {
            if (text.length() > 1 && minecraft.player != null) {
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
            startSend(current, text, image, attachment, rich, retryDraft);
            input.setValue("");
            popup = Popup.NONE;
        }
    }

    private void startSend(Chat target, String text, String image, JsonObject media, MessageMedia rich, String retryDraft) {
        String clientId = java.util.UUID.randomUUID().toString();
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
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
        target.messages.add(new Message(3, text, image, "", clientId, playerName, rich, true, inline));
        target.time = "сейчас";
        target.scroll = 0;
        attachLink = false;
        submit(target, channelId, channelGen, epoch, stamp, text, image, media, rich, retryDraft, clientId, 0);
    }

    private void submit(Chat target, String channelId, long channelGen, long epoch, ChatNetwork.SessionStamp stamp,
                        String text, String image, JsonObject media, MessageMedia rich,
                        String retryDraft, String clientId, int attempt) {
        ChatNetwork.send(channelId, clientId, text, media).whenComplete((response, failure) -> minecraft.execute(() -> {
            if (failure != null && handleGlobalAuthFailure(failure, epoch, stamp)) return;
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            if (failure != null) {
                if (attempt < 3 && !ChatNetwork.isClientError(failure)) {
                    long delay = 350L << attempt;
                    java.util.concurrent.CompletableFuture.delayedExecutor(delay, java.util.concurrent.TimeUnit.MILLISECONDS)
                            .execute(() -> minecraft.execute(() -> {
                                if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
                                submit(target, channelId, channelGen, epoch, stamp, text, image, media, rich,
                                        retryDraft, clientId, attempt + 1);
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
                setStatus(ChatMediaInput.friendlyError(failure, "Не удалось отправить сообщение"), 4500);
                return;
            }
            try {
                Message saved = parseMessage(response.getAsJsonObject("message"), target.reactions);
                reconcileSentMessage(target, saved);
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
        mouseX = x;
        mouseY = y;
        targets.clear();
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
        frame(g, panel.x, panel.y, panel.w, panel.h);
        if (listing) {
            drawList(g);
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
        }
        if (popup != Popup.NONE) {
            targets.clear();
            g.flush();
            g.pose().pushPose();
            g.pose().translate(0, 0, 200);
            if (popup == Popup.MENU) menus.draw(g, width, height, panel.right(), panel.bottom(), x, y, partialTick);
            else if (popup == Popup.CHANNELS) drawChannels(g);
            else if (popup == Popup.PICKER) {
                picker.draw(g, font, width, height, panel.y, panel.right(), panel.bottom(), x, y, partialTick);
            } else drawPopup(g);
            g.pose().popPose();
        }
    }

    private void drawHeader(GuiGraphics g, Box panel) {
        Box title = box("title");
        int cy = title.y + title.h / 2;
        if (listing) {
            g.drawString(font, "Чаты", panel.x + 9, cy - 4, TEXT, false);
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
            if (current == server && separateChannels && localAvailable) {
                g.drawString(font, "Чат", x, cy - 4, TEXT, false);
                Box channel = new Box(title.right() - 88, title.y, 88, title.h);
                button(g, channel.x, channel.y, channel.w, channel.h, title.contains(mouseX, mouseY));
                targets.add(new Target(title, () -> popup = Popup.CHANNELS));
                g.drawCenteredString(font, font.plainSubstrByWidth(server.title, 66), channel.x + 38, cy - 4, 0xffff99);
                for (int i = 0; i < 3; i++) g.hLine(channel.right() - 11 + i, channel.right() - 7 - i, cy - 1 + i, -1);
            } else {
                String label = current == server ? server.title : current.title;
                boolean group = current.isGroup || current.group != null;
                int available = title.right() - x - (group ? 22 : 2);
                g.drawString(font, font.plainSubstrByWidth(label, available), x, cy - 4, TEXT, false);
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
        menuButton(g, settings, "", () -> {
            menus.openSettings(font);
            popup = Popup.MENU;
        });
        drawGear(g, settings.x + 3, settings.y + 3);
        Box expand = box("expand");
        menuButton(g, expand, "", this::expand);
        expandIcon(g, expand);
    }

    private void drawBadge(GuiGraphics g, Chat chat, int x, int y) {
        if (chat == server) g.renderItem(serverIcon, x, y);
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
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.players().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            try {
                var rows = result.getAsJsonArray("players");
                String[] names = new String[rows.size()], ids = new String[rows.size()];
                for (int i = 0; i < rows.size(); i++) {
                    JsonObject player = rows.get(i).getAsJsonObject();
                    names[i] = player.get("name").getAsString();
                    ids[i] = player.get("id").getAsString();
                }
                menus.setPlayers(names, ids);
                menus.openGroup(font, group);
                popup = Popup.MENU;
            } catch (RuntimeException ignored) {}
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось загрузить игроков"), 4500);
            });
            return null;
        });
    }

    private void openManageGroup(Chat chat) {
        String channelId = chat.remoteId;
        if (!syncSession() || channelId.isEmpty()) return;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        long channelGen = chat.channelGen;
        managingChat = chat;
        var detailsFuture = ChatNetwork.groupDetails(channelId);
        var playersFuture = ChatNetwork.players();
        detailsFuture.thenCombine(playersFuture, (details, playersRes) -> new JsonObject[]{details, playersRes})
                .thenAccept(pair -> minecraft.execute(() -> {
                    if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                    try {
                        JsonObject details = pair[0];
                        JsonObject playersRes = pair[1];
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

                        List<String> inviteNames = new ArrayList<>();
                        List<String> inviteIds = new ArrayList<>();
                        for (JsonElement el : playersRes.getAsJsonArray("players")) {
                            JsonObject p = el.getAsJsonObject();
                            String uid = p.get("id").getAsString();
                            if (!memberIds.contains(uid)) {
                                inviteNames.add(p.get("name").getAsString());
                                inviteIds.add(uid);
                            }
                        }
                        int icon = chat.group != null ? chat.group.icon() : 0;
                        chat.group = new ChatMenus.Group(chat.title, icon, accessFromString(chat.access), chat.fullHistory, Set.of());
                        menus.setPlayers(inviteNames.toArray(new String[0]), inviteIds.toArray(new String[0]));
                        ChatMenus.ManageActions actions = new ChatMenus.ManageActions(
                                ids -> inviteMembers(chat, ids),
                                uid -> handleGroupRequest(chat, uid, true),
                                uid -> handleGroupRequest(chat, uid, false),
                                uid -> removeMember(chat, uid),
                                () -> leaveGroup(chat));
                        menus.openManageGroup(font, chat.group, owner, members, requests, actions);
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
        ChatNetwork.groupDetails(channelId).thenCombine(ChatNetwork.players(),
                        (details, playersRes) -> new JsonObject[]{details, playersRes})
                .thenAccept(pair -> minecraft.execute(() -> {
                    if (!isChannelRequestCurrent(epoch, stamp, chat, channelId, channelGen)) return;
                    try {
                        JsonObject details = pair[0];
                        JsonObject playersRes = pair[1];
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
                        List<String> inviteNames = new ArrayList<>();
                        List<String> inviteIds = new ArrayList<>();
                        for (JsonElement el : playersRes.getAsJsonArray("players")) {
                            JsonObject p = el.getAsJsonObject();
                            String uid = p.get("id").getAsString();
                            if (!memberIds.contains(uid)) {
                                inviteNames.add(p.get("name").getAsString());
                                inviteIds.add(uid);
                            }
                        }
                        menus.updateManageData(members, requests,
                                inviteNames.toArray(new String[0]), inviteIds.toArray(new String[0]));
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
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.players().thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            try {
                directPlayers = new ArrayList<>();
                for (JsonElement element : result.getAsJsonArray("players")) directPlayers.add(element.getAsJsonObject());
                popup = Popup.DIRECT;
            } catch (RuntimeException ignored) {}
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось загрузить игроков"), 4500);
            });
            return null;
        });
    }

    private void startDirect(JsonObject player) {
        if (!syncSession()) return;
        String id = player.get("id").getAsString();
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.direct(id).thenAccept(result -> minecraft.execute(() -> {
            if (!isRequestCurrent(epoch, stamp)) return;
            JsonObject channel = result.getAsJsonObject("channel");
            String remoteId = channel.get("id").getAsString();
            Chat target = conversations.stream().filter(chat -> remoteId.equals(chat.remoteId)).findFirst().orElse(null);
            boolean fresh = target == null || !target.historyInitialized;
            if (target == null) {
                target = new Chat(player.get("name").getAsString(), "avatar0", "", 0);
                target.remoteId = remoteId;
                conversations.addFirst(target);
            }
            mergeSnapshot(target, result.getAsJsonArray("messages"), fresh);
            select(target);
        })).exceptionally(error -> {
            minecraft.execute(() -> {
                if (handleGlobalAuthFailure(error, epoch, stamp)) return;
                if (!isRequestCurrent(epoch, stamp)) return;
                setStatus(ChatMediaInput.friendlyError(error, "Не удалось открыть переписку"), 4500);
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

    private int listLimit(Box area) {
        return Math.max(0, conversations.size() + 1 - (area.h - 8) / ROW);
    }

    private int thumbHeight(Box area) {
        int track = area.h - 8;
        return Math.max(12, track * (track / ROW) / (conversations.size() + 1));
    }

    private void scrollList(double y) {
        Box area = box("conversations");
        int thumb = thumbHeight(area);
        double fraction = (y - area.y - 1 - thumb / 2.0) / (area.h - 8 - thumb);
        listScroll = (int)Math.round(Mth.clamp(fraction, 0.0, 1.0) * listLimit(area));
    }

    private void drawList(GuiGraphics g) {
        Box area = box("conversations");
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
        slot(g, x, area.y, w, track + 2, 0xff454545);
        Box inner = new Box(x + 1, area.y + 1, w - 2, track);
        g.enableScissor(inner.x, inner.y, inner.right(), inner.bottom());
        for (int i = listScroll; i < Math.min(listScroll + rows, conversations.size() + 1); i++) {
            Chat chat = i == 0 ? server : conversations.get(i - 1);
            int y = inner.y + ROW * (i - listScroll);
            Box row = new Box(inner.x, y, inner.w, ROW);
            boolean hovered = row.contains(mouseX, mouseY);
            button(g, row.x, row.y, row.w, row.h, hovered);
            if (chat == current) {
                g.fill(row.x + 2, y + 2, row.right() - 2, row.bottom() - 2, 0x66000000);
                g.renderOutline(row.x + 1, y + 1, row.w - 2, row.h - 2, 0xffffe087);
            }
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
        if (pendingUpload != null || !statusText.isEmpty()) {
            int barY = attach.y - 16;
            int barX = attach.x;
            int barW = box("send").right() - attach.x;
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
        slot(g, field.x, field.y, field.w, field.h, 0xff101010);
        boolean writing = popup == Popup.NONE;
        if (input.isFocused() != writing) input.setFocused(writing);
        input.setPosition(field.x + 4, field.y + (field.h - 8) / 2);
        input.setWidth(Math.max(10, field.w - 8));
        String hint = current == server && !separateChannels ? server.title : current.title;
        input.setSuggestion(input.getValue().isEmpty() ? " " + hint + (current == server && separateChannels && localAvailable ? " чат" : "") : null);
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
        g.enableScissor(left, y - 2, right, y + 11);
        pos = 0;
        for (var icon : icons) {
            String plain = text.substring(pos, icon.start);
            g.drawString(font, plain, x, y, WHITE);
            x += font.width(plain);
            if (x + 10 >= left && x < right) {
                if (icon.media == null) {
                    g.drawString(font, MediaPicker.format(text.substring(icon.start, icon.end), WHITE), x, y, WHITE);
                } else if (canViewPacks) {
                    var entry = ChatImageCache.getOrFetch("pack:" + icon.media.refId(), "/api/chat/pack-items/" + icon.media.refId());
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

    private int historyLineWidth(Box bounds, boolean withScrollbar) {
        boolean avatars = menus.enabled(Setting.AVATARS);
        int inset = avatars ? 16 : 4;
        int areaW = Math.max(20, bounds.w - 14 - (withScrollbar ? HISTORY_SCROLLBAR_W + 2 : 0));
        return Math.max(50, areaW - inset - 6);
    }

    private int measureMessageHeight(Chat target, Message m) {
        Box bounds = box("messages");
        int lineWidth = historyLineWidth(bounds, maxScroll > 0);
        boolean reactions = menus.enabled(Setting.REACTIONS);
        boolean load = target.openedPhotos || menus.enabled(target == server ? Setting.SERVER
                : target.group != null ? Setting.GROUP : Setting.PERSONAL);
        return measureMessage(m, lineWidth, load, reactions, false).height();
    }

    private MessageMetrics measureMessage(Message m, int lineWidth, boolean load, boolean reactions, boolean fetchImages) {
        String name = "<" + (m.author.isEmpty() ? NAMES[m.avatar] : m.author) + ">";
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
                else richHeight = m.media.isPackEmoji() ? 18 : 36;
            }
        }
        int extra = switch (m.image) {
            case "gallery" -> load ? galleryHeight + 4 : 14;
            case "hidden" -> visible() ? 39 : 0;
            default -> m.image.startsWith("sticker/") ? 34 : 0;
        } + richHeight + mediaButtonHeight + (linkAttachment ? 15 : 0) + (reactions && !m.id.isEmpty() ? 15 : 0);
        return new MessageMetrics(lines, iconWidth, waterUri, mediaButtonHeight, linkAttachment,
                readyImage, imageDrawW, imageDrawH, packVisible, richHeight, extra, lines.size() * LINE + extra);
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
                && current.hasMoreHistory && !current.historyLoading && current.historyError.isEmpty()) {
            loadOlderHistory(current);
        }
    }

    private void drawHistory(GuiGraphics g) {
        Box bounds = box("messages");
        int barReserve = (!listing && (pendingUpload != null || !statusText.isEmpty())) ? 16 : 0;
        int frameH = Math.max(10, bounds.h - barReserve);
        boolean showScrollbar = maxScroll > 0;
        int contentRightPad = showScrollbar ? HISTORY_SCROLLBAR_W + 2 : 0;
        slot(g, bounds.x + 6, bounds.y, bounds.w - 12, frameH, 0xff303030);
        Box area = new Box(bounds.x + 7, bounds.y + 1, Math.max(20, bounds.w - 14 - contentRightPad), Math.max(8, frameH - 2));
        lastHistoryAreaH = area.h;
        historyTrackBox = null;
        jumpBottomBox = null;
        boolean avatars = menus.enabled(Setting.AVATARS);
        boolean reactions = menus.enabled(Setting.REACTIONS);
        boolean load = current.openedPhotos || menus.enabled(current == server ? Setting.SERVER
                : current.group != null ? Setting.GROUP : Setting.PERSONAL);
        int inset = avatars ? 16 : 4;
        int scroll = current.scroll;
        int lineWidth = Math.max(50, area.w - inset - 6);
        int galleryWidth = Math.min(lineWidth, expanded ? 240 : menus.enabled(Setting.LARGE) ? 196 : 140);
        int galleryHeight = galleryWidth / 3;
        var messages = current.messages;
        int y = area.bottom() - 3 + scroll;
        int firstTarget = targets.size();
        g.enableScissor(area.x, area.y, area.right(), area.bottom());
        if (messages.isEmpty() && current.group != null) {
            int cx = area.x + area.w / 2, cy = area.y + area.h / 2;
            g.renderItem(current.group.badge(), cx - 8, cy - 25);
            g.drawCenteredString(font, "Группа создана", cx, cy - 4, 0xffff99);
            g.drawCenteredString(font, "Участников: " + (current.group.players().size() + 1), cx, cy + 10, MUTED);
        }
        for (int i = messages.size() - 1; i >= 0; i--) {
            Message m = messages.get(i);
            MessageMetrics metrics = measureMessage(m, lineWidth, load, reactions, true);
            int h = metrics.height();
            if (i < messages.size() - 1 && menus.enabled(Setting.SPACED)) y -= 3;
            y -= h;
            if (y + h > area.y && y < area.bottom()) {
                int left = area.x + inset;
                if (avatars) sprite(g, "avatar" + m.avatar, area.x + 3, y, 9, 9);
                int top = y + 1;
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
                            int size = m.media.isPackEmoji() ? 14 : 32;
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
                    image(g, m.image, new Box(left + font.width(metrics.lines().getLast()) + 2,
                            y + 1 + (metrics.lines().size() - 1) * LINE - 1, 10, 10));
                } else if (m.image.equals("gallery") && !load) {
                    menuButton(g, new Box(left, top, 112, 13), "Показать картинки", () -> current.openedPhotos = true);
                } else if (m.image.equals("gallery")) {
                    int first = galleryWidth * 3 / 5;
                    thumbnail(g, "lake", new Box(left, top + 1, first, galleryHeight));
                    thumbnail(g, "cabin", new Box(left + first + 2, top + 1, galleryWidth - first - 2, galleryHeight));
                } else if (m.image.equals("hidden") && !visible()) {
                    String name = "<" + (m.author.isEmpty() ? NAMES[m.avatar] : m.author) + ">";
                    int start = left + font.width(name) + 5;
                    Box b = new Box(start, y, font.width("Стикер скрыт  >") + 10, LINE);
                    g.fill(b.x, b.y, b.right(), b.bottom(), 0xff555555);
                    control(g, b, "Стикер скрыт  >", MUTED, () -> {
                        permissionMedia = null;
                        permissionMessageId = "";
                        popup = Popup.PERMISSION;
                    });
                } else if (m.image.startsWith("sticker/")) {
                    MediaPicker.drawSticker(g, m.image, left, top, 32);
                } else if (m.image.equals("hidden")) {
                    image(g, "fox", new Box(left, top, 38, 38));
                }
                if (reactions && !m.id.isEmpty()) {
                    int ry = y + h - 12;
                    int count = current.reactions.getOrDefault(m.id, 0);
                    slot(g, left, ry, 42, 12, 0xff505050);
                    image(g, "heart", new Box(left + 3, ry + 2, 9, 8));
                    g.drawString(font, Integer.toString(count), left + 16, ry + 2, GOLD);
                    targets.add(new Target(new Box(left, ry, 42, 12), () -> toggleReaction(m)));
                }
            }
        }
        boolean showTopBar = current.historyLoading || !current.historyError.isEmpty() || current.hasMoreHistory;
        if (showTopBar) {
            y -= HISTORY_TOP_BAR;
            if (y + HISTORY_TOP_BAR > area.y && y < area.bottom()) {
                int bw = Math.min(138, area.w - 8);
                int bx = area.x + (area.w - bw) / 2;
                int by = y + 2;
                if (current.historyLoading) {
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
        current.scroll = scroll = Math.min(maxScroll, scroll);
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
        return item.official()
                || trustedPackIds.contains(item.packId())
                || allowedPackIds.contains(item.packId())
                || allowedMessageIds.contains(m.id + ":" + item.refId())
                || menus.enabled(Setting.CUSTOM);
    }

    private String mediaKey(Message m, MessageMedia item) {
        return m.pending || trustedPackIds.contains(item.packId())
                ? "pack:" + item.refId() : item.packCacheKey(current.remoteId, m.id);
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
    private void toggleReaction(Message message) {
        if (message.id.isEmpty() || !syncSession()) return;
        Chat target = current;
        String channelId = target.remoteId;
        long channelGen = target.channelGen;
        long epoch = sessionEpoch;
        ChatNetwork.SessionStamp stamp = activeSession;
        ChatNetwork.react(message.id, ":heart:").thenAccept(result -> minecraft.execute(() -> {
            if (!isChannelRequestCurrent(epoch, stamp, target, channelId, channelGen)) return;
            int count = 0;
            for (JsonElement element : result.getAsJsonArray("reactions")) {
                JsonObject reaction = element.getAsJsonObject();
                if (reaction.get("emoji").getAsString().equals(":heart:")) count = reaction.get("count").getAsInt();
            }
            if (count > 0) target.reactions.put(message.id, count);
            else target.reactions.remove(message.id);
        })).exceptionally(error -> {
            minecraft.execute(() -> {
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

    private void drawPopup(GuiGraphics g) {
        g.fill(0, 0, width, height, 0x99000000);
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
        if (popup == Popup.DIRECT) {
            int h = Math.min(174, 48 + directPlayers.size() * 25);
            int x = width / 2 - 115, y = height / 2 - h / 2;
            frame(g, x, y, 230, h);
            g.drawString(font, "Новая переписка", x + 9, y + 8, TEXT, false);
            int shown = Math.min(directPlayers.size(), (h - 34) / 25);
            if (shown == 0) g.drawString(font, "Нет игроков для чата", x + 10, y + 31, MUTED, false);
            for (int i = 0; i < shown; i++) {
                JsonObject player = directPlayers.get(i);
                int row = y + 25 + i * 25;
                menuButton(g, new Box(x + 7, row, 216, 22), player.get("name").getAsString(), () -> startDirect(player));
            }
            menuButton(g, new Box(x + 7, y + h - 22, 216, 18), "Отмена", () -> popup = Popup.NONE);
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
            g.drawString(font, "Изображение или ссылка", x + 9, y + 22, TEXT, false);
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
        layoutPanel();
    }

    @Override
    public boolean mouseClicked(double x, double y, int button) {
        if (popup == Popup.MENU) {
            if (button == 0) menus.click(x, y);
            return true;
        }
        if (popup == Popup.PICKER) {
            picker.click(x, y, button);
            return true;
        }
        if (button != 0) return false;
        if (popup == Popup.NONE) {
            Box panel = box("panel");
            if (!expanded && x >= panel.right() - 6 && x <= panel.right() + 2
                    && y >= panel.y - 2 && y < panel.y + 6) {
                dragging = true;
                return true;
            }
            if (listing) {
                Box area = box("conversations");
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
        }
        for (Target t : targets) {
            if (t.bounds.contains(x, y)) {
                t.action.run();
                return true;
            }
        }
        if (popup == Popup.PHOTO || popup == Popup.CHANNELS) popup = Popup.NONE;
        return true;
    }

    @Override
    public boolean mouseDragged(double x, double y, int button, double dx, double dy) {
        if (scrolling) {
            scrollList(y);
            return true;
        }
        if (historyScrolling) {
            scrollHistoryTo(y);
            return true;
        }
        if (!dragging) return false;
        customWidth = Mth.clamp((int)x - 7, 222, width - 14);
        customHeight = Mth.clamp(height - (int)y - 7, 130, height - 14);
        layoutPanel();
        return true;
    }

    @Override
    public boolean mouseReleased(double x, double y, int button) {
        dragging = scrolling = historyScrolling = false;
        return true;
    }

    @Override
    public boolean mouseScrolled(double x, double y, double horizontal, double vertical) {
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
        Box area = box(listing ? "conversations" : "messages");
        if (area.contains(x, y)) {
            if (listing) {
                listScroll = Mth.clamp(listScroll - (int)Math.signum(vertical), 0, listLimit(area));
            } else {
                current.scroll = Mth.clamp(current.scroll + (int)(vertical * LINE * 2), 0, maxScroll);
                if (vertical > 0) maybeAutoLoadOlder();
            }
        }
        return true;
    }

    @Override
    public boolean keyPressed(int key, int scan, int mods) {
        if (key == GLFW.GLFW_KEY_ESCAPE || key == GLFW.GLFW_KEY_F8) {
            if (popup == Popup.MENU) menus.cancel();
            else if (popup != Popup.NONE) popup = Popup.NONE;
            else onClose();
        } else if (popup == Popup.MENU) {
            return menus.key(key, scan, mods);
        } else if (popup == Popup.PICKER) {
            return picker.key(key, scan, mods);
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
            } else return editDraft(key, scan, mods);
        }
        return true;
    }

    @Override
    public boolean charTyped(char character, int mods) {
        if (popup == Popup.MENU) return menus.type(character, mods);
        if (popup == Popup.PICKER) return picker.type(character, mods);
        return !listing && popup == Popup.NONE && input.charTyped(character, mods);
    }

    @Override
    public void removed() {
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
        clearPendingUpload(true);
        minecraft.setScreen(parent);
    }
}
