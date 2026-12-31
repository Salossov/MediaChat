using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Graphics.Imaging;

namespace MediaChat;

internal static class OptionalModAssets
{
    private const int MaxIconBytes = 256 * 1024;
    private static readonly Regex ProjectIdPattern = new(@"\A[A-Za-z0-9]{1,32}\z", RegexOptions.CultureInvariant);
    private static readonly Regex FileSeparators = new(@"[\s_-]+", RegexOptions.CultureInvariant);
    private static readonly string UserAgent = $"MediaChat/{typeof(OptionalModAssets).Assembly.GetName().Version} (+https://github.com/Salossov/MediaChat)";
    private static readonly HttpClient Modrinth = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });

    internal sealed record Project(string Title, Uri Icon);

    internal static string Label(string text, int limit)
    {
        text = text?.Trim();
        return string.IsNullOrEmpty(text) || text.Length > limit || text.Any(char.IsControl) ? null : text;
    }

    internal static string Title(Mod mod)
    {
        if (Label(mod.title, 160) is { } title) return title;
        var fallback = (mod.name ?? "").Trim();
        if (fallback.EndsWith(".jar", StringComparison.OrdinalIgnoreCase)) fallback = fallback[..^4];
        return Label(FileSeparators.Replace(fallback, " "), 200) ?? DesktopUiText.Translate("Мод", "Mod");
    }

    internal static string ProjectId(Mod mod)
    {
        if (mod.modrinthProjectId is { } id && ProjectIdPattern.IsMatch(id)) return id;
        if (!TryCdnUri(mod.modrinthUrl, out var download)) return null;
        var parts = download.AbsolutePath.Split('/');
        return parts.Length >= 6 && parts[1] == "data" && parts[3] == "versions" && ProjectIdPattern.IsMatch(parts[2])
            ? parts[2] : null;
    }

    internal static async Task<Dictionary<string, Project>> ProjectsAsync(IEnumerable<string> ids, CancellationToken ct)
    {
        var projects = new Dictionary<string, Project>(StringComparer.Ordinal);
        var requested = ids.Where(id => id != null).Distinct(StringComparer.Ordinal).ToArray();
        if (requested.Length == 0) return projects;

        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(TimeSpan.FromSeconds(7));
        foreach (var batch in requested.Chunk(24))
        {
            if (budget.IsCancellationRequested) break;
            var query = Uri.EscapeDataString(JsonSerializer.Serialize(batch));
            var uri = new Uri("https://api.modrinth.com/v2/projects?ids=" + query);
            var data = await GetBytesAsync(uri, 1024 * 1024, budget.Token).ConfigureAwait(false);
            if (data == null) continue;
            try
            {
                using var document = JsonDocument.Parse(data);
                if (document.RootElement.ValueKind != JsonValueKind.Array) continue;
                foreach (var project in document.RootElement.EnumerateArray())
                {
                    var id = ReadString(project, "id");
                    if (id == null || !batch.Contains(id, StringComparer.Ordinal)) continue;
                    var title = Label(ReadString(project, "title"), 160);
                    var icon = TryCdnUri(ReadString(project, "icon_url"), out var candidate) &&
                        candidate.AbsolutePath.StartsWith("/data/" + id + "/", StringComparison.Ordinal) ? candidate : null;
                    projects[id] = new Project(title, icon);
                }
            }
            catch (JsonException) { }
        }
        ct.ThrowIfCancellationRequested();
        return projects;
    }

    internal static async Task<BitmapImage> IconAsync(Mod mod, Uri publicIcon,
        Func<Mod, CancellationToken, Task<byte[]>> loadIcon, CancellationToken ct)
    {
        if (loadIcon != null && !string.IsNullOrEmpty(mod.iconUrl))
        {
            try
            {
                var serverIcon = await DecodeIconAsync(await loadIcon(mod, ct), ct);
                if (serverIcon != null) return serverIcon;
            }
            catch (Exception ex) when (ex is HttpRequestException or ApiError or IOException or OperationCanceledException)
            {
                ct.ThrowIfCancellationRequested();
            }
        }
        return publicIcon == null ? null : await DecodeIconAsync(await GetBytesAsync(publicIcon, MaxIconBytes, ct), ct);
    }

    private static bool TryCdnUri(string value, out Uri uri) =>
        Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme == "https" && uri.Host == "cdn.modrinth.com" &&
        uri.IsDefaultPort && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0 &&
        !value.Contains('\\') && !value.Contains("/../") && !value.Contains("/./") &&
        !value.Contains("%2f", StringComparison.OrdinalIgnoreCase) && !value.Contains("%5c", StringComparison.OrdinalIgnoreCase) &&
        !value.Contains("%2e", StringComparison.OrdinalIgnoreCase) && !value.Contains("%25", StringComparison.OrdinalIgnoreCase);

    private static string ReadString(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static async Task<byte[]> GetBytesAsync(Uri uri, int maximum, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var token = timeout.Token;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            request.Headers.UserAgent.ParseAdd(UserAgent);
            using var response = await Modrinth.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength > maximum) return null;
            using var stream = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
            using var bytes = new MemoryStream();
            var buffer = new byte[8192];
            int count;
            while ((count = await stream.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)) != 0)
            {
                if (bytes.Length + count > maximum) return null;
                bytes.Write(buffer, 0, count);
            }
            return bytes.ToArray();
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or OperationCanceledException)
        {
            return null;
        }
    }

    private static async Task<BitmapImage> DecodeIconAsync(byte[] bytes, CancellationToken ct)
    {
        if (bytes is not { Length: > 0 and <= MaxIconBytes }) return null;
        try
        {
            using var stream = new MemoryStream(bytes, false);
            using var random = stream.AsRandomAccessStream();
            var decoder = await BitmapDecoder.CreateAsync(random).AsTask(ct);
            if (decoder.PixelWidth is 0 or > 1024 || decoder.PixelHeight is 0 or > 1024) return null;
            random.Seek(0);
            var image = new BitmapImage { DecodePixelWidth = 64 };
            await image.SetSourceAsync(random).AsTask(ct);
            return image;
        }
        catch (Exception ex) when (ex is COMException or ArgumentException or IOException or NotSupportedException)
        {
            return null;
        }
    }
}
