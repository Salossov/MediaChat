package dev.mediachat.game;

import com.mojang.brigadier.exceptions.CommandSyntaxException;
import java.util.HashMap;
import java.util.Map;
import net.minecraft.commands.CommandSource;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.network.chat.Component;
import net.minecraft.server.commands.DefaultGameModeCommands;
import net.minecraft.server.commands.GameModeCommand;
import net.minecraft.server.commands.TeleportCommand;
import net.minecraft.world.phys.Vec2;
import net.minecraft.world.phys.Vec3;
import net.neoforged.neoforge.server.permission.events.PermissionGatherEvent;

public final class VanillaCommandPermissionsTest {
    private static final String TELEPORT = "mediachat.command.vanilla.teleport";
    private static final String GAMEMODE = "mediachat.command.vanilla.gamemode";

    public static void main(String[] args) throws CommandSyntaxException {
        Map<String, Boolean> decisions = new HashMap<>();
        VanillaCommandDispatcher commands = new VanillaCommandDispatcher((source, node) -> decisions.get(node));
        TeleportCommand.register(commands);
        GameModeCommand.register(commands);
        DefaultGameModeCommands.register(commands);
        commands.register(Commands.literal("sourcecheck").requires(source -> source.hasPermission(2))
                .executes(context -> context.getSource().hasPermission(2) ? 0 : 1));
        commands.finishVanillaRegistration();
        commands.register(Commands.literal("modcommand").requires(source -> source.hasPermission(2))
                .executes(context -> 1));
        commands.register(Commands.literal("minecraft:teleport").requires(source -> source.hasPermission(2))
                .redirect(commands.getRoot().getChild("teleport")));
        commands.register(Commands.literal("minecraft:gamemode").redirect(commands.getRoot().getChild("gamemode")));

        CommandSourceStack player = source(0);
        CommandSourceStack operator = source(2);
        check(!parses(commands, player, "tp 0 64 0"), "Unconfigured teleport for regular player");
        check(parses(commands, operator, "tp 0 64 0"), "Unconfigured teleport for operator");
        check(!parses(commands, player, "gamemode creative"), "Unconfigured gamemode for regular player");

        decisions.put(TELEPORT, true);
        decisions.put(GAMEMODE, true);
        check(parses(commands, player, "tp 0 64 0"), "Teleport alias with an explicit grant");
        check(parses(commands, player, "teleport 0 64 0"), "Canonical teleport with the same grant");
        check(parses(commands, player, "gamemode creative"), "Gamemode with an explicit grant");
        check(!parses(commands, player, "minecraft:teleport 0 64 0"), "A mod alias can apply its own additional requirements");

        decisions.put(TELEPORT, false);
        decisions.put(GAMEMODE, false);
        check(!parses(commands, operator, "tp 0 64 0"), "Denied teleport alias for operator");
        check(!parses(commands, operator, "teleport 0 64 0"), "Denied canonical teleport for operator");
        check(!parses(commands, operator, "gamemode creative"), "Denied gamemode for operator");
        check(!parses(commands, operator, "minecraft:teleport 0 64 0"), "Denied teleport through a later redirect");

        decisions.put(GAMEMODE + ".survival", true);
        check(parses(commands, player, "gamemode survival"), "Specific grant opens survival under a denied root");
        check(parses(commands, player, "gamemode survival Alice"), "Specific grant applies when a target is provided");
        check(parses(commands, player, "minecraft:gamemode survival"), "Specific grant works through a redirect");
        check(!parses(commands, player, "gamemode creative Alice"), "A target does not bypass the root denial");
        check(!parses(commands, operator, "minecraft:gamemode spectator"), "A redirect does not bypass the root denial");
        check(parses(commands, operator, "defaultgamemode creative"), "A distinct command keeps its vanilla requirement");
        var suggestions = commands.getCompletionSuggestions(commands.parse("gamemode ", player)).join().getList();
        check(suggestions.size() == 1 && suggestions.getFirst().getText().equals("survival"), "Only allowed modes are suggested");

        decisions.put(GAMEMODE, true);
        decisions.put(GAMEMODE + ".creative", false);
        check(!parses(commands, operator, "gamemode creative"), "Specific deny overrides the root grant");
        check(parses(commands, player, "gamemode spectator"), "Unconfigured mode inherits the root grant");
        var catalogue = new PermissionGatherEvent.Nodes();
        VanillaCommandDispatcher.registerPermissionNodes(catalogue);
        check(catalogue.getNodes().stream().filter(node -> node.getNodeName().startsWith(GAMEMODE + ".")).count() == 4,
                "All four modes are available to the administration editor");

        decisions.put("mediachat.command.vanilla.sourcecheck", true);
        check(commands.execute("sourcecheck", player) == 1, "Execution retains the player's permission level");
        decisions.put("mediachat.command.vanilla.modcommand", true);
        check(!parses(commands, player, "modcommand"), "Mod registration keeps its own permission check");

        var changedSyntax = new VanillaCommandDispatcher((source, node) -> decisions.get(node));
        decisions.put(GAMEMODE, false);
        changedSyntax.register(Commands.literal("gamemode").requires(source -> source.hasPermission(2))
                .then(Commands.literal("other").executes(context -> 1)));
        check(!parses(changedSyntax, player, "gamemode other"), "A granular grant does not open an unknown command layout");
        System.out.println("Vanilla permissions and gamemode inheritance, aliases and suggestions passed");
    }

    private static CommandSourceStack source(int level) {
        return new CommandSourceStack(CommandSource.NULL, Vec3.ZERO, Vec2.ZERO, null, level,
                "Test", Component.literal("Test"), null, null);
    }

    private static boolean parses(VanillaCommandDispatcher commands, CommandSourceStack source, String command) {
        var parsed = commands.parse(command, source);
        var context = parsed.getContext();
        while (context.getChild() != null) context = context.getChild();
        return !parsed.getReader().canRead() && context.getCommand() != null;
    }

    private static void check(boolean passed, String label) {
        if (!passed) throw new AssertionError(label);
    }
}
