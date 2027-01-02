using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal sealed class GameRunningException : Exception
{
    internal GameRunningException(string message) : base(message) { }
}

internal static class GameProcess
{
    private static void Probe(string folder)
    {
        var root = Paths.Local(folder);
        foreach (var relative in new[] { ".mediachat-running", @"logs\latest.log" })
        {
            var path = Paths.Local(Path.Combine(root, relative), false);
            if (!Paths.Exists(path)) continue;
            try { using var probe = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete); }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }

    internal static string Check(string folder)
    {
        try
        {
            Probe(folder);
            return null;
        }
        catch (Exception ex) when (ProbeFailure(ex))
        {
            return "Папка сборки занята или недоступна. Закройте игру. Установка отложена.";
        }
    }

    internal static bool IsRunning(string folder)
    {
        try { Probe(folder); }
        catch (IOException ex) when (ex.HResult == unchecked((int)0x80070020) || ex.HResult == unchecked((int)0x80070021))
        {
            return true;
        }
        catch (Exception ex) when (ProbeFailure(ex)) { }
        return false;
    }

    private static bool ProbeFailure(Exception ex) =>
        ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException;
}

internal sealed class Installer
{
    private readonly Storage storage;
    private readonly Api api;
    private readonly Func<string, string> runningGameCheck;
    internal Installer(Storage storage, Api api, Func<string, string> runningGameCheck = null)
    {
        this.storage = storage;
        this.api = api;
        this.runningGameCheck = runningGameCheck ?? GameProcess.Check;
    }

    internal const string DeletedByUser = "!deleted-by-user";
    internal const string MediaChatModPath = "mods/MediaChat.jar";
    internal const int MaxPackEntries = 16384;
    internal const int MaxParallelDownloads = 6;
    private const long MaxFileBytes = 512L * 1024 * 1024;
    private const long MaxTotalPackBytes = 4L * 1024 * 1024 * 1024;
    private static readonly Regex SafeName = new(@"\A[^<>:""/\\|?*\p{Cc}]+\z",
        RegexOptions.CultureInvariant);
    private static readonly Regex Reserved = new(@"\A(con|prn|aux|nul|com[0-9]|lpt[0-9]) *(\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex ForbiddenSegment = new(
        @"(?:\A|/)(?:options\.txt|servers\.dat|usercache\.json|usernamecache\.json|launcher_profiles\.json|command_history\.txt|ponders_watched\.json|lookuphistory\.json|web_server\.(?:json|json5|properties|toml)|logs?|saves|screenshots|journeymap|backups?|tacz_backups|cache|debug|tmp|temp|crash[-_]?reports?|auth|token|password|account|credentials?|secrets?)(?:/|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex ForbiddenPrefix = new(
        @"\A(?:config/jei/world|config/spark/tmp-client|kubejs/(?:local|exported))(?:/|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex LegacyGeneratedFile = new(
        @"\Aconfig/(?:jei/world/local/[^/]+/lookuphistory\.json|spark/tmp(?:-client)?/about\.txt)\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex EncodedTraversal = new(@"%2f|%5c|%2e",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly string[] ConfigExtensions =
        { ".cfg", ".css", ".ini", ".json", ".json5", ".md", ".properties", ".snbt", ".toml", ".txt", ".yaml", ".yml" };
    private static readonly string[] KubeJsExtensions =
        { ".cfg", ".js", ".json", ".json5", ".lang", ".mcmeta", ".md", ".nbt", ".ogg", ".png", ".properties", ".snbt", ".toml", ".txt", ".yaml", ".yml", ".zs" };
    private static readonly string[] TaczExtensions =
        { ".bbmodel", ".geo", ".json", ".json5", ".lua", ".mcmeta", ".md", ".obj", ".ogg", ".png", ".snbt", ".toml", ".txt", ".zip" };
    private static bool ValidName(string name) =>
        name != null && name.Length <= 200 && name != "." && name != ".." &&
        !name.StartsWith(".", StringComparison.Ordinal) &&
        !name.EndsWith(".", StringComparison.Ordinal) && !name.EndsWith(" ", StringComparison.Ordinal) &&
        SafeName.IsMatch(name) && !Reserved.IsMatch(name);

    internal static string RelativePath(Mod mod, bool isMod)
    {
        if (string.IsNullOrEmpty(mod.path))
        {
            if (!isMod || !mod.name.EndsWith(".jar", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("В папке mods разрешены только JAR-файлы.");
            var relative = "mods/" + mod.name;
            return IsMediaChatModPath(relative) ? MediaChatModPath : relative;
        }
        var path = mod.path;
        if (path.Length > 240 || path[0] == '/' || path.IndexOf('\\') >= 0 || path.IndexOf(':') >= 0 ||
            path.Any(char.IsControl) || path.Contains("%"))
            throw new InvalidDataException("Некорректный путь в наборе.");
        var parts = path.Split('/');
        if (parts.Any(p => p.Length == 0 || p == "." || p == ".." || !ValidName(p)) ||
            !string.Equals(parts[parts.Length - 1], mod.name, StringComparison.Ordinal))
            throw new InvalidDataException("Имя файла не совпадает с концом пути в наборе.");

        string extension = Path.GetExtension(mod.name);
        bool allowed = isMod
            ? parts[0] == "mods" && parts.Length == 2 && extension.Equals(".jar", StringComparison.OrdinalIgnoreCase)
            : parts[0] switch
        {
            "resourcepacks" or "shaderpacks" =>
                parts.Length == 2 && extension.Equals(".zip", StringComparison.OrdinalIgnoreCase),
            "config" or "defaultconfigs" => parts.Length >= 2 &&
                ConfigExtensions.Contains(extension, StringComparer.OrdinalIgnoreCase),
            "kubejs" => parts.Length >= 2 &&
                KubeJsExtensions.Contains(extension, StringComparer.OrdinalIgnoreCase),
            "tacz" => parts.Length >= 2 &&
                TaczExtensions.Contains(extension, StringComparer.OrdinalIgnoreCase),
            _ => false
        };
        if (!allowed) throw new InvalidDataException("Тип файла или папка запрещены для набора.");
        var normalized = string.Join("/", parts);
        if (ForbiddenSegment.IsMatch(normalized) || ForbiddenPrefix.IsMatch(normalized))
            throw new InvalidDataException($"Файл «{normalized}» содержит личные данные, кэш или данные мира.");
        // Keep one stable ledger key across upgrades and older server manifests.
        return IsMediaChatModPath(normalized) ? MediaChatModPath : normalized;
    }

    // Older releases included generated JEI history and Spark cache files.
    // Discard those entries before any download or archive creation.
    internal static Pack PreparePublishedPack(Pack pack)
    {
        if (pack?.files != null)
            pack.files = pack.files.Where(file => !IsLegacyGeneratedFile(file)).ToArray();
        Validate(pack);
        return pack;
    }

    internal static bool IsMediaChatModPath(string relative) => relative != null &&
        Regex.IsMatch(relative, @"\Amods/mediachat(?:-[0-9]+(?:\.[0-9]+){2,3})?\.jar\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static string MediaChatFileName(string version) =>
        Regex.IsMatch(version ?? "", @"\A[0-9]{1,5}(?:\.[0-9]{1,5}){2,3}\z")
            ? "mediachat-" + version + ".jar" : "MediaChat.jar";

    private static string ReadMediaChatVersion(Stream stream)
    {
        try
        {
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
            var entry = archive.GetEntry("META-INF/neoforge.mods.toml");
            if (entry == null || entry.Length > 1024 * 1024) return null;
            using var reader = new StreamReader(entry.Open());
            var metadata = reader.ReadToEnd();
            foreach (var section in Regex.Split(metadata, @"(?m)^\s*\[\[mods\]\]\s*(?:#.*)?$").Skip(1))
            {
                var fields = section.Split('[')[0];
                if (!Regex.IsMatch(fields, @"(?m)^\s*modId\s*=\s*['""]mediachat['""]\s*(?:#.*)?$")) continue;
                var version = Regex.Match(fields, @"(?m)^\s*version\s*=\s*['""]([0-9.]+)['""]\s*(?:#.*)?$");
                return version.Success ? version.Groups[1].Value : "";
            }
        }
        catch (InvalidDataException) { }
        return null;
    }

    internal static string InstalledPath(string relative, Stream verifiedJar)
    {
        if (!IsMediaChatModPath(relative)) return relative;
        verifiedJar.Position = 0;
        return "mods/" + MediaChatFileName(ReadMediaChatVersion(verifiedJar));
    }

    internal static Pack PrepareMediaChatPack(Pack pack)
    {
        Validate(pack);
        if (pack.mods.Length > 1 || (pack.files?.Length ?? 0) != 0 || (pack.optionalGroups?.Length ?? 0) != 0)
            throw new InvalidDataException("Манифест мода MediaChat должен содержать только mods/MediaChat.jar.");
        if (pack.mods.Length == 1 && !IsMediaChatModPath(RelativePath(pack.mods[0], true)))
            throw new InvalidDataException("Манифест мода MediaChat должен содержать только mods/MediaChat.jar.");
        return pack;
    }

    internal static Pack ExtractMediaChatPack(Pack pack)
    {
        Validate(pack);
        var mod = pack.mods.FirstOrDefault(m => IsMediaChatModPath(RelativePath(m, true)));
        return mod == null ? null : new Pack
        {
            version = pack.version,
            neoForgeVersion = pack.neoForgeVersion,
            mods = new[] { mod },
            files = Array.Empty<Mod>(),
            optionalGroups = Array.Empty<OptionalModGroup>()
        };
    }

    private static bool IsLegacyGeneratedFile(Mod file)
    {
        var path = file?.path;
        return !string.IsNullOrEmpty(path) && path.Length <= 240 &&
            LegacyGeneratedFile.IsMatch(path) && path.Split('/').All(ValidName) &&
            string.Equals(Path.GetFileName(path), file.name, StringComparison.Ordinal);
    }

    private static bool ValidModrinthUrl(string value)
    {
        if (string.IsNullOrEmpty(value) || value.IndexOf('\\') >= 0 || EncodedTraversal.IsMatch(value))
            return false;
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            !string.Equals(uri.Host, "cdn.modrinth.com", StringComparison.OrdinalIgnoreCase) ||
            !uri.IsDefaultPort ||
            uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0)
            return false;
        var rawPath = uri.GetComponents(UriComponents.Path, UriFormat.UriEscaped);
        if (EncodedTraversal.IsMatch(rawPath) || rawPath.IndexOf('\\') >= 0)
            return false;
        var path = Uri.UnescapeDataString(uri.AbsolutePath);
        return path.StartsWith("/data/", StringComparison.Ordinal) &&
            !path.Split('/').Any(p => p == "." || p == ".." || p.IndexOf('\\') >= 0 || p.Any(char.IsControl));
    }

    internal static void Validate(Pack pack)
    {
        if (string.IsNullOrWhiteSpace(pack?.version) || pack.version.Length > 128 ||
            pack.version.Any(char.IsControl) || pack.mods == null || pack.files?.Length > MaxPackEntries ||
            pack.mods.Length + (pack.files?.Length ?? 0) + (pack.optionalGroups ?? Array.Empty<OptionalModGroup>()).Sum(g => g?.mods?.Length ?? 0) > MaxPackEntries ||
            (pack.optionalGroups?.Length ?? 0) > 256)
            throw new InvalidDataException("Сервер вернул некорректное описание набора.");
        if (pack.neoForgeVersion != null && !PackArchive.IsValidNeoForgeVersion(pack.neoForgeVersion))
            throw new InvalidDataException("Некорректная версия NeoForge в наборе.");
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var optionalIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var groupIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        foreach (var entry in pack.mods.Select(mod => (Mod: mod, IsMod: true))
            .Concat((pack.files ?? Array.Empty<Mod>()).Select(file => (Mod: file, IsMod: false))))
        {
            ValidateEntry(entry.Mod, entry.IsMod, paths, ref total);
        }
        foreach (var group in pack.optionalGroups ?? Array.Empty<OptionalModGroup>())
        {
            if (group == null || !OptionalMods.ValidGroupId(group.id) || !groupIds.Add(group.id) ||
                string.IsNullOrWhiteSpace(group.name) || group.name.Length > 120 || group.name.Any(char.IsControl) ||
                group.mods == null || group.mods.Length == 0)
                throw new InvalidDataException("Некорректная группа дополнительных модов.");
            foreach (var mod in group.mods)
            {
                ValidateEntry(mod, true, paths, ref total);
                if (!OptionalMods.ValidGroupId(mod.id) || !optionalIds.Add(mod.id) || (mod.requires?.Length ?? 0) > 128)
                    throw new InvalidDataException("Некорректный или повторяющийся идентификатор дополнительного мода.");
            }
        }
        foreach (var mod in (pack.optionalGroups ?? Array.Empty<OptionalModGroup>()).SelectMany(g => g.mods))
        {
            foreach (var required in mod.requires ?? Array.Empty<string>())
                if (!OptionalMods.ValidGroupId(required) || !optionalIds.Contains(required))
                    throw new InvalidDataException("Зависимость дополнительного мода отсутствует в наборе.");
        }
    }

    private static void ValidateEntry(Mod mod, bool isMod, HashSet<string> paths, ref long total)
    {
        if (mod == null || !ValidName(mod.name) ||
            mod.size <= 0 || mod.size > MaxFileBytes || (total += mod.size) > MaxTotalPackBytes ||
            !Regex.IsMatch(mod.sha256 ?? "", @"\A[a-fA-F0-9]{64}\z"))
            throw new InvalidDataException("Неверное имя, ссылка, размер или SHA-256 в наборе.");
        var path = RelativePath(mod, isMod);
        if (!paths.Add(path)) throw new InvalidDataException("Повторяющийся путь в наборе.");
        if (!string.Equals(mod.url, "/api/pack/files/" + mod.sha256.ToLowerInvariant(), StringComparison.Ordinal))
            throw new InvalidDataException("Некорректная ссылка на зеркало MediaChat.");
        if (mod.modrinthUrl != null && !ValidModrinthUrl(mod.modrinthUrl))
            throw new InvalidDataException("Некорректная ссылка CDN Modrinth.");
    }

    private static IEnumerable<(Mod Mod, bool IsMod)> Entries(Pack pack) =>
        pack.mods.Select(mod => (Mod: mod, IsMod: true))
            .Concat((pack.files ?? Array.Empty<Mod>()).Select(file => (Mod: file, IsMod: false)));

    private static bool HasEntries(Pack pack) => pack.mods.Length != 0 || (pack.files?.Length ?? 0) != 0;

    internal static bool IsLivePackPath(string relative)
    {
        if (relative == null || (!relative.StartsWith("resourcepacks/", StringComparison.Ordinal) &&
            !relative.StartsWith("shaderpacks/", StringComparison.Ordinal)))
            return false;
        var name = relative.Substring(relative.LastIndexOf('/') + 1);
        try { return RelativePath(new Mod { name = name, path = relative }, false) == relative; }
        catch (InvalidDataException) { return false; }
    }

    private sealed class Change
    {
        internal Mod Mod;
        internal bool IsMod;
        internal string Path;
        internal string RelativePath;
        internal string Expected;
        internal string Before;
        internal string Staged;
        internal string Backup;
        internal string RenamedPath;
        internal bool Applied;
    }

    private static string Current(string path) => Paths.Exists(path) ? Storage.Digest(path) : null;

    internal static void VerifyStaged(string path, string expected)
    {
        if (Current(path) != expected)
            throw new InvalidDataException("SHA-256 временного файла изменился до установки.");
    }

    private static void Check(Change change)
    {
        if (Current(change.Path) != change.Before)
            throw new IOException("Файл изменился во время установки. Проверьте " + Path.GetFileName(change.Path));
    }

    private void EnsureGameClosed(string folder)
    {
        var reason = runningGameCheck(folder);
        if (reason != null) throw new GameRunningException(reason);
    }

    internal static bool HasPendingChanges(string folder, Pack pack, IReadOnlyDictionary<string, string> managed,
        bool livePacksOnly = false, IReadOnlyDictionary<string, string> independentManaged = null)
    {
        Validate(pack);
        if (!HasEntries(pack)) return false;
        var plan = Plan(Paths.Local(folder), pack, managed, livePacksOnly, CancellationToken.None, independentManaged);
        return plan.Changes.Count != 0 || !Same(plan.Ledger, managed);
    }

    internal sealed class ChangePreview
    {
        internal string[] Downloads { get; }
        internal string[] Disables { get; }
        internal int Preserved { get; }
        internal bool IsEmpty => Downloads.Length == 0 && Disables.Length == 0;

        private ChangePreview(string[] downloads, string[] disables, int preserved)
        {
            Downloads = downloads;
            Disables = disables;
            Preserved = preserved;
        }

        private static string[] PathsFor(IEnumerable<(string Path, bool Download)> changes, bool download) => changes
            .Where(change => change.Download == download).Select(change => change.Path)
            .OrderBy(path => path, StringComparer.OrdinalIgnoreCase).ToArray();

        internal static ChangePreview Empty { get; } = new(Array.Empty<string>(), Array.Empty<string>(), 0);

        internal static ChangePreview Preview(string folder, Pack pack, IReadOnlyDictionary<string, string> managed,
            IReadOnlyDictionary<string, string> independentManaged, bool liveOnly, bool repairMissing, CancellationToken ct)
        {
            Validate(pack);
            if (!HasEntries(pack)) return Empty;
            var plan = Plan(Paths.Local(folder), pack, managed, liveOnly, ct, independentManaged, repairMissing && !liveOnly);
            return FromPlan(plan.Changes.Select(change => (change.RelativePath, change.Mod != null)), plan.Preserved);
        }

        internal void CheckCurrent(ChangePreview current)
        {
            if (!Downloads.SequenceEqual(current.Downloads) || !Disables.SequenceEqual(current.Disables))
                throw new IOException("Список файлов изменился после проверки. Повторите операцию.");
        }

        internal static ChangePreview FromPlan(IEnumerable<(string Path, bool Download)> changes, int preserved) =>
            new(PathsFor(changes, true), PathsFor(changes, false), preserved);
    }

    internal static bool HasPendingMediaChatChanges(string folder, Pack pack,
        IReadOnlyDictionary<string, string> mediaChatManaged,
        IReadOnlyDictionary<string, string> packManaged = null)
    {
        PrepareMediaChatPack(pack);
        if (pack.mods.Length == 0) return false;
        var plan = PlanMediaChat(Paths.Local(folder), pack, mediaChatManaged, packManaged, CancellationToken.None);
        return plan.Changes.Count != 0 || !Same(plan.Ledger, mediaChatManaged);
    }

    private static (Dictionary<string, string> Ledger, List<Change> Changes, int Preserved) Plan(string folder,
        Pack pack, IReadOnlyDictionary<string, string> managed, bool livePacksOnly, CancellationToken ct,
        IReadOnlyDictionary<string, string> independentManaged = null, bool repairMissing = false)
    {
        var next = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var changes = new List<Change>();
        int preserved = 0;
        if (livePacksOnly)
            foreach (var old in managed)
                if (!IsLivePackPath(old.Key)) next.Add(old.Key, old.Value);
        foreach (var entry in Entries(pack))
        {
            ct.ThrowIfCancellationRequested();
            var mod = entry.Mod;
            var relative = RelativePath(mod, entry.IsMod);
            if (livePacksOnly && (!IsLivePackPath(relative) || next.ContainsKey(relative))) continue;
            if (IsMediaChatModPath(relative) &&
                (managed.ContainsKey(relative) || independentManaged?.ContainsKey(relative) == true))
            {
                if (managed.TryGetValue(relative, out var kept)) next[relative] = kept;
                continue;
            }
            var target = Target(folder, relative);
            var before = Current(target);
            bool tracked = managed.TryGetValue(relative, out var saved);
            if (tracked && saved == DeletedByUser && !(repairMissing && before == null))
            {
                next[relative] = saved;
                preserved++;
                continue;
            }
            if (tracked && before == null && !repairMissing)
            {
                next[relative] = DeletedByUser;
                preserved++;
                continue;
            }
            if (tracked && before != null && saved != before)
            {
                next[relative] = saved;
                preserved++;
                continue;
            }
            if (!tracked && before != null)
            {
                preserved++;
                continue;
            }
            next[relative] = mod.sha256.ToLowerInvariant();
            if (before != next[relative])
                changes.Add(new Change { Mod = mod, IsMod = entry.IsMod, Path = target, RelativePath = relative, Before = before, Expected = next[relative] });
        }
        foreach (var old in managed)
        {
            ct.ThrowIfCancellationRequested();
            if (next.ContainsKey(old.Key)) continue;
            if (IsMediaChatModPath(old.Key))
            {
                next[old.Key] = old.Value;
                continue;
            }
            if (old.Value == DeletedByUser)
            {
                next[old.Key] = DeletedByUser;
                continue;
            }
            var target = Target(folder, old.Key);
            var current = Current(target);
            if (current == null)
            {
                next[old.Key] = DeletedByUser;
                continue;
            }
            if (current == old.Value)
                changes.Add(new Change { Path = target, RelativePath = old.Key, Before = old.Value });
        }
        return (next, changes, preserved);
    }

    private static (Dictionary<string, string> Ledger, List<Change> Changes, int Preserved) PlanMediaChat(string folder,
        Pack pack, IReadOnlyDictionary<string, string> mediaChatManaged,
        IReadOnlyDictionary<string, string> packManaged, CancellationToken ct)
    {
        var next = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var changes = new List<Change>();
        int preserved = 0;
        ct.ThrowIfCancellationRequested();
        var mod = pack.mods[0];
        var relative = RelativePath(mod, true);
        var target = Target(folder, relative);
        var before = Current(target);
        bool tracked = mediaChatManaged.TryGetValue(relative, out var saved);
        if (!tracked && packManaged != null && packManaged.TryGetValue(relative, out saved))
            tracked = true;
        if (tracked && saved == DeletedByUser)
        {
            next[relative] = saved;
            preserved++;
        }
        else if (tracked && before == null)
        {
            next[relative] = DeletedByUser;
            preserved++;
        }
        else if (tracked && saved != before)
        {
            next[relative] = saved;
            preserved++;
        }
        else if (!tracked && before != null)
        {
            preserved++;
        }
        else
        {
            next[relative] = mod.sha256.ToLowerInvariant();
            if (before != next[relative])
                changes.Add(new Change { Mod = mod, IsMod = true, Path = target, RelativePath = relative, Before = before, Expected = next[relative] });
        }
        return (next, changes, preserved);
    }

    internal async Task<string> Install(string folder, Pack pack, string token, CancellationToken ct,
        bool livePacksOnly = false, Action<OperationProgress> onProgress = null, bool repairMissing = false,
        ChangePreview confirmed = null)
    {
        Validate(pack);
        folder = Paths.Local(folder);
        if (!livePacksOnly) EnsureGameClosed(folder);
        if (!HasEntries(pack)) return "Набор пуст. Файлы оставлены без изменений.";
        onProgress?.Invoke(OperationProgress.Indeterminate());
        var managed = storage.Managed(folder);
        var independent = storage.MediaChatManaged(folder);
        var (next, changes, preserved) = Plan(folder, pack, managed, livePacksOnly, ct,
            independent.Count == 0 ? null : independent, repairMissing && !livePacksOnly);
        if (confirmed != null) confirmed.CheckCurrent(ChangePreview.FromPlan(changes.Select(c => (c.RelativePath, c.Mod != null)), preserved));
        if (changes.Count == 0 && Same(next, managed))
        {
            var status = livePacksOnly ? "Ресурспаки и шейдерпаки актуальны." :
                preserved == 0 ? $"Установлена актуальная версия {pack.version}." : $"Установлена версия {pack.version}.";
            return status + PreservedFiles(preserved);
        }

        return await ApplyChangesAsync(folder, token, livePacksOnly, next, changes, preserved, onProgress,
            ledger =>
            {
                if (livePacksOnly) storage.CommitLivePacks(folder, ledger, IsLivePackPath);
                else storage.Commit(folder, ledger);
            },
            livePacksOnly ? "Ресурспаки и шейдерпаки проверены." : $"Установлена версия {pack.version}.",
            ct).ConfigureAwait(false);
    }

    internal async Task<string> InstallMediaChat(string folder, Pack pack, string token, CancellationToken ct,
        Action<OperationProgress> onProgress = null)
    {
        PrepareMediaChatPack(pack);
        folder = Paths.Local(folder);
        EnsureGameClosed(folder);
        if (pack.mods.Length == 0) return "Мод MediaChat недоступен на сервере.";
        onProgress?.Invoke(OperationProgress.Indeterminate());
        var mediaChatManaged = storage.MediaChatManaged(folder);
        var packManaged = storage.Managed(folder);
        var (next, changes, preserved) = PlanMediaChat(folder, pack, mediaChatManaged, packManaged, ct);
        if (changes.Count == 0 && Same(next, mediaChatManaged))
            return "Мод MediaChat актуален." + PreservedFiles(preserved);

        return await ApplyChangesAsync(folder, token, false, next, changes, preserved, onProgress,
            ledger => storage.CommitMediaChat(folder, ledger),
            changes.Count == 0 ? "Мод MediaChat актуален." : $"Мод MediaChat обновлен ({pack.version}).",
            ct, includeCounts: changes.Count > 0).ConfigureAwait(false);
    }

    private async Task<string> ApplyChangesAsync(string folder, string token, bool livePacksOnly,
        Dictionary<string, string> next, List<Change> changes, int preserved, Action<OperationProgress> onProgress,
        Action<Dictionary<string, string>> commit, string result, CancellationToken ct, bool includeCounts = true)
    {
        try
        {
            var downloads = changes.Where(c => c.Mod != null).ToList();
            var modDownloads = downloads.Where(c => c.IsMod).ToList();
            var fileDownloads = downloads.Where(c => !c.IsMod).ToList();
            var totalBytes = downloads.Sum(c => c.Mod.size);
            var totalFiles = downloads.Count;
            if (totalFiles > 0)
            {
                var tracker = new DownloadProgressTracker(onProgress, totalBytes, totalFiles);
                var dirGate = new object();
                var cache = Paths.Local(storage.DownloadRoot, false);
                Directory.CreateDirectory(cache);
                foreach (var old in Directory.EnumerateFiles(cache, "*.download"))
                    if (File.GetLastWriteTimeUtc(old) < DateTime.UtcNow.AddDays(-7)) Clean(old);

                async Task DownloadChangeAsync(Change change, CancellationToken workerCt)
                {
                    var parent = Path.GetDirectoryName(change.Path);
                    lock (dirGate)
                    {
                        Paths.Local(parent, false);
                        Directory.CreateDirectory(parent);
                        Paths.Local(parent);
                    }
                    var temp = Path.Combine(parent, ".mediachat-" + Guid.NewGuid().ToString("N") + ".tmp");
                    var saved = Path.Combine(cache, change.Expected + ".download");
                    var handle = tracker.Start(change.Mod);
                    var downloaded = false;
                    string sourceLabel = "зеркало";
                    try
                    {
                        change.Staged = temp;
                        if (Paths.Exists(saved) && new FileInfo(saved).Length == change.Mod.size && Current(saved) == change.Expected)
                        {
                            File.Copy(saved, temp);
                            tracker.SetSource(handle, DownloadSource.Cache);
                        }
                        else
                        {
                            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true))
                            {
                                await api.Download(change.Mod, token, output, workerCt,
                                    fileBytes => tracker.SetBytes(handle, fileBytes, change.Mod.size), source =>
                                    {
                                        sourceLabel = DownloadProgressTracker.FormatSource(source);
                                        tracker.SetSource(handle, source);
                                    }).ConfigureAwait(false);
                                output.Flush(true);
                            }
                            VerifyStaged(temp, change.Expected);
                            var stagedCache = Path.Combine(cache, Guid.NewGuid().ToString("N") + ".tmp");
                            try
                            {
                                File.Copy(temp, stagedCache);
                                lock (dirGate)
                                {
                                    if (Paths.Exists(saved)) File.Replace(stagedCache, saved, null);
                                    else File.Move(stagedCache, saved);
                                }
                            }
                            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException) { }
                            finally { Clean(stagedCache); }
                        }
                        VerifyStaged(temp, change.Expected);
                        tracker.Complete(handle, change.Mod.size);
                        downloaded = true;
                    }
                    catch (Exception ex) when (ex is IOException || ex is System.Net.Http.HttpRequestException || ex is TimeoutException ||
                        ex is ApiError error && error.Status != System.Net.HttpStatusCode.Unauthorized)
                    { throw new IOException($"Не удалось загрузить {change.Mod.name} ({sourceLabel}). {ex.Message}", ex); }
                    finally
                    {
                        if (!downloaded) tracker.Cancel(handle);
                    }
                }

                if (modDownloads.Count > 0)
                {
                    tracker.BeginStage(DownloadProgressTracker.ModsStage, modDownloads.Count);
                    await ParallelDownload.RunAsync(modDownloads, MaxParallelDownloads, ct, DownloadChangeAsync)
                        .ConfigureAwait(false);
                }
                if (fileDownloads.Count > 0)
                {
                    tracker.BeginStage(DownloadProgressTracker.OtherFilesStage, fileDownloads.Count);
                    await ParallelDownload.RunAsync(fileDownloads, MaxParallelDownloads, ct, DownloadChangeAsync)
                        .ConfigureAwait(false);
                }
            }
            else if (changes.Count > 0)
                onProgress?.Invoke(OperationProgress.Items(0, changes.Count));
            ct.ThrowIfCancellationRequested();
            if (!livePacksOnly) EnsureGameClosed(folder);
            Paths.Local(folder);
            foreach (var change in changes) Check(change);
            int appliedChanges = 0;
            foreach (var change in changes)
            {
                ct.ThrowIfCancellationRequested();
                Paths.Local(Path.GetDirectoryName(change.Path));
                Check(change);
                if (change.Mod != null) VerifyStaged(change.Staged, change.Expected);
                string destination = null;
                if (change.Mod != null && IsMediaChatModPath(change.RelativePath))
                {
                    if (!string.Equals(Target(folder, MediaChatModPath, inspectOtherJars: true), change.Path,
                        StringComparison.OrdinalIgnoreCase))
                        throw new IOException("Состав папки mods изменился. Повторите проверку.");
                    using var jar = File.OpenRead(change.Staged);
                    destination = Path.Combine(folder, InstalledPath(change.RelativePath, jar).Replace('/', Path.DirectorySeparatorChar));
                    if (string.Equals(destination, change.Path, StringComparison.OrdinalIgnoreCase)) destination = null;
                    else if (Paths.Exists(destination)) throw new IOException("В папке mods уже есть " + Path.GetFileName(destination));
                }
                if (!livePacksOnly) EnsureGameClosed(folder);
                if (change.Before == null) File.Move(change.Staged, change.Path);
                else
                {
                    change.Backup = change.Path + ".disabled-" + Guid.NewGuid().ToString("N");
                    if (change.Mod == null) File.Move(change.Path, change.Backup);
                    else File.Replace(change.Staged, change.Path, change.Backup);
                }
                change.Applied = true;
                if (destination != null)
                {
                    File.Move(change.Path, destination);
                    change.RenamedPath = destination;
                }
                appliedChanges++;
                if (totalFiles == 0)
                    onProgress?.Invoke(OperationProgress.Items(appliedChanges, changes.Count));
                if (change.Backup != null && Current(change.Backup) != change.Before)
                    throw new IOException("Файл был изменен во время обновления.");
            }
            commit(next);
            foreach (var digest in downloads.Select(change => change.Expected).Distinct())
                Clean(Path.Combine(storage.DownloadRoot, digest + ".download"));
        }
        catch (Exception original)
        {
            var failed = false;
            foreach (var change in changes.Where(c => c.Applied).Reverse())
            {
                try
                {
                    Paths.Local(Path.GetDirectoryName(change.Path));
                    if (change.Mod == null) File.Move(change.Backup, change.Path);
                    else
                    {
                        var installed = change.RenamedPath ?? change.Path;
                        if (Current(installed) != change.Expected) { failed = true; continue; }
                        if (change.Backup == null) File.Delete(installed);
                        else
                        {
                            if (change.RenamedPath != null) File.Move(installed, change.Path);
                            File.Replace(change.Backup, change.Path, null);
                        }
                    }
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException) { failed = true; }
            }
            if (failed) throw new IOException("Не удалось полностью отменить обновление. Проверьте папку mods и резервные файлы .disabled-*.", original);
            throw;
        }
        finally
        {
            foreach (var change in changes)
                if (change.Staged != null && !change.Applied) Clean(change.Staged);
        }
        foreach (var change in changes)
            if (change.Mod != null && change.Backup != null) Clean(change.Backup);
        if (!includeCounts) return result + PreservedFiles(preserved);
        return $"{result} Обновлено файлов: {changes.Count(c => c.Mod != null)}. " +
            $"Отключено устаревших: {changes.Count(c => c.Mod == null)}." +
            PreservedFiles(preserved);
    }

    private static string PreservedFiles(int count) => count > 0 ? $" Сохранено личных или удаленных файлов: {count}." : "";

    internal static bool MatchesInstalledPack(string folder, Pack pack, IReadOnlyDictionary<string, string> managed,
        IReadOnlyDictionary<string, string> independentManaged, CancellationToken ct)
    {
        return HasEntries(pack) && Entries(pack).All(entry =>
        {
            ct.ThrowIfCancellationRequested();
            var relative = RelativePath(entry.Mod, entry.IsMod);
            var target = Target(folder, relative);
            managed.TryGetValue(relative, out var saved);
            var expected = entry.Mod.sha256;
            if (relative.StartsWith("config/", StringComparison.Ordinal) &&
                string.Equals(saved, expected, StringComparison.OrdinalIgnoreCase))
                return Paths.Exists(target) && File.Exists(target);

            var actual = Current(target);
            if (string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase)) return true;
            if (actual == null || !IsMediaChatModPath(relative)) return false;
            return string.Equals(actual, saved, StringComparison.OrdinalIgnoreCase) ||
                (independentManaged.TryGetValue(relative, out var independent) &&
                 string.Equals(actual, independent, StringComparison.OrdinalIgnoreCase));
        });
    }

    internal static bool HasInstalledPack(string folder, IReadOnlyDictionary<string, string> managed,
        IReadOnlyDictionary<string, string> independentManaged = null)
    {
        folder = Paths.Local(folder);
        var files = managed
            .Where(file => file.Value != DeletedByUser && (independentManaged == null || !independentManaged.ContainsKey(file.Key)))
            .Select(file => Target(folder, file.Key)).ToArray();
        return files.Length > 0 && files.All(path => Paths.Exists(path) && File.Exists(path));
    }

    internal static bool IsMediaChatTracked(IReadOnlyDictionary<string, string> mediaChatManaged,
        IReadOnlyDictionary<string, string> packManaged) =>
        (mediaChatManaged != null && mediaChatManaged.ContainsKey(MediaChatModPath)) ||
        (packManaged != null && packManaged.ContainsKey(MediaChatModPath));

    internal static string DescribeMediaChatState(string folder,
        IReadOnlyDictionary<string, string> mediaChatManaged,
        IReadOnlyDictionary<string, string> packManaged, out bool installed)
    {
        folder = Paths.Local(folder);
        var target = Target(folder, MediaChatModPath);
        var current = Current(target);
        string saved = null;
        var fromMediaChat = mediaChatManaged != null && mediaChatManaged.TryGetValue(MediaChatModPath, out saved);
        if (!fromMediaChat)
            saved = packManaged != null && packManaged.TryGetValue(MediaChatModPath, out var packSaved) ? packSaved : null;
        var tracked = fromMediaChat || saved != null;
        if (tracked && saved == DeletedByUser)
        {
            installed = true;
            return "Удален вручную";
        }
        if (tracked && current == null)
        {
            installed = false;
            return "Файл отсутствует";
        }
        if (tracked && current != saved)
        {
            installed = true;
            return "Изменен вручную";
        }
        if (tracked)
        {
            installed = true;
            return fromMediaChat ? "Мод установлен" : "Установлен со сборкой";
        }
        if (current != null)
        {
            installed = true;
            return "Найден пользовательский файл";
        }
        installed = false;
        return "Мод не установлен";
    }

    internal static ExportAdoption PreviewExportAdoption(string folder, ExportReceipt receipt)
    {
        folder = Paths.Local(folder);
        if (receipt == null || !PackArchive.IsValidExportId(receipt.ExportId) ||
            !PackArchive.IsValidExportMarkerName(receipt.MarkerFileName) ||
            receipt.MarkerFileName != PackArchive.ExportMarkerPrefix + receipt.ExportId ||
            receipt.Files == null || receipt.Files.Count > MaxPackEntries)
            throw new InvalidDataException("Некорректная запись экспорта сборки.");
        var matched = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var preservedModified = 0;
        var missing = 0;
        foreach (var pair in receipt.Files)
        {
            if (string.IsNullOrEmpty(pair.Key) || string.IsNullOrEmpty(pair.Value) ||
                !Regex.IsMatch(pair.Value, @"\A[a-fA-F0-9]{64}\z"))
                throw new InvalidDataException("Некорректный файл или SHA-256 в записи экспорта.");
            var name = pair.Key.Substring(pair.Key.LastIndexOf('/') + 1);
            var isMod = pair.Key.StartsWith("mods/", StringComparison.Ordinal);
            var relative = RelativePath(new Mod { name = name, path = pair.Key }, isMod);
            var target = Target(folder, relative);
            var expected = pair.Value.ToLowerInvariant();
            if (!Paths.Exists(target) || !File.Exists(target))
            {
                missing++;
                continue;
            }
            if (string.Equals(Storage.Digest(target), expected, StringComparison.OrdinalIgnoreCase))
                matched[relative] = expected;
            else
                preservedModified++;
        }
        return new ExportAdoption(matched, preservedModified, missing);
    }

    internal static ExportAdoption AdoptExportReceipt(Storage storage, string folder, ExportReceipt receipt)
    {
        folder = Paths.Local(folder);
        if (storage.Managed(folder).Count > 0)
            throw new InvalidOperationException("В этой папке уже есть список управляемых файлов MediaChat.");
        var preview = PreviewExportAdoption(folder, receipt);
        var markerPath = Path.Combine(folder, receipt.MarkerFileName);
        if (!Paths.Exists(markerPath) || !File.Exists(markerPath))
            throw new FileNotFoundException("Маркер экспортированного архива MediaChat не найден.");
        if (preview.Matched.Count > 0)
            storage.Commit(folder, preview.Matched);
        if (receipt.OptionalGroupIds != null &&
            storage.LoadOptionalGroups(folder) == null)
            storage.RememberOptionalGroups(folder, receipt.OptionalGroupIds);
        Clean(markerPath);
        return preview;
    }

    private static string Target(string folder, string relative, bool inspectOtherJars = false)
    {
        var target = Path.GetFullPath(Path.Combine(folder, relative.Replace('/', Path.DirectorySeparatorChar)));
        var prefix = Path.GetFullPath(folder).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            throw new IOException("Путь файла вышел за пределы сборки.");
        var parent = Paths.Local(Path.GetDirectoryName(target), false);
        if (IsMediaChatModPath(relative) && Directory.Exists(parent))
        {
            string found = null;
            foreach (var path in Directory.EnumerateFiles(parent, "*.jar"))
            {
                if (!IsMediaChatModPath("mods/" + Path.GetFileName(path)))
                {
                    if (!inspectOtherJars) continue;
                    using var stream = File.OpenRead(Paths.LocalFile(path));
                    if (ReadMediaChatVersion(stream) == null) continue;
                }
                if (found != null) throw new IOException("В папке mods несколько копий MediaChat. Оставьте одну версию.");
                found = path;
            }
            if (found != null) return found;
        }
        return target;
    }

    private static bool Same(IReadOnlyDictionary<string, string> left, IReadOnlyDictionary<string, string> right) =>
        left.Count == right.Count && left.All(p => right.TryGetValue(p.Key, out var value) && value == p.Value);

    private static void Clean(string path)
    {
        try
        {
            Paths.Local(Path.GetDirectoryName(path), false);
            if (Paths.Exists(path)) File.Delete(path);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
