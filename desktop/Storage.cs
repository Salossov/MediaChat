using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;

namespace MediaChat;

public sealed class Session
{
    public string Token { get; set; }
    public string Folder { get; set; }
    public bool Automatic { get; set; }
}

public sealed class DesktopPreferences
{
    public bool AutomaticAppUpdates { get; set; }
    public bool? AutomaticPackUpdates { get; set; }
    public bool? AutomaticMediaChatUpdates { get; set; }
    public bool AllowLivePacks { get; set; }
    public string LauncherExe { get; set; }
    public string InstanceFolder { get; set; }
    public string Java21Path { get; set; }

    internal DesktopPreferences Copy() => (DesktopPreferences)MemberwiseClone();
}

[DataContract]
internal sealed class OptionalGroupSelection
{
    [DataMember]
    public string Folder { get; set; }
    [DataMember]
    public string[] GroupIds { get; set; }
}

internal sealed class Storage
{
    private readonly string root;
    private readonly byte[] entropy;
    private readonly string sessionPath;
    private readonly string preferencesPath;
    private readonly string exportReceiptsPath;
    private readonly string devicePath;
    internal string Root => root;
    internal string UpdaterRoot { get; }
    internal string DownloadRoot { get; }

    internal Storage(string root, string origin)
    {
        this.root = root;
        entropy = Encoding.UTF8.GetBytes("MediaChat/Desktop/v1/" + origin);
        var scope = Hash(entropy);
        sessionPath = Path.Combine(root, scope + ".session");
        preferencesPath = Path.Combine(root, scope + ".preferences");
        exportReceiptsPath = Path.Combine(root, scope + ".exports");
        devicePath = Path.Combine(root, scope + ".device");
        UpdaterRoot = Path.Combine(root, "updater", scope);
        DownloadRoot = Path.Combine(root, "downloads", scope);
    }

    internal static string PreferredOrigin(string root)
    {
        try
        {
            Paths.Local(root, false);
            var file = Path.Combine(root, "backend-address");
            if (!Paths.Exists(file) || new FileInfo(file).Length > 4096) return null;
            return Api.NormalizeOrigin(File.ReadAllText(file, Encoding.UTF8));
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is InvalidDataException)
        { return null; }
    }

    internal void RememberOrigin(string origin) =>
        Write(Path.Combine(root, "backend-address"), Encoding.UTF8.GetBytes(Api.NormalizeOrigin(origin)));

    internal static string PreferredLanguage(string root)
    {
        try
        {
            Paths.Local(root, false);
            var file = Path.Combine(root, "language");
            if (Paths.Exists(file) && new FileInfo(file).Length <= 16 && File.ReadAllText(file).Trim() == "en")
                return "en";
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException) { }
        return "ru";
    }

    internal void RememberLanguage(string language) =>
        Write(Path.Combine(root, "language"), Encoding.UTF8.GetBytes(language == "en" ? "en" : "ru"));

    internal DesktopPreferences LoadPreferences(bool automaticAppUpdatesForNew = false) =>
        Read<DesktopPreferences>(preferencesPath) ?? new() { AutomaticAppUpdates = automaticAppUpdatesForNew };
    internal void RememberPreferences(DesktopPreferences preferences) => Save(preferencesPath, preferences);

    internal string DeviceId()
    {
        if (Paths.Exists(devicePath) && new FileInfo(devicePath).Length <= 64 &&
            Guid.TryParseExact(File.ReadAllText(devicePath), "D", out var saved)) return saved.ToString();
        var id = Guid.NewGuid().ToString();
        Write(devicePath, Encoding.UTF8.GetBytes(id));
        return id;
    }

    private static string Hex(byte[] data) => BitConverter.ToString(data).Replace("-", "").ToLowerInvariant();
    private static string Hash(byte[] bytes)
    {
        using var sha = SHA256.Create();
        return Hex(sha.ComputeHash(bytes));
    }

    internal static string Digest(string path)
    {
        using var sha = SHA256.Create();
        using var file = File.OpenRead(path);
        return Hex(sha.ComputeHash(file));
    }

    private string Ledger(string folder) =>
        Path.Combine(root, Hash(Encoding.UTF8.GetBytes(Convert.ToBase64String(entropy) + "/" + folder.ToUpperInvariant())) + ".mods");

    private string MediaChatLedger(string folder)
    {
        var canonical = Path.GetFullPath(Paths.Local(folder))
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return Path.Combine(root, Hash(Encoding.UTF8.GetBytes(Convert.ToBase64String(entropy) + "/mediachat/" +
            canonical.ToUpperInvariant())) + ".mediachat");
    }

    private T Read<T>(string path) where T : class
    {
        Paths.Local(root, false);
        if (!Paths.Exists(path)) return null;
        return Json.Decode<T>(ProtectedData.Unprotect(File.ReadAllBytes(path), entropy, DataProtectionScope.CurrentUser));
    }

    private void Save<T>(string path, T value) =>
        Write(path, ProtectedData.Protect(Json.Encode(value), entropy, DataProtectionScope.CurrentUser));

    private void Write(string path, byte[] data)
    {
        Directory.CreateDirectory(Paths.Local(root, false));
        var temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(data, 0, data.Length);
                stream.Flush(true);
            }
            if (Paths.Exists(path)) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }
        finally { File.Delete(temp); }
    }

    internal Session Load() => Read<Session>(sessionPath);
    internal void Remember(Session session) => Save(sessionPath, session);
    internal void Forget()
    {
        Paths.Local(root, false);
        if (Paths.Exists(sessionPath)) File.Delete(sessionPath);
    }

    internal Dictionary<string, string> Managed(string folder)
    {
        var stored = Read<Dictionary<string, string>>(Ledger(folder)) ?? new();
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in stored)
            result[NormalizeLedgerKey(pair.Key)] = pair.Value;
        return result;
    }
    internal void Commit(string folder, Dictionary<string, string> files) => Save(Ledger(folder), files);

    internal Dictionary<string, string> MediaChatManaged(string folder)
    {
        var stored = Read<Dictionary<string, string>>(MediaChatLedger(folder)) ?? new();
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in stored)
            result[NormalizeLedgerKey(pair.Key)] = pair.Value;
        return result;
    }

    internal void CommitMediaChat(string folder, Dictionary<string, string> files) => Save(MediaChatLedger(folder), files);

    internal void CommitLivePacks(string folder, Dictionary<string, string> files, Func<string, bool> isLivePackPath)
    {
        var stored = Read<Dictionary<string, string>>(Ledger(folder)) ?? new();
        var result = stored.Where(pair => !isLivePackPath(NormalizeLedgerKey(pair.Key)))
            .ToDictionary(pair => pair.Key, pair => pair.Value);
        foreach (var pair in files)
            if (isLivePackPath(pair.Key)) result[pair.Key] = pair.Value;
        Commit(folder, result);
    }

    private static string NormalizeLedgerKey(string path) => path.IndexOf('/') < 0 && path.IndexOf('\\') < 0
        ? "mods/" + path : path.Replace('\\', '/');

    private string OptionalSelectionPath(string folder)
    {
        var canonical = Path.GetFullPath(Paths.Local(folder));
        return Path.Combine(root, Hash(Encoding.UTF8.GetBytes(Convert.ToBase64String(entropy) + "/optional/" +
            canonical.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant())) + ".optional");
    }

    internal string[] LoadOptionalGroups(string folder)
    {
        var path = OptionalSelectionPath(folder);
        var selection = Read<OptionalGroupSelection>(path);
        if (selection == null) return null;
        var canonical = Path.GetFullPath(Paths.Local(folder));
        if (!string.Equals(Path.GetFullPath(selection.Folder), canonical, StringComparison.OrdinalIgnoreCase) ||
            selection.GroupIds == null || selection.GroupIds.Length > 2048)
            throw new InvalidDataException("Сохраненный выбор дополнительных модов поврежден.");
        return selection.GroupIds;
    }

    internal void RememberOptionalGroups(string folder, string[] groupIds)
    {
        if (groupIds == null || groupIds.Length > 2048 || groupIds.Any(id => !OptionalMods.ValidGroupId(id)) ||
            groupIds.Distinct(StringComparer.OrdinalIgnoreCase).Count() != groupIds.Length)
            throw new InvalidDataException("Некорректный выбор групп модов.");
        var canonical = Path.GetFullPath(Paths.Local(folder));
        Save(OptionalSelectionPath(canonical), new OptionalGroupSelection
        {
            Folder = canonical,
            GroupIds = groupIds.OrderBy(id => id, StringComparer.Ordinal).ToArray()
        });
    }

    internal List<ExportReceipt> LoadExportReceipts() =>
        Read<List<ExportReceipt>>(exportReceiptsPath) ?? new List<ExportReceipt>();

    internal void RememberExportReceipt(ExportReceipt receipt)
    {
        if (receipt == null || !PackArchive.IsValidExportId(receipt.ExportId) ||
            !PackArchive.IsValidExportMarkerName(receipt.MarkerFileName) ||
            receipt.MarkerFileName != PackArchive.ExportMarkerPrefix + receipt.ExportId ||
            receipt.Files == null || receipt.Files.Count == 0 || receipt.Files.Count > Installer.MaxPackEntries)
            throw new InvalidDataException("Некорректная запись экспорта сборки.");
        if (receipt.OptionalGroupIds != null &&
            (receipt.OptionalGroupIds.Length > 2048 || receipt.OptionalGroupIds.Any(id => !OptionalMods.ValidGroupId(id))))
            throw new InvalidDataException("Некорректный список дополнительных модов в записи экспорта.");
        var list = LoadExportReceipts()
            .Where(existing => existing != null && !string.Equals(existing.ExportId, receipt.ExportId, StringComparison.OrdinalIgnoreCase))
            .ToList();
        list.Insert(0, receipt);
        if (list.Count > 32) list.RemoveRange(32, list.Count - 32);
        Save(exportReceiptsPath, list);
    }

    internal ExportReceipt FindMatchingExportReceipt(string folder)
    {
        folder = Paths.Local(folder);
        foreach (var receipt in LoadExportReceipts())
        {
            if (receipt == null || !PackArchive.IsValidExportId(receipt.ExportId) ||
                !PackArchive.IsValidExportMarkerName(receipt.MarkerFileName) ||
                receipt.MarkerFileName != PackArchive.ExportMarkerPrefix + receipt.ExportId ||
                receipt.Files == null)
                continue;
            var markerPath = Path.Combine(folder, receipt.MarkerFileName);
            try
            {
                if (Paths.Exists(markerPath) && File.Exists(markerPath))
                    return receipt;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        return null;
    }
}
