package dev.mediachat.client;

import dev.mediachat.game.GamePayloads;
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

    public record Snapshot(GamePayloads.TabStatus payload, long receivedAtNanos) {
        public String header() { return payload.header(); }
        public String footer() { return payload.footer(); }
        public boolean metricsEnabled() { return payload.metricsEnabled(); }
        public boolean metricsPresent() { return payload.metricsPresent(); }
        public String metricsText() { return payload.metricsText(); }
    }
}
