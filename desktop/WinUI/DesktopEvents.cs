using System;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class DesktopEvents
{
    internal static Task ListenForPacksAsync(Api api, string token, Action<bool, string> onPack, CancellationToken ct) =>
        ListenAsync(cancel => api.PackEvents(token, cancel), (kind, payload) =>
        {
            if (kind != "pack" || payload == null) return;
            using var data = JsonDocument.Parse(payload);
            if (data.RootElement.ValueKind != JsonValueKind.Object || !data.RootElement.TryGetProperty("version", out var version) ||
                version.ValueKind is not (JsonValueKind.Null or JsonValueKind.String)) return;
            var name = data.RootElement.TryGetProperty("name", out var title) && title.ValueKind == JsonValueKind.String
                ? title.GetString() : null;
            onPack(version.ValueKind == JsonValueKind.String, name);
        }, null, ct);

    internal static Task ListenForProfileAsync(Api api, string token, Action onChanged, Action<bool> onConnected, CancellationToken ct) =>
        ListenAsync(cancel => api.ProfileEvents(token, cancel), (kind, _) =>
        {
            if (kind is "ready" or "profile") onChanged();
        }, onConnected, ct);

    private static async Task ListenAsync(Func<CancellationToken, Task<HttpResponseMessage>> open,
        Action<string, string> onEvent, Action<bool> onConnected, CancellationToken ct)
    {
        var retrySeconds = 2;
        while (!ct.IsCancellationRequested)
        {
            var connected = false;
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(15));
                using var response = await open(timeout.Token).ConfigureAwait(false);
                if (response.Content.Headers.ContentType?.MediaType != "text/event-stream")
                    throw new InvalidDataException("Expected a text/event-stream response.");
                using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
                await ReadAsync(stream, (kind, payload) =>
                {
                    if (!connected)
                    {
                        connected = true;
                        onConnected?.Invoke(true);
                    }
                    retrySeconds = 2;
                    onEvent(kind, payload);
                }, timeout, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException or HttpRequestException or ApiError or JsonException or
                OperationCanceledException or ObjectDisposedException) { }
            finally { if (connected) onConnected?.Invoke(false); }

            try { await Task.Delay(TimeSpan.FromSeconds(retrySeconds), ct).ConfigureAwait(false); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            retrySeconds = Math.Min(60, retrySeconds * 2);
        }
    }

    private static async Task ReadAsync(Stream stream, Action<string, string> onEvent, CancellationTokenSource timeout,
        CancellationToken ct)
    {
        var buffer = new byte[4096];
        var line = new byte[4096];
        var length = 0;
        string kind = null;
        string payload = null;
        while (true)
        {
            timeout.CancelAfter(TimeSpan.FromSeconds(70));
            var read = await stream.ReadAsync(buffer.AsMemory(), timeout.Token).ConfigureAwait(false);
            if (read == 0) return;
            for (var i = 0; i < read; ++i)
            {
                if (buffer[i] is not (byte)'\n')
                {
                    if (length == line.Length) throw new InvalidDataException("Event line is too large.");
                    line[length++] = buffer[i];
                    continue;
                }

                if (length > 0 && line[length - 1] == (byte)'\r') --length;
                var text = Encoding.UTF8.GetString(line, 0, length);
                length = 0;
                if (text == "")
                {
                    if (kind != null)
                    {
                        ct.ThrowIfCancellationRequested();
                        onEvent(kind, payload);
                    }
                    kind = null;
                    payload = null;
                }
                else if (text.StartsWith("event:", StringComparison.Ordinal)) kind = text[6..].Trim();
                else if (text.StartsWith("data:", StringComparison.Ordinal)) payload = text[5..].TrimStart(' ');
            }
        }
    }
}
