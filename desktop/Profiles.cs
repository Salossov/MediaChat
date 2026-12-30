using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.Serialization;
using System.Security;
using System.Threading;
using System.Threading.Tasks;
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

    internal static ProcessStartInfo StartInfo(Profile profile, string launcherExe = null)
    {
        var manual = !string.IsNullOrWhiteSpace(launcherExe);
        var exe = ValidateLauncher(manual ? launcherExe : profile?.LauncherExe);
        var start = new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe) };
        var name = Path.GetFileName(exe);
        var supportsInstances = IgnoreCase.Equals(name, Prism) || IgnoreCase.Equals(name, MultiMC);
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
        if (launcher?.SupportsImport != true || !IgnoreCase.Equals(Path.GetFileName(launcher.ExecutablePath), Prism))
            throw new IOException("Импорт ZIP доступен для Prism Launcher.");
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
            var prism = IgnoreCase.Equals(expectedName, Prism);
            var root = exeDirectory;
            if (prism)
            {
                var portable = File.Exists(Path.Combine(exeDirectory, "portable.txt")) ||
                    Directory.Exists(Path.Combine(exeDirectory, "instances")) ||
                    File.Exists(Path.Combine(exeDirectory, "prismlauncher.cfg"));
                if (!portable) root = Path.Combine(roaming, directory);
            }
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

    private static string LauncherConfig(string root, string launcher) =>
        Path.Combine(root, IgnoreCase.Equals(launcher, Prism) ? "prismlauncher.cfg" : "multimc.cfg");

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

        void LauncherInstances(string directory, string title, string file)
        {
            if (only != null)
            {
                if (IgnoreCase.Equals(chosenName, file))
                    Try(() => Instances(InstanceDirectory(only.Root, file), title, chosen, file, only.Root));
                return;
            }
            var exe = Installed(directory, file);
            Instances(Path.Combine(roaming, directory, "instances"), title, exe, file);
            if (exe != null) Instances(Path.Combine(Path.GetDirectoryName(exe), "instances"), title, exe, file);
        }

        LauncherInstances("PrismLauncher", "Prism Launcher", Prism);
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
