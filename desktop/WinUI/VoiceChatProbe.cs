using System;
using System.Buffers.Binary;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class VoiceChatProbe
{
    // Simple Voice Chat's public port-check packet (henkelmax/svc-cli-utils).
    private static readonly Guid Protocol = new("58bc9ae9-c7a8-45e4-a11c-efbb67199425");

    internal static async Task<long?> PingAsync(string host, int port, CancellationToken ct)
    {
        host = host.Trim().TrimStart('[').TrimEnd(']');
        if (Uri.CheckHostName(host) == UriHostNameType.Unknown || port is < 1 or > 65535)
            throw new ArgumentException("Укажите адрес сервера и порт от 1 до 65535.");
        using var lookup = CancellationTokenSource.CreateLinkedTokenSource(ct);
        lookup.CancelAfter(TimeSpan.FromSeconds(4));
        var addresses = await Dns.GetHostAddressesAsync(host, lookup.Token).ConfigureAwait(false);
        var address = addresses.FirstOrDefault(ip => ip.AddressFamily == AddressFamily.InterNetwork) ??
            addresses.FirstOrDefault() ?? throw new SocketException((int)SocketError.HostNotFound);
        using var socket = new UdpClient(address.AddressFamily);
        socket.Connect(address, port);
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var packet = new byte[42];
            packet[0] = 0xff;
            Protocol.TryWriteBytes(packet.AsSpan(1, 16), bigEndian: true, out _);
            packet[17] = 24;
            Guid.NewGuid().TryWriteBytes(packet.AsSpan(18, 16), bigEndian: true, out _);
            BinaryPrimitives.WriteInt64BigEndian(packet.AsSpan(34), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(2));
            var start = Stopwatch.GetTimestamp();
            try
            {
                await socket.SendAsync(packet.AsMemory(), timeout.Token).ConfigureAwait(false);
                while (true)
                {
                    var reply = await socket.ReceiveAsync(timeout.Token).ConfigureAwait(false);
                    if (reply.Buffer.AsSpan().SequenceEqual(packet.AsSpan(18)))
                        return (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
            catch (SocketException error) when (error.SocketErrorCode is SocketError.ConnectionReset or SocketError.ConnectionRefused) { }
        }
        return null;
    }
}
