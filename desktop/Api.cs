using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

public sealed class Account
{
    public string id { get; set; }
    public string name { get; set; }
    public string handle { get; set; }
    public string minecraftName { get; set; }
    public string chatNameStyle { get; set; }
    public AccountNameColor[] nameColors { get; set; }
    public string avatarUrl { get; set; }
    public AccountLook look { get; set; }
    public AccountLook effectiveLook { get; set; }
}

public sealed class AccountLook { public string skin { get; set; } }

public sealed class AccountNameColor
{
    public string color { get; set; }
    public int position { get; set; }
}

public sealed class ChatNamePreference { public string nameStyle { get; set; } }

public sealed class Device
{
    public string verificationUrl { get; set; }
    public string code { get; set; }
    public string secret { get; set; }
    public int expiresIn { get; set; }
}

public sealed class Login
{
    public bool pending { get; set; }
    public string token { get; set; }
    public Account user { get; set; }
}

public sealed class Pack
{
    public string name { get; set; }
    public string releaseId { get; set; }
    public string version { get; set; }
    public string neoForgeVersion { get; set; }
    public Mod[] mods { get; set; }
    public Mod[] files { get; set; }
    public OptionalModGroup[] optionalGroups { get; set; }
}

public sealed class OptionalModGroup
{
    public string id { get; set; }
    public string name { get; set; }
    public Mod[] mods { get; set; }
}

public sealed class Mod
{
    public string id { get; set; }
    public string[] requires { get; set; }
    public string name { get; set; }
    public string title { get; set; }
    public string version { get; set; }
    public string iconUrl { get; set; }
    public string modrinthProjectId { get; set; }
    public string path { get; set; }
    public string sha256 { get; set; }
    public long size { get; set; }
    public string url { get; set; }
    public string modrinthUrl { get; set; }
}

public sealed class Result { public bool ok { get; set; } }
public sealed class DiagnosticRequest { public string id { get; set; } }
public sealed class DiagnosticInbox { public DiagnosticRequest request { get; set; } }
public sealed class DiagnosticLogBody { public string log { get; set; } }

internal static class Json
{
    private static DataContractJsonSerializer Codec<T>() => new(typeof(T),
        new DataContractJsonSerializerSettings { UseSimpleDictionaryFormat = true, MaxItemsInObjectGraph = 524288 });

    internal static byte[] Encode<T>(T value)
    {
        using var buffer = new MemoryStream();
        Codec<T>().WriteObject(buffer, value);
        return buffer.ToArray();
    }

    internal static T Decode<T>(byte[] value) where T : class
    {
        using var buffer = new MemoryStream(value);
        return Codec<T>().ReadObject(buffer) as T ?? throw new InvalidDataException("Пустой ответ JSON.");
    }
}

internal sealed class ApiError : Exception
{
    internal HttpStatusCode Status { get; }
    internal ApiError(HttpStatusCode status) : base(status switch
    {
        HttpStatusCode.Unauthorized => "Сеанс завершен. Войдите снова.",
        HttpStatusCode.Gone => "Срок действия кода истек. Повторите вход.",
        HttpStatusCode.Forbidden => "Нет доступа к этой операции.",
        _ => "Сервер вернул ошибку HTTP " + (int)status + "."
    }) => Status = status;
}

internal enum DownloadSource
{
    Cache,
    Modrinth,
    Mirror,
    MirrorFallback
}

internal sealed partial class Api : IDisposable
{
    private const string DefaultOrigin = "http://127.0.0.1:3210";
    private readonly HttpClient client;
    private readonly HttpClient modrinth;
    internal string Origin => client.BaseAddress.GetLeftPart(UriPartial.Authority);

    internal static string NormalizeOrigin(string address)
    {
        var value = (address ?? DefaultOrigin).Trim();
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || !(uri.Scheme == "https" || uri.Scheme == "http" && uri.IsLoopback)
            || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != ""
            || value.IndexOf('\\') >= 0 || value.IndexOf('@') >= 0)
            throw new InvalidDataException("Укажите HTTPS-адрес или локальный HTTP без пути, параметров и логина.");
        var firstSlash = value.IndexOf('/', uri.Scheme.Length + 3);
        if (firstSlash >= 0 && firstSlash != value.Length - 1)
            throw new InvalidDataException("Укажите адрес сервера без пути.");
        return uri.GetLeftPart(UriPartial.Authority);
    }

    internal Api(string address, HttpMessageHandler handler = null, HttpMessageHandler modrinthHandler = null)
    {
        var uri = new Uri(NormalizeOrigin(address));
        client = new HttpClient(handler ?? new HttpClientHandler
        {
            AllowAutoRedirect = false, UseCookies = false, UseProxy = !uri.IsLoopback
        }) { BaseAddress = uri, Timeout = TimeSpan.FromSeconds(35) };
        modrinth = new HttpClient(modrinthHandler ?? new HttpClientHandler
        {
            AllowAutoRedirect = false, UseCookies = false, UseProxy = true
        }) { Timeout = TimeSpan.FromMinutes(5) };
    }

    private async Task<HttpResponseMessage> Request(string path, string token, string json, CancellationToken ct)
    {
        if (!TryResolve(path, out var uri)) throw new InvalidDataException("Запрос должен вести на выбранный сервер MediaChat.");
        using var request = new HttpRequestMessage(json == null ? HttpMethod.Get : HttpMethod.Post, uri);
        if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (json != null) request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.IsSuccessStatusCode) return response;
        response.Dispose();
        throw new ApiError(response.StatusCode);
    }

    private bool TryResolve(string path, out Uri uri)
    {
        uri = null;
        return !string.IsNullOrEmpty(path) && Uri.TryCreate(client.BaseAddress, path, out uri) &&
            uri.UserInfo.Length == 0 && uri.Fragment.Length == 0 &&
            string.Equals(uri.GetLeftPart(UriPartial.Authority), Origin, StringComparison.OrdinalIgnoreCase);
    }

    private static async Task<long> Copy(HttpContent content, Stream output, long limit, CancellationToken ct)
    {
        if (content.Headers.ContentLength > limit) throw new InvalidDataException("Ответ превышает допустимый размер.");
        using var input = await content.ReadAsStreamAsync().ConfigureAwait(false);
        using var interrupt = ct.Register(input.Dispose);
        var buffer = new byte[65536];
        long count = 0;
        int n;
        while ((n = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
        {
            count += n;
            if (count > limit) throw new InvalidDataException("Ответ превышает допустимый размер.");
            await output.WriteAsync(buffer, 0, n, ct).ConfigureAwait(false);
        }
        ct.ThrowIfCancellationRequested();
        return count;
    }

    private async Task<T> Read<T>(string path, string token, string json, CancellationToken ct, long limit = 2 * 1024 * 1024) where T : class
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        using var response = await Request(path, token, json, timeout.Token).ConfigureAwait(false);
        using var data = new MemoryStream();
        await Copy(response.Content, data, limit, timeout.Token).ConfigureAwait(false);
        return Json.Decode<T>(data.ToArray());
    }

    internal async Task<Login> SignIn(Action<Uri, string> open, CancellationToken ct)
    {
        var device = await Read<Device>("/api/device/start", null, "{\"kind\":\"desktop\"}", ct);
        if (string.IsNullOrWhiteSpace(device.code) || string.IsNullOrWhiteSpace(device.secret)
            || device.code == device.secret || device.expiresIn <= 0
            || device.verificationUrl != Origin + "/?device=" + Uri.EscapeDataString(device.code))
            throw new InvalidDataException("Некорректная ссылка подтверждения.");
        using var expires = CancellationTokenSource.CreateLinkedTokenSource(ct);
        expires.CancelAfter(TimeSpan.FromSeconds(Math.Min(device.expiresIn, 300)));
        ct.ThrowIfCancellationRequested();
        open(new Uri(device.verificationUrl), device.code);
        var secret = "{\"secret\":" + Encoding.UTF8.GetString(Json.Encode(device.secret)) + "}";
        try
        {
            while (true)
            {
                await Task.Delay(2000, expires.Token);
                var result = await Read<Login>("/api/device/poll", null, secret, expires.Token);
                if (result.pending) continue;
                if (string.IsNullOrWhiteSpace(result.token) || string.IsNullOrWhiteSpace(result.user?.id))
                    throw new InvalidDataException("Сервер не подтвердил вход.");
                return result;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && expires.IsCancellationRequested)
        {
            throw new ApiError(HttpStatusCode.Gone);
        }
    }

    internal async Task<byte[]> HealthDocument(CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(6));
        using var response = await Request("/api/health", null, null, timeout.Token).ConfigureAwait(false);
        if (response.StatusCode != HttpStatusCode.OK ||
            response.Content.Headers.ContentType?.MediaType != "application/json")
            throw new InvalidDataException("Сервер не подтвердил, что это MediaChat.");
        using var data = new MemoryStream();
        await Copy(response.Content, data, 4096, timeout.Token).ConfigureAwait(false);
        return data.ToArray();
    }

    internal Task<Account> Me(string token, CancellationToken ct) => Read<Account>("/api/me", token, null, ct);
    internal Task<ChatNamePreference> UpdateChatNamePreference(string token, string style, CancellationToken ct) =>
        Read<ChatNamePreference>("/api/chat/name-preference", token,
            Encoding.UTF8.GetString(Json.Encode(new ChatNamePreference { nameStyle = style })), ct);
    internal Task<DiagnosticInbox> DiagnosticInbox(string token, CancellationToken ct) =>
        Read<DiagnosticInbox>("/api/metrics/diagnostics", token, null, ct);

    internal Task<Result> SendDiagnosticLog(Guid request, string log, string token, CancellationToken ct) =>
        Read<Result>("/api/metrics/diagnostics/" + request, token,
            Encoding.UTF8.GetString(Json.Encode(new DiagnosticLogBody { log = log })), ct);
    internal Task<byte[]> Skin(Account account, string token, CancellationToken ct) => Avatar(account, token, true, ct);

    internal async Task<byte[]> Avatar(Account account, string token, bool skin, CancellationToken ct)
    {
        var path = skin ? account?.effectiveLook?.skin ?? account?.look?.skin : account?.avatarUrl;
        var part = skin ? "/skin" : "/avatar";
        if (string.IsNullOrWhiteSpace(account?.id) || !TryResolve(path, out var uri) ||
            uri.AbsolutePath != "/api/looks/" + Uri.EscapeDataString(account.id) + part)
            return null;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        using var response = await Request(uri.AbsoluteUri, token, null, timeout.Token).ConfigureAwait(false);
        if (response.Content.Headers.ContentType?.MediaType != "image/png") return null;
        using var data = new MemoryStream();
        await Copy(response.Content, data, 1024 * 1024, timeout.Token).ConfigureAwait(false);
        var png = data.ToArray();
        if (png.Length < 33 || png[0] != 137 || Encoding.ASCII.GetString(png, 1, 3) != "PNG" ||
            Encoding.ASCII.GetString(png, 12, 4) != "IHDR" ||
            (skin && (png[16] != 0 || png[17] != 0 || png[18] != 0 || png[19] != 64 ||
                png[20] != 0 || png[21] != 0 || png[22] != 0 || (png[23] != 64 && png[23] != 32))))
            return null;
        return png;
    }
    internal Task<HttpResponseMessage> PackEvents(string token, CancellationToken ct) =>
        Request("/api/pack/events", token, null, ct);
    internal Task<HttpResponseMessage> ProfileEvents(string token, CancellationToken ct) =>
        Request("/api/profile/events", token, null, ct);
    internal async Task<byte[]> ModIcon(Mod mod, string token, CancellationToken ct)
    {
        if (mod?.sha256?.Length != 64 || !mod.sha256.All(Uri.IsHexDigit) ||
            !string.Equals(mod.iconUrl, "/api/pack/icons/" + mod.sha256, StringComparison.Ordinal)) return null;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(6));
        using var output = new MemoryStream();
        try
        {
            using var response = await Request(mod.iconUrl, token, null, timeout.Token).ConfigureAwait(false);
            if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentType?.MediaType != "image/png") return null;
            await Copy(response.Content, output, 128 * 1024, timeout.Token).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) when (timeout.IsCancellationRequested) { return null; }
        var png = output.ToArray();
        if (png.Length < 33 || !png.Take(8).SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) ||
            Encoding.ASCII.GetString(png, 12, 4) != "IHDR" || png[16] != 0 || png[17] != 0 || png[18] != 0 ||
            png[20] != 0 || png[21] != 0 || png[22] != 0 || png[19] is 0 or > 128 || png[23] is 0 or > 128) return null;
        return png;
    }
    internal Task<BrokerConfig> BrokerConfig(string token, CancellationToken ct) => Read<BrokerConfig>("/api/broker/config", token, null, ct);
    internal Task<BrokerCode> BrokerCode(string token, string server, string nonce, CancellationToken ct) =>
        Read<BrokerCode>("/api/broker/code", token, "{\"server\":" + Encoding.UTF8.GetString(Json.Encode(server)) +
            ",\"nonce\":" + Encoding.UTF8.GetString(Json.Encode(nonce)) + "}", ct);

    private async Task Write(string path, string token, string data, CancellationToken ct)
    {
        if (!(await Read<Result>(path, token, data, ct)).ok)
            throw new InvalidDataException("Сервер не подтвердил операцию.");
    }

    internal Task Logout(string token, CancellationToken ct) => Write("/api/logout", token, "{}", ct);
    internal Task RevokeBroker(string token, CancellationToken ct) => Write("/api/broker/revoke", token, "{}", ct);
    internal Task Report(string token, string text, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(text) || Encoding.UTF8.GetByteCount(text) > 128 * 1024)
            throw new InvalidDataException("Укажите текст отчета до 128 КиБ.");
        return Write("/api/reports", token, "{\"text\":" + Encoding.UTF8.GetString(Json.Encode(text)) + "}", ct);
    }

    private const int MinDownloadConnections = 8;

    private static void EnsureConnectionLimit(Uri uri)
    {
#if !NET
        if (uri == null || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return;
        try
        {
            var servicePoint = ServicePointManager.FindServicePoint(uri);
            if (servicePoint.ConnectionLimit < MinDownloadConnections)
                servicePoint.ConnectionLimit = MinDownloadConnections;
        }
        catch (NotSupportedException) { }
        catch (ArgumentException) { }
#endif
    }

    internal async Task Download(Mod mod, string token, Stream output, CancellationToken ct,
        Action<long> onBytes = null, Action<DownloadSource> onSource = null)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(5));
        Exception primaryFailure = null;
        if (mod.modrinthUrl != null)
        {
            try
            {
                var modrinthUri = new Uri(mod.modrinthUrl);
                EnsureConnectionLimit(modrinthUri);
                onSource?.Invoke(DownloadSource.Modrinth);
                using var primary = CancellationTokenSource.CreateLinkedTokenSource(ct);
                primary.CancelAfter(TimeSpan.FromMinutes(3));
                using var request = new HttpRequestMessage(HttpMethod.Get, modrinthUri);
                using var response = await modrinth.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, primary.Token)
                    .ConfigureAwait(false);
                response.EnsureSuccessStatusCode();
                await DownloadVerified(response.Content, mod, output, primary.Token, onBytes).ConfigureAwait(false);
                return;
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                primaryFailure = ex;
                onBytes?.Invoke(0);
                Reset(output);
            }
        }
        try
        {
            EnsureConnectionLimit(client.BaseAddress);
            onSource?.Invoke(primaryFailure != null ? DownloadSource.MirrorFallback : DownloadSource.Mirror);
            timeout.CancelAfter(TimeSpan.FromMinutes(5));
            using var response = await Request(mod.url, token, null, timeout.Token).ConfigureAwait(false);
            await DownloadVerified(response.Content, mod, output, timeout.Token, onBytes).ConfigureAwait(false);
        }
        catch (Exception fallback) when (primaryFailure != null && !(fallback is OperationCanceledException))
        {
            throw new IOException("Не удалось скачать " + mod.name + " из Modrinth и с MediaChat сервера.",
                new AggregateException(primaryFailure, fallback));
        }
    }

    private static void Reset(Stream output)
    {
        if (!output.CanSeek) throw new IOException("Нельзя повторить загрузку в поток без перемотки.");
        output.SetLength(0);
        output.Position = 0;
    }

    private static async Task DownloadVerified(HttpContent content, Mod mod, Stream output, CancellationToken ct,
        Action<long> onBytes = null)
    {
        Reset(output);
        if (content.Headers.ContentLength.HasValue && content.Headers.ContentLength.Value != mod.size)
            throw new InvalidDataException("Размер не совпал для " + mod.name);
        using var sha = SHA256.Create();
        using var input = await content.ReadAsStreamAsync().ConfigureAwait(false);
        using var interrupt = ct.Register(input.Dispose);
        var buffer = new byte[65536];
        long count = 0;
        int read;
        while ((read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
        {
            count += read;
            if (count > mod.size) throw new InvalidDataException("Размер превысил манифест для " + mod.name);
            sha.TransformBlock(buffer, 0, read, buffer, 0);
            await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
            onBytes?.Invoke(count);
        }
        sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
        if (count != mod.size || !string.Equals(BitConverter.ToString(sha.Hash).Replace("-", ""),
                mod.sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Размер или SHA-256 не совпал для " + mod.name);
    }

    public void Dispose()
    {
        client.Dispose();
        modrinth.Dispose();
    }
}
