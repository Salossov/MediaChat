package dev.mediachat.client;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.NativeImage;
import dev.mediachat.game.GameApi;
import net.minecraft.Util;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.client.resources.PlayerSkin;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import org.lwjgl.PointerBuffer;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.util.tinyfd.TinyFileDialogs;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static dev.mediachat.client.InventoryStyle.*;

final class AccountPreview extends Screen {
    private enum Page { LOGIN, WARDROBE }

    private enum Tab {
        PROFILE("Профиль", new ItemStack(Items.PLAYER_HEAD)),
        SKIN("Скин", new ItemStack(Items.LEATHER_CHESTPLATE)),
        CAPE("Плащ", new ItemStack(Items.CYAN_BANNER)),
        WINGS("Элитры", new ItemStack(Items.ELYTRA));

        final String label;
        final ItemStack icon;

        Tab(String label, ItemStack icon) {
            this.label = label;
            this.icon = icon;
        }
    }

    static final class Profile {
        String id = "";
        String name = "";
        String minecraftName = "";
        boolean signedIn;
        boolean linked;
        boolean thin;
        boolean officialSkin;
        final String[] lookPaths = new String[4];

        void applyUser(JsonObject user) {
            String nextId = GameApi.string(user.get("id"));
            String nextName = GameApi.string(user.get("name"));
            if (nextName.isBlank()) {
                throw new IllegalArgumentException("Empty user name");
            }
            boolean nextLinked = user.has("linked") && user.get("linked").isJsonPrimitive()
                    && user.get("linked").getAsJsonPrimitive().isBoolean()
                    && user.get("linked").getAsBoolean();
            boolean nextThin = false;
            String[] nextPaths = new String[4];
            JsonElement customLook = user.get("look");
            JsonElement lookEl = user.get("effectiveLook");
            if (lookEl == null || !lookEl.isJsonObject()) lookEl = customLook;
            if (lookEl != null && lookEl.isJsonObject()) {
                JsonObject look = lookEl.getAsJsonObject();
                nextThin = look.has("thin") && look.get("thin").isJsonPrimitive()
                        && look.get("thin").getAsJsonPrimitive().isBoolean()
                        && look.get("thin").getAsBoolean();
                nextPaths[Tab.SKIN.ordinal()] = parseLookPath(look.get("skin"), "skin");
                nextPaths[Tab.CAPE.ordinal()] = parseLookPath(look.get("cape"), "cape");
                nextPaths[Tab.WINGS.ordinal()] = parseLookPath(look.get("wings"), "wings");
            }
            id = nextId;
            name = nextName;
            minecraftName = GameApi.string(user.get("minecraftName"));
            linked = nextLinked;
            thin = nextThin;
            officialSkin = nextPaths[Tab.SKIN.ordinal()] != null && (customLook == null || !customLook.isJsonObject()
                    || parseLookPath(customLook.getAsJsonObject().get("skin"), "skin") == null);
            signedIn = true;
            System.arraycopy(nextPaths, 0, lookPaths, 0, lookPaths.length);
            ChatNameStyle.recordFromUserJson(user);
        }

        void clear() {
            id = "";
            name = "";
            minecraftName = "";
            signedIn = false;
            linked = false;
            thin = false;
            officialSkin = false;
            for (int i = 0; i < lookPaths.length; i++) lookPaths[i] = null;
        }
    }

    private static final int PANEL = 306;
    private static final int SIDE = 129;
    private static final int RIGHT = 169;
    private static final int LOGIN_WIDTH = 232;
    private static final int LOGIN_HEIGHT = 140;
    private static final int MAX_TEXTURE_BYTES = 1024 * 1024;
    private static final int MAX_CAPE_WIDTH = 1024;
    private static final int MAX_CAPE_HEIGHT = 512;
    private static final long PNG_SIGNATURE = 0x89504e470d0a1a0aL;
    private static final int IHDR_LENGTH = 13;
    private static final int IHDR_TYPE = 0x49484452;
    private static final Pattern TEXTURE_PATH =
            Pattern.compile("^/api/looks/[A-Za-z0-9_-]{1,64}/(skin|cape|wings)\\?v=\\d{1,12}$");
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    private static final int[] GLOBE = {
            0x0f0, 0x30c, 0x492, 0x492, 0x909, 0xfff,
            0x909, 0x909, 0x492, 0x492, 0x30c, 0x0f0
    };

    private final Screen parent;
    private final Profile profile;
    private final ResourceLocation[] remoteTextures = new ResourceLocation[4];
    private final String[] loadedRemotePaths = new String[4];
    private final ResourceLocation[] localFiles = new ResourceLocation[4];
    private final String[] localNames = new String[4];
    private final boolean[] remoteFailed = new boolean[4];
    private Page page;
    private Tab tab = Tab.PROFILE;
    private WardrobeModel model;
    private Supplier<PlayerSkin> minecraftSkin;
    private int x;
    private int y;
    private float yaw = 24;
    private boolean rotating;
    private String error = "";
    private String status = "";
    private boolean loginPending;
    private boolean accountLoading;
    private boolean initialSyncDone;
    private Boolean thinOverride;
    private long sessionEpoch;
    private boolean screenClosed;

    AccountPreview(Screen parent, Profile profile) {
        super(Component.literal("MediaChat"));
        this.parent = parent;
        this.profile = profile;
        this.page = profile.signedIn && GameSession.hasGameSession() ? Page.WARDROBE : Page.LOGIN;
    }

    private static String parseLookPath(JsonElement element, String expectedPart) {
        if (element == null || element.isJsonNull() || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isString()) {
            return null;
        }
        String value = element.getAsString();
        Matcher matcher = TEXTURE_PATH.matcher(value);
        return matcher.matches() && expectedPart.equals(matcher.group(1)) ? value : null;
    }

    private static boolean validTextureDimensions(int width, int height, Tab part) {
        if (part == Tab.CAPE) {
            return width >= 64 && height >= 32
                    && width <= MAX_CAPE_WIDTH && height <= MAX_CAPE_HEIGHT
                    && width == height * 2;
        }
        int expectedHeight = part == Tab.SKIN ? 64 : 32;
        return width == 64 && height == expectedHeight;
    }

    private static boolean validPngDimensions(byte[] data, Tab part) {
        if (data.length < 24 || data.length > MAX_TEXTURE_BYTES) return false;
        ByteBuffer header = ByteBuffer.wrap(data);
        return header.getLong() == PNG_SIGNATURE
                && header.getInt() == IHDR_LENGTH
                && header.getInt() == IHDR_TYPE
                && validTextureDimensions(header.getInt(), header.getInt(), part);
    }

    private void show(Page next) {
        rotating = false;
        error = "";
        status = "";
        page = next;
        rebuildWidgets();
    }

    private void select(Tab next) {
        tab = next;
        yaw = next == Tab.WINGS ? 166 : next == Tab.CAPE ? 200 : 24;
        show(Page.WARDROBE);
    }

    @Override
    protected void init() {
        if (model == null) model = new WardrobeModel(minecraft);
        if (minecraftSkin == null) {
            minecraftSkin = minecraft.getSkinManager().lookupInsecure(minecraft.getGameProfile());
        }
        if (!initialSyncDone || screenClosed) {
            screenClosed = false;
            initialSyncDone = true;
            if (page == Page.LOGIN) restoreAccount();
            else if (GameSession.hasGameSession()) refreshAccount(false);
        }
        boolean wardrobe = page == Page.WARDROBE;
        x = (width - (wardrobe ? PANEL : LOGIN_WIDTH)) / 2;
        y = (height - (wardrobe ? 210 : LOGIN_HEIGHT)) / 2;
        if (wardrobe) {
            buildWardrobe();
        } else {
            action(205, 7, 20, "×", this::onClose).setTooltip(Tooltip.create(Component.literal("Закрыть")));
            addLoginButton(85, loginPending ? "Ожидание браузера…" : "Войти через браузер");
            settingsButton(14, 111, 204);
        }
    }

    private Button action(int left, int top, int w, String label, Runnable click) {
        return addRenderableWidget(Button.builder(Component.literal(label), b -> click.run())
                .bounds(x + left, y + top, w, 20).build());
    }

    private void settingsButton(int left, int top, int width) {
        addRenderableWidget(Button.builder(Component.translatable("screen.mediachat.account.settings"),
                        button -> minecraft.setScreen(new ChatSettingsScreen(this)))
                .bounds(x + left, y + top, width, 20).build());
    }

    private void addLoginButton(int top, String label) {
        Button button = new Button(x + 14, y + top, 204, 21, Component.literal(label),
                b -> startLogin(), text -> text.get()) {
            @Override
            protected void renderWidget(GuiGraphics g, int mx, int my, float tick) {
                super.renderWidget(g, mx, my, tick);
                int l = getX() + 8;
                int t = getY() + 4;
                for (int row = 0; row < GLOBE.length; row++) {
                    for (int col = 0; col < 12; col++) {
                        if ((GLOBE[row] & (1 << col)) == 0) continue;
                        int px = l + col;
                        int py = t + row;
                        g.fill(px + 1, py + 1, px + 2, py + 2, 0xff254666);
                        g.fill(px, py, px + 1, py + 1, 0xffb1efff);
                    }
                }
            }
        };
        button.active = !loginPending;
        addRenderableWidget(button);
    }

    private void startLogin() {
        if (loginPending) return;
        long requestEpoch = ++sessionEpoch;
        loginPending = true;
        error = "";
        status = "Подтвердите вход в браузере.";
        rebuildWidgets();
        GameSession.login(uri -> Util.getPlatform().openUri(uri)).whenComplete((user, failure) ->
                minecraft.execute(() -> {
                    if (requestEpoch != sessionEpoch) return;
                    loginPending = false;
                    if (failure != null) {
                        if (!screenClosed) {
                            status = "";
                            error = "Не удалось выполнить вход";
                            rebuildWidgets();
                        }
                        return;
                    }
                    try {
                        profile.applyUser(user);
                    } catch (RuntimeException e) {
                        if (!screenClosed) {
                            status = "";
                            error = "Некорректный ответ сервера";
                            rebuildWidgets();
                        }
                        return;
                    }
                    if (!screenClosed) {
                        thinOverride = null;
                        releaseRemoteTextures();
                        fetchRemoteLooks(requestEpoch);
                        if (minecraft.screen == this) {
                            select(Tab.PROFILE);
                        }
                    }
                }));
    }

    private void restoreAccount() {
        long requestEpoch = ++sessionEpoch;
        GameSession.loginAutomatically().whenComplete((user, failure) -> minecraft.execute(() -> {
            if (failure != null || user == null || requestEpoch != sessionEpoch || screenClosed
                    || minecraft.screen != this || !GameSession.hasGameSession()) return;
            try {
                profile.applyUser(user);
            } catch (RuntimeException ignored) {
                return;
            }
            releaseRemoteTextures();
            fetchRemoteLooks(requestEpoch);
            select(Tab.PROFILE);
        }));
    }

    private void refreshAccount(boolean showFeedback) {
        String token = GameSession.accessToken();
        if (token == null || token.isBlank() || accountLoading) return;
        long requestEpoch = ++sessionEpoch;
        accountLoading = true;
        if (showFeedback) {
            error = "";
            status = "Обновление…";
            rebuildWidgets();
        }
        GameApi.get("/api/me", token).whenComplete((user, failure) ->
                minecraft.execute(() -> {
                    if (requestEpoch != sessionEpoch || !Objects.equals(token, GameSession.accessToken())) return;
                    accountLoading = false;
                    if (failure != null) {
                        if (showFeedback && !screenClosed) {
                            status = "";
                            error = String.valueOf(failure.getMessage()).contains("HTTP 401")
                                    ? "Сеанс истек"
                                    : "Не удалось обновить данные";
                            rebuildWidgets();
                        }
                        return;
                    }
                    try {
                        profile.applyUser(user);
                    } catch (RuntimeException e) {
                        if (showFeedback && !screenClosed) {
                            status = "";
                            error = "Некорректный ответ сервера";
                            rebuildWidgets();
                        }
                        return;
                    }
                    if (!screenClosed) {
                        if (localFiles[Tab.SKIN.ordinal()] == null) {
                            thinOverride = null;
                        }
                        if (showFeedback) {
                            status = "";
                            error = "";
                        }
                        fetchRemoteLooks(requestEpoch);
                        if (minecraft.screen == this) {
                            if (page == Page.LOGIN) {
                                select(Tab.PROFILE);
                            } else {
                                rebuildWidgets();
                            }
                        }
                    }
                }));
    }

    private void fetchRemoteLooks(long requestEpoch) {
        if (screenClosed) return;
        String token = GameSession.accessToken();
        if (token == null || token.isBlank()) return;
        for (int i = Tab.SKIN.ordinal(); i <= Tab.WINGS.ordinal(); i++) {
            final int index = i;
            final String path = profile.lookPaths[index];
            if (path == null) {
                releaseRemoteTexture(index);
                remoteFailed[index] = false;
                continue;
            }
            if (path.equals(loadedRemotePaths[index]) && remoteTextures[index] != null) {
                continue;
            }
            final Tab part = Tab.values()[index];
            URI uri;
            try {
                URI origin = GameApi.origin();
                uri = origin.resolve(path);
                if (!Objects.equals(origin.getScheme(), uri.getScheme())
                        || !Objects.equals(origin.getAuthority(), uri.getAuthority())) {
                    remoteFailed[index] = true;
                    continue;
                }
            } catch (IllegalArgumentException e) {
                remoteFailed[index] = true;
                continue;
            }
            HttpRequest request = HttpRequest.newBuilder(uri)
                    .timeout(Duration.ofSeconds(8))
                    .header("Authorization", "Bearer " + token)
                    .GET()
                    .build();
            HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
                    .thenApply(AccountPreview::readTextureBytes)
                    .whenComplete((data, failure) -> minecraft.execute(() -> {
                        if (screenClosed
                                || requestEpoch != sessionEpoch
                                || !Objects.equals(token, GameSession.accessToken())
                                || !Objects.equals(path, profile.lookPaths[index])) {
                            return;
                        }
                        if (failure != null || data == null || !validPngDimensions(data, part)) {
                            releaseRemoteTexture(index);
                            remoteFailed[index] = true;
                            if (minecraft.screen == this) rebuildWidgets();
                            return;
                        }
                        try {
                            NativeImage image = NativeImage.read(data);
                            releaseRemoteTexture(index);
                            remoteTextures[index] = minecraft.getTextureManager()
                                    .register("mediachat/account_look", new DynamicTexture(image));
                            loadedRemotePaths[index] = path;
                            remoteFailed[index] = false;
                        } catch (IOException | RuntimeException e) {
                            releaseRemoteTexture(index);
                            remoteFailed[index] = true;
                        }
                        if (minecraft.screen == this) rebuildWidgets();
                    }));
        }
    }

    private static byte[] readTextureBytes(HttpResponse<InputStream> response) {
        if (response.statusCode() != 200) {
            closeQuietly(response.body());
            throw new IllegalStateException("HTTP " + response.statusCode());
        }
        try (InputStream body = response.body(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = body.read(buffer)) != -1) {
                total += read;
                if (total > MAX_TEXTURE_BYTES) {
                    throw new IllegalStateException("Texture too large");
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        } catch (IOException e) {
            throw new IllegalStateException("Failed to read texture", e);
        }
    }

    private static void closeQuietly(InputStream stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (IOException ignored) {
        }
    }

    private void openSite() {
        try {
            Util.getPlatform().openUri(GameApi.origin());
            error = "";
            status = "Открыто в браузере";
        } catch (RuntimeException failure) {
            status = "";
            error = "Не удалось открыть сайт";
        }
        rebuildWidgets();
    }

    private void logout() {
        sessionEpoch++;
        loginPending = false;
        accountLoading = false;
        thinOverride = null;
        GameSession.logout();
        profile.clear();
        releaseLocalFiles();
        releaseRemoteTextures();
        show(Page.LOGIN);
    }

    private void buildWardrobe() {
        for (var entry : Tab.values()) {
            int index = entry.ordinal();
            addRenderableWidget(new Button(x + index * 77, y, index == 3 ? 75 : 77, 22,
                    Component.literal(entry.label), b -> select(entry), text -> text.get()) {
                @Override
                protected void renderWidget(GuiGraphics g, int mx, int my, float tick) {
                    boolean active = entry == tab;
                    tabBackground(g, getX(), getY(), getWidth(), active, index == 0, isHoveredOrFocused());
                    int top = getY() + (active ? 3 : 5);
                    g.renderItem(entry.icon, getX() + 5, top - 1);
                    g.drawString(font, entry.label, getX() + 25, top + 3, active ? TEXT : -1, !active);
                }
            });
        }
        action(11, 153, 22, "<", () -> yaw -= 45);
        action(96, 153, 22, ">", () -> yaw += 45);
        action(8, 182, 51, "Закрыть", this::onClose);
        settingsButton(62, 182, 59);
        if (tab == Tab.PROFILE) {
            action(SIDE, 44, RIGHT, "Сменить ник на сайте", this::openSite);
            if (!profile.linked) {
                action(SIDE, 83, RIGHT, "Привязать на сайте", this::openSite);
            }
            Button refresh = action(SIDE, 153, RIGHT, accountLoading ? "Обновление…" : "Обновить с сайта",
                    () -> refreshAccount(true));
            refresh.active = !accountLoading && GameSession.hasGameSession();
            action(SIDE, 182, RIGHT, "Выйти из аккаунта", this::logout);
        } else {
            int i = tab.ordinal();
            if (tab == Tab.SKIN) {
                action(SIDE, 71, RIGHT, "Руки: " + (previewThin() ? "тонкие" : "обычные"), () -> {
                    thinOverride = !previewThin();
                    rebuildWidgets();
                });
            }
            action(SIDE, 96, RIGHT, "Выбрать PNG", this::chooseFile);
            action(SIDE, 120, RIGHT, "Изменить на сайте", this::openSite);
            if (localFiles[i] != null) {
                action(SIDE, 144, RIGHT, "Сбросить PNG", () -> {
                    releaseLocalFile(i);
                    if (tab == Tab.SKIN) thinOverride = null;
                    error = "";
                    status = "";
                    rebuildWidgets();
                });
            }
            Button refresh = action(SIDE, 182, RIGHT, accountLoading ? "Обновление…" : "Обновить с сайта",
                    () -> refreshAccount(true));
            refresh.active = !accountLoading && GameSession.hasGameSession();
        }
    }

    private boolean previewThin() {
        if (thinOverride != null) return thinOverride;
        if (remoteTextures[Tab.SKIN.ordinal()] != null) return profile.thin;
        return currentMinecraftSkin().model() == PlayerSkin.Model.SLIM;
    }

    private PlayerSkin currentMinecraftSkin() {
        return minecraft.player == null ? minecraftSkin.get() : minecraft.player.getSkin();
    }

    private String minecraftName() {
        if (minecraft.player != null) return minecraft.player.getGameProfile().getName();
        return profile.minecraftName.isBlank() ? minecraft.getGameProfile().getName() : profile.minecraftName;
    }

    private void chooseFile() {
        try (MemoryStack stack = MemoryStack.stackPush()) {
            PointerBuffer filters = stack.pointers(stack.UTF8("*.png"));
            String file = TinyFileDialogs.tinyfd_openFileDialog("MediaChat - PNG", "", filters, "PNG", false);
            if (file != null) importFile(Path.of(file));
        }
    }

    @Override
    public void onFilesDrop(List<Path> files) {
        if (page == Page.WARDROBE && tab != Tab.PROFILE && files.size() == 1) {
            importFile(files.getFirst());
        }
    }

    private void importFile(Path path) {
        int i = tab.ordinal();
        try (var input = Files.newInputStream(path)) {
            byte[] data = input.readNBytes(MAX_TEXTURE_BYTES + 1);
            if (!validPngDimensions(data, tab)) {
                status = "";
                error = tab == Tab.CAPE ? "Нужен PNG 2:1 (64×32..1024×512) до 1 МБ"
                        : "Нужен PNG 64×" + (tab == Tab.SKIN ? 64 : 32) + " до 1 МБ";
                rebuildWidgets();
                return;
            }
            NativeImage image = NativeImage.read(data);
            releaseLocalFile(i);
            localFiles[i] = minecraft.getTextureManager().register("mediachat/preview", new DynamicTexture(image));
            localNames[i] = path.getFileName().toString();
            status = "";
            error = "";
        } catch (IOException | RuntimeException e) {
            status = "";
            error = "Не удалось открыть PNG";
        }
        rebuildWidgets();
    }

    private void releaseLocalFile(int i) {
        if (localFiles[i] != null) {
            minecraft.getTextureManager().release(localFiles[i]);
            localFiles[i] = null;
        }
        localNames[i] = null;
    }

    private void releaseLocalFiles() {
        for (int i = 1; i < localFiles.length; i++) {
            releaseLocalFile(i);
        }
    }

    private void releaseRemoteTexture(int i) {
        if (remoteTextures[i] != null) {
            minecraft.getTextureManager().release(remoteTextures[i]);
            remoteTextures[i] = null;
        }
        loadedRemotePaths[i] = null;
    }

    private void releaseRemoteTextures() {
        for (int i = 1; i < remoteTextures.length; i++) {
            releaseRemoteTexture(i);
            remoteFailed[i] = false;
        }
    }

    private ResourceLocation texture(Tab part) {
        int i = part.ordinal();
        if (localFiles[i] != null) return localFiles[i];
        if (remoteTextures[i] != null) return remoteTextures[i];
        return part == Tab.SKIN ? currentMinecraftSkin().texture() : null;
    }

    @Override
    public void removed() {
        screenClosed = true;
        releaseLocalFiles();
        releaseRemoteTextures();
    }

    @Override
    public void onClose() {
        minecraft.setScreen(parent);
    }

    @Override
    public boolean mouseClicked(double mx, double my, int button) {
        if (page == Page.WARDROBE && button == 0 && mx >= x + 8 && mx < x + 121
                && my >= y + 30 && my < y + 152) {
            rotating = true;
            return true;
        }
        return super.mouseClicked(mx, my, button);
    }

    @Override
    public boolean mouseDragged(double mx, double my, int button, double dx, double dy) {
        if (rotating) {
            yaw += (float) dx * 2;
            return true;
        }
        return super.mouseDragged(mx, my, button, dx, dy);
    }

    @Override
    public boolean mouseReleased(double mx, double my, int button) {
        rotating = false;
        return super.mouseReleased(mx, my, button);
    }

    @Override
    public void renderBackground(GuiGraphics g, int mx, int my, float tick) {
        if (minecraft.level == null) renderPanorama(g, tick);
        g.fill(0, 0, width, height, 0x63081019);
        if (page == Page.WARDROBE) renderWardrobe(g);
        else renderLoginDialog(g);
    }

    private void line(GuiGraphics g, String text, int left, int top, int color) {
        g.drawString(font, text, x + left, y + top, color, false);
    }

    private void renderLoginDialog(GuiGraphics g) {
        frame(g, x, y, LOGIN_WIDTH, LOGIN_HEIGHT);
        g.renderItem(new ItemStack(Items.TRIPWIRE_HOOK), x + 13, y + 10);
        line(g, "Вход в MediaChat", 34, 15, TEXT);
        if (loginPending) {
            line(g, "Ожидание подтверждения", 14, 34, TEXT);
            line(g, "Подтвердите вход в браузере.", 14, 47, TEXT);
        } else {
            line(g, "Один профиль для всей сети", 14, 34, TEXT);
            line(g, "На сайте доступен вход по почте", 14, 47, TEXT);
            line(g, "или через Microsoft", 14, 58, TEXT);
        }
        if (!error.isEmpty()) {
            line(g, font.plainSubstrByWidth(error, LOGIN_WIDTH - 28), 14, 71, 0x9c2020);
        } else if (!status.isEmpty() && !loginPending) {
            line(g, font.plainSubstrByWidth(status, LOGIN_WIDTH - 28), 14, 71, TEXT);
        }
    }

    private void renderWardrobe(GuiGraphics g) {
        frame(g, x, y + 20, PANEL, 190);
        slot(g, x + 8, y + 29, 113, 147, 0xff192839);
        g.fillGradient(x + 9, y + 30, x + 120, y + 175, 0xff172335, 0xff476073);
        g.fill(x + 41, y + 143, x + 88, y + 148, 0x50000000);
        g.fill(x + 47, y + 148, x + 82, y + 150, 0x50000000);
        model.draw(g, x + 64, y + 146, yaw, texture(Tab.SKIN), previewThin(),
                texture(Tab.CAPE), tab == Tab.WINGS ? texture(Tab.WINGS) : null);
        String name = minecraftName();
        String caption = font.width(name) > 59 ? font.plainSubstrByWidth(name, 52) + "..." : name;
        g.drawCenteredString(font, caption, x + 64, y + 159, -1);
        if (tab == Tab.PROFILE) {
            line(g, font.plainSubstrByWidth(name, RIGHT), SIDE, 31, TEXT);
            line(g, "Аккаунт Microsoft", SIDE, 71, TEXT);
            if (profile.linked) {
                slot(g, x + SIDE, y + 83, RIGHT, 20, 0xff344339);
                g.drawCenteredString(font, "Java подтверждена", x + SIDE + RIGHT / 2, y + 89, 0xffa3f6ac);
            }
            line(g, "UUID сети", SIDE, 110, TEXT);
            String id = profile.id.isBlank() ? "не указан" : profile.id;
            line(g, font.plainSubstrByWidth(id, RIGHT), SIDE, 121, 0x265969);
            if (!error.isEmpty()) {
                line(g, font.plainSubstrByWidth(error, RIGHT), SIDE, 136, 0x9c2020);
            } else if (!status.isEmpty()) {
                line(g, font.plainSubstrByWidth(status, RIGHT), SIDE, 136, TEXT);
            }
        } else {
            int i = tab.ordinal();
            String label;
            if (localFiles[i] != null) {
                label = localNames[i];
            } else if (profile.lookPaths[i] != null) {
                label = remoteFailed[i] ? "Ошибка загрузки с сайта"
                        : remoteTextures[i] == null ? "Загрузка с сайта…"
                        : tab == Tab.SKIN && profile.officialSkin ? "Скин из Minecraft" : "Сохранено на сайте";
            } else {
                label = tab == Tab.SKIN ? "Скин игрового профиля" : tab == Tab.CAPE ? "Без плаща" : "Без элитр";
            }
            line(g, font.plainSubstrByWidth(label, RIGHT), SIDE, 32,
                    remoteFailed[i] && localFiles[i] == null ? 0x9c2020 : TEXT);
            if (localFiles[i] != null) {
                line(g, "Только предпросмотр", SIDE, 44, TEXT);
                line(g, "Не сохраняется на сайте", SIDE, 55, TEXT);
            }
            if (tab != Tab.SKIN) {
                line(g, tab == Tab.WINGS ? "Вид с надетыми элитрами" : "Плащ виден без элитр", SIDE, 76, TEXT);
            }
            String format = tab == Tab.CAPE ? "2:1 (64×32..1024×512)" : tab == Tab.SKIN ? "64×64" : "64×32";
            String hint = !error.isEmpty() ? error : !status.isEmpty() ? status : "PNG " + format + " до 1 МБ";
            line(g, font.plainSubstrByWidth(hint, RIGHT), SIDE, 169, error.isEmpty() ? TEXT : 0x9c2020);
        }
    }
}
