using System;
using System.Collections.Generic;
using System.Globalization;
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
        if (string.Equals(name, "prismlauncher.exe", StringComparison.OrdinalIgnoreCase))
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

internal sealed class OperationProgress
{
    internal bool IsIndeterminate { get; }
    internal double Percent { get; }
    internal long CompletedBytes { get; }
    internal long TotalBytes { get; }
    internal int CompletedItems { get; }
    internal int TotalItems { get; }
    internal string Detail { get; }

    private OperationProgress(bool isIndeterminate, double percent, long completedBytes, long totalBytes,
        int completedItems, int totalItems, string detail)
    {
        IsIndeterminate = isIndeterminate;
        Percent = percent;
        CompletedBytes = completedBytes;
        TotalBytes = totalBytes;
        CompletedItems = completedItems;
        TotalItems = totalItems;
        Detail = detail ?? "";
    }

    internal static OperationProgress Indeterminate(string detail = null) =>
        new(true, 0, 0, 0, 0, 0, detail);

    internal static OperationProgress Bytes(long completedBytes, long totalBytes,
        int completedItems = 0, int totalItems = 0, string detail = null)
    {
        if (totalBytes <= 0) return Indeterminate(detail);
        var clamped = completedBytes < 0 ? 0 : completedBytes > totalBytes ? totalBytes : completedBytes;
        var percent = (double)clamped / totalBytes * 100.0;
        var text = detail ?? FormatBytesSummary(clamped, totalBytes, completedItems, totalItems);
        return new OperationProgress(false, percent, clamped, totalBytes, completedItems, totalItems, text);
    }

    internal static OperationProgress Items(int completedItems, int totalItems, string detail = null)
    {
        if (totalItems <= 0) return Indeterminate(detail);
        var clamped = completedItems < 0 ? 0 : completedItems > totalItems ? totalItems : completedItems;
        var percent = (double)clamped / totalItems * 100.0;
        var text = detail ?? $"{Math.Round(percent)}% · {clamped} / {totalItems}";
        return new OperationProgress(false, percent, 0, 0, clamped, totalItems, text);
    }

    internal static string FormatBytesSummary(long completed, long total, int completedItems, int totalItems)
    {
        var percent = total > 0 ? (int)Math.Round(Math.Min(1.0, Math.Max(0.0, (double)completed / total)) * 100.0) : 0;
        var size = $"{FormatBytes(completed)} / {FormatBytes(total)}";
        return totalItems > 0 ? $"{percent}% · {size} · {completedItems}/{totalItems}" : $"{percent}% · {size}";
    }

    internal static string FormatBytes(long bytes)
    {
        var culture = CultureInfo.GetCultureInfo("ru-RU");
        if (bytes < 1024) return bytes.ToString(culture) + " Б";
        if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.#", culture) + " КБ";
        if (bytes < 1024L * 1024 * 1024) return (bytes / (1024.0 * 1024.0)).ToString("0.#", culture) + " МБ";
        return (bytes / (1024.0 * 1024.0 * 1024.0)).ToString("0.##", culture) + " ГБ";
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
    internal const string MinecraftVersion = "1.21.1";
    internal const string NeoForgeVersion = "21.1.268";
    internal const string ExportMarkerPrefix = ".mediachat-export-";
    private static readonly Regex ExportIdPattern = new(@"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    private static readonly Regex ExportMarkerPattern = new(@"\A\.mediachat-export-[a-f0-9]{64}\z", RegexOptions.CultureInvariant);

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

    internal static void WriteMmcMetadata(ZipArchive archive, string javaPath)
    {
        using (var metadata = archive.CreateEntry("mmc-pack.json").Open())
        {
            var json = Json.Encode(new MmcPackManifest
            {
                formatVersion = 1,
                components = new[]
                {
                    new MmcPackComponent { uid = "net.minecraft", version = MinecraftVersion, important = true },
                    new MmcPackComponent { uid = "net.neoforged", version = NeoForgeVersion, important = false }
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
        var stagingFile = Path.Combine(parent, ".mediachat-entry-" + Guid.NewGuid().ToString("N") + ".tmp");
        var completed = false;
        try
        {
            onProgress?.Invoke(OperationProgress.Bytes(0, totalBytes, 0, totalFiles));
            using (var archiveStream = new FileStream(tempArchive, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536))
            using (var archive = new ZipArchive(archiveStream, ZipArchiveMode.Create))
            {
                if (format == LauncherArchiveFormat.MultiMcZip)
                    WriteMmcMetadata(archive, javaPath);
                else
                    WriteModrinthIndex(archive, pack.version);

                var prefix = format == LauncherArchiveFormat.MultiMcZip ? ".minecraft/" : "overrides/";
                archive.CreateEntry(prefix + markerFileName);
                long completedBytes = 0;
                int completedFiles = 0;

                using (var staging = new FileStream(stagingFile, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, true))
                {
                    foreach (var entry in entries)
                    {
                        ct.ThrowIfCancellationRequested();
                        staging.SetLength(0);
                        staging.Position = 0;
                        var baseBytes = completedBytes;
                        var currentFiles = completedFiles;
                        await api.Download(entry.Mod, token, staging, ct,
                            fileBytes => onProgress?.Invoke(OperationProgress.Bytes(baseBytes + fileBytes, totalBytes, currentFiles, totalFiles)))
                            .ConfigureAwait(false);
                        staging.Flush(true);
                        VerifyStream(staging, entry.Mod);
                        staging.Position = 0;

                        var zipEntry = archive.CreateEntry(prefix + entry.Relative, CompressionLevel.Optimal);
                        using (var entryStream = zipEntry.Open())
                        {
                            await staging.CopyToAsync(entryStream, 65536, ct).ConfigureAwait(false);
                        }
                        filesMap[entry.Relative] = entry.Mod.sha256.ToLowerInvariant();
                        completedBytes += entry.Mod.size;
                        completedFiles++;
                        onProgress?.Invoke(OperationProgress.Bytes(completedBytes, totalBytes, completedFiles, totalFiles));
                    }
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
            TryDelete(stagingFile);
            if (!completed) TryDelete(tempArchive);
        }
    }

    private static void WriteModrinthIndex(ZipArchive archive, string version)
    {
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
                ["neoforge"] = NeoForgeVersion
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
