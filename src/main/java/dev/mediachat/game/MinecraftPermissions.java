package dev.mediachat.game;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.Collection;
import java.util.Set;
import java.util.UUID;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.common.NeoForgeConfig;
import net.neoforged.neoforge.event.server.ServerAboutToStartEvent;
import net.neoforged.neoforge.server.permission.PermissionAPI;
import net.neoforged.neoforge.server.permission.events.PermissionGatherEvent;
import net.neoforged.neoforge.server.permission.handler.IPermissionHandler;
import net.neoforged.neoforge.server.permission.nodes.PermissionDynamicContext;
import net.neoforged.neoforge.server.permission.nodes.PermissionNode;
import net.neoforged.neoforge.server.permission.nodes.PermissionTypes;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@EventBusSubscriber(modid = "mediachat")
public final class MinecraftPermissions implements IPermissionHandler {
    private static final Logger LOGGER = LoggerFactory.getLogger(MinecraftPermissions.class);
    static final ResourceLocation ID = ResourceLocation.fromNamespaceAndPath("mediachat", "permissions");
    static final ResourceLocation DEFAULT_HANDLER_ID = ResourceLocation.fromNamespaceAndPath("neoforge", "default_handler");
    static final PermissionNode<Boolean> CHECK_COMMAND = new PermissionNode<>("mediachat", "command.check",
            PermissionTypes.BOOLEAN, (player, id, context) -> true);
    private final Set<PermissionNode<?>> nodes;
    private final IPermissionHandler defaults;

    private MinecraftPermissions(Collection<PermissionNode<?>> nodes, IPermissionHandler defaults) {
        this.nodes = Set.copyOf(nodes);
        this.defaults = defaults;
    }

    static String autoSelectHandler(boolean integrationEnabled, String configured) {
        if (!integrationEnabled) return null;
        String normalized = configured == null ? "" : configured.strip();
        if (normalized.isEmpty() || DEFAULT_HANDLER_ID.toString().equals(normalized)) {
            return ID.toString();
        }
        return null;
    }

    @SubscribeEvent(priority = EventPriority.LOW)
    public static void onServerAboutToStart(ServerAboutToStartEvent event) {
        if (!GameAccess.isEnabled(event.getServer())) return;
        try {
            String configured = NeoForgeConfig.SERVER.permissionHandler.get();
            String next = autoSelectHandler(true, configured);
            if (next != null) {
                NeoForgeConfig.SERVER.permissionHandler.set(next);
                NeoForgeConfig.SERVER.permissionHandler.save();
                LOGGER.info("MediaChat: automatically selected permission handler '{}' (was '{}').", next, configured);
            } else if (configured != null && !configured.isBlank() && !ID.toString().equals(configured.strip())) {
                LOGGER.info("MediaChat: preserving configured third-party permission handler '{}'; MediaChat role permissions remain inactive.", configured);
            }
        } catch (RuntimeException error) {
            LOGGER.warn("MediaChat: failed to configure NeoForge permission handler automatically.", error);
        }
    }

    @SubscribeEvent
    public static void register(PermissionGatherEvent.Handler event) {
        var fallback = event.getAvailablePermissionHandlerFactories().get(DEFAULT_HANDLER_ID);
        if (fallback == null) {
            LOGGER.warn("MediaChat: NeoForge default permission handler '{}' not found; cannot register '{}'.",
                    DEFAULT_HANDLER_ID, ID);
            return;
        }
        event.addPermissionHandler(ID, nodes -> new MinecraftPermissions(nodes, fallback.create(nodes)));
    }

    @SubscribeEvent
    public static void registerNodes(PermissionGatherEvent.Nodes event) {
        event.addNodes(CHECK_COMMAND);
        VanillaCommandDispatcher.registerPermissionNodes(event);
    }

    static boolean active() {
        return ID.equals(PermissionAPI.getActivePermissionHandler());
    }

    static JsonObject catalogue() {
        JsonArray names = new JsonArray();
        PermissionAPI.getRegisteredNodes().stream()
                .filter(node -> node.getType() == PermissionTypes.BOOLEAN)
                .map(PermissionNode::getNodeName)
                .filter(name -> name.length() <= 180 && name.matches("[a-zA-Z0-9_:-]+(\\.[a-zA-Z0-9_:-]+)+"))
                .sorted().forEach(names::add);
        JsonObject payload = new JsonObject();
        payload.add("nodes", names);
        return payload;
    }

    @Override
    public ResourceLocation getIdentifier() {
        return ID;
    }

    @Override
    public Set<PermissionNode<?>> getRegisteredNodes() {
        return nodes;
    }

    @Override
    public <T> T getPermission(ServerPlayer player, PermissionNode<T> node, PermissionDynamicContext<?>... context) {
        if (node.getType() == PermissionTypes.BOOLEAN) {
            Boolean decision = GameAccess.minecraftPermission(player, node.getNodeName());
            if (decision != null) {
                @SuppressWarnings("unchecked") T value = (T) decision;
                return value;
            }
        }
        return defaults.getPermission(player, node, context);
    }

    @Override
    public <T> T getOfflinePermission(UUID player, PermissionNode<T> node, PermissionDynamicContext<?>... context) {
        return defaults.getOfflinePermission(player, node, context);
    }
}
