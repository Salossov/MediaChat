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

public final class GameTicketClient {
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
        String trustedServer = nonce.isEmpty() ? null : BrokerBridge.trustedServer(connection.getRemoteAddress());
        if (nonce.isEmpty() || !isTrustedConnection(connection.getRemoteAddress())) return false;
        if (trustedServer == null) trustedServer = System.getenv("MEDIA_CHAT_SERVER_ADDRESS");
        if (!connection.channel().attr(LOGIN_CLAIMED).compareAndSet(null, true)) {
            return true;
        }
        updateStatus.accept(Component.translatable("connect.negotiating"));
        int transactionId = packet.transactionId();
        final String brokerServer = trustedServer;
        var claim = GameSession.hasGameSession() ? GameSession.claim(nonce.get()) :
                BrokerBridge.requestSession(brokerServer, nonce.get()).thenApply(token -> {
                    GameSession.installBrokerToken(token);
                    return token;
                }).thenCompose(ignored -> GameSession.claim(nonce.get()));
        claim.whenComplete((claimed, error) -> connection.channel().eventLoop().execute(() -> {
            if (!connection.isConnected() || connection.getPacketListener() != listener
                    || !isTrustedConnection(connection.getRemoteAddress())) {
                return;
            }
            if (error != null || !GameSession.isClaimCurrent(claimed)) {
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
        if (!isTrustedConnection(connection.getRemoteAddress())
                || !challenge.nonce().matches(GamePayloads.NONCE_PATTERN)
                || !context.listener().hasChannel(GamePayloads.Ticket.TYPE)
                || !connection.channel().attr(REQUESTED).compareAndSet(null, true)) {
            return;
        }
        var ready = GameSession.hasGameSession()
                ? java.util.concurrent.CompletableFuture.<Void>completedFuture(null)
                : BrokerBridge.requestSession(BrokerBridge.trustedServer(connection.getRemoteAddress()), challenge.nonce())
                        .thenAccept(GameSession::installBrokerToken);
        ready.thenCompose(ignored -> GameSession.requestTicket(challenge.nonce())).whenComplete((ticket, error) -> context.enqueueWork(() -> {
            if (!connection.isConnected() || connection.getPacketListener() != context.listener()
                    || !isTrustedConnection(connection.getRemoteAddress())) return;
            if (error != null || !GameSession.sendIfCurrent(ticket,
                    value -> context.reply(new GamePayloads.Ticket(value)))) {
                context.disconnect(Component.literal("Войдите в MediaChat и подключитесь заново."));
            } else GameSession.markTrustedConnection(connection);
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

    private static boolean isTrustedConnection(SocketAddress remoteAddress) {
        return BrokerBridge.configured()
                ? BrokerBridge.trustedServer(remoteAddress) != null
                : matchesServer(System.getenv("MEDIA_CHAT_SERVER_ADDRESS"), remoteAddress);
    }
}
