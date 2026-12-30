package dev.mediachat.game;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import com.mojang.brigadier.tree.CommandNode;
import com.mojang.brigadier.tree.LiteralCommandNode;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BiFunction;
import java.util.function.BiPredicate;
import java.util.function.Predicate;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.world.level.GameType;
import net.neoforged.neoforge.server.permission.events.PermissionGatherEvent;
import net.neoforged.neoforge.server.permission.nodes.PermissionNode;
import net.neoforged.neoforge.server.permission.nodes.PermissionTypes;

public final class VanillaCommandDispatcher extends CommandDispatcher<CommandSourceStack> {
    private static final String NAMESPACE = "mediachat";
    private static final Map<String, PermissionNode<Boolean>> PERMISSIONS = new ConcurrentHashMap<>();
    private record VanillaRoot(PermissionNode<Boolean> permission, boolean gameModes) {}

    private final Map<CommandNode<CommandSourceStack>, VanillaRoot> vanillaRoots = new IdentityHashMap<>();
    private final BiFunction<CommandSourceStack, String, Boolean> decision;
    private boolean registeringVanilla = true;

    public VanillaCommandDispatcher() {
        this(VanillaCommandDispatcher::playerPermission);
    }

    VanillaCommandDispatcher(BiFunction<CommandSourceStack, String, Boolean> decision) {
        this.decision = decision;
    }

    @Override
    public LiteralCommandNode<CommandSourceStack> register(LiteralArgumentBuilder<CommandSourceStack> builder) {
        var target = vanillaRoots.get(builder.getRedirect());
        if (!registeringVanilla && target == null) return super.register(builder);

        var node = target != null ? target.permission() : permission("command.vanilla." + builder.getLiteral());
        var original = builder.getRequirement();
        boolean vanillaRegistration = registeringVanilla;
        boolean gameModes = false;
        if (node.getNodeName().equals(NAMESPACE + "." + GameModeCommandPermissions.NODE_PATH)) {
            BiPredicate<CommandSourceStack, GameType> modeAllowed = (source, mode) -> {
                Boolean allowed = decision.apply(source, NAMESPACE + "." + GameModeCommandPermissions.nodePath(mode));
                if (allowed == null) allowed = decision.apply(source, node.getNodeName());
                return canUse(source, allowed, original, vanillaRegistration);
            };
            if (target == null) {
                var restricted = GameModeCommandPermissions.restrictArgument(builder, modeAllowed);
                if (restricted != null) {
                    for (var mode : GameModeCommandPermissions.MODES) permission(GameModeCommandPermissions.nodePath(mode));
                    builder = restricted;
                    gameModes = true;
                }
            } else {
                gameModes = target.gameModes();
            }
            if (gameModes) {
                builder.requires(source -> GameModeCommandPermissions.MODES.stream().anyMatch(mode -> modeAllowed.test(source, mode)));
            }
        }
        if (!gameModes) {
            builder.requires(source -> canUse(source, decision.apply(source, node.getNodeName()), original, vanillaRegistration));
        }

        var registered = super.register(builder);
        vanillaRoots.put(registered, new VanillaRoot(node, gameModes));
        return registered;
    }

    public void finishVanillaRegistration() {
        registeringVanilla = false;
    }

    private static PermissionNode<Boolean> permission(String path) {
        return PERMISSIONS.computeIfAbsent(path, name ->
                new PermissionNode<>(NAMESPACE, name, PermissionTypes.BOOLEAN, (player, id, context) -> false));
    }

    private static boolean canUse(CommandSourceStack source, Boolean allowed, Predicate<CommandSourceStack> original,
            boolean vanillaRegistration) {
        if (allowed == null) return original.test(source);
        // Only the predicate sees the temporary permission level. The command keeps its original source.
        return allowed && original.test(vanillaRegistration ? source.withMaximumPermission(Commands.LEVEL_OWNERS) : source);
    }

    static void registerPermissionNodes(PermissionGatherEvent.Nodes event) {
        PERMISSIONS.values().forEach(event::addNodes);
    }

    private static Boolean playerPermission(CommandSourceStack source, String node) {
        var player = source.getPlayer();
        return player != null && MinecraftPermissions.active() ? GameAccess.minecraftPermission(player, node) : null;
    }
}
