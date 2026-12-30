using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class DesktopTelemetry
{
    private static readonly TimeSpan RetryInterval = TimeSpan.FromMinutes(1);
    private const int BytesPerMiB = 1024 * 1024;

    internal static async Task RunAsync(MetricsClient client, string token, string version, string deviceId, CancellationToken ct)
    {
        MetricsContract.ValidateToken(token);
        if (string.IsNullOrEmpty(version) || !MetricsContract.VersionPattern.IsMatch(version))
            throw new ArgumentException("Некорректная версия приложения.", nameof(version));

        var uri = new UriBuilder(client.Origin)
        {
            Scheme = client.Origin.Scheme == "https" ? "wss" : "ws",
            Path = "/api/metrics/socket"
        }.Uri;
        using var transport = new HttpMessageInvoker(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            UseProxy = !client.Origin.IsLoopback
        });
        var id = Guid.NewGuid().ToString();
        var lastAck = 0L;
        ClientWebSocket socket = null;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var interval = RetryInterval;
                try
                {
                    var config = await client.Configuration(token, ct).ConfigureAwait(false);
                    if (config.enabled)
                    {
                        interval = TimeSpan.FromSeconds(config.intervalSeconds);
                        var sample = await MeasureAsync(version, id, ct).ConfigureAwait(false);
                        sample.deviceId = deviceId;
                        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                        timeout.CancelAfter(TimeSpan.FromSeconds(10));
                        if (socket?.State != WebSocketState.Open || Stopwatch.GetElapsedTime(lastAck) >= TimeSpan.FromSeconds(90))
                        {
                            socket?.Dispose();
                            socket = new ClientWebSocket();
                            socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
                            await socket.ConnectAsync(uri, transport, timeout.Token).ConfigureAwait(false);
                        }
                        var status = await SubmitAsync(socket, sample, timeout.Token).ConfigureAwait(false);
                        lastAck = Stopwatch.GetTimestamp();
                        if (status == 401) return;
                        if (status is not (200 or 429))
                        {
                            socket.Dispose();
                            socket = null;
                        }
                    }
                    else
                    {
                        socket?.Dispose();
                        socket = null;
                    }
                }
                catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                {
                    return;
                }
                catch (Exception ex) when (ex is HttpRequestException or WebSocketException or
                    IOException or JsonException or SerializationException or Win32Exception or InvalidOperationException or OperationCanceledException)
                {
                    socket?.Dispose();
                    socket = null;
                }
                await Task.Delay(interval, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        finally { socket?.Dispose(); }
    }

    private static async Task<int> SubmitAsync(ClientWebSocket socket, MetricsSample sample, CancellationToken ct)
    {
        var bytes = Json.Encode(sample);
        await socket.SendAsync(bytes.AsMemory(), WebSocketMessageType.Text, true, ct).ConfigureAwait(false);
        var reply = new byte[1024];
        var length = 0;
        while (length < reply.Length)
        {
            var message = await socket.ReceiveAsync(reply.AsMemory(length), ct).ConfigureAwait(false);
            if (message.MessageType != WebSocketMessageType.Text) break;
            length += message.Count;
            if (!message.EndOfMessage) continue;
            using var ack = JsonDocument.Parse(reply.AsMemory(0, length));
            if (ack.RootElement.ValueKind == JsonValueKind.Object && ack.RootElement.TryGetProperty("ok", out var ok))
            {
                if (ok.ValueKind == JsonValueKind.True) return 200;
                if (ok.ValueKind == JsonValueKind.False && ack.RootElement.TryGetProperty("status", out var status) &&
                    status.ValueKind == JsonValueKind.Number && status.TryGetInt32(out var code)) return code;
            }
            break;
        }
        throw new InvalidDataException("Некорректный ответ сервера показателей.");
    }

    private static async Task<MetricsSample> MeasureAsync(string version, string id, CancellationToken ct)
    {
        var cores = GetActiveProcessorCount(ushort.MaxValue);
        if (cores == 0) cores = (uint)Environment.ProcessorCount;
        using var process = Process.GetCurrentProcess();
        var initialCpu = process.TotalProcessorTime;
        var watch = Stopwatch.StartNew();
        await Task.Delay(TimeSpan.FromMilliseconds(500), ct).ConfigureAwait(false);
        process.Refresh();
        var cpu = (process.TotalProcessorTime - initialCpu).TotalSeconds / watch.Elapsed.TotalSeconds / cores * 100;
        var os = Environment.OSVersion.Version;
        var values = new Dictionary<string, double>
        {
            ["cpuPercent"] = Math.Clamp(cpu, 0, 100),
            ["desktopWorkingSetMb"] = Math.Max(1, process.WorkingSet64 / BytesPerMiB),
            ["logicalCpuCount"] = cores,
            ["osMajor"] = os.Major,
            ["osBuild"] = os.Build
        };
        var memory = new MemoryStatus { Length = (uint)Marshal.SizeOf<MemoryStatus>() };
        if (GlobalMemoryStatusEx(ref memory) && memory.PhysicalTotal >= BytesPerMiB)
            values["physicalRamMb"] = memory.PhysicalTotal / BytesPerMiB;
        return new MetricsSample { version = version, session = id, values = values };
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        internal uint Length, Load;
        internal ulong PhysicalTotal, PhysicalAvailable, PageFileTotal, PageFileAvailable, VirtualTotal, VirtualAvailable, ExtendedVirtualAvailable;
    }

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    [DllImport("kernel32.dll")]
    private static extern uint GetActiveProcessorCount(ushort group);
}
