using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class JabbaJava
{
    private const string PackageId = "jabba-team.jabba";

    internal static Task<IReadOnlyList<JavaRelease>> LoadCatalogAsync(CancellationToken ct) => JabbaCatalog.LoadAsync(ct);

    internal static string FindJava21(string dataRoot = null, string preferredExe = null) =>
        InstalledAt(RuntimeRoot(dataRoot)).Concat(InstalledAt(SharedRuntimeRoot))
            .Where(runtime => runtime.Version.Major == 21)
            .OrderByDescending(runtime => string.Equals(runtime.Executable, preferredExe, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(runtime => runtime.Version)
            .Select(runtime => runtime.Executable).FirstOrDefault();

    internal static string FindInstalled(JavaRelease release, string dataRoot = null)
    {
        if (!JabbaCatalog.TryExactSelector(release, out var vendor, out var expected)) return null;
        var target = ReleaseDirectory(release);
        foreach (var name in vendor == "temurin" ? new[] { target, "temurin-21" } : new[] { target })
        {
            if (ReadRuntime(Path.Combine(RuntimeRoot(dataRoot), name)) is { } known && known.Version == expected)
                return known.Executable;
        }
        return InstalledAt(SharedRuntimeRoot, vendor + "@")
            .FirstOrDefault(runtime => runtime.Version == expected).Executable;
    }

    internal static string DescribeInstalled(string executable)
    {
        if (executable == null || !Path.GetFileName(executable).Equals("javaw.exe", StringComparison.OrdinalIgnoreCase))
            return null;
        var folder = Path.GetDirectoryName(Path.GetDirectoryName(executable));
        if (folder == null || ReadRuntime(folder) is not { } runtime) return null;
        return $"{runtime.Vendor} {runtime.DisplayVersion}";
    }

    private static IEnumerable<Runtime> InstalledAt(string folder, string prefix = null)
    {
        if (folder == null || !Directory.Exists(folder)) return Array.Empty<Runtime>();
        try
        {
            return Directory.EnumerateDirectories(Paths.Local(folder)).Where(path => prefix == null ||
                    Path.GetFileName(path).StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                .Select(ReadRuntime).OfType<Runtime>().ToArray();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return Array.Empty<Runtime>(); }
    }

    internal static async Task<string> InstallJava21Async(CancellationToken cancellationToken, string dataRoot = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var existing = FindJava21(dataRoot);
        return existing ?? await InstallCoreAsync("temurin@21", "temurin-21", "Java 21",
            runtime => runtime.Version.Major == 21, null, cancellationToken, dataRoot).ConfigureAwait(false);
    }

    internal static async Task<string> InstallAsync(JavaRelease release, CancellationToken ct, string dataRoot = null,
        Action<string> onStatus = null)
    {
        ct.ThrowIfCancellationRequested();
        if (!JabbaCatalog.TryExactSelector(release, out var vendor, out var expected))
            throw new InvalidDataException("Выберите точную версию из каталога Jabba.");
        var existing = FindInstalled(release, dataRoot);
        return existing ?? await InstallCoreAsync($"{vendor}@={release.Version}", ReleaseDirectory(release), release.ToString(),
            runtime => runtime.Version == expected, JabbaCatalog.Index.AbsoluteUri, ct, dataRoot, onStatus).ConfigureAwait(false);
    }

    private static async Task<string> InstallCoreAsync(string selector, string directory, string label,
        Func<Runtime, bool> matches, string index, CancellationToken cancellationToken, string dataRoot,
        Action<string> onStatus = null)
    {
        var home = JabbaHome();
        var jabba = FindJabba(home);
        if (jabba == null)
        {
            var windowsApps = LocalDirectory(Path.Combine(LocalAppData, "Microsoft", "WindowsApps"));
            var winget = windowsApps == null ? null : Path.Combine(windowsApps, "winget.exe");
            if (!File.Exists(winget))
                throw new IOException("Jabba не найден. Установите Jabba-Team/jabba или App Installer с WinGet и повторите попытку.");

            onStatus?.Invoke("Устанавливаем Jabba через WinGet...");
            var code = await RunAsync(winget, "WinGet", TimeSpan.FromMinutes(5), cancellationToken, null,
                "install", "--id", PackageId, "--exact", "--source", "winget", "--scope", "user",
                "--architecture", "x64", "--no-upgrade", "--silent", "--disable-interactivity",
                "--accept-source-agreements", "--accept-package-agreements").ConfigureAwait(false);
            jabba = FindJabba(home);
            if (jabba == null)
                throw new IOException(code == 0 ? "WinGet установил Jabba, но его исполняемый файл недоступен. Перезапустите MediaChat."
                    : $"WinGet не смог установить Jabba (код 0x{code:X8}).");
        }

        var root = Paths.Local(RuntimeRoot(dataRoot), false);
        Directory.CreateDirectory(root);
        var target = Path.Combine(root, directory);
        if (ReadRuntime(target) is { } installed && matches(installed)) return installed.Executable;
        if (Paths.Exists(target))
            throw new IOException($"{label} в папке MediaChat повреждена. Переместите папку {directory} и повторите установку.");

        var staging = Directory.CreateDirectory(Path.Combine(root, ".install-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            onStatus?.Invoke($"Устанавливаем {label} через Jabba...");
            var output = Path.Combine(staging, "jdk");
            var environment = new Dictionary<string, string>
            {
                ["JABBA_HOME"] = home,
                ["JABBA_DIR"] = null,
                ["JABBA_INDEX"] = index,
                ["JABBA_SHELL_INTEGRATION"] = null,
                ["TEMP"] = staging,
                ["TMP"] = staging
            };
            var code = await RunAsync(jabba, "Jabba", TimeSpan.FromMinutes(15), cancellationToken, environment,
                "install", selector, "--output", output).ConfigureAwait(false);
            if (code != 0) throw new IOException($"Jabba не смог установить {label} (код 0x{code:X8}).");
            cancellationToken.ThrowIfCancellationRequested();
            if (ReadRuntime(output) is not { } downloaded || !matches(downloaded))
                throw new IOException($"Jabba не вернул рабочую {label} для Windows x64.");

            try { Directory.Move(output, target); }
            catch (IOException) when (ReadRuntime(target) is { } concurrent && matches(concurrent)) { }
            return Path.Combine(target, "bin", "javaw.exe");
        }
        finally
        {
            try { Directory.Delete(Paths.Local(staging), recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    private readonly record struct Runtime(Version Version, string Executable, string Vendor, string DisplayVersion);

    private static Runtime? ReadRuntime(string folder)
    {
        try
        {
            var local = Paths.Local(folder);
            var release = Paths.LocalFile(Path.Combine(local, "release"));
            if (new FileInfo(release).Length > 16 * 1024) return null;

            var metadata = File.ReadAllLines(release);
            var rawVersion = ReadReleaseValue("JAVA_VERSION");
            var version = JabbaCatalog.RuntimeVersion(rawVersion);
            var architecture = ReadReleaseValue("OS_ARCH");
            if (version == null ||
                !(architecture.Equals("amd64", StringComparison.OrdinalIgnoreCase) ||
                  architecture.Equals("x86_64", StringComparison.OrdinalIgnoreCase))) return null;

            Paths.LocalFile(Path.Combine(local, "bin", "java.exe"));
            var vendor = ReadReleaseValue("IMPLEMENTOR");
            if (vendor == "Eclipse Adoptium") vendor = "Eclipse Temurin";
            if (ReadReleaseValue("GRAALVM_VERSION").Length > 0 && !vendor.Contains("GraalVM", StringComparison.OrdinalIgnoreCase))
                vendor = "GraalVM";
            if (vendor.Length is 0 or > 100 || vendor.Any(char.IsControl)) vendor = "Java";
            var build = ReadReleaseValue("JAVA_RUNTIME_VERSION");
            var displayVersion = build.Length is > 0 and <= 80 && !build.Any(char.IsControl) ? build : rawVersion;
            return new Runtime(version, Paths.LocalFile(Path.Combine(local, "bin", "javaw.exe")), vendor, displayVersion);

            string ReadReleaseValue(string key) => metadata
                .FirstOrDefault(line => line.StartsWith(key + "=", StringComparison.Ordinal))?[(key.Length + 1)..].Trim('"') ?? "";
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) { return null; }
    }

    private static string LocalAppData => Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

    private static string RuntimeRoot(string dataRoot) =>
        Path.Combine(dataRoot ?? Path.Combine(LocalAppData, "MediaChat", "Desktop"), "java");

    private static string ReleaseDirectory(JavaRelease release) => release.Selector.Replace('@', '-');

    private static string SharedRuntimeRoot => LocalDirectory(Path.Combine(JabbaHome(), "jdk"), allowLink: true);

    private static string JabbaHome() =>
        LocalDirectory(Environment.GetEnvironmentVariable("JABBA_HOME"), allowLink: true) ??
        LocalDirectory(Environment.GetEnvironmentVariable("JABBA_DIR"), allowLink: true) ??
        Paths.Local(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".jabba"), false);

    private static string FindJabba(string home)
    {
        var installed = new[]
        {
            Path.Combine(home, "bin", "jabba.exe"),
            Path.Combine(LocalAppData, "Microsoft", "WinGet", "Links", "jabba.exe")
        };
        foreach (var candidate in installed)
        {
            var executable = LocalExecutable(candidate);
            if (executable != null) return executable;
        }

        // WinGet can install a portable EXE without creating the command symlink.
        var wingetPackage = Path.Combine(LocalAppData, "Microsoft", "WinGet", "Packages", PackageId + "_Microsoft.Winget.Source_8wekyb3d8bbwe");
        if (Directory.Exists(wingetPackage))
        {
            try
            {
                var executable = Directory.EnumerateFiles(Paths.Local(wingetPackage), "jabba*.exe")
                    .Where(file => Path.GetFileName(file).Equals("jabba.exe", StringComparison.OrdinalIgnoreCase) ||
                                   Path.GetFileName(file).EndsWith("-windows-amd64.exe", StringComparison.OrdinalIgnoreCase))
                    .Select(LocalExecutable).FirstOrDefault(file => file != null);
                if (executable != null) return executable;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }

        var path = Environment.GetEnvironmentVariable("PATH") + Path.PathSeparator +
                   Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User);
        foreach (var entry in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            var directory = LocalDirectory(entry.Trim().Trim('"'), allowLink: true);
            if (directory == null) continue;
            var executable = LocalExecutable(Path.Combine(directory, "jabba.exe"));
            if (executable != null) return executable;
        }
        return null;
    }

    private static string LocalDirectory(string path, bool allowLink = false)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Length < 4 || path[1] != ':' || !Path.IsPathFullyQualified(path)) return null;
        try
        {
            if (new DriveInfo(path[..3]).DriveType == DriveType.Network) return null;
            var directory = new DirectoryInfo(path);
            var resolved = allowLink && directory.Exists ? directory.ResolveLinkTarget(returnFinalTarget: true) : null;
            return Paths.Local(resolved?.FullName ?? path, false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) { return null; }
    }

    private static string LocalExecutable(string path)
    {
        if (!File.Exists(path)) return null;
        try
        {
            var resolved = new FileInfo(path).ResolveLinkTarget(returnFinalTarget: true);
            var executable = Paths.LocalFile(resolved?.FullName ?? path);
            return executable.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? executable : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) { return null; }
    }

    private static async Task<int> RunAsync(string executable, string name, TimeSpan limit, CancellationToken cancellationToken,
        IReadOnlyDictionary<string, string> environment, params string[] arguments)
    {
        cancellationToken.ThrowIfCancellationRequested();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(limit);
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = Path.GetDirectoryName(executable),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        if (environment != null)
            foreach (var variable in environment)
            {
                if (variable.Value == null) start.Environment.Remove(variable.Key);
                else start.Environment[variable.Key] = variable.Value;
            }

        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start()) throw new IOException($"Не удалось запустить {name}.");
        }
        catch (Win32Exception ex) { throw new IOException($"Не удалось запустить {name}.", ex); }

        try
        {
            await Task.WhenAll(process.WaitForExitAsync(timeout.Token),
                process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, timeout.Token),
                process.StandardError.BaseStream.CopyToAsync(Stream.Null, timeout.Token)).ConfigureAwait(false);
            return process.ExitCode;
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            if (!process.HasExited)
            {
                try { process.Kill(entireProcessTree: true); }
                catch (InvalidOperationException) when (process.HasExited) { }
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            }
            cancellationToken.ThrowIfCancellationRequested();
            throw new IOException($"{name} не завершил установку вовремя.");
        }
    }
}
