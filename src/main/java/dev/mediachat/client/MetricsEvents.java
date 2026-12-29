package dev.mediachat.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.client.event.RenderFrameEvent;

@EventBusSubscriber(modid = "mediachat", value = Dist.CLIENT)
public final class MetricsEvents {
    private static boolean active;
    private static boolean versionInitialized;
    private static boolean joinRecorded;
    private static long nextPolicyRefresh;

    private MetricsEvents() { }

    private static void ensureVersion() {
        if (versionInitialized) return;
        versionInitialized = true;
        String override = System.getProperty("mediachat.pack.version");
        if (override != null && override.matches("[\\w.+-]{1,48}")) {
            ClientMetrics.initVersionIfUnset(override);
            return;
        }
        String modVersion = ModList.get()
                .getModContainerById("mediachat")
                .map(container -> container.getModInfo().getVersion().toString())
                .orElse("managed");
        ClientMetrics.initVersionIfUnset(modVersion);
    }

    @SubscribeEvent
    public static void onRenderFrame(RenderFrameEvent.Post event) {
        if (GameSession.connectedToNetwork()) ClientMetrics.recordRenderFrame();
    }

    @SubscribeEvent
    public static void onLoggingIn(ClientPlayerNetworkEvent.LoggingIn event) {
        ensureVersion();
        ClientMetrics.markStarted();
        ClientMetrics.markJoinStart();
        joinRecorded = false;
    }

    @SubscribeEvent
    public static void onClientTick(ClientTickEvent.Post event) {
        ensureVersion();
        ClientMetrics.markStarted();
        boolean connected = GameSession.connectedToNetwork();
        long now = System.currentTimeMillis();
        if (connected && (!active || now >= nextPolicyRefresh)) {
            nextPolicyRefresh = now + 30_000;
            ClientMetrics.refreshPolicy();
        }
        if (connected) {
            Minecraft mc = Minecraft.getInstance();
            ClientPacketListener connection = mc.getConnection();
            if (mc.player != null && mc.level != null && connection != null) {
                if (!joinRecorded) {
                    ClientMetrics.joined();
                    joinRecorded = true;
                }
                PlayerInfo info = connection.getPlayerInfo(mc.player.getUUID());
                if (info != null && info.getLatency() >= 0) ClientMetrics.ping(info.getLatency());
            }
            ClientMetrics.tick(mc.getFps());
        } else if (active) {
            ClientMetrics.disconnected();
            nextPolicyRefresh = 0;
            joinRecorded = false;
        }
        active = connected;
    }

    @SubscribeEvent
    public static void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut event) {
        active = false;
        nextPolicyRefresh = 0;
        joinRecorded = false;
        ClientMetrics.disconnected();
        GameSession.setConnectedToNetwork(false);
    }
}
