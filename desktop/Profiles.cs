using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Microsoft.Win32;

namespace MediaChat;

public sealed class Launcher
{
    public Dictionary<string, GameProfile> profiles { get; set; }
}

public sealed class GameProfile
{
    public string name { get; set; }
    public string gameDir { get; set; }
}

internal static class Paths
{
    internal static bool Exists(string path)
    {
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Ссылки и точки подключения не поддерживаются. Выберите обычную папку.");
            return true;
        }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private static string CheckedPath(string raw, bool mustExist)
    {
        if (string.IsNullOrEmpty(raw) || raw.Length < 4 || raw[1] != ':' ||
            (raw[2] != '\\' && raw[2] != '/') || !char.IsLetter(raw[0]) || raw.IndexOf(':', 2) >= 0)
            throw new IOException("Нужен абсолютный путь к локальной папке игры.");
        var path = Path.GetFullPath(raw).TrimEnd('\\');
        if (path.Length <= 3 || new DriveInfo(path.Substring(0, 3)).DriveType == DriveType.Network)
            throw new IOException("Выберите локальную папку игры.");
        var current = path.Substring(0, 3);
        foreach (var part in path.Substring(3).Split('\\'))
        {
            current = Path.Combine(current, part);
            if (!Exists(current) && mustExist) throw new DirectoryNotFoundException("Папка сборки не найдена.");
        }
        return path;
    }

    internal static string Local(string raw, bool mustExist = true)
    {
        var path = CheckedPath(raw, mustExist);
        if (mustExist && !Directory.Exists(path)) throw new IOException("Выберите папку игры.");
        return path;
    }

    internal static string LocalFile(string raw)
    {
        var path = CheckedPath(raw, false);
        if (!File.Exists(path)) throw new IOException("Файл лаунчера не найден.");
        return path;
    }
}

internal sealed class Profile
{
    internal string Title { get; }
    internal string Folder { get; }
    internal string LauncherExe { get; }
    internal string InstanceId { get; }
    internal string LauncherRoot { get; }
    internal string InstancesRoot { get; }
    internal string InstanceLauncher { get; }
    internal string IconPath { get; }

    internal Profile(string title, string folder) : this(title, folder, null) { }

    internal Profile(string title, string folder, string launcherExe, string launcherRoot = null, string instanceLauncher = null,
        string instancesRoot = null, string iconPath = null)
    {
        Title = title;
        Folder = Paths.Local(folder);
        LauncherExe = launcherExe;
        LauncherRoot = launcherRoot;
        InstancesRoot = instancesRoot;
        InstanceLauncher = instanceLauncher;
        IconPath = iconPath;
        if (launcherRoot != null) InstanceId = Path.GetFileName(Path.GetDirectoryName(Folder));
    }
    public override string ToString() => Title + "   |   " + Folder;
}

internal sealed class LauncherOption
{
    internal LauncherOption(string name, string executablePath, string root, bool supportsImport)
    {
        Name = name;
        ExecutablePath = executablePath;
        Root = root;
        SupportsImport = supportsImport;
    }

    public string Name { get; }
    public string ExecutablePath { get; }
    public string Root { get; }
    public bool SupportsImport { get; }

    public override string ToString() => Name;
}

internal static class Profiles
{
    private const string Prism = "prismlauncher.exe";
    private const string ElyPrism = "elyprismlauncher.exe";
    private const string Pinecone = "pineconemc.exe";
    private const string Freesm = "freesmlauncher.exe";
    private const string ElyDirectory = "ElyPrismLauncher";
    private const string MultiMC = "MultiMC.exe";
    private const string Minecraft = "MinecraftLauncher.exe";
    private const string Modrinth = "Modrinth App.exe";
    private const string ModrinthLegacy = "ModrinthApp.exe";
    private const int MaxInstancesPerRoot = 4096;
    private const int MaxConfigSize = 1024 * 1024;
    private const int MaxInstanceIconSize = 2 * 1024 * 1024;
    private static readonly StringComparer IgnoreCase = StringComparer.OrdinalIgnoreCase;
    private static readonly string[] IconExtensions = { ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico" };
    private static readonly (string Name, string Directory, string File)[] KnownLaunchers =
    {
        ("Prism Launcher", "PrismLauncher", Prism),
        ("Ely Prism Launcher", ElyDirectory, ElyPrism),
        ("PineconeMC", ElyDirectory, Pinecone),
        ("PineconeMC", "PineconeMC", Pinecone),
        ("Freesm Launcher", "FreesmLauncher", Freesm),
        ("MultiMC", "MultiMC", MultiMC),
        ("Minecraft Launcher", "Minecraft Launcher", Minecraft),
        ("Modrinth App", "Modrinth App", Modrinth),
        ("Modrinth App", "ModrinthApp", ModrinthLegacy)
    };

    private static void Try(Action action)
    {
        try { action(); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is SecurityException
            || ex is SerializationException || ex is ArgumentException || ex is NotSupportedException) { }
    }

    internal static string ValidateLauncher(string launcherExe)
    {
        if (string.IsNullOrWhiteSpace(launcherExe) || !launcherExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
            launcherExe.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
            throw new IOException("Выберите исполняемый файл лаунчера (.exe).");
        return Paths.LocalFile(launcherExe);
    }

    internal static bool IsPrismExecutable(string name) =>
        IgnoreCase.Equals(name, Prism) || IgnoreCase.Equals(name, ElyPrism) ||
        IgnoreCase.Equals(name, Pinecone) || IgnoreCase.Equals(name, Freesm);

    internal static bool SupportsInstances(string name) =>
        IsPrismExecutable(name) || IgnoreCase.Equals(name, MultiMC);

    internal static ProcessStartInfo StartInfo(Profile profile, string launcherExe = null)
    {
        var manual = !string.IsNullOrWhiteSpace(launcherExe);
        var exe = ValidateLauncher(manual ? launcherExe : profile?.LauncherExe);
        var start = new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe) };
        var name = Path.GetFileName(exe);
        var supportsInstances = SupportsInstances(name);
        if (!manual && !supportsInstances && !IgnoreCase.Equals(name, Minecraft) &&
            !IgnoreCase.Equals(name, Modrinth) && !IgnoreCase.Equals(name, ModrinthLegacy))
            throw new IOException("Выберите файл лаунчера вручную.");
        if (!supportsInstances || profile?.InstanceId == null || !IgnoreCase.Equals(name, profile.InstanceLauncher)) return start;

        var root = Paths.Local(profile.LauncherRoot);
        var game = Paths.Local(profile.Folder);
        var id = profile.InstanceId;
        var instanceRoot = profile.InstancesRoot == null ? Path.Combine(root, "instances") : InstanceDirectory(root, name);
        if (id.StartsWith("-", StringComparison.Ordinal) || id.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
            !IgnoreCase.Equals(Path.GetDirectoryName(game), Path.Combine(instanceRoot, id)))
            throw new IOException("Не удалось проверить папку сборки.");

        // net48 has no ArgumentList. Both values are Windows paths without quotes or trailing separators.
        start.Arguments = $"--dir \"{root}\" --launch \"{id}\"";
        return start;
    }

    internal static Task<List<Profile>> FindAsync(string roaming, string launcherExe, CancellationToken token) =>
        Task.Run(() => Find(roaming, launcherExe, token), token);

    internal static Task<List<LauncherOption>> FindLaunchersAsync(string roaming, string manualLauncherExe, CancellationToken token) =>
        Task.Run(() => FindLaunchers(roaming, manualLauncherExe, token), token);

    internal static Task<List<Profile>> FindForLauncherAsync(string roaming, LauncherOption launcher, CancellationToken token) =>
        Task.Run(() => launcher == null ? new List<Profile>() : Find(roaming, launcher.ExecutablePath, token, launcher), token);

    internal static ProcessStartInfo ImportPrism(LauncherOption launcher, string zipPath)
    {
        if (launcher?.SupportsImport != true || !IsPrismExecutable(Path.GetFileName(launcher.ExecutablePath)))
            throw new IOException("Этот лаунчер не поддерживает импорт ZIP напрямую.");
        var exe = ValidateLauncher(launcher.ExecutablePath);
        var root = Paths.Local(launcher.Root, false);
        var zip = Paths.LocalFile(zipPath);
        if (!IgnoreCase.Equals(Path.GetExtension(zip), ".zip")) throw new IOException("Выберите ZIP-архив сборки.");

        return new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(exe),
            Arguments = $"--dir \"{root}\" --import \"{zip}\""
        };
    }

    internal static List<Profile> Find(string roaming) => Find(roaming, null, CancellationToken.None);

    private static IEnumerable<string> InstallRoots(string roaming)
    {
        if (IsCurrentUserRoaming(roaming))
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (local.Length > 0)
            {
                yield return local;
                yield return Path.Combine(local, "Programs");
            }
            yield return Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            yield return Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        }
        yield return roaming;
    }

    private static bool IsCurrentUserRoaming(string roaming) =>
        !string.IsNullOrEmpty(roaming) && IgnoreCase.Equals(roaming, Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData));

    private static List<LauncherOption> FindLaunchers(string roaming, string manualLauncherExe, CancellationToken token)
    {
        var launchers = new List<LauncherOption>();
        var executables = new HashSet<string>(IgnoreCase);
        var roots = new List<string>(InstallRoots(roaming));

        void Add(string candidate, string title, string directory, string expectedName) => Try(() =>
        {
            token.ThrowIfCancellationRequested();
            var exe = ValidateLauncher(candidate);
            if (executables.Contains(exe)) return;
            var exeDirectory = Path.GetDirectoryName(exe);
            var prism = IsPrismExecutable(expectedName);
            var root = prism ? PrismDataRoot(roaming, exeDirectory, directory, expectedName) : exeDirectory;
            launchers.Add(new LauncherOption(title, exe, Paths.Local(root, false), prism));
            executables.Add(exe);
        });

        if (!string.IsNullOrWhiteSpace(manualLauncherExe))
            Try(() =>
            {
                var file = Path.GetFileName(manualLauncherExe);
                var known = Array.Find(KnownLaunchers, launcher => IgnoreCase.Equals(launcher.File, file));
                Add(manualLauncherExe, known.Name ?? Path.GetFileNameWithoutExtension(file), known.Directory, file);
            });

        foreach (var launcher in KnownLaunchers)
        {
            foreach (var root in roots)
            {
                if (string.IsNullOrEmpty(root)) continue;
                var directory = Path.Combine(root, launcher.Directory);
                Add(Path.Combine(directory, launcher.File), launcher.Name, launcher.Directory, launcher.File);
                if (IgnoreCase.Equals(launcher.File, Minecraft))
                    Add(Path.Combine(directory, "Game", launcher.File), launcher.Name, launcher.Directory, launcher.File);
            }
            if (IsCurrentUserRoaming(roaming))
                foreach (var candidate in RegisteredExecutables(launcher.File, launcher.Directory, launcher.Name))
                    Add(candidate, launcher.Name, launcher.Directory, launcher.File);
        }
        return launchers;
    }

    private static List<string> RegisteredExecutables(string file, string directory, string title)
    {
        var paths = new List<string>();
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
            Try(() =>
            {
                using var root = RegistryKey.OpenBaseKey(hive, view);
                const string windows = @"SOFTWARE\Microsoft\Windows\CurrentVersion\";
                using var appPath = root.OpenSubKey(windows + @"App Paths\" + file);
                var executable = (appPath?.GetValue("") as string)?.Trim().Trim('"');
                if (!string.IsNullOrEmpty(executable) && IgnoreCase.Equals(Path.GetFileName(executable), file))
                    paths.Add(executable);

                using var uninstall = root.OpenSubKey(windows + @"Uninstall\" + directory);
                if (uninstall?.GetValue("DisplayName") is string displayName && IgnoreCase.Equals(displayName, title) &&
                    uninstall.GetValue("InstallLocation") is string installLocation && !string.IsNullOrWhiteSpace(installLocation))
                    paths.Add(Path.Combine(installLocation.Trim().Trim('"'), file));
            });
        return paths;
    }

    private static string InstanceDirectory(string root, string launcher)
    {
        var fallback = Path.Combine(root, "instances");
        var value = ReadSetting(LauncherConfig(root, launcher), "InstanceDir");
        if (string.IsNullOrEmpty(value)) return fallback;
        if (!Path.IsPathRooted(value)) value = Path.Combine(root, value);
        return Paths.Local(value, false);
    }

    private static string PrismDataRoot(string roaming, string executableDir, string installDir, string launcher)
    {
        var userData = Path.Combine(executableDir, "UserData");
        if (Directory.Exists(userData)) return userData;
        if (File.Exists(Path.Combine(executableDir, "portable.txt")) ||
            Directory.Exists(Path.Combine(executableDir, "instances")) ||
            File.Exists(LauncherConfig(executableDir, launcher)))
            return executableDir;
        return Path.Combine(roaming, IgnoreCase.Equals(launcher, Pinecone) ? ElyDirectory : installDir);
    }

    private static string LauncherConfig(string root, string launcher)
    {
        var primary = Path.Combine(root, Path.GetFileNameWithoutExtension(launcher) + ".cfg");
        if (IgnoreCase.Equals(launcher, Pinecone) && !File.Exists(primary))
        {
            var previous = Path.Combine(root, "elyprismlauncher.cfg");
            if (File.Exists(previous)) return previous;
        }
        if ((IgnoreCase.Equals(launcher, Pinecone) || IgnoreCase.Equals(launcher, ElyPrism)) && !File.Exists(primary))
        {
            var prism = Path.Combine(root, "prismlauncher.cfg");
            if (File.Exists(prism)) return prism;
        }
        return primary;
    }

    private static string InstanceIconsDirectory(string root, string launcher)
    {
        string directory = null;
        Try(() =>
        {
            var value = ReadSetting(LauncherConfig(root, launcher), "IconsDir");
            if (string.IsNullOrWhiteSpace(value)) return;
            directory = Paths.Local(Path.IsPathRooted(value) ? value : Path.Combine(root, value));
        });
        if (directory == null) Try(() => directory = Paths.Local(Path.Combine(root, "icons")));
        return directory;
    }

    private static string LocalIcon(string path)
    {
        string result = null;
        Try(() =>
        {
            var file = new FileInfo(Paths.LocalFile(path));
            if (file.Length > 0 && file.Length <= MaxInstanceIconSize) result = file.FullName;
        });
        return result;
    }

    private static string ConfiguredInstanceIcon(string directory, string config)
    {
        if (directory == null) return null;
        string key = null;
        Try(() => key = ReadSetting(config, "iconKey"));
        if (string.IsNullOrWhiteSpace(key) || key.Length > 160) return null;
        var invalidChars = Path.GetInvalidFileNameChars();
        foreach (var part in key.Split('/', '\\'))
            if (part.Length == 0 || part.IndexOfAny(invalidChars) >= 0 || part.EndsWith(".", StringComparison.Ordinal) ||
                part.EndsWith(" ", StringComparison.Ordinal)) return null;
        var stem = Path.Combine(directory, key.Replace('/', Path.DirectorySeparatorChar));
        foreach (var extension in IconExtensions)
        {
            var image = LocalIcon(stem + extension);
            if (image != null) return image;
        }
        return null;
    }

    private static string ReadSetting(string path, string name)
    {
        if (!Paths.Exists(path) || new FileInfo(path).Length > MaxConfigSize) return null;
        foreach (var line in File.ReadLines(path))
        {
            var equals = line.IndexOf('=');
            if (equals < 0 || !IgnoreCase.Equals(line.Substring(0, equals).Trim(), name)) continue;
            var value = line.Substring(equals + 1).Trim();
            return value.Length > 1 && value[0] == '"' && value[value.Length - 1] == '"'
                ? value.Substring(1, value.Length - 2) : value;
        }
        return null;
    }

    private static List<Profile> Find(string roaming, string launcherExe, CancellationToken token, LauncherOption only = null)
    {
        var found = new List<Profile>();
        var folders = new HashSet<string>(IgnoreCase);
        var roots = new HashSet<string>(IgnoreCase);
        var chosen = string.IsNullOrWhiteSpace(launcherExe) ? null : ValidateLauncher(launcherExe);
        var installRoots = new List<string>(InstallRoots(roaming));
        var chosenName = Path.GetFileName(chosen);

        string Installed(string directory, string file)
        {
            if (IgnoreCase.Equals(Path.GetFileName(chosen), file)) return chosen;
            foreach (var baseDir in installRoots)
            {
                token.ThrowIfCancellationRequested();
                if (string.IsNullOrEmpty(baseDir)) continue;
                var candidate = Path.Combine(baseDir, directory, file);
                if (!File.Exists(candidate)) continue;
                string path = null;
                Try(() => path = ValidateLauncher(candidate));
                if (path != null) return path;
            }
            return null;
        }

        void Add(string name, string folder, string exe, string root = null, string instanceLauncher = null,
            string instancesRoot = null, string icon = null) => Try(() =>
        {
            token.ThrowIfCancellationRequested();
            if (folders.Contains(folder)) return;
            var profile = new Profile(name, folder, exe, root, instanceLauncher, instancesRoot,
                icon ?? LocalIcon(Path.Combine(folder, "icon.png")));
            if (folders.Add(profile.Folder)) found.Add(profile);
        });

        void Instances(string path, string title, string exe, string instanceLauncher = null, string launcherRoot = null) => Try(() =>
        {
            token.ThrowIfCancellationRequested();
            var parent = Paths.Local(path);
            if (!roots.Add(parent)) return;
            var root = launcherRoot ?? Path.GetDirectoryName(parent);
            var icons = instanceLauncher == null ? null : InstanceIconsDirectory(root, instanceLauncher);
            var count = 0;
            foreach (var child in new DirectoryInfo(parent).EnumerateDirectories())
            {
                token.ThrowIfCancellationRequested();
                if (++count > MaxInstancesPerRoot) break;
                if ((child.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                var dir = child.FullName;
                var name = child.Name;
                var config = Path.Combine(dir, "instance.cfg");
                if (launcherRoot != null)
                    Try(() =>
                    {
                        var configuredName = ReadSetting(config, "name");
                        if (!string.IsNullOrWhiteSpace(configuredName) && configuredName.Length <= 160) name = configuredName;
                    });
                name = title + " / " + name;
                if (instanceLauncher == null) Add(name, dir, exe);
                else
                {
                    var icon = ConfiguredInstanceIcon(icons, config) ?? LocalIcon(Path.Combine(dir, "icon.png"));
                    var dot = Path.Combine(dir, ".minecraft");
                    var plain = Path.Combine(dir, "minecraft");
                    if (Directory.Exists(dot)) Add(name, dot, exe, root, instanceLauncher, launcherRoot == null ? null : parent, icon);
                    if (Directory.Exists(plain) && (launcherRoot == null || !Directory.Exists(dot)))
                        Add(name, plain, exe, root, instanceLauncher, launcherRoot == null ? null : parent, icon);
                }
            }
        });

        void LauncherInstances(string directory, string title, string file, string alternateInstallDir = null)
        {
            if (only != null)
            {
                if (IgnoreCase.Equals(chosenName, file))
                    Try(() => Instances(InstanceDirectory(only.Root, file), only.Name, chosen, file, only.Root));
                return;
            }
            var exe = Installed(directory, file) ?? (alternateInstallDir == null ? null : Installed(alternateInstallDir, file));
            if (IsPrismExecutable(file) && !IgnoreCase.Equals(file, Prism))
            {
                if (exe == null || chosenName != null && IsPrismExecutable(chosenName) && !IgnoreCase.Equals(chosenName, file))
                    return;
                var root = PrismDataRoot(roaming, Path.GetDirectoryName(exe), directory, file);
                Try(() => Instances(InstanceDirectory(root, file), title, exe, file, root));
                return;
            }
            Instances(Path.Combine(roaming, directory, "instances"), title, exe, file);
            if (exe != null) Instances(Path.Combine(Path.GetDirectoryName(exe), "instances"), title, exe, file);
        }

        LauncherInstances("PrismLauncher", "Prism Launcher", Prism);
        LauncherInstances(ElyDirectory, "PineconeMC", Pinecone, "PineconeMC");
        LauncherInstances(ElyDirectory, "Ely Prism Launcher", ElyPrism);
        LauncherInstances("FreesmLauncher", "Freesm Launcher", Freesm);
        LauncherInstances("MultiMC", "MultiMC", MultiMC);
        if (only == null || IgnoreCase.Equals(chosenName, Modrinth) || IgnoreCase.Equals(chosenName, ModrinthLegacy))
        {
            var modrinth = only != null ? chosen : Installed("Modrinth App", Modrinth) ?? Installed("ModrinthApp", ModrinthLegacy);
            Instances(Path.Combine(roaming, @"com.modrinth.theseus\profiles"), "Modrinth App", modrinth);
            Instances(Path.Combine(roaming, @"ModrinthApp\profiles"), "Modrinth App", modrinth);
        }
        if (only != null && !IgnoreCase.Equals(chosenName, Minecraft)) return found;
        var minecraft = only != null ? chosen : Installed("Minecraft Launcher", Minecraft);
        var vanilla = Path.Combine(roaming, ".minecraft");
        foreach (var file in new[] { "launcher_profiles.json", "launcher_profiles_microsoft_store.json" })
            Try(() =>
            {
                token.ThrowIfCancellationRequested();
                var path = Path.Combine(Paths.Local(vanilla), file);
                if (!Paths.Exists(path) || new FileInfo(path).Length > 4 * 1024 * 1024) return;
                var profiles = Json.Decode<Launcher>(File.ReadAllBytes(path))?.profiles;
                if (profiles == null) return;
                foreach (var pair in profiles)
                {
                    token.ThrowIfCancellationRequested();
                    var game = pair.Value;
                    if (game == null) continue;
                    Add("Minecraft Launcher / " + (game.name ?? pair.Key),
                        string.IsNullOrWhiteSpace(game.gameDir) ? vanilla : game.gameDir, minecraft);
                }
            });
        Add("Minecraft Launcher / .minecraft", vanilla, minecraft);
        return found;
    }
}

internal enum InstanceLoaderKind
{
    Unknown,
    Vanilla,
    NeoForge,
    Fabric,
    Quilt,
    Forge
}

internal sealed class InstanceLoaderInfo
{
    internal InstanceLoaderKind Loader { get; }
    internal string LoaderVersion { get; }
    internal string MinecraftVersion { get; }
    internal string Source { get; }
    internal bool IsKnown => Loader != InstanceLoaderKind.Unknown &&
        (Loader == InstanceLoaderKind.Vanilla || !string.IsNullOrEmpty(LoaderVersion));

    internal InstanceLoaderInfo(InstanceLoaderKind loader, string loaderVersion, string minecraftVersion, string source)
    {
        Loader = loader;
        LoaderVersion = loaderVersion;
        MinecraftVersion = minecraftVersion;
        Source = source;
    }

    internal static InstanceLoaderInfo Unknown(string source = null) =>
        new(InstanceLoaderKind.Unknown, null, null, source);

    internal string Describe() => Loader switch
    {
        InstanceLoaderKind.NeoForge => string.IsNullOrEmpty(LoaderVersion) ? "NeoForge" : "NeoForge " + LoaderVersion,
        InstanceLoaderKind.Fabric => string.IsNullOrEmpty(LoaderVersion) ? "Fabric" : "Fabric " + LoaderVersion,
        InstanceLoaderKind.Quilt => string.IsNullOrEmpty(LoaderVersion) ? "Quilt" : "Quilt " + LoaderVersion,
        InstanceLoaderKind.Forge => string.IsNullOrEmpty(LoaderVersion) ? "Forge" : "Forge " + LoaderVersion,
        InstanceLoaderKind.Vanilla => "Vanilla",
        _ => "неизвестный загрузчик"
    };
}

internal enum LoaderCompatibilityStatus
{
    Match,
    NeoForgeMismatch,
    LoaderMismatch,
    MinecraftMismatch,
    Unknown
}

internal sealed class LoaderCompatibilityResult
{
    internal LoaderCompatibilityStatus Status { get; }
    internal InstanceLoaderInfo Detected { get; }
    internal string RecommendedNeoForge { get; }
    internal string RecommendedMinecraft { get; }
    internal string Title { get; }
    internal string Message { get; }
    internal bool IsMismatch => Status is LoaderCompatibilityStatus.NeoForgeMismatch
        or LoaderCompatibilityStatus.LoaderMismatch
        or LoaderCompatibilityStatus.MinecraftMismatch;
    internal bool NeedsWarning => Status != LoaderCompatibilityStatus.Match;

    internal LoaderCompatibilityResult(LoaderCompatibilityStatus status, InstanceLoaderInfo detected,
        string recommendedNeoForge, string recommendedMinecraft, string title, string message)
    {
        Status = status;
        Detected = detected;
        RecommendedNeoForge = recommendedNeoForge;
        RecommendedMinecraft = recommendedMinecraft;
        Title = title;
        Message = message;
    }
}

[DataContract]
public sealed class MmcPackManifest
{
    [DataMember] public int formatVersion { get; set; }
    [DataMember] public MmcPackComponent[] components { get; set; }
}

[DataContract]
public sealed class MmcPackComponent
{
    [DataMember] public string uid { get; set; }
    [DataMember] public string version { get; set; }
    [DataMember] public bool important { get; set; }
}

internal static class LoaderCompatibility
{
    internal const string MinecraftVersion = "1.21.1";
    internal const string NeoForgeVersion = "21.1.268";
    private const int MaxMetadataBytes = 1024 * 1024;
    private const int SqliteOpenReadOnly = 0x00000001;
    private const int SqliteRow = 100;
    private const int SqliteOk = 0;
    private static readonly IntPtr SqliteTransient = new(-1);
    private static readonly Regex RuntimeVersionPattern = new(@"\A[0-9A-Za-z][0-9A-Za-z._+-]{0,63}\z", RegexOptions.CultureInvariant);
    private static readonly Regex NeoForgeVersionPattern = new(@"\A21\.1\.(?:0|[1-9][0-9]{0,4})(?:-beta)?\z", RegexOptions.CultureInvariant);

    internal static bool IsValidNeoForgeVersion(string version) =>
        !string.IsNullOrEmpty(version) && version.Length <= 64 && NeoForgeVersionPattern.IsMatch(version);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr zVfs);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_close(IntPtr db);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_busy_timeout(IntPtr db, int ms);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_prepare_v2(IntPtr db, byte[] zSql, int nByte, out IntPtr stmt, out IntPtr tail);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_bind_text(IntPtr stmt, int index, byte[] value, int nByte, IntPtr destructor);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_step(IntPtr stmt);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern IntPtr sqlite3_column_text(IntPtr stmt, int iCol);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_finalize(IntPtr stmt);

    internal static LoaderCompatibilityResult Check(Profile profile, string recommendedNeoForge = null)
    {
        var expectedNeoForge = IsValidNeoForgeVersion(recommendedNeoForge) ? recommendedNeoForge : NeoForgeVersion;
        var expectedMc = MinecraftVersion;
        var detected = Inspect(profile);
        if (!detected.IsKnown)
        {
            return new LoaderCompatibilityResult(
                LoaderCompatibilityStatus.Unknown,
                detected,
                expectedNeoForge,
                expectedMc,
                "Проверьте версию NeoForge",
                $"Не удалось определить загрузчик для этой папки. Для сборки рекомендуется Minecraft {expectedMc} с NeoForge {expectedNeoForge}. Профиль не изменяется автоматически.");
        }

        var mcMatches = string.IsNullOrEmpty(detected.MinecraftVersion) ||
            string.Equals(detected.MinecraftVersion, expectedMc, StringComparison.OrdinalIgnoreCase);

        if (detected.Loader == InstanceLoaderKind.NeoForge)
        {
            if (string.Equals(detected.LoaderVersion, expectedNeoForge, StringComparison.OrdinalIgnoreCase))
            {
                if (mcMatches)
                    return new LoaderCompatibilityResult(LoaderCompatibilityStatus.Match, detected, expectedNeoForge, expectedMc, "", "");
                return new LoaderCompatibilityResult(
                    LoaderCompatibilityStatus.MinecraftMismatch,
                    detected,
                    expectedNeoForge,
                    expectedMc,
                    "Версия Minecraft отличается",
                    $"В инстансе выбрана Minecraft {detected.MinecraftVersion} (NeoForge {detected.LoaderVersion}), а сборка рекомендует Minecraft {expectedMc} с NeoForge {expectedNeoForge}. Профиль не изменяется автоматически.");
            }
            var mcNote = mcMatches ? "" : $" (Minecraft {detected.MinecraftVersion} вместо {expectedMc})";
            return new LoaderCompatibilityResult(
                LoaderCompatibilityStatus.NeoForgeMismatch,
                detected,
                expectedNeoForge,
                expectedMc,
                "Версия NeoForge отличается",
                $"В инстансе установлен NeoForge {detected.LoaderVersion}{mcNote}, а сборка рекомендует NeoForge {expectedNeoForge} (Minecraft {expectedMc}). Профиль не изменяется автоматически.");
        }

        var otherMc = string.IsNullOrEmpty(detected.MinecraftVersion) ? "" : $", Minecraft {detected.MinecraftVersion}";
        return new LoaderCompatibilityResult(
            LoaderCompatibilityStatus.LoaderMismatch,
            detected,
            expectedNeoForge,
            expectedMc,
            "Другой загрузчик",
            $"В инстансе выбран {detected.Describe()}{otherMc}, а сборка рекомендует NeoForge {expectedNeoForge} (Minecraft {expectedMc}). Профиль не изменяется автоматически.");
    }

    internal static InstanceLoaderInfo Inspect(Profile profile)
    {
        if (profile == null || string.IsNullOrWhiteSpace(profile.Folder)) return InstanceLoaderInfo.Unknown();
        string folder;
        try { folder = Paths.Local(profile.Folder); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        { return InstanceLoaderInfo.Unknown(); }

        var leaf = Path.GetFileName(folder);
        var parent = Path.GetDirectoryName(folder);
        var isInstanceLauncher = Profiles.SupportsInstances(profile.InstanceLauncher);

        if (!string.IsNullOrEmpty(parent) && (isInstanceLauncher ||
            string.Equals(leaf, ".minecraft", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(leaf, "minecraft", StringComparison.OrdinalIgnoreCase)))
        {
            var mmc = ReadMmcPack(Path.Combine(parent, "mmc-pack.json"));
            if (mmc.IsKnown) return mmc;
        }

        var modrinthJson = ReadModrinthProfileJson(Path.Combine(folder, "profile.json"));
        if (modrinthJson.IsKnown) return modrinthJson;

        if (!string.IsNullOrEmpty(parent) &&
            string.Equals(Path.GetFileName(parent), "profiles", StringComparison.OrdinalIgnoreCase))
        {
            var root = Path.GetDirectoryName(parent);
            if (!string.IsNullOrEmpty(root))
            {
                var db = ReadModrinthAppDb(Path.Combine(root, "app.db"), leaf);
                if (db.IsKnown) return db;
            }
        }

        return InstanceLoaderInfo.Unknown();
    }

    private static string ValidVersion(string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        return trimmed.Length <= 64 && RuntimeVersionPattern.IsMatch(trimmed) ? trimmed : null;
    }

    private static byte[] ReadSmallFile(string path)
    {
        if (!Paths.Exists(path) || !File.Exists(path)) return null;
        var info = new FileInfo(path);
        if (info.Length <= 0 || info.Length > MaxMetadataBytes) return null;
        return File.ReadAllBytes(path);
    }

    private static InstanceLoaderInfo ReadMmcPack(string path)
    {
        try
        {
            var bytes = ReadSmallFile(path);
            if (bytes == null) return InstanceLoaderInfo.Unknown("mmc-pack.json");
            var manifest = Json.Decode<MmcPackManifest>(bytes);
            if (manifest?.components == null || manifest.components.Length == 0)
                return InstanceLoaderInfo.Unknown("mmc-pack.json");

            string minecraft = null;
            var loader = InstanceLoaderKind.Unknown;
            string loaderVersion = null;
            foreach (var component in manifest.components)
            {
                if (component == null || string.IsNullOrWhiteSpace(component.uid)) continue;
                var uid = component.uid.Trim();
                if (string.Equals(uid, "net.minecraft", StringComparison.OrdinalIgnoreCase))
                {
                    minecraft = ValidVersion(component.version);
                    continue;
                }
                var candidate = uid.ToLowerInvariant() switch
                {
                    "net.neoforged" => InstanceLoaderKind.NeoForge,
                    "net.fabricmc.fabric-loader" => InstanceLoaderKind.Fabric,
                    "org.quiltmc.quilt-loader" => InstanceLoaderKind.Quilt,
                    "net.minecraftforge" => InstanceLoaderKind.Forge,
                    _ => InstanceLoaderKind.Unknown
                };
                if (candidate == InstanceLoaderKind.Unknown) continue;
                if (loader != InstanceLoaderKind.Unknown) return InstanceLoaderInfo.Unknown("mmc-pack.json");
                var version = ValidVersion(component.version);
                if (version == null) return InstanceLoaderInfo.Unknown("mmc-pack.json");
                loader = candidate;
                loaderVersion = version;
            }
            if (loader != InstanceLoaderKind.Unknown)
                return new InstanceLoaderInfo(loader, loaderVersion, minecraft, "mmc-pack.json");
            if (minecraft != null)
                return new InstanceLoaderInfo(InstanceLoaderKind.Vanilla, null, minecraft, "mmc-pack.json");
            return InstanceLoaderInfo.Unknown("mmc-pack.json");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or SerializationException or
            InvalidDataException or ArgumentException or NotSupportedException or XmlException)
        { return InstanceLoaderInfo.Unknown("mmc-pack.json"); }
    }

    private static InstanceLoaderKind ParseModrinthLoader(string value) =>
        value?.Trim().ToLowerInvariant() switch
        {
            "neoforge" => InstanceLoaderKind.NeoForge,
            "fabric" => InstanceLoaderKind.Fabric,
            "quilt" => InstanceLoaderKind.Quilt,
            "forge" => InstanceLoaderKind.Forge,
            "vanilla" => InstanceLoaderKind.Vanilla,
            _ => InstanceLoaderKind.Unknown
        };

    private static string ChildText(XmlNode parent, string name)
    {
        if (parent == null) return null;
        foreach (XmlNode child in parent.ChildNodes)
            if (string.Equals(child.LocalName, name, StringComparison.Ordinal))
                return child.NodeType == XmlNodeType.Element && child.ChildNodes.Count == 1 && child.FirstChild.NodeType == XmlNodeType.Text
                    ? child.InnerText : null;
        return null;
    }

    private static XmlNode ChildNode(XmlNode parent, string name)
    {
        if (parent == null) return null;
        foreach (XmlNode child in parent.ChildNodes)
            if (child.NodeType == XmlNodeType.Element && string.Equals(child.LocalName, name, StringComparison.Ordinal))
                return child;
        return null;
    }

    private static InstanceLoaderInfo ReadModrinthProfileJson(string path)
    {
        try
        {
            var bytes = ReadSmallFile(path);
            if (bytes == null) return InstanceLoaderInfo.Unknown("profile.json");
            using var reader = JsonReaderWriterFactory.CreateJsonReader(bytes, XmlDictionaryReaderQuotas.Max);
            var doc = new XmlDocument { XmlResolver = null };
            doc.Load(reader);
            var metadata = ChildNode(doc.DocumentElement, "metadata");
            if (metadata == null) return InstanceLoaderInfo.Unknown("profile.json");
            var loader = ParseModrinthLoader(ChildText(metadata, "loader"));
            if (loader == InstanceLoaderKind.Unknown) return InstanceLoaderInfo.Unknown("profile.json");
            var mcVersion = ValidVersion(ChildText(metadata, "game_version"));
            if (loader == InstanceLoaderKind.Vanilla)
                return new InstanceLoaderInfo(InstanceLoaderKind.Vanilla, null, mcVersion, "profile.json");
            var versionNode = ChildNode(metadata, "loader_version");
            var rawVersion = versionNode == null ? null :
                versionNode.ChildNodes.Count == 1 && versionNode.FirstChild.NodeType == XmlNodeType.Text
                    ? versionNode.InnerText
                    : ChildText(versionNode, "id");
            var loaderVersion = ValidVersion(rawVersion);
            if (loaderVersion == null) return InstanceLoaderInfo.Unknown("profile.json");
            return new InstanceLoaderInfo(loader, loaderVersion, mcVersion, "profile.json");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or SerializationException or
            InvalidDataException or ArgumentException or NotSupportedException or XmlException)
        { return InstanceLoaderInfo.Unknown("profile.json"); }
    }

    private static byte[] Utf8Z(string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value);
        var result = new byte[bytes.Length + 1];
        Buffer.BlockCopy(bytes, 0, result, 0, bytes.Length);
        return result;
    }

    private static string ColumnText(IntPtr stmt, int column)
    {
        var ptr = sqlite3_column_text(stmt, column);
        if (ptr == IntPtr.Zero) return null;
        var length = 0;
        while (length < 256 && Marshal.ReadByte(ptr, length) != 0) length++;
        if (length == 0 || length >= 256) return null;
        var bytes = new byte[length];
        Marshal.Copy(ptr, bytes, 0, length);
        return Encoding.UTF8.GetString(bytes);
    }

    private static InstanceLoaderInfo ReadModrinthAppDb(string dbPath, string profileFolderName)
    {
        if (string.IsNullOrEmpty(profileFolderName)) return InstanceLoaderInfo.Unknown("app.db");
        IntPtr db = IntPtr.Zero;
        IntPtr stmt = IntPtr.Zero;
        try
        {
            if (!Paths.Exists(dbPath) || !File.Exists(dbPath)) return InstanceLoaderInfo.Unknown("app.db");
            if (sqlite3_open_v2(Utf8Z(dbPath), out db, SqliteOpenReadOnly, IntPtr.Zero) != SqliteOk || db == IntPtr.Zero)
                return InstanceLoaderInfo.Unknown("app.db");
            sqlite3_busy_timeout(db, 200);
            var sql = Utf8Z("SELECT game_version, mod_loader, mod_loader_version FROM profiles WHERE path = ?1 LIMIT 1");
            if (sqlite3_prepare_v2(db, sql, sql.Length - 1, out stmt, out _) != SqliteOk || stmt == IntPtr.Zero)
                return InstanceLoaderInfo.Unknown("app.db");
            var param = Encoding.UTF8.GetBytes(profileFolderName);
            if (sqlite3_bind_text(stmt, 1, param, param.Length, SqliteTransient) != SqliteOk)
                return InstanceLoaderInfo.Unknown("app.db");
            if (sqlite3_step(stmt) != SqliteRow)
                return InstanceLoaderInfo.Unknown("app.db");
            var mcVersion = ValidVersion(ColumnText(stmt, 0));
            var loader = ParseModrinthLoader(ColumnText(stmt, 1));
            if (loader == InstanceLoaderKind.Unknown) return InstanceLoaderInfo.Unknown("app.db");
            if (loader == InstanceLoaderKind.Vanilla)
                return new InstanceLoaderInfo(InstanceLoaderKind.Vanilla, null, mcVersion, "app.db");
            var loaderVersion = ValidVersion(ColumnText(stmt, 2));
            if (loaderVersion == null) return InstanceLoaderInfo.Unknown("app.db");
            return new InstanceLoaderInfo(loader, loaderVersion, mcVersion, "app.db");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or DllNotFoundException or
            EntryPointNotFoundException or BadImageFormatException or ArgumentException or NotSupportedException)
        { return InstanceLoaderInfo.Unknown("app.db"); }
        finally
        {
            if (stmt != IntPtr.Zero) sqlite3_finalize(stmt);
            if (db != IntPtr.Zero) sqlite3_close(db);
        }
    }
}
