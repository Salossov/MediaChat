using System;
using System.Diagnostics;
using System.IO;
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
}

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
    public string version { get; set; }
    public Mod[] mods { get; set; }
    public Mod[] files { get; set; }
}

public sealed class Mod
{
    public string name { get; set; }
    public string path { get; set; }
    public string sha256 { get; set; }
    public long size { get; set; }
    public string url { get; set; }
    public string modrinthUrl { get; set; }
}

public sealed class Result { public bool ok { get; set; } }

internal static class Json
{
    private static DataContractJsonSerializer Codec<T>() => new(typeof(T),
        new DataContractJsonSerializerSettings { UseSimpleDictionaryFormat = true, MaxItemsInObjectGraph = 65536 });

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

internal sealed class Api : IDisposable
{
    private readonly HttpClient client;
    private readonly HttpClient modrinth;
    internal string Origin => client.BaseAddress.GetLeftPart(UriPartial.Authority);

    internal Api(string address, HttpMessageHandler handler = null, HttpMessageHandler modrinthHandler = null)
    {
        if (!Uri.TryCreate(address ?? "http://127.0.0.1:3210", UriKind.Absolute, out var uri)
            || !(uri.Scheme == "https" || uri.Scheme == "http" && uri.IsLoopback)
            || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "")
            throw new InvalidDataException("MEDIA_CHAT_URL должен содержать адрес HTTPS или локальный HTTP без пути.");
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
        using var request = new HttpRequestMessage(json == null ? HttpMethod.Get : HttpMethod.Post, path);
        if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (json != null) request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.IsSuccessStatusCode) return response;
        response.Dispose();
        throw new ApiError(response.StatusCode);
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

    private async Task<T> Read<T>(string path, string token, string json, CancellationToken ct) where T : class
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        using var response = await Request(path, token, json, timeout.Token).ConfigureAwait(false);
        using var data = new MemoryStream();
        await Copy(response.Content, data, 2 * 1024 * 1024, timeout.Token).ConfigureAwait(false);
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

    internal Task<Account> Me(string token, CancellationToken ct) => Read<Account>("/api/me", token, null, ct);
    internal Task<Pack> Manifest(string token, CancellationToken ct) => Read<Pack>("/api/pack", token, null, ct);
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

    internal async Task Download(Mod mod, string token, Stream output, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(5));
        Exception primaryFailure = null;
        if (mod.modrinthUrl != null)
        {
            try
            {
                using var primary = CancellationTokenSource.CreateLinkedTokenSource(ct);
                primary.CancelAfter(TimeSpan.FromMinutes(3));
                using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(mod.modrinthUrl));
                using var response = await modrinth.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, primary.Token)
                    .ConfigureAwait(false);
                response.EnsureSuccessStatusCode();
                await DownloadVerified(response.Content, mod, output, primary.Token).ConfigureAwait(false);
                return;
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                primaryFailure = ex;
                Reset(output);
            }
        }
        try
        {
            timeout.CancelAfter(TimeSpan.FromMinutes(5));
            using var response = await Request(mod.url, token, null, timeout.Token).ConfigureAwait(false);
            await DownloadVerified(response.Content, mod, output, timeout.Token).ConfigureAwait(false);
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

    private static async Task DownloadVerified(HttpContent content, Mod mod, Stream output, CancellationToken ct)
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
