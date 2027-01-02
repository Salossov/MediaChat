using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal enum LauncherArchiveFormat
{
    None,
    PrismZip,
    MultiMcZip,
    ModrinthMrpack
}

internal static class LauncherFormats
{
    internal static LauncherArchiveFormat ForLauncher(LauncherOption launcher)
    {
        var name = Path.GetFileName(launcher?.ExecutablePath);
        if (string.IsNullOrEmpty(name)) return LauncherArchiveFormat.None;
        if (Profiles.IsPrismExecutable(name))
            return LauncherArchiveFormat.PrismZip;
        if (string.Equals(name, "MultiMC.exe", StringComparison.OrdinalIgnoreCase))
            return LauncherArchiveFormat.MultiMcZip;
        if (string.Equals(name, "Modrinth App.exe", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, "ModrinthApp.exe", StringComparison.OrdinalIgnoreCase))
            return LauncherArchiveFormat.ModrinthMrpack;
        return LauncherArchiveFormat.None;
    }

    internal static string Extension(LauncherArchiveFormat format) => format switch
    {
        LauncherArchiveFormat.PrismZip => ".zip",
        LauncherArchiveFormat.MultiMcZip => ".zip",
        LauncherArchiveFormat.ModrinthMrpack => ".mrpack",
        _ => null
    };

    internal static string DisplayName(LauncherArchiveFormat format) => format switch
    {
        LauncherArchiveFormat.PrismZip => "Prism Launcher",
        LauncherArchiveFormat.MultiMcZip => "MultiMC",
        LauncherArchiveFormat.ModrinthMrpack => "Modrinth App",
        _ => null
    };

    internal static string ImportInstructions(LauncherArchiveFormat format) => format switch
    {
        LauncherArchiveFormat.MultiMcZip =>
            "Полный архив сборки для MultiMC готов.\n\n" +
            "1. Откройте MultiMC.\n" +
            "2. Нажмите «Add Instance» («Добавить инстанс»).\n" +
            "3. Выберите «Import from zip» («Импорт из zip»).\n" +
            "4. Укажите созданный ZIP-файл и нажмите ОК.",
        LauncherArchiveFormat.ModrinthMrpack =>
            "Полный архив сборки для Modrinth App готов.\n\n" +
            "1. Откройте Modrinth App.\n" +
            "2. Нажмите «+» (создать инстанс).\n" +
            "3. Выберите «From file» («Из файла»).\n" +
            "4. Укажите созданный файл .mrpack и дождитесь импорта.",
        LauncherArchiveFormat.PrismZip =>
            "Prism откроет окно импорта инстанса Minecraft 1.21.1 с NeoForge. " +
            "После создания MediaChat установит файлы сборки.",
        _ =>
            "Выбранный лаунчер не поддерживает импорт архивов сборки. " +
            "Выберите папку игры и установите сборку напрямую."
    };
}

[DataContract]
public sealed class ModrinthIndex
{
    [DataMember] public int formatVersion { get; set; }
    [DataMember] public string game { get; set; }
    [DataMember] public string versionId { get; set; }
    [DataMember] public string name { get; set; }
    [DataMember] public string summary { get; set; }
    [DataMember] public ModrinthIndexFile[] files { get; set; }
    [DataMember] public Dictionary<string, string> dependencies { get; set; }
}

[DataContract]
public sealed class ModrinthIndexFile { }

[DataContract]
internal sealed class ExportReceipt
{
    [DataMember] public string ExportId { get; set; }
    [DataMember] public string MarkerFileName { get; set; }
    [DataMember] public string PackVersion { get; set; }
    [DataMember] public string[] OptionalGroupIds { get; set; }
    [DataMember] public Dictionary<string, string> Files { get; set; }
}

internal sealed class ExportedArchive
{
    internal string Path { get; }
    internal string ExportId { get; }
    internal string MarkerFileName { get; }
    internal string PackVersion { get; }
    internal string[] OptionalGroupIds { get; }
    internal Dictionary<string, string> Files { get; }

    internal ExportedArchive(string path, string exportId, string markerFileName, string packVersion,
        string[] optionalGroupIds, Dictionary<string, string> files)
    {
        Path = path;
        ExportId = exportId;
        MarkerFileName = markerFileName;
        PackVersion = packVersion;
        OptionalGroupIds = optionalGroupIds ?? Array.Empty<string>();
        Files = files;
    }

    internal ExportReceipt ToReceipt() => new()
    {
        ExportId = ExportId,
        MarkerFileName = MarkerFileName,
        PackVersion = PackVersion,
        OptionalGroupIds = OptionalGroupIds,
        Files = new Dictionary<string, string>(Files, StringComparer.OrdinalIgnoreCase)
    };
}

internal sealed class ExportAdoption
{
    internal Dictionary<string, string> Matched { get; }
    internal int PreservedModified { get; }
    internal int Missing { get; }

    internal ExportAdoption(Dictionary<string, string> matched, int preservedModified, int missing)
    {
        Matched = matched;
        PreservedModified = preservedModified;
        Missing = missing;
    }
}

internal static class PackArchive
{
    internal const string MinecraftVersion = LoaderCompatibility.MinecraftVersion;
    internal const string NeoForgeVersion = LoaderCompatibility.NeoForgeVersion;
    internal const string ExportMarkerPrefix = ".mediachat-export-";
    private static readonly Regex ExportIdPattern = new(@"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    private static readonly Regex ExportMarkerPattern = new(@"\A\.mediachat-export-[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    internal static bool IsValidNeoForgeVersion(string version) =>
        LoaderCompatibility.IsValidNeoForgeVersion(version);

    internal static string ResolveNeoForgeVersion(Pack pack) => ResolveNeoForgeVersion(pack?.neoForgeVersion);

    internal static string ResolveNeoForgeVersion(string version) =>
        string.IsNullOrEmpty(version) ? NeoForgeVersion : version;

    internal static bool IsValidExportId(string exportId) =>
        exportId != null && ExportIdPattern.IsMatch(exportId);

    internal static bool IsValidExportMarkerName(string name) =>
        name != null && ExportMarkerPattern.IsMatch(name);

    internal static string NewExportId()
    {
        var bytes = new byte[32];
        using (var rng = RandomNumberGenerator.Create())
        {
            rng.GetBytes(bytes);
        }
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    internal static string SanitizeFileSegment(string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return "pack";
        var builder = new StringBuilder(Math.Min(value.Length, 48));
        foreach (var ch in value)
        {
            if (builder.Length >= 48) break;
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
                (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-')
                builder.Append(ch);
            else if (builder.Length > 0 && builder[builder.Length - 1] != '-')
                builder.Append('-');
        }
        var result = builder.ToString().Trim('.', '-', '_');
        return result.Length == 0 ? "pack" : result;
    }

    internal static void WriteMmcMetadata(ZipArchive archive, string javaPath, string neoForgeVersion = null)
    {
        var resolvedNeoForge = ResolveNeoForgeVersion(neoForgeVersion);
        if (!IsValidNeoForgeVersion(resolvedNeoForge))
            throw new InvalidDataException("Некорректная версия NeoForge для mmc-pack.json.");
        using (var metadata = archive.CreateEntry("mmc-pack.json").Open())
        {
            var json = Json.Encode(new MmcPackManifest
            {
                formatVersion = 1,
                components = new[]
                {
                    new MmcPackComponent { uid = "net.minecraft", version = MinecraftVersion, important = true },
                    new MmcPackComponent { uid = "net.neoforged", version = resolvedNeoForge, important = false }
                }
            });
            metadata.Write(json, 0, json.Length);
        }
        using (var settings = new StreamWriter(archive.CreateEntry("instance.cfg").Open(), new UTF8Encoding(false)))
        {
            settings.Write("InstanceType=OneSix\nname=MediaChat\n");
            if (javaPath != null)
            {
                var java = Paths.LocalFile(javaPath).Replace('\\', '/');
                if (!java.Any(char.IsControl))
                    settings.Write($"OverrideJavaLocation=true\nAutomaticJava=false\nJavaPath={java}\n");
            }
        }
    }

    internal static async Task<ExportedArchive> BuildAsync(LauncherArchiveFormat format, string outputPath, Pack pack,
        Api api, string token, string javaPath, CancellationToken ct, Action<OperationProgress> onProgress = null,
        string[] optionalGroupIds = null)
    {
        if (format != LauncherArchiveFormat.MultiMcZip && format != LauncherArchiveFormat.ModrinthMrpack)
            throw new NotSupportedException("Этот формат архива не поддерживается.");
        Installer.Validate(pack);
        var entries = pack.mods.Select(mod => (Mod: mod, IsMod: true, Relative: Installer.RelativePath(mod, true)))
            .Concat((pack.files ?? Array.Empty<Mod>()).Select(file => (Mod: file, IsMod: false, Relative: Installer.RelativePath(file, false))))
            .ToList();
        if (entries.Count == 0)
            throw new InvalidDataException("В наборе нет файлов для создания архива.");

        outputPath = Paths.Local(outputPath, false);
        var parent = Path.GetDirectoryName(outputPath);
        Paths.Local(parent, false);
        Directory.CreateDirectory(parent);
        Paths.Local(parent);

        var exportId = NewExportId();
        var markerFileName = ExportMarkerPrefix + exportId;
        var filesMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var totalBytes = entries.Sum(entry => entry.Mod.size);
        var totalFiles = entries.Count;
        var tempArchive = Path.Combine(parent, ".mediachat-archive-" + Guid.NewGuid().ToString("N") + ".tmp");
        var completed = false;
        try
        {
            using (var archiveStream = new FileStream(tempArchive, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536))
            using (var archive = new ZipArchive(archiveStream, ZipArchiveMode.Create))
            using (var zipGate = new SemaphoreSlim(1, 1))
            {
                var neoForgeVersion = ResolveNeoForgeVersion(pack);
                if (format == LauncherArchiveFormat.MultiMcZip)
                    WriteMmcMetadata(archive, javaPath, neoForgeVersion);
                else
                    WriteModrinthIndex(archive, pack.version, neoForgeVersion);

                var prefix = format == LauncherArchiveFormat.MultiMcZip ? ".minecraft/" : "overrides/";
                archive.CreateEntry(prefix + markerFileName);

                var tracker = new DownloadProgressTracker(onProgress, totalBytes, totalFiles);
                var modEntries = entries.Where(entry => entry.IsMod).ToList();
                var fileEntries = entries.Where(entry => !entry.IsMod).ToList();

                async Task WriteEntryAsync((Mod Mod, bool IsMod, string Relative) entry, CancellationToken workerCt)
                {
                    var tempEntry = Path.Combine(parent, ".mediachat-entry-" + Guid.NewGuid().ToString("N") + ".tmp");
                    var handle = tracker.Start(entry.Mod);
                    var entryDone = false;
                    try
                    {
                        using (var staging = new FileStream(tempEntry, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, true))
                        {
                            await api.Download(entry.Mod, token, staging, workerCt,
                                fileBytes => tracker.SetBytes(handle, fileBytes, entry.Mod.size),
                                source => tracker.SetSource(handle, source)).ConfigureAwait(false);
                            staging.Flush(true);
                            VerifyStream(staging, entry.Mod);
                            var installedPath = Installer.InstalledPath(entry.Relative, staging);
                            staging.Position = 0;

                            await zipGate.WaitAsync(workerCt).ConfigureAwait(false);
                            try
                            {
                                workerCt.ThrowIfCancellationRequested();
                                var alreadyCompressed = entry.IsMod || entry.Relative.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
                                var zipEntry = archive.CreateEntry(prefix + installedPath,
                                    alreadyCompressed ? CompressionLevel.NoCompression : CompressionLevel.Fastest);
                                using (var entryStream = zipEntry.Open())
                                {
                                    await staging.CopyToAsync(entryStream, 65536, workerCt).ConfigureAwait(false);
                                }
                                filesMap[entry.Relative] = entry.Mod.sha256.ToLowerInvariant();
                            }
                            finally
                            {
                                zipGate.Release();
                            }
                        }
                        tracker.Complete(handle, entry.Mod.size);
                        entryDone = true;
                    }
                    finally
                    {
                        if (!entryDone) tracker.Cancel(handle);
                        TryDelete(tempEntry);
                    }
                }

                if (modEntries.Count > 0)
                {
                    tracker.BeginStage(DownloadProgressTracker.ModsStage, modEntries.Count);
                    await ParallelDownload.RunAsync(modEntries, Installer.MaxParallelDownloads, ct, WriteEntryAsync)
                        .ConfigureAwait(false);
                }
                if (fileEntries.Count > 0)
                {
                    tracker.BeginStage(DownloadProgressTracker.OtherFilesStage, fileEntries.Count);
                    await ParallelDownload.RunAsync(fileEntries, Installer.MaxParallelDownloads, ct, WriteEntryAsync)
                        .ConfigureAwait(false);
                }
            }
            ct.ThrowIfCancellationRequested();
            Paths.Local(parent);
            File.Move(tempArchive, outputPath);
            completed = true;
            return new ExportedArchive(outputPath, exportId, markerFileName, pack.version, optionalGroupIds, filesMap);
        }
        finally
        {
            if (!completed) TryDelete(tempArchive);
        }
    }

    private static void WriteModrinthIndex(ZipArchive archive, string version, string neoForgeVersion)
    {
        var resolvedNeoForge = ResolveNeoForgeVersion(neoForgeVersion);
        if (!IsValidNeoForgeVersion(resolvedNeoForge))
            throw new InvalidDataException("Некорректная версия NeoForge для modrinth.index.json.");
        using var stream = archive.CreateEntry("modrinth.index.json").Open();
        var json = Json.Encode(new ModrinthIndex
        {
            formatVersion = 1,
            game = "minecraft",
            versionId = version,
            name = "MediaChat",
            summary = "Сборка MediaChat",
            files = Array.Empty<ModrinthIndexFile>(),
            dependencies = new Dictionary<string, string>
            {
                ["minecraft"] = MinecraftVersion,
                ["neoforge"] = resolvedNeoForge
            }
        });
        stream.Write(json, 0, json.Length);
    }

    private static void VerifyStream(Stream stream, Mod mod)
    {
        if (stream.Length != mod.size)
            throw new InvalidDataException("Размер не совпал для " + mod.name);
        stream.Position = 0;
        using var sha = SHA256.Create();
        var actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
        if (!string.Equals(actual, mod.sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("SHA-256 не совпал для " + mod.name);
    }

    private static void TryDelete(string path)
    {
        try
        {
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Paths.Local(dir, false);
            if (Paths.Exists(path)) File.Delete(path);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
