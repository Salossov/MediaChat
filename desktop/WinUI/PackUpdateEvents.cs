using System;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class PackUpdateEvents
{
    internal static async Task ListenAsync(Api api, string token, Action<bool, string> onPack, CancellationToken ct)
    {
        var retrySeconds = 2;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(15));
                using var response = await api.PackEvents(token, timeout.Token).ConfigureAwait(false);
                if (response.Content.Headers.ContentType?.MediaType != "text/event-stream")
                    throw new InvalidDataException("Сервер не открыл поток событий сборки.");
                using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
                await ReadAsync(stream, (available, name) =>
                {
                    retrySeconds = 2;
                    onPack(available, name);
                }, timeout, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is IOException or HttpRequestException or ApiError or JsonException or
                OperationCanceledException or ObjectDisposedException) { }

            try { await Task.Delay(TimeSpan.FromSeconds(retrySeconds), ct).ConfigureAwait(false); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            retrySeconds = Math.Min(60, retrySeconds * 2);
        }
    }

    private static async Task ReadAsync(Stream stream, Action<bool, string> onPack, CancellationTokenSource timeout,
        CancellationToken ct)
    {
        var buffer = new byte[4096];
        var line = new byte[4096];
        var length = 0;
        var packEvent = false;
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
                    if (length == line.Length) throw new InvalidDataException("Событие сборки слишком большое.");
                    line[length++] = buffer[i];
                    continue;
                }

                if (length > 0 && line[length - 1] == (byte)'\r') --length;
                var text = Encoding.UTF8.GetString(line, 0, length);
                length = 0;
                if (text == "")
                {
                    if (packEvent && payload != null)
                    {
                        using var data = JsonDocument.Parse(payload);
                        if (data.RootElement.ValueKind == JsonValueKind.Object && data.RootElement.TryGetProperty("version", out var version) &&
                            version.ValueKind is JsonValueKind.Null or JsonValueKind.String)
                        {
                            ct.ThrowIfCancellationRequested();
                            var name = data.RootElement.TryGetProperty("name", out var title) && title.ValueKind == JsonValueKind.String
                                ? title.GetString() : null;
                            onPack(version.ValueKind == JsonValueKind.String, name);
                        }
                    }
                    packEvent = false;
                    payload = null;
                }
                else if (text.StartsWith("event:", StringComparison.Ordinal)) packEvent = text[6..].Trim() == "pack";
                else if (text.StartsWith("data:", StringComparison.Ordinal)) payload = text[5..].TrimStart(' ');
            }
        }
    }
}
