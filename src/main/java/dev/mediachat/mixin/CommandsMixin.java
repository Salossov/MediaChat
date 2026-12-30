package dev.mediachat.mixin;

import com.mojang.brigadier.CommandDispatcher;
import dev.mediachat.game.VanillaCommandDispatcher;
import net.minecraft.commands.CommandBuildContext;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.neoforged.neoforge.event.EventHooks;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

@Mixin(Commands.class)
public abstract class CommandsMixin {
    @Redirect(method = "<init>", at = @At(value = "NEW", target = "com/mojang/brigadier/CommandDispatcher", remap = false))
    private CommandDispatcher<CommandSourceStack> mediachat$createCommandDispatcher(
            Commands.CommandSelection selection, CommandBuildContext context) {
        return selection == Commands.CommandSelection.DEDICATED ? new VanillaCommandDispatcher() : new CommandDispatcher<>();
    }

    @Redirect(method = "<init>", at = @At(value = "INVOKE",
            target = "Lnet/neoforged/neoforge/event/EventHooks;onCommandRegister(Lcom/mojang/brigadier/CommandDispatcher;Lnet/minecraft/commands/Commands$CommandSelection;Lnet/minecraft/commands/CommandBuildContext;)V",
            remap = false))
    private void mediachat$finishVanillaRegistration(CommandDispatcher<CommandSourceStack> dispatcher,
            Commands.CommandSelection selection, CommandBuildContext context) {
        if (dispatcher instanceof VanillaCommandDispatcher vanilla) vanilla.finishVanillaRegistration();
        EventHooks.onCommandRegister(dispatcher, selection, context);
    }
}
