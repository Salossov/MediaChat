package dev.mediachat.client;

import com.google.common.net.HostAndPort;
import com.google.common.net.InetAddresses;
import dev.mediachat.game.GamePayloads;
import dev.mediachat.game.GamePolicy;
import io.netty.util.AttributeKey;
import java.net.InetSocketAddress;
import java.net.InetAddress;
import java.net.SocketAddress;
import java.util.Arrays;
import java.util.Optional;
import java.util.function.Consumer;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.login.ClientLoginPacketListener;
import net.minecraft.network.protocol.login.ClientboundCustomQueryPacket;
import net.minecraft.network.protocol.login.ServerboundCustomQueryAnswerPacket;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.neoforge.network.handling.IPayloadContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class GameTicketClient {
    private static final Logger LOGGER = LoggerFactory.getLogger(GameTicketClient.class);
    private static final AttributeKey<Boolean> REQUESTED = AttributeKey.valueOf("mediachat:ticket_requested");
    private static final AttributeKey<Boolean> LOGIN_CLAIMED = AttributeKey.valueOf("mediachat:login_claimed");
    private static final Component SIGN_IN_REQUIRED = Component.literal("Войдите в MediaChat и подключитесь заново.");

    private GameTicketClient() {
    }

    public static boolean handleLoginQuery(
            ClientboundCustomQueryPacket packet,
            Connection connection,
            ClientLoginPacketListener listener,
            Consumer<Component> updateStatus) {
        ResourceLocation id = packet.payload().id();
        if (!GamePolicy.isLoginChannel(id.getNamespace(), id.getPath())) {
            return false;
        }
        Optional<String> nonce = GamePolicy.parseLoginNonce(id.getNamespace(), id.getPath());
        if (nonce.isEmpty()) {
            LOGGER.warn("MediaChat: ignoring login query with invalid nonce from {}", formatRemote(connection.getRemoteAddress()));
            return false;
        }
        String trustedServer = resolveTrustedServer(connection.getRemoteAddress());
        if (trustedServer == null) {
            String reason = describeTrustFailure(connection.getRemoteAddress());
            ChatConnectionStatus.markUntrusted(connection, reason);
            LOGGER.warn("MediaChat: ignoring login query from untrusted server {} ({})",
                    formatRemote(connection.getRemoteAddress()), reason);
            return false;
        }
        if (!connection.channel().attr(LOGIN_CLAIMED).compareAndSet(null, true)) {
            return true;
        }
        ChatConnectionStatus.markPending(connection);
        LOGGER.info("MediaChat: claiming login query for trusted server {}", formatRemote(connection.getRemoteAddress()));
        updateStatus.accept(Component.translatable("connect.negotiating"));
        int transactionId = packet.transactionId();
        final String brokerServer = trustedServer;
        var claim = GameSession.hasGameSession() ? GameSession.claim(nonce.get()) :
                BrokerBridge.requestSession(brokerServer, nonce.get()).thenApply(token -> {
                    GameSession.installBrokerToken(token);
                    return token;
                }).thenCompose(ignored -> GameSession.claim(nonce.get()));
        claim.whenComplete((claimed, error) -> connection.channel().eventLoop().execute(() -> {
            if (!connection.isConnected() || connection.getPacketListener() != listener) {
                return;
            }
            if (resolveTrustedServer(connection.getRemoteAddress()) == null) {
                String reason = describeTrustFailure(connection.getRemoteAddress());
                ChatConnectionStatus.markUntrusted(connection, reason);
                LOGGER.warn("MediaChat: trust check changed during login claim for {} ({})",
                        formatRemote(connection.getRemoteAddress()), reason);
                return;
            }
            if (error != null || !GameSession.isClaimCurrent(claimed)) {
                String summary = error != null ? ChatConnectionStatus.safeErrorSummary(error) : "session changed during verification";
                ChatConnectionStatus.markAuthFailed(connection, summary);
                LOGGER.warn("MediaChat: login claim failed for {} ({})",
                        formatRemote(connection.getRemoteAddress()), summary);
                GameSession.setConnectedToNetwork(false);
                connection.disconnect(SIGN_IN_REQUIRED);
                return;
            }
            connection.send(new ServerboundCustomQueryAnswerPacket(transactionId, null));
        }));
        return true;
    }

    public static void handle(GamePayloads.Challenge challenge, IPayloadContext context) {
        Connection connection = context.connection();
        String trustedServer = resolveTrustedServer(connection.getRemoteAddress());
        if (trustedServer == null) {
            String reason = describeTrustFailure(connection.getRemoteAddress());
            ChatConnectionStatus.markUntrusted(connection, reason);
            LOGGER.warn("MediaChat: ignoring configuration challenge from untrusted server {} ({})",
                    formatRemote(connection.getRemoteAddress()), reason);
            return;
        }
        if (!challenge.nonce().matches(GamePayloads.NONCE_PATTERN)) {
            ChatConnectionStatus.markAuthFailed(connection, "invalid challenge nonce");
            LOGGER.warn("MediaChat: ignoring configuration challenge with invalid nonce from {}",
                    formatRemote(connection.getRemoteAddress()));
            return;
        }
        if (!context.listener().hasChannel(GamePayloads.Ticket.TYPE)) {
            ChatConnectionStatus.markAuthFailed(connection, "missing ticket channel");
            LOGGER.warn("MediaChat: server {} missing ticket channel during challenge",
                    formatRemote(connection.getRemoteAddress()));
            return;
        }
        if (!connection.channel().attr(REQUESTED).compareAndSet(null, true)) {
            return;
        }
        ChatConnectionStatus.markPending(connection);
        LOGGER.info("MediaChat: verifying configuration challenge for trusted server {}",
                formatRemote(connection.getRemoteAddress()));
        var ready = GameSession.hasGameSession()
                ? java.util.concurrent.CompletableFuture.<Void>completedFuture(null)
                : BrokerBridge.requestSession(trustedServer, challenge.nonce())
                        .thenAccept(GameSession::installBrokerToken);
        ready.thenCompose(ignored -> GameSession.requestTicket(challenge.nonce())).whenComplete((ticket, error) -> context.enqueueWork(() -> {
            if (!connection.isConnected() || connection.getPacketListener() != context.listener()) return;
            if (resolveTrustedServer(connection.getRemoteAddress()) == null) {
                String reason = describeTrustFailure(connection.getRemoteAddress());
                ChatConnectionStatus.markUntrusted(connection, reason);
                LOGGER.warn("MediaChat: trust check changed during ticket verification for {} ({})",
                        formatRemote(connection.getRemoteAddress()), reason);
                return;
            }
            if (error != null) {
                String summary = ChatConnectionStatus.safeErrorSummary(error);
                ChatConnectionStatus.markAuthFailed(connection, summary);
                LOGGER.warn("MediaChat: ticket verification failed for {} ({})",
                        formatRemote(connection.getRemoteAddress()), summary);
                context.disconnect(SIGN_IN_REQUIRED);
            } else if (!GameSession.sendIfCurrent(ticket,
                    value -> context.reply(new GamePayloads.Ticket(value)))) {
                ChatConnectionStatus.markAuthFailed(connection, "session changed during verification");
                LOGGER.warn("MediaChat: game session changed before sending ticket to {}",
                        formatRemote(connection.getRemoteAddress()));
                context.disconnect(SIGN_IN_REQUIRED);
            } else {
                GameSession.markTrustedConnection(connection);
                ChatConnectionStatus.markReady(connection);
                LOGGER.info("MediaChat: trusted session verified for {}", formatRemote(connection.getRemoteAddress()));
            }
        }));
    }

    static boolean matchesServer(String configured, SocketAddress remoteAddress) {
        if (configured == null || !(remoteAddress instanceof InetSocketAddress remote) || remote.isUnresolved()) {
            return false;
        }
        try {
            HostAndPort target = HostAndPort.fromString(configured.strip()).requireBracketsForIPv6();
            if (!target.hasPort() || target.getPort() != remote.getPort()) return false;
            InetAddress[] addresses;
            try { addresses = new InetAddress[] {InetAddresses.forString(target.getHost())}; }
            catch (IllegalArgumentException notLiteral) { addresses = InetAddress.getAllByName(target.getHost()); }
            return Arrays.asList(addresses).contains(remote.getAddress());
        } catch (IllegalArgumentException | java.net.UnknownHostException e) {
            return false;
        }
    }

    private static String resolveTrustedServer(SocketAddress remoteAddress) {
        if (BrokerBridge.configured()) {
            return BrokerBridge.trustedServer(remoteAddress);
        }
        String envServer = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
        return matchesServer(envServer, remoteAddress) ? envServer : null;
    }

    private static String describeTrustFailure(SocketAddress remoteAddress) {
        if (BrokerBridge.configured()) {
            return BrokerBridge.describeTrustFailure(remoteAddress);
        }
        String envServer = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
        if (envServer == null || envServer.isBlank()) {
            return "no broker config and MEDIA_CHAT_SERVER_ADDRESS is unset";
        }
        return "remote " + formatRemote(remoteAddress) + " does not match MEDIA_CHAT_SERVER_ADDRESS (" + envServer.strip() + ")";
    }

    static String formatRemote(SocketAddress remoteAddress) {
        if (!(remoteAddress instanceof InetSocketAddress remote)) {
            return remoteAddress == null ? "null" : remoteAddress.getClass().getSimpleName();
        }
        if (remote.isUnresolved()) {
            return remote.getHostString() + ":" + remote.getPort() + " (unresolved)";
        }
        return remote.getAddress().getHostAddress() + ":" + remote.getPort();
    }
}
