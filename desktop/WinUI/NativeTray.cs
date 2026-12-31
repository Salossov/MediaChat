using System;
using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;

namespace MediaChat;

internal sealed class NativeTray : IDisposable
{
    private const uint CallbackMessage = 0x8000 + 74;
    private const uint Add = 0, Modify = 1, Delete = 2, SetFocus = 3, SetVersion = 4;
    private const uint MessageFlag = 1, IconFlag = 2, TipFlag = 4, InfoFlag = 16, ShowTipFlag = 128;
    private const uint RestoreCommand = 1, SettingsCommand = 2, ExitCommand = 4;
    private readonly nint window;
    private readonly DispatcherQueue dispatcher;
    private readonly Action restore;
    private readonly Action settings;
    private readonly Action exit;
    private readonly Action hide;
    private readonly Func<bool> minimizeToTray;
    private readonly SubclassProc callback;
    private readonly uint taskbarCreated;
    private readonly bool ownsIcon;
    private readonly nint icon;
    private bool subclassed;
    private bool version4;
    private string tooltip = "MediaChat";
    internal bool Available { get; private set; }

    internal NativeTray(nint window, DispatcherQueue dispatcher, Action restore, Action settings, Action exit,
        Action hide, Func<bool> minimizeToTray)
    {
        this.window = window;
        this.dispatcher = dispatcher;
        this.restore = restore;
        this.settings = settings;
        this.exit = exit;
        this.hide = hide;
        this.minimizeToTray = minimizeToTray;
        callback = WindowMessage;
        taskbarCreated = RegisterWindowMessage("TaskbarCreated");
        var executable = Environment.ProcessPath;
        if (executable != null)
        {
            ExtractIconEx(executable, 0, nint.Zero, out var small, 1);
            icon = small;
            ownsIcon = icon != 0;
        }
        if (!ownsIcon) icon = LoadIcon(0, 32512);
        subclassed = SetWindowSubclass(window, callback, 1, 0);
        TryAdd();
    }

    private void TryAdd()
    {
        if (!subclassed || Available || icon == 0) return;
        var data = Data(MessageFlag | IconFlag | TipFlag | ShowTipFlag);
        Available = ShellNotifyIcon(Add, ref data);
        if (!Available) return;
        data.TimeoutOrVersion = 4;
        version4 = ShellNotifyIcon(SetVersion, ref data);
    }

    internal void SetStatus(string detail)
    {
        tooltip = string.IsNullOrWhiteSpace(detail) ? "MediaChat" : "MediaChat: " + detail;
        tooltip = Trim(tooltip.Replace('\r', ' ').Replace('\n', ' '), 127);
        if (!Available) return;
        var data = Data(TipFlag | ShowTipFlag);
        ShellNotifyIcon(Modify, ref data);
    }

    internal void Notify(string message, bool warning = false)
    {
        if (!Available || string.IsNullOrWhiteSpace(message)) return;
        var data = Data(InfoFlag);
        data.Info = Trim(message, 255);
        data.InfoTitle = "MediaChat";
        data.InfoFlags = warning ? 2u : 1u;
        ShellNotifyIcon(Modify, ref data);
    }

    private static string Trim(string text, int length)
    {
        if (text.Length <= length) return text;
        var end = length - 3;
        if (char.IsHighSurrogate(text[end - 1])) end--;
        return text[..end] + "...";
    }

    private NotifyIconData Data(uint flags) => new()
    {
        Size = (uint)Marshal.SizeOf<NotifyIconData>(), Window = window, Id = 1, Flags = flags,
        Callback = CallbackMessage, Icon = icon, Tip = tooltip, Info = "", InfoTitle = ""
    };

    private nint WindowMessage(nint handle, uint message, nuint wParam, nint lParam, nuint id, nuint reference)
    {
        const uint SystemCommand = 0x0112, Minimize = 0xF020, LeftDoubleClick = 0x0203, RightButtonUp = 0x0205;
        const uint ContextMenu = 0x007B, Select = 0x0400, KeySelect = 0x0401;
        if (message == taskbarCreated && taskbarCreated != 0)
        {
            Available = false;
            TryAdd();
        }
        else if (message == SystemCommand && (wParam & 0xFFF0) == Minimize && Available && minimizeToTray())
        {
            // Handle the command before WinUI begins minimizing the window.
            if (dispatcher.TryEnqueue(() => hide())) return 0;
        }
        else if (message == CallbackMessage)
        {
            var notification = (uint)(unchecked((ulong)lParam.ToInt64()) & 0xFFFF);
            if (notification is Select or KeySelect or LeftDoubleClick)
                dispatcher.TryEnqueue(() => restore());
            else if (notification == ContextMenu || !version4 && notification == RightButtonUp)
            {
                var location = version4 ? new Point
                {
                    X = unchecked((short)(wParam & 0xFFFF)),
                    Y = unchecked((short)((wParam >> 16) & 0xFFFF))
                } : default;
                if (!version4 || (location.X == -1 && location.Y == -1)) GetCursorPos(out location);
                dispatcher.TryEnqueue(() => ShowMenu(location));
            }
            return 0;
        }
        return DefSubclassProc(handle, message, wParam, lParam);
    }

    private void ShowMenu(Point location)
    {
        if (!Available) return;
        var menu = CreatePopupMenu();
        if (menu == 0) return;
        const uint Separator = 0x800, RightButton = 2, ReturnCommand = 0x100;
        uint command;
        try
        {
            AppendMenu(menu, 0, RestoreCommand, DesktopUiText.Translate("Открыть MediaChat", "Open MediaChat"));
            AppendMenu(menu, 0, SettingsCommand, DesktopUiText.Translate("Настройки", "Settings"));
            AppendMenu(menu, Separator, 0, null);
            AppendMenu(menu, 0, ExitCommand, DesktopUiText.Translate("Завершить работу", "Exit"));
            SetForegroundWindow(window);
            command = TrackPopupMenu(menu, RightButton | ReturnCommand, location.X, location.Y, 0, window, 0);
            PostMessage(window, 0, 0, 0);
        }
        finally { DestroyMenu(menu); }
        if (!Available) return;
        var data = Data(0);
        ShellNotifyIcon(SetFocus, ref data);
        switch (command)
        {
            case RestoreCommand: restore(); break;
            case SettingsCommand: settings(); break;
            case ExitCommand: exit(); break;
        }
    }

    public void Dispose()
    {
        if (Available)
        {
            var data = Data(0);
            ShellNotifyIcon(Delete, ref data);
            Available = false;
        }
        if (subclassed)
        {
            RemoveWindowSubclass(window, callback, 1);
            subclassed = false;
        }
        if (ownsIcon) DestroyIcon(icon);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        internal uint Size;
        internal nint Window;
        internal uint Id;
        internal uint Flags;
        internal uint Callback;
        internal nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] internal string Tip;
        internal uint State;
        internal uint StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] internal string Info;
        internal uint TimeoutOrVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] internal string InfoTitle;
        internal uint InfoFlags;
        internal Guid Guid;
        internal nint BalloonIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        internal int X;
        internal int Y;
    }

    private delegate nint SubclassProc(nint window, uint message, nuint wParam, nint lParam, nuint id, nuint reference);
    [DllImport("comctl32.dll")] private static extern bool SetWindowSubclass(nint window, SubclassProc callback, nuint id, nuint reference);
    [DllImport("comctl32.dll")] private static extern bool RemoveWindowSubclass(nint window, SubclassProc callback, nuint id);
    [DllImport("comctl32.dll")] private static extern nint DefSubclassProc(nint window, uint message, nuint wParam, nint lParam);
    [DllImport("shell32.dll", EntryPoint = "Shell_NotifyIconW")] private static extern bool ShellNotifyIcon(uint message, ref NotifyIconData data);
    [DllImport("shell32.dll", EntryPoint = "ExtractIconExW", CharSet = CharSet.Unicode)]
    private static extern uint ExtractIconEx(string file, int index, nint large, out nint small, uint count);
    [DllImport("user32.dll", EntryPoint = "RegisterWindowMessageW", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string message);
    [DllImport("user32.dll", EntryPoint = "LoadIconW")] private static extern nint LoadIcon(nint instance, nint name);
    [DllImport("user32.dll")] private static extern bool DestroyIcon(nint icon);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern nint CreatePopupMenu();
    [DllImport("user32.dll", EntryPoint = "AppendMenuW", CharSet = CharSet.Unicode)]
    private static extern bool AppendMenu(nint menu, uint flags, nuint id, string label);
    [DllImport("user32.dll")] private static extern bool DestroyMenu(nint menu);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(nint window);
    [DllImport("user32.dll")] private static extern uint TrackPopupMenu(nint menu, uint flags, int x, int y, int reserved, nint window, nint rect);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")] private static extern bool PostMessage(nint window, uint message, nuint wParam, nint lParam);
}
