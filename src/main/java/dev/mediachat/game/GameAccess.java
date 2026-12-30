package dev.mediachat.game;

import com.google.gson.JsonObject;
import com.mojang.brigadier.context.CommandContext;
import com.mojang.brigadier.context.CommandContextBuilder;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import com.mojang.brigadier.tree.ArgumentCommandNode;
import io.netty.util.AttributeKey;
import java.time.Duration;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.stream.Collectors;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.commands.arguments.EntityArgument;
import net.minecraft.commands.arguments.MessageArgument;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ConfigurationTask;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.CommandEvent;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.ServerChatEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import net.neoforged.neoforge.network.configuration.ICustomConfigurationTask;
import net.neoforged.neoforge.network.event.RegisterConfigurationTasksEvent;
import net.neoforged.neoforge.network.handling.IPayloadContext;
import net.neoforged.neoforge.server.permission.PermissionAPI;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@EventBusSubscriber(modid = "mediachat")
public final class GameAccess {
    private static final Logger LOGGER = LoggerFactory.getLogger(GameAccess.class);
    private static final String SERVER_KEY = System.getenv("MEDIA_CHAT_SERVER_KEY");
    private static final ConfigurationTask.Type TASK =
            new ConfigurationTask.Type(ResourceLocation.fromNamespaceAndPath("mediachat", "verify_account"));
    private static final AttributeKey<Pending> PENDING = AttributeKey.valueOf("mediachat:pending");
    private static final AttributeKey<Session> SESSION = AttributeKey.valueOf("mediachat:session");
    private static final ConcurrentLinkedQueue<PendingArchive> PENDING_ARCHIVES = new ConcurrentLinkedQueue<>();
    private static final AtomicInteger PENDING_ARCHIVE_COUNT = new AtomicInteger();
    private static final long REFRESH_INTERVAL = Duration.ofSeconds(15).toNanos();
    private static final long PERMISSION_LIFETIME = Duration.ofSeconds(30).toNanos();
    private static final long CONFIGURATION_TIMEOUT_SECONDS = 25;
    private static final String CHAT_SEND = "chat.send";
    private static final String CHAT_MODERATE = "chat.moderate";
    private static final String DM_PATH = "/api/game/dm";
    private static final int MAX_DM_TARGETS = 50;
    private static final Set<String> PRIVATE_MESSAGE_COMMANDS = Set.of(
            "msg", "tell", "w", "minecraft:msg", "minecraft:tell", "minecraft:w");
    private static final Component CHAT_DENIED = Component.literal("MediaChat: требуется право chat.send.");
    private static final Component TIMED_OUT = Component.literal("MediaChat: время проверки истекло.");
    private static MinecraftServer catalogueServer;
    private static long nextCatalogueAttempt = System.nanoTime();

    private GameAccess() {
    }

    @SubscribeEvent
    public static void onServerStopping(ServerStoppingEvent event) {
        drainPendingArchives(event.getServer(), false);
        if (catalogueServer == event.getServer()) catalogueServer = null;
        nextCatalogueAttempt = System.nanoTime();
    }

    static void configure(RegisterConfigurationTasksEvent event) {
        var listener = event.getListener();
        if (!(listener.getMainThreadEventLoop() instanceof MinecraftServer server) || !isEnabled(server)) return;
        Connection connection = listener.getConnection();
        event.register(new ICustomConfigurationTask() {
            @Override
            public Type type() {
                return TASK;
            }

            @Override
            public void run(Consumer<CustomPacketPayload> send) {
                if (!server.usesAuthentication() && !GameMixedLogin.isMixedModeRequested(server)) {
                    listener.disconnect(Component.literal("MediaChat: на сервере отключена онлайн-проверка и не настроен смешанный вход."));
                    return;
                }
                if (!listener.hasChannel(GamePayloads.Challenge.TYPE) || !listener.hasChannel(GamePayloads.Ticket.TYPE)) {
                    listener.disconnect(Component.literal("Для входа нужен мод MediaChat."));
                    return;
                }
                Pending pending = new Pending(UUID.randomUUID().toString().replace("-", ""));
                pending.timeout = connection.channel().eventLoop().schedule(() -> server.execute(() -> {
                    if (connection.channel().attr(PENDING).compareAndSet(pending, null)
                            && connection.isConnected() && connection.getPacketListener() == listener) {
                        listener.disconnect(TIMED_OUT);
                    }
                }), CONFIGURATION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
                connection.channel().attr(PENDING).set(pending);
                connection.channel().closeFuture().addListener(ignored -> pending.timeout.cancel(false));
                send.accept(new GamePayloads.Challenge(pending.nonce));
            }
        });
    }

    static void verifyTicket(GamePayloads.Ticket ticket, IPayloadContext context) {
        Connection connection = context.connection();
        var pendingAttribute = connection.channel().attr(PENDING);
        Pending pending = pendingAttribute.get();
        if (pending == null || pending.verifying || !isCurrent(context)) return;
        pending.verifying = true;
        if (pending.isExpired() || ticket.value().isBlank()) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(pending.isExpired() ? TIMED_OUT : Component.literal("MediaChat: пустой билет."));
            return;
        }

        JsonObject request = new JsonObject();
        request.addProperty("ticket", ticket.value());
        request.addProperty("nonce", pending.nonce);
        UUID profileId = currentProfileId(context);
        if (profileId == null) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(Component.literal("MediaChat: UUID профиля Minecraft недоступен."));
            return;
        }
        MinecraftServer server = (MinecraftServer) context.listener().getMainThreadEventLoop();
        boolean mixedRequested = GameMixedLogin.isMixedModeRequested(server);
        GameMixedLogin.MixedSession mixedSession = mixedRequested ? GameMixedLogin.mixedSession(connection) : null;
        if (mixedRequested && (mixedSession == null || !mixedSession.profileId().equals(profileId))) {
            pendingAttribute.compareAndSet(pending, null);
            pending.timeout.cancel(false);
            context.disconnect(Component.literal("MediaChat: отсутствует ранний вход."));
            return;
        }
        request.addProperty("profileId", profileId.toString());
        request.addProperty("onlineMode", server.usesAuthentication());
        GameApi.post("/api/game/verify", request, SERVER_KEY).thenApply(VerifiedAccount::parse)
                .whenComplete((verified, error) -> context.enqueueWork(() -> {
                    if (!pendingAttribute.compareAndSet(pending, null)) return;
                    pending.timeout.cancel(false);
                    if (!isCurrent(context)) return;
                    if (pending.isExpired()) {
                        context.disconnect(TIMED_OUT);
                    } else if (error != null) {
                        context.disconnect(Component.literal("MediaChat: проверка билета не удалась."));
                    } else if (!GamePolicy.matchesMinecraftProfile(profileId, verified.profileId())) {
                        context.disconnect(Component.literal("MediaChat: профиль Minecraft не совпал с привязкой."));
                    } else if (mixedSession != null && !mixedSession.accountId().equals(verified.account().id())) {
                        context.disconnect(Component.literal("MediaChat: аккаунт не совпал с ранним входом."));
                    } else if (!verified.account().permissions().contains("game.join")) {
                        context.disconnect(Component.literal("MediaChat: требуется право game.join."));
                    } else {
                        connection.channel().attr(SESSION).set(new Session(verified.account(), verified.connectionId()));
                        context.finishCurrentTask(TASK);
                    }
                }));
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onChat(ServerChatEvent event) {
        ServerPlayer player = event.getPlayer();
        if (!isEnabled(player.server)) return;
        if (blocksChat(player)) {
            event.setCanceled(true);
            return;
        }
        Session session = session(player);
        if (session == null || event.isCanceled()) return;
        if (PENDING_ARCHIVE_COUNT.getAndIncrement() < GamePolicy.MAX_PENDING_ARCHIVES) {
            PENDING_ARCHIVES.offer(new PendingArchive(player.server, event, session.account.id(), UUID.randomUUID()));
        } else {
            PENDING_ARCHIVE_COUNT.decrementAndGet();
            LOGGER.warn("MediaChat: очередь архива чата переполнена, сообщение пропущено.");
        }
    }

    @SubscribeEvent
    public static void onNameFormat(PlayerEvent.NameFormat event) {
        String displayName = backendDisplayName(event.getEntity());
        if (!displayName.isEmpty()) {
            event.setDisplayname(Component.literal(displayName));
        }
    }

    @SubscribeEvent
    public static void onTabListNameFormat(PlayerEvent.TabListNameFormat event) {
        String displayName = backendDisplayName(event.getEntity());
        if (!displayName.isEmpty()) {
            event.setDisplayName(Component.literal(displayName));
        }
    }

    static boolean isPrivateMessageCommand(String literalName, String redirectTargetName) {
        if (literalName != null && PRIVATE_MESSAGE_COMMANDS.contains(literalName)) return true;
        return redirectTargetName != null && "msg".equals(redirectTargetName);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onCommand(CommandEvent event) {
        if (event.isCanceled()) return;
        var parseResults = event.getParseResults();
        var context = parseResults.getContext();
        ServerPlayer player = context.getSource().getPlayer();
        if (player == null || !isEnabled(player.server)) return;
        boolean matchedPrivateMessage = false;
        CommandContextBuilder<CommandSourceStack> dmContext = null;
        boolean requiresChatPermission = false;
        for (var part = context; part != null; part = part.getChild()) {
            for (var parsed : part.getNodes()) {
                var node = parsed.getNode();
                String redirectName = node.getRedirect() == null ? null : node.getRedirect().getName();
                if (isPrivateMessageCommand(node.getName(), redirectName)) {
                    matchedPrivateMessage = true;
                    requiresChatPermission = true;
                }
                if ((node instanceof ArgumentCommandNode<?, ?> argument && argument.getType() instanceof MessageArgument)
                        || node.getName().equals("tellraw") || node.getName().equals("minecraft:tellraw")) {
                    requiresChatPermission = true;
                }
            }
            if (matchedPrivateMessage && part.getArguments().containsKey("targets") && part.getArguments().containsKey("message")) {
                dmContext = part;
            }
        }
        if (!requiresChatPermission) return;
        if (blocksChat(player)) {
            event.setCanceled(true);
            return;
        }
        if (dmContext != null) {
            routePrivateMessage(event, parseResults.getReader().getString(), dmContext);
        }
    }

    private static void routePrivateMessage(CommandEvent event, String input,
                                            CommandContextBuilder<CommandSourceStack> dmContext) {
        CommandContext<CommandSourceStack> cmdContext = dmContext.build(input);
        ServerPlayer sender = cmdContext.getSource().getPlayer();
        if (sender == null) return;
        Session senderSession = session(sender);
        if (senderSession == null || !senderSession.isFresh()) {
            event.setCanceled(true);
            sender.sendSystemMessage(Component.literal("MediaChat: нет актуального сеанса."));
            return;
        }
        Collection<ServerPlayer> rawTargets;
        String text;
        try {
            rawTargets = EntityArgument.getPlayers(cmdContext, "targets");
            text = MessageArgument.getMessage(cmdContext, "message").getString();
        } catch (CommandSyntaxException ignored) {
            // Let vanilla report selector/syntax errors (e.g. player not found or selector permission denied).
            return;
        }
        if (rawTargets.isEmpty()) return;
        event.setCanceled(true);
        if (text == null || text.isBlank()) {
            sender.sendSystemMessage(Component.literal("MediaChat: пустое сообщение."));
            return;
        }
        Set<ServerPlayer> targets = new LinkedHashSet<>(rawTargets);
        int sentCount = 0;
        boolean sawSelf = false;
        for (ServerPlayer target : targets) {
            if (target.getUUID().equals(sender.getUUID())) {
                sawSelf = true;
                continue;
            }
            if (sentCount >= MAX_DM_TARGETS) {
                sender.sendSystemMessage(Component.literal("MediaChat: достигнут лимит получателей за одну команду."));
                break;
            }
            Session targetSession = session(target);
            String targetName = target.getScoreboardName();
            if (targetSession == null || !targetSession.isFresh()) {
                sender.sendSystemMessage(Component.literal("MediaChat: у игрока " + targetName + " нет активного сеанса."));
                continue;
            }
            sentCount++;
            UUID senderAccountId = senderSession.account.id();
            UUID recipientAccountId = targetSession.account.id();
            String clientId = UUID.randomUUID().toString();
            JsonObject payload = new JsonObject();
            payload.addProperty("senderId", senderAccountId.toString());
            payload.addProperty("recipientId", recipientAccountId.toString());
            payload.addProperty("clientId", clientId);
            payload.addProperty("text", text);
            MinecraftServer server = sender.server;
            UUID senderUuid = sender.getUUID();
            GameApi.post(DM_PATH, payload, SERVER_KEY).whenComplete((result, error) -> server.execute(() -> {
                ServerPlayer onlineSender = server.getPlayerList().getPlayer(senderUuid);
                if (onlineSender == null) return;
                if (error != null) {
                    LOGGER.warn("MediaChat: failed to route DM from {} to {}", senderAccountId, recipientAccountId, error);
                    onlineSender.sendSystemMessage(Component.literal("MediaChat: не удалось отправить личное сообщение для " + targetName + "."));
                    return;
                }
                onlineSender.sendSystemMessage(Component.literal("MediaChat: сообщение для " + targetName + " отправлено в переписку."));
            }));
        }
        if (sentCount == 0 && sawSelf) {
            sender.sendSystemMessage(Component.literal("MediaChat: нельзя отправить личное сообщение самому себе."));
        }
    }

    @SubscribeEvent
    public static void refreshPermissions(ServerTickEvent.Post event) {
        MinecraftServer server = event.getServer();
        if (!isEnabled(server)) return;
        drainPendingArchives(server, true);
        if (server.getTickCount() % 20 != 0) return;
        long now = System.nanoTime();
        if (MinecraftPermissions.active() && catalogueServer != server && now - nextCatalogueAttempt >= 0) {
            nextCatalogueAttempt = now + TimeUnit.SECONDS.toNanos(30);
            GameApi.post("/api/game/permissions/nodes", MinecraftPermissions.catalogue(), SERVER_KEY)
                    .whenComplete((result, error) -> server.execute(() -> {
                        if (error == null) catalogueServer = server;
                        else LOGGER.warn("MediaChat: каталог прав NeoForge пока не отправлен.", error);
                    }));
        }
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            Session session = session(player);
            if (session == null || session.refreshing || now - session.nextRefresh < 0) continue;
            session.refreshing = true;
            session.nextRefresh = now + REFRESH_INTERVAL;
            UUID id = session.account.id();
            JsonObject refresh = new JsonObject();
            refresh.addProperty("id", id.toString());
            refresh.addProperty("connectionId", session.connectionId);
            GameApi.post("/api/game/refresh", refresh, SERVER_KEY).thenApply(Account::parse)
                    .whenComplete((account, error) -> server.execute(() -> {
                        session.refreshing = false;
                        if (server.getPlayerList().getPlayer(player.getUUID()) != player) return;
                        if (error == null && id.equals(account.id())) {
                            if (!account.permissions().contains("game.join")) {
                                player.connection.disconnect(Component.literal("MediaChat: доступ закрыт или сеанс завершен."));
                                return;
                            }
                            String previousName = session.account.displayName();
                            boolean commandPermissionsChanged = !session.account.minecraftPermissions().equals(account.minecraftPermissions());
                            session.update(account, System.nanoTime());
                            if (commandPermissionsChanged && MinecraftPermissions.active()) server.getCommands().sendCommands(player);
                            if (!previousName.equals(account.displayName())
                                    && server.getPlayerList().getPlayer(player.getUUID()) == player) {
                                player.refreshDisplayName();
                                player.refreshTabListName();
                            }
                        } else {
                            session.expires = System.nanoTime();
                        }
                    }));
        }
    }

    @SubscribeEvent
    public static void registerCommands(RegisterCommandsEvent event) {
        if (event.getCommandSelection() != Commands.CommandSelection.DEDICATED || !hasServerKey()) return;
        event.getDispatcher().register(Commands.literal("mediachat")
                .requires(source -> source.getPlayer() != null)
                .then(Commands.literal("check").executes(context -> checkModeration(context.getSource().getPlayerOrException()))));
    }

    private static void drainPendingArchives(MinecraftServer server, boolean submit) {
        int remaining = PENDING_ARCHIVE_COUNT.get();
        for (int i = 0; i < remaining; i++) {
            PendingArchive item = PENDING_ARCHIVES.poll();
            if (item == null) break;
            PENDING_ARCHIVE_COUNT.decrementAndGet();
            if (item.server() != server) continue;
            if (submit) {
                archiveIfAllowed(item);
            }
        }
    }

    private static void archiveIfAllowed(PendingArchive item) {
        String text = item.event().getMessage().getString();
        if (!GamePolicy.shouldArchiveChatEvent(
                isEnabled(item.server()), item.event().isCanceled(), item.accountId(), true, text)) {
            return;
        }
        GamePolicy.createChatArchiveEntry(item.accountId(), text, item.messageId()).ifPresent(entry -> {
            JsonObject payload = new JsonObject();
            payload.addProperty("id", entry.id().toString());
            payload.addProperty("text", entry.text());
            payload.addProperty("messageId", entry.messageId().toString());
            GameApi.post(GamePolicy.MESSAGES_PATH, payload, SERVER_KEY).whenComplete((ignored, error) -> {
                if (error != null) {
                    LOGGER.warn("MediaChat: не удалось сохранить сообщение {} в архив.", entry.messageId());
                }
            });
        });
    }

    private static String backendDisplayName(net.minecraft.world.entity.player.Player entity) {
        if (!(entity instanceof ServerPlayer player) || player.connection == null || !isEnabled(player.server)) {
            return "";
        }
        Session session = session(player);
        return session == null ? "" : session.account.displayName();
    }

    private static int checkModeration(ServerPlayer player) {
        Session session = session(player);
        if (session == null || !session.isFresh()) {
            player.sendSystemMessage(Component.literal("MediaChat: нет актуального сеанса."));
            return 0;
        }
        if (MinecraftPermissions.active() && !PermissionAPI.getPermission(player, MinecraftPermissions.CHECK_COMMAND)) {
            player.sendSystemMessage(Component.literal("MediaChat: требуется право mediachat.command.check."));
            return 0;
        }
        long now = System.nanoTime();
        if (session.checking || now - session.nextCheck < 0) return 0;
        session.checking = true;
        session.nextCheck = now + TimeUnit.SECONDS.toNanos(2);
        JsonObject request = new JsonObject();
        request.addProperty("id", session.account.id().toString());
        request.addProperty("permission", CHAT_MODERATE);
        GameApi.post("/api/game/check", request, SERVER_KEY).whenComplete((result, error) -> player.server.execute(() -> {
            session.checking = false;
            if (player.server.getPlayerList().getPlayer(player.getUUID()) != player) return;
            var allowed = error == null ? result.get("allowed") : null;
            if (allowed == null || !allowed.isJsonPrimitive() || !allowed.getAsJsonPrimitive().isBoolean()) {
                player.sendSystemMessage(Component.literal("MediaChat: право chat.moderate не удалось проверить."));
                return;
            }
            player.sendSystemMessage(Component.literal(allowed.getAsBoolean()
                    ? "MediaChat: право chat.moderate есть."
                    : "MediaChat: право chat.moderate отсутствует."));
        }));
        return 1;
    }

    private static boolean isCurrent(IPayloadContext context) {
        return context.connection().isConnected() && context.connection().getPacketListener() == context.listener();
    }

    private static UUID currentProfileId(IPayloadContext context) {
        if (!(context.listener() instanceof net.minecraft.server.network.ServerConfigurationPacketListenerImpl listener)) {
            return null;
        }
        return listener.playerProfile().getId();
    }

    private static boolean hasServerKey() {
        return SERVER_KEY != null && !SERVER_KEY.isBlank();
    }

    static boolean isEnabled(MinecraftServer server) {
        return GamePolicy.isServerIntegrationEnabled(server.isDedicatedServer(), SERVER_KEY);
    }

    private static Session session(ServerPlayer player) {
        return player.connection.getConnection().channel().attr(SESSION).get();
    }

    static Boolean minecraftPermission(ServerPlayer player, String node) {
        if (!isEnabled(player.server)) return null;
        Session session = player.connection == null ? null : session(player);
        if (session == null || !session.isFresh()) return false;
        return session.account.minecraftPermissions().get(node);
    }

    private static boolean blocksChat(ServerPlayer player) {
        if (!isEnabled(player.server)) return false;
        Session session = session(player);
        if (session != null && session.isFresh() && session.account.permissions().contains(CHAT_SEND)) return false;
        player.sendSystemMessage(CHAT_DENIED);
        return true;
    }

    private record PendingArchive(MinecraftServer server, ServerChatEvent event, UUID accountId, UUID messageId) {
    }

    private static final class Pending {
        final String nonce;
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(CONFIGURATION_TIMEOUT_SECONDS);
        boolean verifying;
        ScheduledFuture<?> timeout;

        Pending(String nonce) {
            this.nonce = nonce;
        }

        boolean isExpired() {
            return System.nanoTime() - deadline >= 0;
        }
    }

    private static final class Session {
        final String connectionId;
        volatile Account account;
        volatile long expires;
        long nextRefresh;
        long nextCheck;
        boolean refreshing;
        boolean checking;

        Session(Account account, String connectionId) {
            this.connectionId = connectionId;
            long now = System.nanoTime();
            nextRefresh = now + REFRESH_INTERVAL;
            nextCheck = now;
            update(account, now);
        }

        void update(Account account, long now) {
            this.account = account;
            expires = now + PERMISSION_LIFETIME;
        }

        boolean isFresh() {
            return System.nanoTime() - expires < 0;
        }
    }

    private record Account(UUID id, String displayName, Set<String> permissions, Set<String> roleIds,
                           Map<String, Boolean> minecraftPermissions) {
        static Account parse(JsonObject result) {
            UUID uuid = GamePolicy.parseCanonicalUuid(GameApi.string(result.get("id")));
            String displayName = GamePolicy.sanitizeDisplayName(GameApi.string(result.get("name")));
            return new Account(uuid, displayName,
                    readStrings(result, "permissions"), readStrings(result, "roleIds"), readMinecraftPermissions(result));
        }

        private static Map<String, Boolean> readMinecraftPermissions(JsonObject result) {
            var permissions = result.getAsJsonObject("minecraftPermissions");
            if (permissions == null) return Map.of();
            Map<String, Boolean> decisions = new HashMap<>();
            permissions.entrySet().forEach(entry -> {
                var value = entry.getValue();
                if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isBoolean()) {
                    decisions.put(entry.getKey(), value.getAsBoolean());
                }
            });
            return Map.copyOf(decisions);
        }

        private static Set<String> readStrings(JsonObject result, String field) {
            return result.getAsJsonArray(field).asList().stream()
                    .map(GameApi::string)
                    .collect(Collectors.toUnmodifiableSet());
        }
    }

    private record VerifiedAccount(UUID profileId, Account account, String connectionId) {
        static VerifiedAccount parse(JsonObject result) {
            return new VerifiedAccount(
                    GamePolicy.parseCanonicalUuid(GameApi.string(result.get("profileId"))),
                    Account.parse(result), GameApi.string(result.get("connectionId")));
        }
    }
}
