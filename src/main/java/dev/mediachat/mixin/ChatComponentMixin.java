package dev.mediachat.mixin;

import dev.mediachat.client.ChatVanillaBridge;
import java.util.List;
import net.minecraft.client.GuiMessage;
import net.minecraft.client.GuiMessageTag;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.ChatComponent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MessageSignature;
import net.minecraft.network.chat.Style;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.util.Mth;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.ModifyVariable;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(ChatComponent.class)
public abstract class ChatComponentMixin implements ChatVanillaBridge.NativeChatLayout {
    @Shadow
    @Final
    private List<GuiMessage> allMessages;
    @Shadow
    @Final
    private List<GuiMessage.Line> trimmedMessages;
    @Shadow
    public abstract double getScale();
    @Shadow
    public abstract int getWidth();
    @Shadow
    public abstract void rescaleChat();
    @Shadow
    private int getLineHeight() {
        throw new AssertionError();
    }
    @Shadow
    private double screenToChatX(double x) { throw new AssertionError(); }
    @Shadow
    private double screenToChatY(double y) { throw new AssertionError(); }
    @Shadow
    private int getMessageLineIndexAt(double x, double y) { throw new AssertionError(); }
    @Shadow
    private void addMessageToDisplayQueue(GuiMessage message) {
        throw new AssertionError();
    }
    @Shadow
    private void addMessageToQueue(GuiMessage message) {
        throw new AssertionError();
    }

    @Inject(method = "addMessage(Lnet/minecraft/network/chat/Component;Lnet/minecraft/network/chat/MessageSignature;"
            + "Lnet/minecraft/client/GuiMessageTag;)V", at = @At("TAIL"))
    private void mediachat$captureNativeLine(Component message, MessageSignature signature, GuiMessageTag tag,
                                           CallbackInfo ci) {
        Minecraft client = Minecraft.getInstance();
        if (client.gui != null && client.gui.getChat() == (Object) this) {
            ChatVanillaBridge.onNativeChatAdded(message, signature != null);
        }
    }

    @Unique
    @Override
    public void mediachat$addMessage(Component content) {
        var client = Minecraft.getInstance();
        var message = new GuiMessage(client.gui.getGuiTicks(), content, null, null);
        addMessageToDisplayQueue(message);
        addMessageToQueue(message);
    }

    @Unique
    @Override
    public void mediachat$removeMessages(java.util.function.Predicate<Component> match) {
        if (allMessages.removeIf(message -> match.test(message.content()))) rescaleChat();
    }

    @Unique
    @Override
    public void mediachat$drawPlayerTooltip(GuiGraphics graphics, int x, int y) {
        double chatX = screenToChatX(x);
        int index = getMessageLineIndexAt(chatX, screenToChatY(y));
        if (index >= 0) {
            ChatVanillaBridge.drawMediaChatPlayer(graphics, trimmedMessages.get(index).content(), Mth.floor(chatX), x, y);
        }
    }

    @ModifyVariable(method = "addMessageToDisplayQueue", at = @At("HEAD"), argsOnly = true)
    private GuiMessage mediachat$layout(GuiMessage message) {
        var content = message.content();
        if (ChatVanillaBridge.isMediaChatMessage(content)) {
            content = ChatVanillaBridge.layoutMediaChatMessage(content, Minecraft.getInstance().font,
                    Mth.floor(getWidth() / getScale()), getLineHeight());
        }
        var tag = ChatVanillaBridge.hideChatIndicator(message.tag()) ? null : message.tag();
        if (content == message.content() && tag == message.tag()) return message;
        return new GuiMessage(message.addedTime(), content, message.signature(), tag);
    }

    @Inject(method = "getClickedComponentStyleAt", at = @At("RETURN"), cancellable = true)
    private void mediachat$hideLayoutMarker(double x, double y, CallbackInfoReturnable<Style> callback) {
        Style style = callback.getReturnValue();
        if (style != null && ChatVanillaBridge.isMediaChatMarker(style.getInsertion())) {
            callback.setReturnValue(style.withInsertion(null));
        }
    }

    @Redirect(method = "render", at = @At(value = "INVOKE", target =
            "Lnet/minecraft/client/gui/GuiGraphics;drawString(Lnet/minecraft/client/gui/Font;"
                    + "Lnet/minecraft/util/FormattedCharSequence;III)I"))
    private int mediachat$drawRow(GuiGraphics graphics, Font font, FormattedCharSequence text, int x, int y, int color) {
        var client = Minecraft.getInstance();
        double spacing = client.options.chatLineSpacing().get();
        int baselineOffset = (int) Math.round(-8.0 * (spacing + 1.0) + 4.0 * spacing);
        int lineHeight = getLineHeight();
        int lineTop = y - baselineOffset - lineHeight;
        if (ChatVanillaBridge.drawMediaChatRow(graphics, font, text, x, lineTop,
                Mth.floor(getWidth() / getScale()), lineHeight, lineHeight + baselineOffset, getScale(), color >>> 24)) return x;
        return graphics.drawString(font, text, x, y, color);
    }
}
