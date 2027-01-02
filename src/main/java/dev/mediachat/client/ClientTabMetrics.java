package dev.mediachat.client;

import dev.mediachat.game.GamePayloads;
import net.minecraft.network.chat.Component;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.network.handling.IPayloadContext;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class ClientTabMetrics {
    private static volatile Snapshot latest;

    private ClientTabMetrics() {}

    public static void handle(GamePayloads.TabStatus payload, IPayloadContext context) {
        context.enqueueWork(() -> latest = new Snapshot(payload, System.nanoTime()));
    }

    public static Snapshot current() {
        Snapshot snapshot = latest;
        return snapshot != null && System.nanoTime() - snapshot.receivedAtNanos() <= 35_000_000_000L
                ? snapshot : null;
    }

    public static boolean showPingNumbers() {
        return ChatMenus.showPingNumbers();
    }

    @SubscribeEvent
    public static void onDisconnect(ClientPlayerNetworkEvent.LoggingOut event) {
        latest = null;
    }

    public record Snapshot(GamePayloads.TabStatus payload, long receivedAtNanos,
                           Component header, Component footer, Component metricsText) {
        private Snapshot(GamePayloads.TabStatus payload, long receivedAtNanos) {
            this(payload, receivedAtNanos, formatted(payload.header()), formatted(payload.footer()), formatted(payload.metricsText()));
        }

        private static Component formatted(String value) {
            return value.isEmpty() ? null : TabText.parse(value);
        }

        public boolean metricsEnabled() { return payload.metricsEnabled(); }
        public boolean metricsPresent() { return payload.metricsPresent(); }
    }
}
