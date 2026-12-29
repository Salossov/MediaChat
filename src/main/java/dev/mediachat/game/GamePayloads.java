package dev.mediachat.game;

import dev.mediachat.client.GameTicketClient;
import net.minecraft.network.FriendlyByteBuf;
import net.minecraft.network.codec.ByteBufCodecs;
import net.minecraft.network.codec.StreamCodec;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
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
                .configurationToServer(Ticket.TYPE, Ticket.CODEC, GameAccess::verifyTicket);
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
}
