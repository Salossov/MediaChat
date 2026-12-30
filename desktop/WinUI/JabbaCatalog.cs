using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal sealed record JavaRelease(string Vendor, string Version, string Selector, int Major)
{
    public override string ToString() => $"{Vendor} {Version}";
}

internal static class JabbaCatalog
{
    private const int MaxIndexBytes = 8 * 1024 * 1024;
    internal static readonly Uri Index = new("https://raw.githubusercontent.com/Jabba-Team/jabba/main/index.json");
    private static readonly HttpClient Http = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false
    });

    private static readonly (string Key, string Name)[] Vendors =
    {
        ("graalvm", "GraalVM"),
        ("temurin", "Eclipse Temurin"),
        ("graalvm_community", "GraalVM Community"),
        ("corretto", "Amazon Corretto"),
        ("zulu", "Azul Zulu"),
        ("liberica", "BellSoft Liberica"),
        ("aoj", "AdoptOpenJDK"),
        ("aoj_openj9", "AdoptOpenJDK OpenJ9"),
        ("dragonwell", "Alibaba Dragonwell"),
        ("semeru", "IBM Semeru"),
        ("jetbrains", "JetBrains Runtime"),
        ("mandrel", "Mandrel"),
        ("microsoft", "Microsoft OpenJDK"),
        ("openlogic", "OpenLogic OpenJDK"),
        ("ojdk_build", "ojdkbuild"),
        ("oracle", "Oracle JDK"),
        ("oracle_open_jdk", "Oracle OpenJDK"),
        ("redhat", "Red Hat OpenJDK"),
        ("sap_machine", "SAP SapMachine"),
        ("kona", "Tencent Kona"),
        ("trava", "Trava OpenJDK")
    };

    private static readonly Regex ExactVersion = new(@"\A(?:[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}|1\.[5-8]\.0-[0-9]{1,4})\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    internal static async Task<IReadOnlyList<JavaRelease>> LoadAsync(CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        try
        {
            using var response = await Http.GetAsync(Index, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
            response.EnsureSuccessStatusCode();
            if (response.Content.Headers.ContentLength > MaxIndexBytes)
                throw new InvalidDataException("Каталог Jabba слишком большой.");
            await using var source = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
            using var buffer = new MemoryStream();
            var chunk = new byte[64 * 1024];
            int count;
            while ((count = await source.ReadAsync(chunk.AsMemory(), timeout.Token).ConfigureAwait(false)) > 0)
            {
                if (buffer.Length + count > MaxIndexBytes)
                    throw new InvalidDataException("Каталог Jabba слишком большой.");
                buffer.Write(chunk, 0, count);
            }
            buffer.Position = 0;
            return Parse(buffer);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new IOException("Каталог Jabba не ответил вовремя.");
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException)
        {
            throw new IOException("Не удалось загрузить каталог Jabba.", ex);
        }
    }

    internal static IReadOnlyList<JavaRelease> Parse(Stream source)
    {
        using var json = JsonDocument.Parse(source);
        if (!TryObject(json.RootElement, "windows", out var windows) ||
            !TryObject(windows, "amd64", out var amd64))
            throw new InvalidDataException("В каталоге Jabba нет раздела Windows x64.");

        var choices = new List<(JavaRelease Release, Version Version, int VendorOrder)>();
        for (var order = 0; order < Vendors.Length; order++)
        {
            var (key, name) = Vendors[order];
            if (!TryObject(amd64, "jdk@" + key, out var versions)) continue;
            var found = new HashSet<Version>();
            foreach (var item in versions.EnumerateObject())
            {
                if (TryExactVersion(key, item.Name, out var version) && IsZip(item.Value) && found.Add(version))
                    choices.Add((new JavaRelease(name, item.Name, key + "@" + item.Name, version.Major), version, order));
            }
        }
        if (choices.Count == 0) throw new InvalidDataException("В каталоге Jabba нет подходящих выпусков Java.");
        return choices.OrderBy(entry => entry.Version.Major == 21 ? 0 : 1)
            .ThenBy(entry => entry.VendorOrder).ThenByDescending(entry => entry.Version)
            .Select(entry => entry.Release).ToArray();
    }

    internal static bool TryExactSelector(JavaRelease release, out string vendor, out Version version)
    {
        vendor = null;
        version = null;
        if (release?.Selector == null) return false;
        var separator = release.Selector.IndexOf('@');
        if (separator <= 0 || !string.Equals(release.Selector[(separator + 1)..], release.Version, StringComparison.Ordinal))
            return false;
        vendor = release.Selector[..separator];
        var key = vendor;
        return Vendors.Any(option => option.Key == key && option.Name == release.Vendor) &&
            TryExactVersion(vendor, release.Version, out version) && version.Major == release.Major;
    }

    internal static Version RuntimeVersion(string value)
    {
        if (string.IsNullOrEmpty(value)) return null;
        var version = value.Split('+')[0];
        if (version.StartsWith("1.", StringComparison.Ordinal))
        {
            var parts = version.Replace('_', '-').Split(new[] { '.', '-' });
            if (parts.Length is 3 or 4 && int.TryParse(parts[1], out var major) && parts[2] == "0")
            {
                if (parts.Length == 3) return new Version(major, 0, 0, 0);
                if (int.TryParse(parts[3], out var update) && update >= 0) return new Version(major, 0, update, 0);
            }
            return null;
        }
        if (!Version.TryParse(version.Contains('.') ? version : version + ".0", out var parsed))
            return null;
        return new Version(parsed.Major, parsed.Minor, Math.Max(parsed.Build, 0), Math.Max(parsed.Revision, 0));
    }

    private static bool TryExactVersion(string vendor, string raw, out Version version)
    {
        version = null;
        if (!ExactVersion.IsMatch(raw)) return false;
        var parsed = RuntimeVersion(raw);
        if (parsed == null || parsed.Major < 5) return false;
        // Historical GraalVM release numbers used the GraalVM VM version even when Java was 8, 11 or 17.
        if ((vendor == "graalvm" || vendor == "graalvm_community") && (parsed.Major < 17 || parsed.Minor != 0))
            return false;
        if (vendor == "mandrel" && parsed.Major < 25) return false;
        version = parsed;
        return true;
    }

    private static bool TryObject(JsonElement parent, string name, out JsonElement value)
    {
        value = default;
        return parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(name, out value) &&
            value.ValueKind == JsonValueKind.Object;
    }

    private static bool IsZip(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String) return false;
        var raw = value.GetString();
        return raw.StartsWith("zip+", StringComparison.Ordinal) && Uri.TryCreate(raw[4..], UriKind.Absolute, out var uri) &&
            uri.Scheme == "https" && uri.UserInfo.Length == 0;
    }
}
