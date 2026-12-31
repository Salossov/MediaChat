package dev.mediachat.game;

import dev.mediachat.client.GameTicketClient;
import dev.mediachat.client.ClientTabMetrics;
import net.minecraft.network.FriendlyByteBuf;
import net.minecraft.network.codec.ByteBufCodecs;
import net.minecraft.network.codec.StreamCodec;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.fml.loading.FMLEnvironment;
import net.neoforged.neoforge.network.event.RegisterConfigurationTasksEvent;
import net.neoforged.neoforge.network.event.RegisterPayloadHandlersEvent;

@EventBusSubscriber(modid = "mediachat")
public final class GamePayloads {
    public static final int MAX_TICKET_LENGTH = 4096;
    public static final String NONCE_PATTERN = "[0-9a-f]{32}";

    private GamePayloads() {
    }

    @SubscribeEvent
    public static void register(RegisterPayloadHandlersEvent event) {
        event.registrar("1").optional()
                .configurationToClient(Challenge.TYPE, Challenge.CODEC, GameTicketClient::handle)
                .configurationToServer(Ticket.TYPE, Ticket.CODEC, GameAccess::verifyTicket)
                .playToClient(TabStatus.TYPE, TabStatus.CODEC, (payload, context) -> {
                    if (FMLEnvironment.dist.isClient()) ClientTabMetrics.handle(payload, context);
                });
    }

    @SubscribeEvent
    public static void configure(RegisterConfigurationTasksEvent event) {
        GameAccess.configure(event);
    }

    public record Challenge(String nonce) implements CustomPacketPayload {
        public static final Type<Challenge> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("mediachat", "game_challenge"));
        public static final StreamCodec<FriendlyByteBuf, Challenge> CODEC =
                StreamCodec.composite(ByteBufCodecs.stringUtf8(32), Challenge::nonce, Challenge::new);

        @Override
        public Type<Challenge> type() {
            return TYPE;
        }
    }

    public record Ticket(String value) implements CustomPacketPayload {
        public static final Type<Ticket> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("mediachat", "game_ticket"));
        public static final StreamCodec<FriendlyByteBuf, Ticket> CODEC =
                StreamCodec.composite(ByteBufCodecs.stringUtf8(MAX_TICKET_LENGTH), Ticket::value, Ticket::new);

        @Override
        public Type<Ticket> type() {
            return TYPE;
        }
    }

    public record TabStatus(String header, String footer, boolean metricsEnabled,
                            boolean metricsPresent, String metricsText)
            implements CustomPacketPayload {
        public static final int MAX_HEADER_CHARS = 512;
        public static final int MAX_FOOTER_CHARS = 512;
        public static final int MAX_METRICS_CHARS = 240;
        public static final Type<TabStatus> TYPE =
                new Type<>(ResourceLocation.fromNamespaceAndPath("mediachat", "tab_status_v2"));
        public static final StreamCodec<FriendlyByteBuf, TabStatus> CODEC = StreamCodec.of(
                (buffer, value) -> {
                    buffer.writeUtf(value.header(), MAX_HEADER_CHARS);
                    buffer.writeUtf(value.footer(), MAX_FOOTER_CHARS);
                    buffer.writeBoolean(value.metricsEnabled());
                    buffer.writeBoolean(value.metricsPresent());
                    buffer.writeUtf(value.metricsText(), MAX_METRICS_CHARS);
                },
                buffer -> new TabStatus(buffer.readUtf(MAX_HEADER_CHARS), buffer.readUtf(MAX_FOOTER_CHARS),
                        buffer.readBoolean(), buffer.readBoolean(), buffer.readUtf(MAX_METRICS_CHARS)));

        @Override
        public Type<TabStatus> type() {
            return TYPE;
        }
    }
}
