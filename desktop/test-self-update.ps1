param([string]$Bundle)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if ($Bundle) {
    $Bundle = (Resolve-Path -LiteralPath $Bundle).Path
    $sources = 'Api','Profiles','Broker','OperationProgress','SelfUpdate' | ForEach-Object { "$PSScriptRoot/$_.cs" }
    Add-Type -Path ($sources + "$root/ops/ReleaseBundle.cs") -CompilerOptions '/define:NET'
    $version = [version](Get-Content -Raw -LiteralPath "$PSScriptRoot/version.txt").Trim()
    $bytes = [IO.File]::ReadAllBytes($Bundle)
    $pin = [IO.File]::ReadAllBytes("$PSScriptRoot/updater-public.json")
    $null = [MediaChat.ReleaseBundle]::Inspect($bytes, $version, $pin)
    function Assert-RejectedBundle([byte[]]$Artifact, [version]$ExpectedVersion, [byte[]]$ExpectedPin) {
        try { $null = [MediaChat.ReleaseBundle]::Inspect($Artifact, $ExpectedVersion, $ExpectedPin) }
        catch [IO.InvalidDataException] { return }
        throw 'Invalid release bundle was accepted.'
    }
    Assert-RejectedBundle $bytes ([version]'0.0.0.0') $pin
    Assert-RejectedBundle $bytes $version ([byte[]]::new($pin.Length))
    [Array]::Resize([ref]$bytes, [int]($bytes.Length / 2))
    Assert-RejectedBundle $bytes $version $pin
    $bytes = $null
    Write-Output 'PASS: release bundle inspection, wrong version, unexpected pin and truncated file'
}
$temp = Join-Path $root 'build\desktop-selfupdate-test'
if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
[IO.Directory]::CreateDirectory($temp) | Out-Null

try {
    $sdk = dotnet --list-sdks | Where-Object { $_ -match '^10\.\d+\.\d+ ' } | Select-Object -Last 1
    if ($sdk -notmatch '^(\S+) \[(.*)\]') { throw 'Install .NET SDK 10.' }
    $compiler = Join-Path $Matches[2] "$($Matches[1])\Roslyn\bincore\csc.dll"
    $ref = Join-Path ${env:ProgramFiles(x86)} 'Reference Assemblies\Microsoft\Framework\.NETFramework\v4.8'
    if (!(Test-Path -LiteralPath "$ref\mscorlib.dll")) {
        $ref = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319'
    }
    $flags = @('/nologo','/nostdlib+','/noconfig','/langversion:latest','/utf8output','/codepage:65001','/deterministic+','/optimize+','/warnaserror+')
    foreach ($lib in 'mscorlib','System','System.Core','System.Security','System.Net.Http','System.Windows.Forms','System.Drawing','System.Runtime.Serialization','System.Xml','System.IO.Compression') {
        $flags += "/reference:$ref\$lib.dll"
    }

    $harness = Join-Path $temp 'SelfUpdateTestMain.cs'
    $code = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class SelfUpdateTestMain
{
    private const string Origin = "https://updates.example.test";
    private static int checks;

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new Exception("FAIL: " + message);
        Interlocked.Increment(ref checks);
    }

    private static void Reject<T>(Action action, string message) where T : Exception
    {
        try { action(); }
        catch (T) { Interlocked.Increment(ref checks); return; }
        throw new Exception("FAIL (expected " + typeof(T).Name + "): " + message);
    }

    private static async Task RejectAsync<T>(Func<Task> action, string message) where T : Exception
    {
        try { await action(); }
        catch (T) { Interlocked.Increment(ref checks); return; }
        throw new Exception("FAIL (expected " + typeof(T).Name + "): " + message);
    }

    private sealed class KeyFixture : IDisposable
    {
        internal readonly ECDsa Ecdsa;
        internal readonly SelfUpdateKey PublicKey;
        internal readonly string KeyId;

        internal KeyFixture()
        {
            Ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var param = Ecdsa.ExportParameters(false);
            var x = SelfUpdateCodec.Base64UrlEncode(param.Q.X);
            var y = SelfUpdateCodec.Base64UrlEncode(param.Q.Y);
            KeyId = SelfUpdateVerifier.ComputeKeyId(x, y);
            PublicKey = new SelfUpdateKey(KeyId, x, y);
        }

        internal SelfUpdateEnvelope Sign(SelfUpdateMetadata metadata)
        {
            var payload = SelfUpdateVerifier.CanonicalPayload(metadata, KeyId);
            var sig = Ecdsa.SignData(payload, HashAlgorithmName.SHA256);
            return new SelfUpdateEnvelope
            {
                format = SelfUpdateVerifier.FormatId,
                keyId = KeyId,
                algorithm = SelfUpdateVerifier.AlgorithmId,
                signature = SelfUpdateCodec.Base64UrlEncode(sig),
                metadata = metadata
            };
        }

        public void Dispose() => Ecdsa.Dispose();
    }

    private sealed class FakeUpdaterServer : HttpMessageHandler
    {
        internal byte[] ManifestBytes;
        internal string ManifestPath = "/api/updater/manifest";
        internal byte[] ArtifactBytes;
        internal string ArtifactPath;
        internal HttpStatusCode ManifestStatus = HttpStatusCode.OK;
        internal HttpStatusCode ArtifactStatus = HttpStatusCode.OK;
        internal int Requests;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests++;
            var path = request.RequestUri.AbsolutePath;
            if (path == ManifestPath)
            {
                var resp = new HttpResponseMessage(ManifestStatus);
                if (ManifestBytes != null) resp.Content = new ByteArrayContent(ManifestBytes);
                return Task.FromResult(resp);
            }
            if (path == ArtifactPath)
            {
                var resp = new HttpResponseMessage(ArtifactStatus);
                if (ArtifactBytes != null) resp.Content = new ByteArrayContent(ArtifactBytes);
                return Task.FromResult(resp);
            }
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }

    private static SelfUpdateMetadata Metadata(byte[] artifact, DateTimeOffset now, string version = "0.4.0.0",
        string channel = "stable", string minVersion = "0.3.0.0", string notes = "Тестовый выпуск без опасных изменений")
    {
        var sha = SelfUpdateCodec.Sha256Hex(artifact);
        return new SelfUpdateMetadata
        {
            channel = channel,
            version = version,
            minVersion = minVersion,
            fileName = SelfUpdateVerifier.ExpectedFileName,
            size = artifact.Length,
            sha256 = sha,
            url = "/api/updater/files/" + sha,
            publishedAt = now.AddMinutes(-1).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            expiresAt = now.AddDays(7).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            notes = notes
        };
    }

    private static async Task RunAll(string root)
    {
        var now = new DateTimeOffset(2026, 12, 29, 10, 0, 0, TimeSpan.Zero);
        using var trusted = new KeyFixture();
        using var attacker = new KeyFixture();
        var v1Bytes = Encoding.UTF8.GetBytes("MZ-OLD-BINARY-0.3.0.0");
        var v2Bytes = Encoding.UTF8.GetBytes("MZ-NEW-BINARY-0.4.0.0");
        var v2Meta = Metadata(v2Bytes, now);
        var v2Env = trusted.Sign(v2Meta);

        Assert(SelfUpdateTrust.PinnedKeys.Length == 0, "default pinned key list is empty");
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(v2Env, SelfUpdateTrust.PinnedKeys, "stable", new Version(0, 3, 0, 0), now),
            "empty pinned keys fail closed");

        using (var disabledManager = new SelfUpdateManager(Origin, Path.Combine(root, "disabled"), new Version(0, 3, 0, 0)))
        {
            var disabledResult = await disabledManager.CheckAndStageAsync(null, CancellationToken.None);
            Assert(disabledResult.Status == SelfUpdateStatus.Disabled, "manager returns disabled when no key pinned");
        }

        var verified = SelfUpdateVerifier.VerifyEnvelope(v2Env, new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now);
        Assert(verified.version == "0.4.0.0" && verified.sha256 == v2Meta.sha256, "valid signed manifest accepted");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(attacker.Sign(v2Meta), new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "untrusted signer rejected");

        var tampered = Json.Decode<SelfUpdateEnvelope>(Json.Encode(v2Env));
        tampered.metadata.notes = "Подмена";
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(tampered, new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "tampered notes rejected");

        var tamperedSha = Json.Decode<SelfUpdateEnvelope>(Json.Encode(v2Env));
        tamperedSha.metadata.sha256 = SelfUpdateCodec.Sha256Hex(v1Bytes);
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(tamperedSha, new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "tampered sha256 rejected");

        var badSigBytes = SelfUpdateCodec.Base64UrlDecode(v2Env.signature, 64);
        badSigBytes[0] ^= 0xFF;
        var badSig = Json.Decode<SelfUpdateEnvelope>(Json.Encode(v2Env));
        badSig.signature = SelfUpdateCodec.Base64UrlEncode(badSigBytes);
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(badSig, new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "corrupted signature rejected");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(Metadata(v2Bytes, now, version: "0.2.0.0")),
                new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "downgrade rejected");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(Metadata(v2Bytes, now, version: "0.3.0.0")),
                new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now, allowEqualVersion: false),
            "equal version rejected when disallowing equal");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(v2Env, new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0),
                now, minPublishedAt: now.AddHours(1)),
            "older publishedAt replay rejected");

        var expiredMeta = Metadata(v2Bytes, now.AddDays(-10));
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(expiredMeta), new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "expired metadata rejected");

        var futureMeta = Metadata(v2Bytes, now.AddHours(2));
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(futureMeta), new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "future publishedAt rejected");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(Metadata(v2Bytes, now, channel: "beta")),
                new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "wrong channel rejected");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(Metadata(v2Bytes, now, minVersion: "0.3.5.0")),
                new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "incompatible minVersion rejected");

        var badUrlMeta = Metadata(v2Bytes, now);
        badUrlMeta.url = "https://evil.invalid/MediaChat.exe";
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(badUrlMeta), new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "external artifact URL rejected");

        var badNameMeta = Metadata(v2Bytes, now);
        badNameMeta.fileName = "other.exe";
        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(trusted.Sign(badNameMeta), new[] { trusted.PublicKey }, "stable", new Version(0, 3, 0, 0), now),
            "unexpected filename rejected");

        Reject<SelfUpdateException>(() =>
            SelfUpdateVerifier.VerifyEnvelope(v2Env, new[] { new SelfUpdateKey("0".PadLeft(64, '0'), trusted.PublicKey.x, trusted.PublicKey.y) },
                "stable", new Version(0, 3, 0, 0), now),
            "mismatched pinned key id rejected");

        Reject<SelfUpdateException>(() => new SelfUpdateManager("http://example.invalid", Path.Combine(root, "insecure"), new Version(0, 3, 0, 0)),
            "non-loopback HTTP rejected");

        var installDir = Directory.CreateDirectory(Path.Combine(root, "app")).FullName;
        var targetExe = Path.Combine(installDir, "MediaChat.exe");
        File.WriteAllBytes(targetExe, v1Bytes);
        var stateDir = Path.Combine(root, "state");

        const string releasePath = "/Salossov/MediaChat/releases";
        var machineCache = Path.Combine(root, "machine-cache");
        using (var release = new FakeUpdaterServer
        {
            ManifestPath = releasePath + "/latest/download/manifest.json",
            ManifestBytes = Json.Encode(v2Env),
            ArtifactPath = releasePath + "/download/v0.4.0.0/MediaChat.exe",
            ArtifactBytes = v2Bytes
        })
        using (var service = new SelfUpdateManager("https://github.com", machineCache, new Version(0, 3, 0, 0), "stable",
                   new[] { trusted.PublicKey }, release, () => now, releasePath: releasePath))
        {
            var cached = await service.CheckAndStageAsync(null, CancellationToken.None);
            Assert(cached.Status == SelfUpdateStatus.Staged && cached.PlanPath == null && release.Requests == 2,
                "service stages an official signed release without planning an executable replacement");
            await service.CheckAndStageAsync(null, CancellationToken.None);
            Assert(release.Requests == 3, "service reuses the already verified release on the next check");

            FakeUpdaterServer GitHub() => new FakeUpdaterServer
            {
                ManifestPath = release.ManifestPath, ManifestBytes = Json.Encode(v2Env),
                ArtifactPath = release.ArtifactPath, ArtifactBytes = v2Bytes
            };
            SelfUpdateManager Launcher(string name, FakeUpdaterServer github, FakeUpdaterServer mirror, string cache = null) =>
                SelfUpdateManager.ForLauncher(mirror == null ? null : Origin, Path.Combine(root, name),
                    new Version(0, 3, 0, 0), cache, new[] { trusted.PublicKey }, github, mirror, () => now);
            var primary = GitHub();
            var stale = new FakeUpdaterServer { ManifestBytes = Json.Encode(trusted.Sign(Metadata(v1Bytes, now, "0.3.0.0"))) };
            using (var launcher = Launcher("primary", primary, stale, machineCache))
            {
                var result = await launcher.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(result.Status == SelfUpdateStatus.Staged && primary.Requests == 1 && stale.Requests == 0 &&
                    launcher.LoadState().lastVersion == null && launcher.LoadState().pendingVersion == "0.4.0.0",
                    "GitHub metadata selects service cache even when backend is stale, without committing before apply");
            }
            var direct = GitHub();
            using (var launcher = Launcher("no-server", direct, null))
            {
                var result = await launcher.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(File.Exists(result.PlanPath) && direct.Requests == 2, "launcher needs no server to download from GitHub");
            }
            var offline = GitHub();
            offline.ManifestStatus = HttpStatusCode.ServiceUnavailable;
            using (var launcher = Launcher("offline", offline, null, machineCache))
            {
                var result = await launcher.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(File.Exists(result.PlanPath) && offline.Requests == 1, "signed service cache works offline");
            }
            var badSignature = GitHub();
            badSignature.ManifestBytes = Json.Encode(attacker.Sign(v2Meta));
            using (var launcher = Launcher("tampered", badSignature, stale, machineCache))
            {
                await RejectAsync<SelfUpdateException>(() => launcher.CheckAndStageAsync(targetExe, CancellationToken.None),
                    "invalid GitHub signature cannot trigger fallback");
                Assert(stale.Requests == 0, "no mirror request on signature failure");
            }
            var noArtifact = GitHub();
            noArtifact.ArtifactStatus = HttpStatusCode.NotFound;
            var mirrorFile = new FakeUpdaterServer { ArtifactPath = v2Meta.url, ArtifactBytes = v2Bytes };
            using (var launcher = Launcher("mirror-file", noArtifact, mirrorFile))
            {
                var result = await launcher.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(File.Exists(result.PlanPath) && noArtifact.Requests == 2 && mirrorFile.Requests == 1,
                    "unavailable GitHub asset falls back to the exact signed digest");
            }
            var noRelease = GitHub();
            noRelease.ManifestStatus = HttpStatusCode.BadGateway;
            var mirror = new FakeUpdaterServer { ManifestBytes = Json.Encode(v2Env), ArtifactPath = v2Meta.url, ArtifactBytes = v2Bytes };
            SelfUpdateCodec.WriteAtomic(cached.StagedPath.Replace(".exe", ".manifest.json"), Json.Encode(attacker.Sign(v2Meta)));
            using (var launcher = Launcher("mirror", noRelease, mirror, machineCache))
            {
                var result = await launcher.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(File.Exists(result.PlanPath) && mirror.Requests == 1 && noRelease.Requests == 1,
                    "untrusted cache metadata ignored, mirror verifies the cached file independently");
            }
            var cancelled = GitHub();
            using (var launcher = Launcher("cancelled", cancelled, mirror, machineCache))
            {
                await RejectAsync<OperationCanceledException>(() => launcher.CheckAndStageAsync(targetExe, new CancellationToken(true)),
                    "cancelled check cannot fall through to the mirror");
                Assert(cancelled.Requests == 0 && mirror.Requests == 1, "cancellation prevents network access");
            }

            using var backend = new FakeUpdaterServer
            {
                ManifestBytes = Json.Encode(v2Env), ArtifactPath = v2Meta.url, ArtifactStatus = HttpStatusCode.NotFound
            };
            using var app = new SelfUpdateManager(Origin, Path.Combine(root, "cached-app"), new Version(0, 3, 0, 0), "stable",
                new[] { trusted.PublicKey }, backend, () => now, sharedCache: machineCache);
            var staged = await app.CheckAndStageAsync(targetExe, CancellationToken.None);
            Assert(backend.Requests == 1 && File.Exists(staged.PlanPath) &&
                SelfUpdateCodec.FileSha256Hex(staged.StagedPath) == v2Meta.sha256, "user update uses the cache after backend signature validation");

            backend.ManifestBytes = Json.Encode(attacker.Sign(v2Meta));
            await RejectAsync<SelfUpdateException>(() => app.CheckAndStageAsync(targetExe, CancellationToken.None),
                "machine cache cannot override an untrusted backend signature");
            backend.ManifestBytes = Json.Encode(v2Env);
            backend.ArtifactStatus = HttpStatusCode.OK;
            backend.ArtifactBytes = v2Bytes;
            File.WriteAllBytes(cached.StagedPath, new byte[v2Bytes.Length]);
            var downloaded = await app.CheckAndStageAsync(targetExe, CancellationToken.None);
            Assert(backend.Requests == 4 && SelfUpdateCodec.FileSha256Hex(downloaded.StagedPath) == v2Meta.sha256,
                "invalid machine cache falls back to the verified backend download");
        }

        var server = new FakeUpdaterServer
        {
            ManifestBytes = Json.Encode(v2Env),
            ArtifactPath = v2Meta.url,
            ArtifactBytes = Encoding.UTF8.GetBytes("MZ-TAMPERED-0.4.0.0!!")
        };
        Assert(server.ArtifactBytes.Length == v2Bytes.Length, "corrupt fixture matches byte length");
        using (var manager = new SelfUpdateManager(Origin, stateDir, new Version(0, 3, 0, 0), "stable",
                   new[] { trusted.PublicKey }, server, () => now))
        {
            await RejectAsync<SelfUpdateException>(() => manager.CheckAndStageAsync(targetExe, CancellationToken.None),
                "corrupted download rejected");
            Assert(SelfUpdateCodec.FileSha256Hex(targetExe) == SelfUpdateCodec.Sha256Hex(v1Bytes), "target untouched on bad download");

            server.ArtifactBytes = v2Bytes;
            var staged = await manager.CheckAndStageAsync(targetExe, CancellationToken.None);
            Assert(staged.Status == SelfUpdateStatus.Staged && File.Exists(staged.StagedPath) && File.Exists(staged.PlanPath),
                "valid update staged with plan");
            SelfUpdateVerifier.VerifyFile(staged.StagedPath, v2Bytes.Length, v2Meta.sha256);

            using (var currentManager = new SelfUpdateManager(Origin, Path.Combine(root, "state-current"),
                       new Version(0, 4, 0, 0), "stable", new[] { trusted.PublicKey }, server, () => now))
            {
                var same = await currentManager.CheckAndStageAsync(targetExe, CancellationToken.None);
                Assert(same.Status == SelfUpdateStatus.UpToDate, "equal version reports up to date");
            }

            var plan = Json.Decode<SelfUpdatePlan>(File.ReadAllBytes(staged.PlanPath));
            plan.parentPid = 0;
            var rollbackResult = SelfUpdateApplier.Apply(plan, new[] { trusted.PublicKey }, now,
                healthCheck: path =>
                {
                    Assert(SelfUpdateCodec.FileSha256Hex(path) == v2Meta.sha256, "new binary in place during health check");
                    return false;
                });
            Assert(rollbackResult.Status == SelfUpdateStatus.RolledBack, "failed health check rolls back");
            Assert(SelfUpdateCodec.FileSha256Hex(targetExe) == SelfUpdateCodec.Sha256Hex(v1Bytes), "old binary restored byte-for-byte");
            Assert(manager.LoadState()?.lastStatus == "rolled_back", "rollback state recorded");
            Assert(Directory.GetFiles(installDir, "*.bak").Length == 0, "backup cleaned after verified rollback");
            Assert(Directory.GetFiles(installDir, "*.tmp").Length == 0, "temp stage cleaned after rollback");

            var stalePlan = Json.Decode<SelfUpdatePlan>(Json.Encode(plan));
            stalePlan.targetOldSha256 = "f".PadLeft(64, 'f');
            Reject<SelfUpdateException>(() =>
                SelfUpdateApplier.Apply(stalePlan, new[] { trusted.PublicKey }, now),
                "stale target hash rejected before replacement");

            var applyResult = SelfUpdateApplier.Apply(plan, new[] { trusted.PublicKey }, now,
                healthCheck: path => SelfUpdateCodec.FileSha256Hex(path) == v2Meta.sha256);
            Assert(applyResult.Status == SelfUpdateStatus.Applied, "successful apply confirmed");
            Assert(SelfUpdateCodec.FileSha256Hex(targetExe) == v2Meta.sha256, "target updated to v2");
            Assert(!File.Exists(plan.stagedPath) && !File.Exists(plan.manifestPath), "staging artifacts cleaned after apply");
            Assert(Directory.GetFiles(installDir, "*.bak").Length == 0, "backup cleaned after healthy apply");
            var finalState = manager.LoadState();
            Assert(finalState?.lastStatus == "applied" && finalState.lastVersion == "0.4.0.0" &&
                   finalState.lastSha256 == v2Meta.sha256, "applied state committed");

            var olderMeta = Metadata(v2Bytes, now.AddMinutes(-10), version: "0.4.0.0");
            server.ManifestBytes = Json.Encode(trusted.Sign(olderMeta));
            await RejectAsync<SelfUpdateException>(() =>
                manager.FetchAndVerifyAsync(CancellationToken.None),
                "older publishedAt blocked after commit");
        }

        var procDir = Directory.CreateDirectory(Path.Combine(root, "proc-fixture")).FullName;
        var procTarget = Path.Combine(procDir, "MediaChat.exe");
        File.WriteAllBytes(procTarget, v1Bytes);
        var procState = Path.Combine(root, "proc-state");
        var v3Bytes = Encoding.UTF8.GetBytes("MZ-NEW-BINARY-0.5.0.0");
        var v3Meta = Metadata(v3Bytes, now, version: "0.5.0.0");
        var v3Env = trusted.Sign(v3Meta);
        var procServer = new FakeUpdaterServer
        {
            ManifestBytes = Json.Encode(v3Env),
            ArtifactPath = v3Meta.url,
            ArtifactBytes = v3Bytes
        };
        using (var procManager = new SelfUpdateManager(Origin, procState, new Version(0, 3, 0, 0), "stable",
                   new[] { trusted.PublicKey }, procServer, () => now))
        {
            var staged = await procManager.CheckAndStageAsync(procTarget, CancellationToken.None);
            var plan = Json.Decode<SelfUpdatePlan>(File.ReadAllBytes(staged.PlanPath));
            using var child = Process.Start(new ProcessStartInfo("powershell.exe", "-NoProfile -Command Start-Sleep -Milliseconds 400")
            {
                UseShellExecute = false,
                CreateNoWindow = true
            });
            plan.parentPid = child.Id;
            bool waited = false;
            var res = SelfUpdateApplier.Apply(plan, new[] { trusted.PublicKey }, now,
                healthCheck: p => SelfUpdateCodec.FileSha256Hex(p) == v3Meta.sha256,
                waitForExit: (pid, ms) =>
                {
                    waited = true;
                    return SelfUpdateApplier.WaitForProcessExit(pid, ms);
                });
            Assert(waited && child.HasExited && res.Status == SelfUpdateStatus.Applied &&
                   SelfUpdateCodec.FileSha256Hex(procTarget) == v3Meta.sha256,
                "waited for parent exit then replaced binary safely");
        }

        var badBackupDir = Directory.CreateDirectory(Path.Combine(root, "bad-backup")).FullName;
        var badTarget = Path.Combine(badBackupDir, "MediaChat.exe");
        var badBackup = Path.Combine(badBackupDir, "backup.bak");
        File.WriteAllBytes(badTarget, v2Bytes);
        File.WriteAllBytes(badBackup, Encoding.UTF8.GetBytes("CORRUPTED"));
        Reject<SelfUpdateException>(() => SelfUpdateApplier.RollbackBackup(badBackup, badTarget, SelfUpdateCodec.Sha256Hex(v1Bytes)),
            "corrupted backup rejected without overwriting target");
        Assert(SelfUpdateCodec.FileSha256Hex(badTarget) == SelfUpdateCodec.Sha256Hex(v2Bytes), "target intact after rejected bad backup");

        Assert(!SelfUpdateApplier.TryHandleCommandLine(Array.Empty<string>()), "empty args ignored");
        Assert(SelfUpdateApplier.TryHandleCommandLine(new[] { SelfUpdateApplier.ProbeArg, @"Local\MediaChat.SelfUpdate.invalid" }),
            "malformed probe name handled safely");
    }

    private static async Task CheckPublishedBundle(string root, string exe)
    {
        using var trusted = new KeyFixture();
        var now = DateTimeOffset.UtcNow;
        var bytes = File.ReadAllBytes(exe);
        var meta = Metadata(bytes, now, FileVersionInfo.GetVersionInfo(exe).FileVersion, minVersion: "");
        var server = new FakeUpdaterServer
        {
            ManifestBytes = Json.Encode(trusted.Sign(meta)),
            ArtifactPath = meta.url,
            ArtifactBytes = bytes
        };
        var target = Path.Combine(root, "MediaChat.exe");
        File.WriteAllText(target, "previous build");
        var keys = new[] { trusted.PublicKey };
        using var manager = new SelfUpdateManager(Origin, Path.Combine(root, "bundle-state"),
            new Version(0, 0, 0, 0), "stable", keys, server, () => now);
        var staged = await manager.CheckAndStageAsync(target, CancellationToken.None);
        var plan = Json.Decode<SelfUpdatePlan>(File.ReadAllBytes(staged.PlanPath));
        plan.parentPid = 0;
        plan.relaunch = false;
        File.WriteAllBytes(staged.PlanPath, Json.Encode(plan));
        Assert(SelfUpdateApplier.TryHandleCommandLine(new[] { SelfUpdateApplier.ApplyArg, staged.PlanPath },
            keys, () => now), "accepted signed single-file update plan");
        Assert(manager.LoadState()?.lastStatus == "applied" && SelfUpdateCodec.FileSha256Hex(target) == meta.sha256,
            "standalone WinUI bundle initialized and acknowledged startup after replacement");
    }

    public static async Task<int> Main(string[] args)
    {
        var basePath = AppDomain.CurrentDomain.BaseDirectory;
        var root = Directory.CreateDirectory(Path.Combine(basePath, "fixture-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            await RunAll(root);
            if (args.Length == 1) await CheckPublishedBundle(root, args[0]);
            Console.WriteLine($"PASS: {checks} self-update fixture checks (fail-closed, ECDSA P-256, tampering, replay, staging, rollback, exit wait)");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex);
            return 1;
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
'@
    [IO.File]::WriteAllText($harness, $code, [Text.UTF8Encoding]::new($false))

    $sources = @(
        (Join-Path $PSScriptRoot 'Api.cs'),
        (Join-Path $PSScriptRoot 'Installer.cs'),
        (Join-Path $PSScriptRoot 'OperationProgress.cs'),
        (Join-Path $PSScriptRoot 'OptionalMods.cs'),
        (Join-Path $PSScriptRoot 'PackArchive.cs'),
        (Join-Path $PSScriptRoot 'Profiles.cs'),
        (Join-Path $PSScriptRoot 'Storage.cs')
    )
    $sources += Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter 'Broker*.cs' | ForEach-Object FullName
    $sources += Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter 'SelfUpdate*.cs' | ForEach-Object FullName
    $sources += $harness

    $exe = Join-Path $temp 'SelfUpdateTests.exe'
    & dotnet $compiler @flags /target:exe /main:MediaChat.SelfUpdateTestMain "/out:$exe" @sources
    if ($LASTEXITCODE) { throw 'Self-update fixture build failed.' }
    if ($Bundle) { & $exe $Bundle }
    else { & $exe }
    if ($LASTEXITCODE) { throw 'Self-update fixture tests failed.' }
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
