using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

public sealed class SelfUpdateKey
{
    public string id { get; set; }
    public string x { get; set; }
    public string y { get; set; }

    public SelfUpdateKey() { }

    public SelfUpdateKey(string id, string x, string y)
    {
        this.id = id;
        this.x = x;
        this.y = y;
    }
}

public sealed class SelfUpdateMetadata
{
    public string channel { get; set; }
    public string version { get; set; }
    public string minVersion { get; set; }
    public string fileName { get; set; }
    public long size { get; set; }
    public string sha256 { get; set; }
    public string url { get; set; }
    public string publishedAt { get; set; }
    public string expiresAt { get; set; }
    public string notes { get; set; }
}

public sealed class SelfUpdateEnvelope
{
    public string format { get; set; }
    public string keyId { get; set; }
    public string algorithm { get; set; }
    public string signature { get; set; }
    public SelfUpdateMetadata metadata { get; set; }
}

public sealed class SelfUpdateState
{
    public string lastVersion { get; set; }
    public string lastSha256 { get; set; }
    public string lastPublishedAt { get; set; }
    public string pendingVersion { get; set; }
    public string pendingSha256 { get; set; }
    public string lastStatus { get; set; }
    public string updatedAt { get; set; }
}

public sealed class SelfUpdatePlan
{
    public int parentPid { get; set; }
    public string targetPath { get; set; }
    public string targetOldSha256 { get; set; }
    public string stagedPath { get; set; }
    public string expectedNewSha256 { get; set; }
    public long expectedNewSize { get; set; }
    public string targetVersion { get; set; }
    public string expectedChannel { get; set; }
    public string currentVersion { get; set; }
    public string manifestPath { get; set; }
    public string statePath { get; set; }
    public bool relaunch { get; set; }
    public int healthTimeoutSeconds { get; set; }
}

internal enum SelfUpdateStatus
{
    Disabled,
    UpToDate,
    Staged,
    Applied,
    RolledBack
}

internal sealed class SelfUpdateResult
{
    internal SelfUpdateStatus Status { get; }
    internal string Message { get; }
    internal SelfUpdateEnvelope Envelope { get; }
    internal string StagedPath { get; }
    internal string PlanPath { get; }

    internal SelfUpdateResult(SelfUpdateStatus status, string message, SelfUpdateEnvelope envelope = null,
        string stagedPath = null, string planPath = null)
    {
        Status = status;
        Message = message;
        Envelope = envelope;
        StagedPath = stagedPath;
        PlanPath = planPath;
    }
}

internal sealed class SelfUpdateException : Exception
{
    internal SelfUpdateException(string message) : base(message) { }
    internal SelfUpdateException(string message, Exception inner) : base(message, inner) { }
}

internal static class SelfUpdateTrust
{
    internal static readonly SelfUpdateKey[] PinnedKeys = LoadKeys();

    private static SelfUpdateKey[] LoadKeys()
    {
        using var resource = typeof(SelfUpdateTrust).Assembly.GetManifestResourceStream("MediaChat.UpdatePublicKey");
        if (resource == null) return Array.Empty<SelfUpdateKey>();
        using var reader = new StreamReader(resource, Encoding.UTF8);
        var key = Json.Decode<SelfUpdateKey>(Encoding.UTF8.GetBytes(reader.ReadToEnd()));
        key.id = SelfUpdateVerifier.ComputeKeyId(key.x, key.y);
        return new[] { key };
    }
}

internal static class SelfUpdateCodec
{
    private static readonly UTF8Encoding Utf8 = new(false);

    internal static byte[] Utf8Bytes(string value) => Utf8.GetBytes(value ?? "");

    internal static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    internal static byte[] Base64UrlDecode(string value, int expectedLength = -1)
    {
        if (string.IsNullOrEmpty(value) || !Regex.IsMatch(value, @"\A[A-Za-z0-9_-]+\z"))
            throw new SelfUpdateException("Некорректная кодировка подписи или ключа обновления.");
        int mod = value.Length % 4;
        if (mod == 1) throw new SelfUpdateException("Некорректная длина base64url.");
        string padded = value.Replace('-', '+').Replace('_', '/');
        if (mod == 2) padded += "==";
        else if (mod == 3) padded += "=";
        byte[] bytes;
        try { bytes = Convert.FromBase64String(padded); }
        catch (FormatException ex) { throw new SelfUpdateException("Не удалось декодировать base64url.", ex); }
        if (expectedLength >= 0 && bytes.Length != expectedLength)
            throw new SelfUpdateException("Некорректная длина поля подписи или ключа.");
        if (!string.Equals(Base64UrlEncode(bytes), value, StringComparison.Ordinal))
            throw new SelfUpdateException("Неканоничная кодировка base64url.");
        return bytes;
    }

    internal static string Sha256Hex(byte[] bytes)
    {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    internal static string FileSha256Hex(string path)
    {
        using var sha = SHA256.Create();
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
    }

    internal static void WriteAtomic(string path, byte[] data)
    {
        var dir = Path.GetDirectoryName(Paths.Local(path, false));
        Directory.CreateDirectory(dir);
        Paths.Local(dir);
        var temp = Path.Combine(dir, ".mediachat-" + Guid.NewGuid().ToString("N") + ".tmp");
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
        finally
        {
            TryDelete(temp);
        }
    }

    internal static void TryDelete(string path)
    {
        if (string.IsNullOrEmpty(path)) return;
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

internal static class SelfUpdateVerifier
{
    internal const string FormatId = "mediachat-desktop-update-v1";
    internal const string AlgorithmId = "ECDSA-P256-SHA256";
    internal const string ExpectedFileName = "MediaChat.exe";
    internal const long MaxArtifactBytes = 256L * 1024 * 1024;
    internal const int MaxManifestBytes = 64 * 1024;
    internal const int MaxNotesBytes = 4000;
    private static readonly TimeSpan MaxClockSkew = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan MaxValidityWindow = TimeSpan.FromDays(180);
    private static readonly Regex ChannelPattern = new(@"\A[a-z0-9-]{1,32}\z", RegexOptions.CultureInvariant);
    private static readonly Regex Hex64Lower = new(@"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    private static readonly Regex VersionPattern = new(@"\A\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d{1,5})?\z", RegexOptions.CultureInvariant);
    private static readonly Regex UtcIsoPattern = new(@"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z\z", RegexOptions.CultureInvariant);

    internal static string ComputeKeyId(string xBase64Url, string yBase64Url)
    {
        SelfUpdateCodec.Base64UrlDecode(xBase64Url, 32);
        SelfUpdateCodec.Base64UrlDecode(yBase64Url, 32);
        return SelfUpdateCodec.Sha256Hex(SelfUpdateCodec.Utf8Bytes("ecdsa-p256:" + xBase64Url + ":" + yBase64Url));
    }

    internal static Version ParseStrictVersion(string value)
    {
        if (string.IsNullOrEmpty(value) || !VersionPattern.IsMatch(value))
            throw new SelfUpdateException("Некорректный формат версии обновления.");
        var parts = value.Split('.');
        int major = int.Parse(parts[0], CultureInfo.InvariantCulture);
        int minor = int.Parse(parts[1], CultureInfo.InvariantCulture);
        int build = int.Parse(parts[2], CultureInfo.InvariantCulture);
        int revision = parts.Length == 4 ? int.Parse(parts[3], CultureInfo.InvariantCulture) : 0;
        return new Version(major, minor, build, revision);
    }

    internal static DateTimeOffset ParseStrictUtc(string value)
    {
        if (string.IsNullOrEmpty(value) || !UtcIsoPattern.IsMatch(value))
            throw new SelfUpdateException("Некорректный формат даты в метаданных обновления.");
        if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsed))
            throw new SelfUpdateException("Не удалось разобрать дату в метаданных обновления.");
        return parsed;
    }

    internal static byte[] CanonicalPayload(SelfUpdateMetadata metadata, string keyId)
    {
        if (metadata == null) throw new SelfUpdateException("Отсутствуют метаданные обновления.");
        var notesEncoded = SelfUpdateCodec.Base64UrlEncode(SelfUpdateCodec.Utf8Bytes(metadata.notes ?? ""));
        var text = string.Join("\n",
            FormatId,
            "channel=" + (metadata.channel ?? ""),
            "version=" + (metadata.version ?? ""),
            "minVersion=" + (metadata.minVersion ?? ""),
            "keyId=" + (keyId ?? ""),
            "fileName=" + (metadata.fileName ?? ""),
            "size=" + metadata.size.ToString(CultureInfo.InvariantCulture),
            "sha256=" + (metadata.sha256 ?? ""),
            "url=" + (metadata.url ?? ""),
            "publishedAt=" + (metadata.publishedAt ?? ""),
            "expiresAt=" + (metadata.expiresAt ?? ""),
            "notes=" + notesEncoded);
        return SelfUpdateCodec.Utf8Bytes(text);
    }

    internal static SelfUpdateMetadata VerifyEnvelopeJson(byte[] jsonBytes,
        IReadOnlyCollection<SelfUpdateKey> trustedKeys, string expectedChannel,
        Version currentVersion, DateTimeOffset now, out SelfUpdateEnvelope envelope,
        bool allowEqualVersion = false, DateTimeOffset? minPublishedAt = null)
    {
        if (jsonBytes == null || jsonBytes.Length == 0 || jsonBytes.Length > MaxManifestBytes)
            throw new SelfUpdateException("Некорректный размер файла метаданных обновления.");
        try { envelope = Json.Decode<SelfUpdateEnvelope>(jsonBytes); }
        catch (Exception ex) { throw new SelfUpdateException("Не удалось разобрать JSON метаданных обновления.", ex); }
        return VerifyEnvelope(envelope, trustedKeys, expectedChannel, currentVersion, now, allowEqualVersion, minPublishedAt);
    }

    internal static SelfUpdateMetadata VerifyEnvelope(SelfUpdateEnvelope envelope,
        IReadOnlyCollection<SelfUpdateKey> trustedKeys, string expectedChannel,
        Version currentVersion, DateTimeOffset now,
        bool allowEqualVersion = false, DateTimeOffset? minPublishedAt = null)
    {
        if (trustedKeys == null || trustedKeys.Count == 0)
            throw new SelfUpdateException("Доверенный ключ обновлений не настроен. Автообновление приложения отключено.");
        if (string.IsNullOrEmpty(expectedChannel) || !ChannelPattern.IsMatch(expectedChannel))
            throw new SelfUpdateException("Некорректный канал обновлений.");
        if (currentVersion == null)
            throw new SelfUpdateException("Не определена текущая версия приложения.");
        if (envelope == null || envelope.metadata == null)
            throw new SelfUpdateException("Сервер вернул пустые метаданные обновления.");
        if (!string.Equals(envelope.format, FormatId, StringComparison.Ordinal))
            throw new SelfUpdateException("Неподдерживаемый формат метаданных обновления.");
        if (!string.Equals(envelope.algorithm, AlgorithmId, StringComparison.Ordinal))
            throw new SelfUpdateException("Неподдерживаемый алгоритм подписи обновления.");
        if (string.IsNullOrEmpty(envelope.keyId) || !Hex64Lower.IsMatch(envelope.keyId))
            throw new SelfUpdateException("Некорректный идентификатор ключа подписи.");

        SelfUpdateKey key = null;
        foreach (var candidate in trustedKeys)
        {
            if (candidate == null || string.IsNullOrEmpty(candidate.x) || string.IsNullOrEmpty(candidate.y))
                continue;
            var derivedId = ComputeKeyId(candidate.x, candidate.y);
            if (!string.IsNullOrEmpty(candidate.id) && !string.Equals(candidate.id, derivedId, StringComparison.Ordinal))
                throw new SelfUpdateException("Конфигурация доверенного ключа повреждена.");
            if (string.Equals(derivedId, envelope.keyId, StringComparison.Ordinal))
            {
                key = candidate;
                break;
            }
        }
        if (key == null)
            throw new SelfUpdateException("Ключ подписи обновления не входит в список доверенных.");

        var signature = SelfUpdateCodec.Base64UrlDecode(envelope.signature, 64);
        var meta = envelope.metadata;
        if (string.IsNullOrEmpty(meta.channel) || !string.Equals(meta.channel, expectedChannel, StringComparison.Ordinal))
            throw new SelfUpdateException("Канал в метаданных обновления не совпадает с ожидаемым.");
        var targetVersion = ParseStrictVersion(meta.version);
        if (!string.IsNullOrEmpty(meta.minVersion))
        {
            var minVersion = ParseStrictVersion(meta.minVersion);
            if (NormalizeVersion(currentVersion) < NormalizeVersion(minVersion))
                throw new SelfUpdateException("Текущая версия устарела для автоматического обновления. Требуется ручная установка.");
        }
        if (!string.Equals(meta.fileName, ExpectedFileName, StringComparison.Ordinal))
            throw new SelfUpdateException("Недопустимое имя файла в метаданных обновления.");
        if (meta.size <= 0 || meta.size > MaxArtifactBytes)
            throw new SelfUpdateException("Некорректный размер файла в метаданных обновления.");
        if (string.IsNullOrEmpty(meta.sha256) || !Hex64Lower.IsMatch(meta.sha256))
            throw new SelfUpdateException("Некорректный SHA-256 в метаданных обновления.");
        if (!string.Equals(meta.url, "/api/updater/files/" + meta.sha256, StringComparison.Ordinal))
            throw new SelfUpdateException("Некорректный адрес загрузки в метаданных обновления.");
        if (meta.notes != null)
        {
            if (SelfUpdateCodec.Utf8Bytes(meta.notes).Length > MaxNotesBytes ||
                meta.notes.Any(ch => char.IsControl(ch) && ch != '\n' && ch != '\r'))
                throw new SelfUpdateException("Некорректное описание изменений в метаданных обновления.");
        }

        var publishedAt = ParseStrictUtc(meta.publishedAt);
        var expiresAt = ParseStrictUtc(meta.expiresAt);
        if (expiresAt <= publishedAt || expiresAt - publishedAt > MaxValidityWindow)
            throw new SelfUpdateException("Некорректный срок действия метаданных обновления.");
        if (publishedAt > now + MaxClockSkew)
            throw new SelfUpdateException("Дата публикации обновления находится в будущем.");
        if (expiresAt <= now)
            throw new SelfUpdateException("Срок действия метаданных обновления истек.");

        var payload = CanonicalPayload(meta, envelope.keyId);
        var ecParams = new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            Q = new ECPoint
            {
                X = SelfUpdateCodec.Base64UrlDecode(key.x, 32),
                Y = SelfUpdateCodec.Base64UrlDecode(key.y, 32)
            }
        };
        using (var ecdsa = ECDsa.Create(ecParams))
        {
            if (!ecdsa.VerifyData(payload, signature, HashAlgorithmName.SHA256))
                throw new SelfUpdateException("Подпись метаданных обновления не прошла проверку.");
        }

        var normalizedCurrent = NormalizeVersion(currentVersion);
        var normalizedTarget = NormalizeVersion(targetVersion);
        if (normalizedTarget < normalizedCurrent)
            throw new SelfUpdateException("Откат на более старую версию заблокирован.");
        if (!allowEqualVersion && normalizedTarget == normalizedCurrent)
            throw new SelfUpdateException("Версия обновления не новее текущей.");
        if (minPublishedAt.HasValue && publishedAt < minPublishedAt.Value)
            throw new SelfUpdateException("Обнаружен повтор более старых метаданных обновления.");

        return meta;
    }

    internal static Version NormalizeVersion(Version v) =>
        new(v.Major, v.Minor, v.Build < 0 ? 0 : v.Build, v.Revision < 0 ? 0 : v.Revision);

    internal static void VerifyFile(string path, long expectedSize, string expectedSha256)
    {
        if (string.IsNullOrEmpty(expectedSha256) || !Hex64Lower.IsMatch(expectedSha256))
            throw new SelfUpdateException("Некорректный ожидаемый SHA-256.");
        var local = Paths.Local(path, false);
        if (!Paths.Exists(local) || !File.Exists(local))
            throw new SelfUpdateException("Файл обновления не найден.");
        var info = new FileInfo(local);
        if (info.Length != expectedSize)
            throw new SelfUpdateException("Размер файла обновления не совпадает с подписанными метаданными.");
        var actual = SelfUpdateCodec.FileSha256Hex(local);
        if (!string.Equals(actual, expectedSha256, StringComparison.Ordinal))
            throw new SelfUpdateException("SHA-256 файла обновления не совпадает с подписанными метаданными.");
    }
}

internal static class SelfUpdateApplier
{
    internal const string ApplyArg = "--apply-self-update";
    internal const string ProbeArg = "--self-update-probe";
    internal const string BackgroundArg = "--background";

    internal static bool TryHandleCommandLine(string[] args,
        IReadOnlyCollection<SelfUpdateKey> trustedKeys = null, Func<DateTimeOffset> clock = null)
    {
        if (args == null || args.Length == 0) return false;
        if (string.Equals(args[0], ProbeArg, StringComparison.Ordinal) && args.Length == 2)
        {
            SignalProbe(args[1]);
            return true;
        }
        if (string.Equals(args[0], ApplyArg, StringComparison.Ordinal) &&
            (args.Length == 2 || args.Length == 3 && args[2] == BackgroundArg))
        {
            var planPath = Paths.Local(args[1], false);
            if (!Paths.Exists(planPath) || !File.Exists(planPath))
                throw new SelfUpdateException("Файл плана обновления не найден.");
            var plan = Json.Decode<SelfUpdatePlan>(File.ReadAllBytes(planPath));
            var keys = trustedKeys ?? SelfUpdateTrust.PinnedKeys;
            var now = (clock ?? (() => DateTimeOffset.UtcNow))();
            var result = Apply(plan, keys, now, target => ProbeExecutable(target, plan.healthTimeoutSeconds), WaitForProcessExit);
            if (plan.relaunch)
            {
                try
                {
                    using var process = Process.Start(new ProcessStartInfo(plan.targetPath, args.Length == 3 ? BackgroundArg : "")
                    { UseShellExecute = false });
                }
                catch { }
            }
            SelfUpdateCodec.TryDelete(planPath);
            if (result.Status == SelfUpdateStatus.RolledBack)
                Environment.ExitCode = 2;
            return true;
        }
        return false;
    }

    private static void SignalProbe(string eventName)
    {
        if (string.IsNullOrEmpty(eventName) || !Regex.IsMatch(eventName, @"\ALocal\\MediaChat\.SelfUpdate\.[a-f0-9]{32}\z"))
            return;
        try
        {
            using var ready = EventWaitHandle.OpenExisting(eventName);
            ready.Set();
        }
        catch (WaitHandleCannotBeOpenedException) { }
    }

    private static bool ProbeExecutable(string targetPath, int timeoutSeconds)
    {
        int seconds = timeoutSeconds > 0 && timeoutSeconds <= 120 ? timeoutSeconds : 30;
        string eventName = @"Local\MediaChat.SelfUpdate." + Guid.NewGuid().ToString("N");
        using var ready = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
        Process process = null;
        try
        {
            process = Process.Start(new ProcessStartInfo(targetPath, ProbeArg + " " + eventName)
            {
                UseShellExecute = false,
                CreateNoWindow = true
            });
            if (process == null) return false;
            int waited = 0;
            int deadlineMs = seconds * 1000;
            while (waited < deadlineMs)
            {
                if (ready.WaitOne(100)) return true;
                if (process.HasExited) return ready.WaitOne(0);
                waited += 100;
            }
            return false;
        }
        catch
        {
            return false;
        }
        finally
        {
            if (process != null)
            {
                try { if (!process.HasExited) process.Kill(); } catch { }
                process.Dispose();
            }
        }
    }

    internal static bool WaitForProcessExit(int pid, int timeoutMs)
    {
        if (pid <= 0) return true;
        try
        {
            using var process = Process.GetProcessById(pid);
            return process.WaitForExit(timeoutMs);
        }
        catch (ArgumentException) { return true; }
    }

    internal static SelfUpdateResult Apply(SelfUpdatePlan plan,
        IReadOnlyCollection<SelfUpdateKey> trustedKeys, DateTimeOffset now,
        Func<string, bool> healthCheck = null, Func<int, int, bool> waitForExit = null,
        int replaceAttempts = 20, int replaceDelayMs = 250)
    {
        if (plan == null) throw new SelfUpdateException("Отсутствует план установки обновления.");
        if (string.IsNullOrWhiteSpace(plan.targetPath) || string.IsNullOrWhiteSpace(plan.stagedPath) ||
            string.IsNullOrWhiteSpace(plan.manifestPath))
            throw new SelfUpdateException("План обновления заполнен не полностью.");

        var targetPath = Paths.Local(plan.targetPath, false);
        var stagedPath = Paths.Local(plan.stagedPath, false);
        var manifestPath = Paths.Local(plan.manifestPath, false);
        if (!Paths.Exists(targetPath) || !File.Exists(targetPath))
            throw new SelfUpdateException("Целевой файл приложения не найден.");
        if (!Paths.Exists(stagedPath) || !File.Exists(stagedPath))
            throw new SelfUpdateException("Подготовленный файл обновления не найден.");
        if (!Paths.Exists(manifestPath) || !File.Exists(manifestPath))
            throw new SelfUpdateException("Файл подписанных метаданных обновления не найден.");
        var targetDir = Path.GetDirectoryName(targetPath);
        Paths.Local(targetDir);

        var manifestBytes = File.ReadAllBytes(manifestPath);
        var currentVersion = SelfUpdateVerifier.ParseStrictVersion(plan.currentVersion);
        var previousState = LoadState(plan.statePath);
        DateTimeOffset? minPublished = null;
        if (!string.IsNullOrEmpty(previousState?.lastPublishedAt))
        {
            try { minPublished = SelfUpdateVerifier.ParseStrictUtc(previousState.lastPublishedAt); }
            catch (SelfUpdateException) { }
        }
        var meta = SelfUpdateVerifier.VerifyEnvelopeJson(manifestBytes, trustedKeys,
            plan.expectedChannel ?? "stable", currentVersion, now, out var envelope,
            allowEqualVersion: false, minPublishedAt: minPublished);
        if (!string.Equals(meta.sha256, plan.expectedNewSha256, StringComparison.Ordinal) ||
            meta.size != plan.expectedNewSize ||
            !string.Equals(meta.version, plan.targetVersion, StringComparison.Ordinal))
            throw new SelfUpdateException("План обновления не соответствует подписанным метаданным.");

        SelfUpdateVerifier.VerifyFile(stagedPath, meta.size, meta.sha256);

        if (plan.parentPid > 0)
        {
            var waiter = waitForExit ?? WaitForProcessExit;
            if (!waiter(plan.parentPid, 30000))
                throw new SelfUpdateException("Предыдущий процесс приложения не завершился вовремя.");
        }

        var oldSha = SelfUpdateCodec.FileSha256Hex(targetPath);
        if (!string.IsNullOrEmpty(plan.targetOldSha256) &&
            !string.Equals(oldSha, plan.targetOldSha256, StringComparison.Ordinal))
            throw new SelfUpdateException("Целевой файл приложения изменился до начала обновления.");

        var localStage = Path.Combine(targetDir, ".mediachat-stage-" + Guid.NewGuid().ToString("N") + ".tmp");
        var backupPath = Path.Combine(targetDir, ".mediachat-backup-" + Guid.NewGuid().ToString("N") + ".bak");
        bool replaced = false;
        try
        {
            using (var src = new FileStream(stagedPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var dst = new FileStream(localStage, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                src.CopyTo(dst);
                dst.Flush(true);
            }
            SelfUpdateVerifier.VerifyFile(localStage, meta.size, meta.sha256);

            Exception lastReplaceError = null;
            int attempts = Math.Max(1, replaceAttempts);
            for (int i = 0; i < attempts; i++)
            {
                try
                {
                    Paths.Local(targetDir);
                    File.Replace(localStage, targetPath, backupPath);
                    replaced = true;
                    break;
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
                {
                    lastReplaceError = ex;
                    if (i + 1 < attempts && replaceDelayMs > 0) Thread.Sleep(replaceDelayMs);
                }
            }
            if (!replaced)
                throw new SelfUpdateException("Не удалось заменить файл приложения.", lastReplaceError);

            SelfUpdateVerifier.VerifyFile(targetPath, meta.size, meta.sha256);

            if (healthCheck != null)
            {
                bool healthy;
                try { healthy = healthCheck(targetPath); }
                catch { healthy = false; }
                if (!healthy)
                {
                    RollbackBackup(backupPath, targetPath, oldSha);
                    SaveState(plan.statePath, new SelfUpdateState
                    {
                        lastVersion = previousState?.lastVersion,
                        lastSha256 = previousState?.lastSha256,
                        lastPublishedAt = previousState?.lastPublishedAt,
                        lastStatus = "rolled_back",
                        pendingVersion = meta.version,
                        pendingSha256 = meta.sha256,
                        updatedAt = now.UtcDateTime.ToString("O", CultureInfo.InvariantCulture)
                    });
                    return new SelfUpdateResult(SelfUpdateStatus.RolledBack,
                        "Новая версия не прошла проверку запуска. Выполнен откат к предыдущей версии.", envelope);
                }
            }

            SelfUpdateCodec.TryDelete(backupPath);
            SelfUpdateCodec.TryDelete(stagedPath);
            SelfUpdateCodec.TryDelete(manifestPath);
            SaveState(plan.statePath, new SelfUpdateState
            {
                lastVersion = meta.version,
                lastSha256 = meta.sha256,
                lastPublishedAt = meta.publishedAt,
                lastStatus = "applied",
                updatedAt = now.UtcDateTime.ToString("O", CultureInfo.InvariantCulture)
            });
            return new SelfUpdateResult(SelfUpdateStatus.Applied,
                "Обновление приложения установлено: версия " + meta.version + ".", envelope);
        }
        catch (Exception ex)
        {
            if (replaced && Paths.Exists(backupPath))
            {
                try
                {
                    RollbackBackup(backupPath, targetPath, oldSha);
                    SaveState(plan.statePath, new SelfUpdateState
                    {
                        lastVersion = previousState?.lastVersion,
                        lastSha256 = previousState?.lastSha256,
                        lastPublishedAt = previousState?.lastPublishedAt,
                        lastStatus = "rolled_back",
                        pendingVersion = meta.version,
                        pendingSha256 = meta.sha256,
                        updatedAt = now.UtcDateTime.ToString("O", CultureInfo.InvariantCulture)
                    });
                    return new SelfUpdateResult(SelfUpdateStatus.RolledBack,
                        "Не удалось применить обновление. Выполнен откат к предыдущей версии.", envelope);
                }
                catch (Exception rollbackEx)
                {
                    throw new SelfUpdateException("Не удалось выполнить откат обновления. Сохранена резервная копия: " +
                        Path.GetFileName(backupPath), rollbackEx);
                }
            }
            if (ex is SelfUpdateException) throw;
            throw new SelfUpdateException("Ошибка при установке обновления приложения.", ex);
        }
        finally
        {
            SelfUpdateCodec.TryDelete(localStage);
        }
    }

    internal static void RollbackBackup(string backupPath, string targetPath, string expectedOldSha256)
    {
        var localBackup = Paths.Local(backupPath, false);
        if (!Paths.Exists(localBackup) || !File.Exists(localBackup))
            throw new SelfUpdateException("Резервная копия обновления не найдена.");
        var localTarget = Paths.Local(targetPath, false);
        var targetDir = Path.GetDirectoryName(localTarget);
        Paths.Local(targetDir);
        var restoreTemp = Path.Combine(targetDir, ".mediachat-restore-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (var src = new FileStream(localBackup, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var dst = new FileStream(restoreTemp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                src.CopyTo(dst);
                dst.Flush(true);
            }
            if (!string.IsNullOrEmpty(expectedOldSha256))
            {
                var actual = SelfUpdateCodec.FileSha256Hex(restoreTemp);
                if (!string.Equals(actual, expectedOldSha256, StringComparison.Ordinal))
                    throw new SelfUpdateException("Резервная копия повреждена и не может быть восстановлена.");
            }
            if (Paths.Exists(localTarget)) File.Replace(restoreTemp, localTarget, null);
            else File.Move(restoreTemp, localTarget);
            if (!string.IsNullOrEmpty(expectedOldSha256))
            {
                var restored = SelfUpdateCodec.FileSha256Hex(localTarget);
                if (!string.Equals(restored, expectedOldSha256, StringComparison.Ordinal))
                    throw new SelfUpdateException("Проверка восстановленного файла не прошла.");
            }
            SelfUpdateCodec.TryDelete(localBackup);
        }
        finally
        {
            SelfUpdateCodec.TryDelete(restoreTemp);
        }
    }

    private static SelfUpdateState LoadState(string statePath)
    {
        if (string.IsNullOrWhiteSpace(statePath)) return null;
        try
        {
            var local = Paths.Local(statePath, false);
            if (!Paths.Exists(local) || !File.Exists(local)) return null;
            return Json.Decode<SelfUpdateState>(File.ReadAllBytes(local));
        }
        catch { return null; }
    }

    private static void SaveState(string statePath, SelfUpdateState state)
    {
        if (string.IsNullOrWhiteSpace(statePath)) return;
        try { SelfUpdateCodec.WriteAtomic(statePath, Json.Encode(state)); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}

internal sealed class SelfUpdateManager : IDisposable
{
    internal const string GitHubReleases = "/Salossov/MediaChat/releases";
    private readonly HttpClient client;
    private readonly HttpClient fallback;
    private readonly string stateDir;
    private readonly Version currentVersion;
    private readonly string channel;
    private readonly IReadOnlyCollection<SelfUpdateKey> trustedKeys;
    private readonly Func<DateTimeOffset> clock;
    private readonly string releasePath;
    private readonly string sharedCache;
    internal string StatePath => Path.Combine(stateDir, "update-state.json");
    internal bool HasTrustedKeys => trustedKeys != null && trustedKeys.Count > 0;

    internal static SelfUpdateManager ForLauncher(string server, string stateDir, Version currentVersion,
        string sharedCache = null, IReadOnlyCollection<SelfUpdateKey> trustedKeys = null,
        HttpMessageHandler githubHandler = null, HttpMessageHandler serverHandler = null, Func<DateTimeOffset> clock = null) =>
        new("https://github.com", stateDir, currentVersion, trustedKeys: trustedKeys, handler: githubHandler,
            clock: clock, releasePath: GitHubReleases, sharedCache: sharedCache,
            fallbackAddress: server, fallbackHandler: serverHandler);

    internal SelfUpdateManager(string address, string stateDir, Version currentVersion,
        string channel = "stable", IReadOnlyCollection<SelfUpdateKey> trustedKeys = null,
        HttpMessageHandler handler = null, Func<DateTimeOffset> clock = null, string releasePath = null,
        string sharedCache = null, string fallbackAddress = null, HttpMessageHandler fallbackHandler = null)
    {
        if (string.IsNullOrWhiteSpace(stateDir))
            throw new SelfUpdateException("Не задан каталог состояния обновлений.");
        this.stateDir = Paths.Local(stateDir, false);
        this.currentVersion = SelfUpdateVerifier.NormalizeVersion(currentVersion);
        this.channel = channel;
        this.trustedKeys = trustedKeys ?? SelfUpdateTrust.PinnedKeys;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow);
        this.releasePath = releasePath;
        this.sharedCache = sharedCache;
        client = CreateClient(address ?? "http://127.0.0.1:3210", handler, releasePath != null);
        if (fallbackAddress != null) fallback = CreateClient(fallbackAddress, fallbackHandler, false);
    }

    private static HttpClient CreateClient(string address, HttpMessageHandler handler, bool redirects)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri)
            || !(uri.Scheme == "https" || uri.Scheme == "http" && uri.IsLoopback)
            || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "")
            throw new SelfUpdateException("Адрес сервера обновлений должен использовать HTTPS или локальный HTTP без пути.");
        return new HttpClient(handler ?? new HttpClientHandler
        {
            AllowAutoRedirect = redirects, UseCookies = false, UseProxy = !uri.IsLoopback
        }) { BaseAddress = uri, Timeout = TimeSpan.FromMinutes(3) };
    }

    internal SelfUpdateState LoadState()
    {
        try
        {
            if (!Paths.Exists(StatePath)) return null;
            return Json.Decode<SelfUpdateState>(File.ReadAllBytes(StatePath));
        }
        catch { return null; }
    }

    internal async Task<(SelfUpdateEnvelope Envelope, byte[] RawBytes)> FetchAndVerifyAsync(CancellationToken ct)
    {
        var (envelope, raw, _) = await ResolveManifestAsync(ct).ConfigureAwait(false);
        return (envelope, raw);
    }

    private static bool Unavailable(Exception ex, CancellationToken ct) =>
        !ct.IsCancellationRequested && (ex is HttpRequestException || ex is IOException || ex is OperationCanceledException);

    private async Task<(SelfUpdateEnvelope Envelope, byte[] RawBytes, HttpClient Source)> ResolveManifestAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!HasTrustedKeys)
            throw new SelfUpdateException("Доверенный ключ обновлений не настроен. Автообновление приложения отключено.");
        const string apiPath = "/api/updater/manifest";
        var source = client;
        byte[] raw;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(6));
            raw = await ReadBytesAsync(client, releasePath == null ? apiPath : releasePath + "/latest/download/manifest.json",
                SelfUpdateVerifier.MaxManifestBytes, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (releasePath != null && Unavailable(ex, ct))
        {
            ct.ThrowIfCancellationRequested();
            var cached = ReadSharedRelease();
            if (cached != null) return (cached.Value.Envelope, cached.Value.RawBytes, client);
            if (fallback == null) throw;
            source = fallback;
            raw = await ReadBytesAsync(source, apiPath, SelfUpdateVerifier.MaxManifestBytes, ct).ConfigureAwait(false);
        }
        return (VerifyManifest(raw), raw, source);
    }

    private SelfUpdateEnvelope VerifyManifest(byte[] raw)
    {
        var state = LoadState();
        DateTimeOffset? minPublished = null;
        if (!string.IsNullOrEmpty(state?.lastPublishedAt))
        {
            try { minPublished = SelfUpdateVerifier.ParseStrictUtc(state.lastPublishedAt); }
            catch (SelfUpdateException) { }
        }
        SelfUpdateVerifier.VerifyEnvelopeJson(raw, trustedKeys, channel, currentVersion, clock(),
            out var envelope, allowEqualVersion: true, minPublishedAt: minPublished);
        return envelope;
    }

    private (SelfUpdateEnvelope Envelope, byte[] RawBytes)? ReadSharedRelease()
    {
        if (sharedCache == null) return null;
        try
        {
            var state = Paths.LocalFile(Path.Combine(sharedCache, "update-state.json"));
            if (new FileInfo(state).Length > SelfUpdateVerifier.MaxManifestBytes) return null;
            var digest = Json.Decode<SelfUpdateState>(File.ReadAllBytes(state))?.pendingSha256;
            if (digest == null || !Regex.IsMatch(digest, @"\A[a-f0-9]{64}\z")) return null;
            var stem = Path.Combine(sharedCache, "staging", digest);
            var file = Paths.LocalFile(stem + ".manifest.json");
            if (new FileInfo(file).Length > SelfUpdateVerifier.MaxManifestBytes) return null;
            var raw = File.ReadAllBytes(file);
            var envelope = VerifyManifest(raw);
            var meta = envelope.metadata;
            if (meta.sha256 != digest || SelfUpdateVerifier.NormalizeVersion(SelfUpdateVerifier.ParseStrictVersion(meta.version)) <= currentVersion ||
                !MatchesArtifact(stem + ".exe", meta)) return null;
            return (envelope, raw);
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is SelfUpdateException ||
            ex is System.Runtime.Serialization.SerializationException || ex is InvalidDataException)
        { return null; }
    }

    internal async Task<SelfUpdateResult> CheckAndStageAsync(string currentExePath, CancellationToken ct,
        Action<OperationProgress> onProgress = null)
    {
        if (!HasTrustedKeys)
            return new SelfUpdateResult(SelfUpdateStatus.Disabled,
                "Доверенный ключ обновлений не настроен. Автообновление приложения отключено.");
        onProgress?.Invoke(OperationProgress.Indeterminate());
        var (envelope, rawManifest, source) = await ResolveManifestAsync(ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        var meta = envelope.metadata;
        var targetVersion = SelfUpdateVerifier.NormalizeVersion(SelfUpdateVerifier.ParseStrictVersion(meta.version));
        if (targetVersion == currentVersion)
            return new SelfUpdateResult(SelfUpdateStatus.UpToDate,
                "Установлена актуальная версия приложения: " + meta.version + ".", envelope);

        var stagingDir = Path.Combine(stateDir, "staging");
        Directory.CreateDirectory(Paths.Local(stagingDir, false));
        Paths.Local(stagingDir);
        var stagedPath = Path.Combine(stagingDir, meta.sha256 + ".exe");
        var manifestPath = Path.Combine(stagingDir, meta.sha256 + ".manifest.json");
        var tempPath = Path.Combine(stagingDir, ".mediachat-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            if (releasePath == null || !MatchesArtifact(stagedPath, meta))
            {
                if (!TryCopySharedArtifact(tempPath, meta))
                {
                    var download = source == fallback || releasePath == null ? meta.url :
                        releasePath + "/download/v" + targetVersion.ToString(4) + "/" + meta.fileName;
                    try
                    {
                        await DownloadVerifiedAsync(source, download, tempPath, meta.size, meta.sha256, ct, onProgress).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (fallback != null && source != fallback && Unavailable(ex, ct))
                    {
                        SelfUpdateCodec.TryDelete(tempPath);
                        await DownloadVerifiedAsync(fallback, meta.url, tempPath, meta.size, meta.sha256, ct, onProgress).ConfigureAwait(false);
                    }
                }
                SelfUpdateVerifier.VerifyFile(tempPath, meta.size, meta.sha256);
                if (Paths.Exists(stagedPath)) File.Replace(tempPath, stagedPath, null);
                else File.Move(tempPath, stagedPath);
            }
            SelfUpdateCodec.WriteAtomic(manifestPath, rawManifest);
        }
        finally
        {
            SelfUpdateCodec.TryDelete(tempPath);
        }

        string planPath = null;
        if (!string.IsNullOrEmpty(currentExePath))
        {
            var plan = CreatePlan(envelope, stagedPath, manifestPath, currentExePath,
                Process.GetCurrentProcess().Id);
            planPath = Path.Combine(stagingDir, meta.sha256 + ".plan.json");
            SelfUpdateCodec.WriteAtomic(planPath, Json.Encode(plan));
        }

        var previous = LoadState();
        var serviceCache = releasePath != null && string.IsNullOrEmpty(currentExePath);
        SelfUpdateCodec.WriteAtomic(StatePath, Json.Encode(new SelfUpdateState
        {
            lastVersion = serviceCache ? meta.version : previous?.lastVersion,
            lastSha256 = serviceCache ? meta.sha256 : previous?.lastSha256,
            lastPublishedAt = serviceCache ? meta.publishedAt : previous?.lastPublishedAt,
            pendingVersion = meta.version,
            pendingSha256 = meta.sha256,
            lastStatus = "staged",
            updatedAt = clock().UtcDateTime.ToString("O", CultureInfo.InvariantCulture)
        }));

        return new SelfUpdateResult(SelfUpdateStatus.Staged,
            "Подготовлено обновление приложения до версии " + meta.version + ".", envelope, stagedPath, planPath);
    }

    private static bool MatchesArtifact(string path, SelfUpdateMetadata meta)
    {
        try
        {
            SelfUpdateVerifier.VerifyFile(path, meta.size, meta.sha256);
            return true;
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is SelfUpdateException)
        { return false; }
    }

    private bool TryCopySharedArtifact(string destination, SelfUpdateMetadata meta)
    {
        if (sharedCache == null) return false;
        try
        {
            var cached = Paths.LocalFile(Path.Combine(sharedCache, "staging", meta.sha256 + ".exe"));
            if (!MatchesArtifact(cached, meta)) return false;
            File.Copy(cached, destination);
            return true;
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
        {
            SelfUpdateCodec.TryDelete(destination);
            return false;
        }
    }

    internal SelfUpdatePlan CreatePlan(SelfUpdateEnvelope envelope, string stagedPath,
        string manifestPath, string targetExePath, int parentPid, bool relaunch = true,
        int healthTimeoutSeconds = 30)
    {
        var meta = envelope.metadata;
        var localTarget = Paths.Local(targetExePath, false);
        if (!Paths.Exists(localTarget) || !File.Exists(localTarget))
            throw new SelfUpdateException("Целевой файл приложения не найден.");
        return new SelfUpdatePlan
        {
            parentPid = parentPid,
            targetPath = localTarget,
            targetOldSha256 = SelfUpdateCodec.FileSha256Hex(localTarget),
            stagedPath = Paths.Local(stagedPath, false),
            expectedNewSha256 = meta.sha256,
            expectedNewSize = meta.size,
            targetVersion = meta.version,
            expectedChannel = channel,
            currentVersion = currentVersion.ToString(4),
            manifestPath = Paths.Local(manifestPath, false),
            statePath = StatePath,
            relaunch = relaunch,
            healthTimeoutSeconds = healthTimeoutSeconds
        };
    }

    internal string PrepareHelperCopy(string currentExePath)
    {
        var localSource = Paths.Local(currentExePath, false);
        if (!Paths.Exists(localSource) || !File.Exists(localSource))
            throw new SelfUpdateException("Исходный файл приложения для помощника обновления не найден.");
        var sourceSha = SelfUpdateCodec.FileSha256Hex(localSource);
        var helperDir = Path.Combine(stateDir, "helper");
        Directory.CreateDirectory(Paths.Local(helperDir, false));
        Paths.Local(helperDir);
        var helperPath = Path.Combine(helperDir, "MediaChat-updater-" + Guid.NewGuid().ToString("N") + ".exe");
        using (var src = new FileStream(localSource, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var dst = new FileStream(helperPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            src.CopyTo(dst);
            dst.Flush(true);
        }
        SelfUpdateVerifier.VerifyFile(helperPath, new FileInfo(localSource).Length, sourceSha);
        return helperPath;
    }

    internal void CleanupOldHelpers()
    {
        var helperDir = Path.Combine(stateDir, "helper");
        try
        {
            if (!Paths.Exists(helperDir)) return;
            Paths.Local(helperDir);
            var threshold = clock().UtcDateTime.AddMinutes(-2);
            foreach (var file in Directory.GetFiles(helperDir, "MediaChat-updater-*.exe"))
            {
                try
                {
                    if (File.GetLastWriteTimeUtc(file) < threshold)
                        SelfUpdateCodec.TryDelete(file);
                }
                catch { }
            }
        }
        catch { }
    }

    private static async Task<byte[]> ReadBytesAsync(HttpClient client, string path, int maxBytes, CancellationToken ct)
    {
        using var response = await client.GetAsync(path, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException("Сервер обновлений вернул HTTP " + (int)response.StatusCode + ".");
        if (response.Content.Headers.ContentLength > maxBytes)
            throw new SelfUpdateException("Ответ сервера обновлений превышает допустимый размер.");
        using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
        using var output = new MemoryStream();
        var buffer = new byte[16384];
        int total = 0;
        int read;
        while ((read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
        {
            total += read;
            if (total > maxBytes)
                throw new SelfUpdateException("Ответ сервера обновлений превышает допустимый размер.");
            await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
        }
        return output.ToArray();
    }

    private static async Task DownloadVerifiedAsync(HttpClient client, string path, string destination, long expectedSize,
        string expectedSha256, CancellationToken ct, Action<OperationProgress> onProgress = null)
    {
        using var response = await client.GetAsync(path, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException("Не удалось скачать обновление: HTTP " + (int)response.StatusCode + ".");
        if (response.Content.Headers.ContentLength.HasValue &&
            response.Content.Headers.ContentLength.Value != expectedSize)
            throw new SelfUpdateException("Размер загрузки не совпадает с подписанными метаданными.");
        onProgress?.Invoke(OperationProgress.Bytes(0, expectedSize));
        using var sha = SHA256.Create();
        using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
        using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true);
        var buffer = new byte[65536];
        long total = 0;
        int read;
        while ((read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
        {
            total += read;
            if (total > expectedSize)
                throw new SelfUpdateException("Размер загрузки превысил подписанные метаданные.");
            sha.TransformBlock(buffer, 0, read, buffer, 0);
            await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
            onProgress?.Invoke(OperationProgress.Bytes(total, expectedSize));
        }
        output.Flush(true);
        sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
        var actualSha = BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
        if (total != expectedSize || !string.Equals(actualSha, expectedSha256, StringComparison.Ordinal))
            throw new SelfUpdateException("Размер или SHA-256 загрузки не совпал с подписанными метаданными.");
    }

    public void Dispose()
    {
        client.Dispose();
        fallback?.Dispose();
    }
}
