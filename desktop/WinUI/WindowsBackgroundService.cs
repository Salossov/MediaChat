using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal sealed class WindowsBackgroundService : ServiceBase
{
    internal const string Argument = "--windows-service";
    private const string Name = "MediaChatBackground";
    private const string ReleasePath = "/Salossov/MediaChat/releases";
    private static readonly string InstallDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "MediaChat Background");
    internal static string CacheDirectory => Path.Combine(InstallDirectory, "Updates");
    private static string Executable => Path.Combine(InstallDirectory, "MediaChat.exe");
    private CancellationTokenSource stop;
    private Task worker;

    private WindowsBackgroundService()
    {
        ServiceName = Name;
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    internal static bool IsInstalled => ReadStartMode() is not null;
    internal static bool IsEnabled => ReadStartMode() == ServiceStartMode.Automatic;

    private static ServiceStartMode? ReadStartMode()
    {
        try
        {
            using var service = new ServiceController(Name);
            return service.StartType;
        }
        catch (InvalidOperationException ex) when (ex.InnerException is Win32Exception { NativeErrorCode: 1060 })
        { return null; }
        catch (InvalidOperationException ex) when (ex.InnerException is Win32Exception { NativeErrorCode: 5 })
        { return ServiceStartMode.Disabled; }
    }

    internal static void RunFromServiceManager()
    {
        if (!string.Equals(Environment.ProcessPath, Executable, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Запустите службу MediaChat через диспетчер служб Windows.");
        using var service = new WindowsBackgroundService();
        Run(service);
    }

    internal static async Task<bool> ConfigureAsync(bool enabled)
    {
        using var resource = typeof(WindowsBackgroundService).Assembly.GetManifestResourceStream("MediaChat.BackgroundServiceSetup")
            ?? throw new InvalidOperationException("Установщик фоновой службы недоступен.");
        using var reader = new StreamReader(resource);
        var source = Paths.LocalFile(Environment.ProcessPath);
        var hash = enabled ? await Task.Run(() => SelfUpdateCodec.FileSha256Hex(source)) : "";
        var encodedPath = Convert.ToBase64String(Encoding.UTF8.GetBytes(source));
        var script = "$enable = $" + (enabled ? "true" : "false") + "\n" +
            "$sourcePath64 = '" + encodedPath + "'\n$expectedSha256 = '" + hash + "'\n" + await reader.ReadToEndAsync();
        var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"))
        {
            UseShellExecute = true,
            Verb = "runas",
            WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = Environment.SystemDirectory,
            Arguments = "-NoProfile -NonInteractive -EncodedCommand " + encoded
        };
        try
        {
            using var process = Process.Start(start) ?? throw new IOException("Не удалось запустить настройку службы Windows.");
            await process.WaitForExitAsync();
            if (process.ExitCode != 0 || IsEnabled != enabled)
                throw new IOException($"Не удалось настроить службу MediaChat (код {process.ExitCode}).");
            return true;
        }
        catch (Win32Exception ex) when (ex.NativeErrorCode == 1223) { return false; }
    }

    protected override void OnStart(string[] args)
    {
        stop = new CancellationTokenSource();
        var ct = stop.Token;
        worker = Task.Run(() => CacheUpdatesAsync(ct), ct);
    }

    protected override void OnStop() => StopWorker();
    protected override void OnShutdown() => StopWorker();

    private void StopWorker()
    {
        using var source = Interlocked.Exchange(ref stop, null);
        if (source == null) return;
        source.Cancel();
        try { worker?.Wait(TimeSpan.FromSeconds(8)); }
        catch (AggregateException ex) when (ex.InnerException is OperationCanceledException) { }
    }

    private static async Task CacheUpdatesAsync(CancellationToken ct)
    {
        using var updater = new SelfUpdateManager("https://github.com", CacheDirectory,
            typeof(WindowsBackgroundService).Assembly.GetName().Version, releasePath: ReleasePath);
        while (!ct.IsCancellationRequested)
        {
            var delay = TimeSpan.FromMinutes(30);
            try
            {
                var result = await updater.CheckAndStageAsync(null, ct);
                if (result.Status == SelfUpdateStatus.Staged) ClearObsoleteArtifacts(result.StagedPath);
            }
            catch (Exception ex) when (ex is HttpRequestException or SelfUpdateException or IOException or
                UnauthorizedAccessException or OperationCanceledException)
            {
                Trace.TraceWarning("MediaChat service update: {0}", ex.Message);
                delay = TimeSpan.FromMinutes(2);
            }
            await Task.Delay(delay, ct);
        }
    }

    private static void ClearObsoleteArtifacts(string stagedPath)
    {
        var current = Path.GetFileNameWithoutExtension(stagedPath);
        foreach (var file in Directory.EnumerateFiles(Path.GetDirectoryName(stagedPath)))
        {
            var name = Path.GetFileName(file);
            if ((name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".manifest.json", StringComparison.OrdinalIgnoreCase)) &&
                !name.StartsWith(current + ".", StringComparison.OrdinalIgnoreCase)) SelfUpdateCodec.TryDelete(file);
        }
    }
}
