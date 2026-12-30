using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection.PortableExecutable;
using System.Security;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace MediaChat;

internal sealed record InstalledJava(string Vendor, string Version, string Architecture, string ExecutablePath);

internal static class InstalledJavaDiscovery
{
    private static readonly StringComparer IgnoreCase = StringComparer.OrdinalIgnoreCase;
    private static readonly string[] VendorDirectories =
    {
        "Java", "JDK", "Oracle", "GraalVM", "Eclipse Adoptium", "Eclipse Foundation", "AdoptOpenJDK",
        "Microsoft", "Azul Systems", "Zulu", "BellSoft", "Amazon Corretto", "IBM", "Semeru",
        "Red Hat", "JetBrains", "SapMachine", "Liberica"
    };
    private static readonly string[] RegistryDirectories =
    {
        @"SOFTWARE\JavaSoft", @"SOFTWARE\Eclipse Adoptium", @"SOFTWARE\Eclipse Foundation",
        @"SOFTWARE\AdoptOpenJDK", @"SOFTWARE\Microsoft\JDK", @"SOFTWARE\Semeru",
        @"SOFTWARE\Azul Systems\Zulu", @"SOFTWARE\BellSoft\Liberica", @"SOFTWARE\Amazon Corretto"
    };
    private static readonly string[] RegistryPathValues = { "JavaHome", "InstallationPath", "Path" };
    private static readonly Regex JavaProduct = new(@"\b(?:Java|OpenJDK)\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    internal static Task<IReadOnlyList<InstalledJava>> FindAsync(string dataRoot, CancellationToken ct, string prismRoot = null) =>
        Task.Run(() => Find(dataRoot, prismRoot, ct), ct);

    private static IReadOnlyList<InstalledJava> Find(string dataRoot, string prismRoot, CancellationToken ct)
    {
        var files = new HashSet<string>(IgnoreCase);
        var searchedRoots = new HashSet<string>(IgnoreCase);
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var targets = new[] { EnvironmentVariableTarget.Process, EnvironmentVariableTarget.User, EnvironmentVariableTarget.Machine };

        void AddLocation(string path)
        {
            ct.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(path)) return;
            path = Environment.ExpandEnvironmentVariables(path.Trim().Trim('"'));
            if (path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                AddExecutable(path);
                return;
            }
            if (LocalPath(path) is not { } folder || !Directory.Exists(folder)) return;
            AddExecutable(Path.Combine(folder, "javaw.exe"));
            AddExecutable(Path.Combine(folder, "bin", "javaw.exe"));
        }

        void AddExecutable(string path)
        {
            var file = LocalPath(path);
            if (file != null && File.Exists(file) && IsJavaName(Path.GetFileName(file))) files.Add(file);
            var directory = Path.GetDirectoryName(file ?? path);
            if (!IsJavaName(Path.GetFileName(path))) return;
            var siblingName = IgnoreCase.Equals(Path.GetFileName(file ?? path), "java.exe") ? "javaw.exe" : "java.exe";
            if (LocalPath(Path.Combine(directory, siblingName)) is { } sibling && File.Exists(sibling) &&
                IsJavaName(Path.GetFileName(sibling))) files.Add(sibling);
        }

        void Scan(string path, int depth)
        {
            if (LocalPath(path) is not { } root || !Directory.Exists(root) || !searchedRoots.Add(root)) return;
            var remaining = 128;
            Walk(root, depth);
            void Walk(string folder, int levels)
            {
                if (remaining-- <= 0) return;
                AddLocation(folder);
                if (levels == 0) return;
                foreach (var child in Children(folder, Math.Min(remaining, 64)))
                {
                    if (remaining <= 0) return;
                    Walk(child, levels - 1);
                }
            }
        }

        void ScanPrism(string path)
        {
            if (LocalPath(path) is not { } root || !Directory.Exists(root)) return;
            var config = ReadSettings(Path.Combine(root, "prismlauncher.cfg"), 1024 * 1024);
            if (config.TryGetValue("JavaPath", out var javaPath) && javaPath.Length > 0) AddLocation(Path.Combine(root, javaPath));
            if (!config.TryGetValue("JavaDir", out var javaDir) || javaDir.Length == 0) javaDir = "java";
            Scan(Path.Combine(root, javaDir), 3);
        }

        foreach (var target in targets)
        {
            foreach (var name in new[] { "JAVA_HOME", "JDK_HOME", "JRE_HOME", "GRAALVM_HOME" })
                AddLocation(ReadEnvironment(name, target));
            foreach (var name in new[] { "PATH", "PRISMLAUNCHER_JAVA_PATHS" })
                foreach (var entry in (ReadEnvironment(name, target) ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries).Take(256))
                    AddLocation(entry);
            foreach (var name in new[] { "JABBA_HOME", "JABBA_DIR" })
                if (LocalPath(ReadEnvironment(name, target)) is { } jabba) Scan(Path.Combine(jabba, "jdk"), 2);
        }
        foreach (var path in InstalledFromRegistry(ct)) AddLocation(path);

        foreach (var directory in new[]
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), Path.Combine(local, "Programs"), local
        }.Where(path => path.Length > 0).Distinct(IgnoreCase))
            foreach (var vendor in VendorDirectories) Scan(Path.Combine(directory, vendor), 2);

        Scan(Path.Combine(home, "Java"), 2);
        Scan(Path.Combine(home, ".jdks"), 2);
        Scan(Path.Combine(home, ".gradle", "jdks"), 2);
        Scan(Path.Combine(home, ".jabba", "jdk"), 2);
        Scan(Path.Combine(dataRoot ?? Path.Combine(local, "MediaChat", "Desktop"), "java"), 2);
        ScanPrism(Path.Combine(roaming, "PrismLauncher"));
        if (prismRoot != null) ScanPrism(prismRoot);
        Scan(Path.Combine(roaming, "MultiMC", "java"), 3);
        Scan(Path.Combine(roaming, ".minecraft", "runtime"), 4);
        Scan(Path.Combine(local, "Packages", "Microsoft.4297127D64EC6_8wekyb3d8bbwe", "LocalCache", "Local", "runtime"), 4);
        Scan(Path.Combine(roaming, "ModrinthApp", "meta", "java_versions"), 3);
        Scan(Path.Combine(roaming, "com.modrinth.theseus", "meta", "java_versions"), 3);

        var found = new List<InstalledJava>();
        foreach (var file in files)
        {
            ct.ThrowIfCancellationRequested();
            if (ReadJava(file) is { } java) found.Add(java);
        }
        return found.GroupBy(java => Path.GetDirectoryName(java.ExecutablePath), IgnoreCase)
            .Select(group => group.FirstOrDefault(java => IgnoreCase.Equals(Path.GetFileName(java.ExecutablePath), "javaw.exe")) ?? group.First())
            .OrderByDescending(java => SortVersion(java.Version))
            .ThenBy(java => java.Vendor, IgnoreCase).ThenBy(java => java.ExecutablePath, IgnoreCase).ToArray();
    }

    private static IEnumerable<string> InstalledFromRegistry(CancellationToken ct)
    {
        var locations = new List<string>();
        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        foreach (var directory in RegistryDirectories)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                using var registry = RegistryKey.OpenBaseKey(hive, view);
                using var root = registry.OpenSubKey(directory);
                var remaining = 128;
                if (root != null) ReadKey(root, 4, ref remaining);
            }
            catch (Exception ex) when (AccessError(ex)) { }
        }
        return locations;

        void ReadKey(RegistryKey key, int depth, ref int remaining)
        {
            ct.ThrowIfCancellationRequested();
            if (remaining-- <= 0) return;
            foreach (var name in RegistryPathValues)
                if (key.GetValue(name) is string directory) locations.Add(directory);
            if (depth == 0) return;
            foreach (var name in key.GetSubKeyNames())
            {
                if (remaining <= 0) return;
                try
                {
                    using var child = key.OpenSubKey(name);
                    if (child != null) ReadKey(child, depth - 1, ref remaining);
                }
                catch (Exception ex) when (AccessError(ex)) { }
            }
        }
    }

    private static InstalledJava ReadJava(string executable)
    {
        try
        {
            string architecture;
            using (var stream = File.Open(executable, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
            using (var pe = new PEReader(stream))
                architecture = pe.PEHeaders.CoffHeader.Machine switch
                {
                    Machine.Amd64 => "x64", Machine.I386 => "x86", Machine.Arm64 => "ARM64", Machine.Arm => "ARM", _ => null
                };
            if (architecture == null) return null;

            var bin = Path.GetDirectoryName(executable);
            var home = IgnoreCase.Equals(Path.GetFileName(bin), "bin") ? Path.GetDirectoryName(bin) : bin;
            var release = ReadSettings(Path.Combine(home, "release"), 32 * 1024);
            if (release.Count == 0 && IgnoreCase.Equals(Path.GetFileName(home), "jre"))
                release = ReadSettings(Path.Combine(Path.GetDirectoryName(home), "release"), 32 * 1024);
            if (release.TryGetValue("JAVA_VERSION", out var version) && IsVersion(version))
            {
                var vendor = release.GetValueOrDefault("IMPLEMENTOR") ?? release.GetValueOrDefault("JAVA_VENDOR");
                var build = release.GetValueOrDefault("JAVA_RUNTIME_VERSION");
                if (release.ContainsKey("GRAALVM_VERSION") && !(vendor?.Contains("GraalVM", StringComparison.OrdinalIgnoreCase) ?? false))
                    vendor = "GraalVM";
                return new InstalledJava(VendorName(vendor), IsVersion(build) ? build : version, architecture, executable);
            }

            var info = FileVersionInfo.GetVersionInfo(executable);
            if (!IsJavaName(info.OriginalFilename) && !JavaProduct.IsMatch(info.ProductName ?? "") &&
                !JavaProduct.IsMatch(info.FileDescription ?? ""))
                return null;
            version = IsVersion(info.ProductVersion) ? info.ProductVersion : info.FileVersion;
            return IsVersion(version) ? new InstalledJava(VendorName(info.CompanyName), version, architecture, executable) : null;
        }
        catch (Exception ex) when (AccessError(ex) || ex is BadImageFormatException or Win32Exception) { return null; }
    }

    private static string VendorName(string value) => value switch
    {
        "Eclipse Adoptium" => "Eclipse Temurin",
        { Length: > 0 and <= 100 } when !value.Any(char.IsControl) => value,
        _ => "Java"
    };

    private static Version SortVersion(string displayVersion)
    {
        var legacy = displayVersion.StartsWith("1.", StringComparison.Ordinal);
        var suffix = displayVersion.IndexOf(legacy && displayVersion.Contains('_') ? '-' : '+');
        var version = suffix < 0 ? displayVersion : displayVersion[..suffix];
        if (version.IndexOf("-ea", StringComparison.OrdinalIgnoreCase) is var earlyAccess && earlyAccess >= 0)
            version = version[..earlyAccess];
        return JabbaCatalog.RuntimeVersion(version);
    }

    private static bool IsVersion(string value) => value is { Length: > 0 and <= 80 } && char.IsAsciiDigit(value[0]) &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '+' or '-' or '_');

    private static bool IsJavaName(string name) => IgnoreCase.Equals(name, "java.exe") || IgnoreCase.Equals(name, "javaw.exe");

    private static Dictionary<string, string> ReadSettings(string path, int limit)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            if (LocalPath(path) is not { } file) return values;
            using var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (stream.Length > limit) return values;
            using var reader = new StreamReader(stream);
            while (reader.ReadLine() is { } line)
            {
                var delimiter = line.IndexOf('=');
                if (delimiter > 0) values.TryAdd(line[..delimiter].Trim(), line[(delimiter + 1)..].Trim().Trim('"'));
            }
        }
        catch (Exception ex) when (AccessError(ex)) { }
        return values;
    }

    private static string[] Children(string path, int count)
    {
        if (count < 1) return Array.Empty<string>();
        try
        {
            var options = new EnumerationOptions { AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = true };
            return Directory.EnumerateDirectories(path, "*", options).Take(count).ToArray();
        }
        catch (Exception ex) when (AccessError(ex)) { return Array.Empty<string>(); }
    }

    private static string ReadEnvironment(string name, EnvironmentVariableTarget target)
    {
        try { return Environment.GetEnvironmentVariable(name, target); }
        catch (Exception ex) when (AccessError(ex)) { return null; }
    }

    private static bool AccessError(Exception ex) => ex is IOException or UnauthorizedAccessException or SecurityException or ArgumentException or NotSupportedException;

    private static string LocalPath(string candidate)
    {
        try
        {
            for (var hop = 0; hop < 12; hop++)
            {
                if (string.IsNullOrEmpty(candidate) || candidate.Length < 4 || candidate[1] != ':' ||
                    !Path.IsPathFullyQualified(candidate) || candidate.IndexOf(':', 2) >= 0) return null;
                var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(candidate));
                var root = Path.GetPathRoot(path);
                if (new DriveInfo(root).DriveType is not (DriveType.Fixed or DriveType.Removable or DriveType.Ram)) return null;
                var parts = path[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
                var current = root;
                candidate = null;
                for (var i = 0; i < parts.Length; i++)
                {
                    current = Path.Combine(current, parts[i]);
                    var attributes = File.GetAttributes(current);
                    if (!attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                    var link = attributes.HasFlag(FileAttributes.Directory)
                        ? (FileSystemInfo)new DirectoryInfo(current) : new FileInfo(current);
                    var target = link.ResolveLinkTarget(returnFinalTarget: false);
                    if (target == null) return null;
                    candidate = Path.Combine(target.FullName, Path.Combine(parts[(i + 1)..]));
                    break;
                }
                if (candidate == null) return path;
            }
        }
        catch (Exception ex) when (AccessError(ex)) { }
        return null;
    }
}
