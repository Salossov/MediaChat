using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.UI.Xaml;

namespace MediaChat;

internal static class Program
{
    internal static EventWaitHandle Wake { get; private set; }
    internal static string[] Probe { get; private set; }
    internal static bool Background { get; private set; }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr hwnd, string message, string title, uint type);

    internal static void StartupError(Exception error)
    {
        Environment.ExitCode = 1;
        if (Probe == null && !Background) MessageBox(IntPtr.Zero, error.Message, "MediaChat", 0x10);
    }

    [STAThread]
    private static void Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == WindowsBackgroundService.Argument)
            {
                Background = true;
                WindowsBackgroundService.RunFromServiceManager();
                return;
            }
            Background = Array.IndexOf(args, SelfUpdateApplier.BackgroundArg) >= 0;
            if (args.Length == 2 && args[0] == SelfUpdateApplier.ProbeArg)
                Probe = args;
            else
            {
                if (SelfUpdateApplier.TryHandleCommandLine(args)) return;
                if (Background && !WindowsBackgroundService.IsEnabled) return;
                Wake = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\MediaChat.Desktop.Show", out bool first);
                if (!first)
                {
                    if (!Background) Wake.Set();
                    return;
                }
                var installed = DesktopInstallation.Prepare();
                if (installed != null)
                {
                    Wake.Dispose();
                    Wake = null;
                    var start = new ProcessStartInfo(installed) { UseShellExecute = false };
                    if (Background) start.ArgumentList.Add(SelfUpdateApplier.BackgroundArg);
                    using var process = Process.Start(start) ?? throw new InvalidOperationException("Не удалось запустить MediaChat.");
                    return;
                }
                if (!Background) DesktopInstallation.RegisterShortcuts();
            }
            XamlGeneratedProgram.XamlGeneratedMain();
        }
        catch (Exception error) { StartupError(error); }
        finally { Wake?.Dispose(); }
    }
}

public partial class App : Application
{
    private MainWindow window;
    private RegisteredWaitHandle wakeListener;

    public App() => InitializeComponent();

    protected override async void OnLaunched(LaunchActivatedEventArgs args)
    {
        try
        {
            window = new MainWindow();
            if (Program.Probe != null)
            {
                // Exercise the real XAML and embedded trust resource without starting background work.
                window.Content.UpdateLayout();
                if (SelfUpdateTrust.PinnedKeys.Length != 1) throw new InvalidOperationException();
                SelfUpdateApplier.TryHandleCommandLine(Program.Probe);
                Exit();
                return;
            }
            var dispatcher = window.DispatcherQueue;
            wakeListener = ThreadPool.RegisterWaitForSingleObject(Program.Wake,
                (_, _) => dispatcher.TryEnqueue(() => window.Controller.Restore()), null, Timeout.Infinite, false);
            window.Closed += (_, _) => wakeListener.Unregister(null);
            if (!Program.Background) window.Activate();
            await window.Controller.StartAsync();
        }
        catch (Exception error)
        {
            Program.StartupError(error);
            Exit();
        }
    }
}
