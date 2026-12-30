package dev.mediachat.game;

import com.mojang.brigadier.StringReader;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import com.mojang.brigadier.context.CommandContextBuilder;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import com.mojang.brigadier.exceptions.SimpleCommandExceptionType;
import com.mojang.brigadier.tree.ArgumentCommandNode;
import java.util.List;
import java.util.function.BiPredicate;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.SharedSuggestionProvider;
import net.minecraft.commands.arguments.GameModeArgument;
import net.minecraft.network.chat.Component;
import net.minecraft.world.level.GameType;

final class GameModeCommandPermissions {
    static final String NODE_PATH = "command.vanilla.gamemode";
    static final List<GameType> MODES = List.of(GameType.values());

    private GameModeCommandPermissions() {
    }

    static String nodePath(GameType mode) {
        return NODE_PATH + "." + mode.getName();
    }

    static LiteralArgumentBuilder<CommandSourceStack> restrictArgument(LiteralArgumentBuilder<CommandSourceStack> builder,
            BiPredicate<CommandSourceStack, GameType> allowed) {
        var children = builder.getArguments();
        if (children.size() != 1) return null;
        var child = children.iterator().next();
        if (child instanceof ArgumentCommandNode<CommandSourceStack, ?> argument
                && argument.getName().equals("gamemode") && argument.getType() instanceof GameModeArgument type) {
            return builder.build().createBuilder().then(new ModeNode(argument, type, allowed));
        }
        return null;
    }

    private static final class ModeNode extends ArgumentCommandNode<CommandSourceStack, GameType> {
        private static final SimpleCommandExceptionType DENIED = new SimpleCommandExceptionType(
                Component.literal("MediaChat: выбранный режим игры недоступен."));
        private final BiPredicate<CommandSourceStack, GameType> allowed;

        ModeNode(ArgumentCommandNode<CommandSourceStack, ?> original, GameModeArgument type,
                BiPredicate<CommandSourceStack, GameType> allowed) {
            super(original.getName(), type, original.getCommand(), original.getRequirement(), original.getRedirect(),
                    original.getRedirectModifier(), original.isFork(), (context, suggestions) ->
                            SharedSuggestionProvider.suggest(MODES.stream()
                                    .filter(mode -> allowed.test(context.getSource(), mode)).map(GameType::getName), suggestions));
            this.allowed = allowed;
            original.getChildren().forEach(this::addChild);
        }

        @Override
        public void parse(StringReader reader, CommandContextBuilder<CommandSourceStack> context) throws CommandSyntaxException {
            int start = reader.getCursor();
            super.parse(reader, context);
            var mode = (GameType) context.getArguments().get(getName()).getResult();
            if (!allowed.test(context.getSource(), mode)) {
                reader.setCursor(start);
                throw DENIED.createWithContext(reader);
            }
        }
    }
}
