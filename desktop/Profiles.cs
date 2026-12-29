using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Security;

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

    internal static string Local(string raw, bool mustExist = true)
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
        if (mustExist && !Directory.Exists(path)) throw new IOException("Выберите папку игры.");
        return path;
    }
}

internal sealed class Profile
{
    internal string Title { get; }
    internal string Folder { get; }
    internal Profile(string title, string folder) { Title = title; Folder = Paths.Local(folder); }
    public override string ToString() => Title + "   |   " + Folder;
}

internal static class Profiles
{
    private static void Try(Action action)
    {
        try { action(); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is SecurityException
            || ex is SerializationException || ex is ArgumentException || ex is NotSupportedException) { }
    }

    internal static List<Profile> Find(string roaming)
    {
        var found = new List<Profile>();
        void Add(string name, string folder) => Try(() =>
        {
            var profile = new Profile(name, folder);
            if (!found.Any(p => string.Equals(profile.Folder, p.Folder, StringComparison.OrdinalIgnoreCase)))
                found.Add(profile);
        });

        void Instances(string path, bool prism) => Try(() =>
        {
            foreach (var dir in Directory.EnumerateDirectories(Paths.Local(Path.Combine(roaming, path))))
            {
                var name = Path.GetFileName(dir);
                if (prism)
                {
                    Add("Prism Launcher / " + name, Path.Combine(dir, ".minecraft"));
                    Add("Prism Launcher / " + name, Path.Combine(dir, "minecraft"));
                }
                else Add("Modrinth App / " + name, dir);
            }
        });

        Instances(@"PrismLauncher\instances", true);
        Instances(@"com.modrinth.theseus\profiles", false);
        Instances(@"ModrinthApp\profiles", false);
        var vanilla = Path.Combine(roaming, ".minecraft");
        foreach (var file in new[] { "launcher_profiles.json", "launcher_profiles_microsoft_store.json" })
            Try(() =>
            {
                var path = Path.Combine(Paths.Local(vanilla), file);
                if (!Paths.Exists(path) || new FileInfo(path).Length > 4 * 1024 * 1024) return;
                var profiles = Json.Decode<Launcher>(File.ReadAllBytes(path)).profiles;
                if (profiles == null) return;
                foreach (var pair in profiles)
                {
                    var game = pair.Value;
                    if (game == null) continue;
                    Add("Minecraft Launcher / " + (game.name ?? pair.Key),
                        string.IsNullOrWhiteSpace(game.gameDir) ? vanilla : game.gameDir);
                }
            });
        Add("Minecraft Launcher / .minecraft", vanilla);
        return found;
    }
}
