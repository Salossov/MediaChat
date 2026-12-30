using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;

namespace MediaChat;

public sealed class BrokerConfig
{
    public int version { get; set; }
    public string api { get; set; }
    public string networkId { get; set; }
    public string pipe { get; set; }
    public string instanceKey { get; set; }
    public string deviceId { get; set; }
    public string[] trustedServers { get; set; }
}

public sealed class BrokerRequest
{
    public string server { get; set; }
    public string nonce { get; set; }
    public string instanceKey { get; set; }
}

public sealed class BrokerCode
{
    public string code { get; set; }
    public int expiresIn { get; set; }
    public string networkId { get; set; }
}

public sealed class BrokerReply
{
    public bool ok { get; set; }
    public string code { get; set; }
    public string networkId { get; set; }
}

internal sealed class Broker : IDisposable
{
    internal const string ConfigName = "mediachat-broker.json";
    private readonly string pipeName = "MediaChat.Broker." + Guid.NewGuid().ToString("N");
    private readonly Func<string, string, CancellationToken, Task<BrokerCode>> issue;
    private readonly CancellationTokenSource stop = new();
    private int disposed;
    private Task worker;
    private readonly Dictionary<string, BrokerConfig> configurations = new(StringComparer.Ordinal);

    internal Broker(Func<string, string, CancellationToken, Task<BrokerCode>> issue) => this.issue = issue;

    internal void Configure(string folder, string api, string networkId, string[] servers, string deviceId = null)
    {
        if (string.IsNullOrWhiteSpace(folder) || string.IsNullOrWhiteSpace(networkId)) return;
        var root = Paths.Local(folder, false);
        var configDir = Path.Combine(root, "config");
        Directory.CreateDirectory(configDir);
        var path = Path.Combine(configDir, ConfigName);
        var previous = File.Exists(path) ? Json.Decode<BrokerConfig>(File.ReadAllBytes(path)) : null;
        var key = previous != null && previous.networkId == networkId && System.Text.RegularExpressions.Regex.IsMatch(previous.instanceKey ?? "", "^[a-f0-9]{32}$")
            ? previous.instanceKey : Guid.NewGuid().ToString("N");
        var config = new BrokerConfig { version = 1, api = api, networkId = networkId, pipe = pipeName,
            instanceKey = key, deviceId = deviceId, trustedServers = servers ?? Array.Empty<string>() };
        var temp = path + ".tmp";
        File.WriteAllBytes(temp, Json.Encode(config));
        if (File.Exists(path)) File.Replace(temp, path, null); else File.Move(temp, path);
        lock (configurations)
        {
            if (previous?.instanceKey != key) configurations.Remove(previous?.instanceKey ?? "");
            configurations[key] = config;
        }
        if (worker == null) worker = Task.Run(Listen);
    }

    internal bool IsConfigured(string folder, string networkId)
    {
        if (string.IsNullOrWhiteSpace(folder)) return false;
        try
        {
            var path = Path.Combine(Paths.Local(folder, false), "config", ConfigName);
            if (!File.Exists(path)) return false;
            var saved = Json.Decode<BrokerConfig>(File.ReadAllBytes(path));
            return saved.version == 1 && saved.networkId == networkId
                && System.Text.RegularExpressions.Regex.IsMatch(saved.instanceKey ?? "", "^[a-f0-9]{32}$");
        }
        catch { return false; }
    }

    private async Task Listen()
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                var security = new PipeSecurity();
                security.SetAccessRuleProtection(true, false);
                security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
                    PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance, AccessControlType.Allow));
#if NET
                using var pipe = NamedPipeServerStreamAcl.Create(pipeName, PipeDirection.InOut, 1,
#else
                using var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1,
#endif
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 4096, 4096, security);
                await pipe.WaitForConnectionAsync(stop.Token).ConfigureAwait(false);
                using var reader = new StreamReader(pipe, new UTF8Encoding(false), false, 4096, true);
                using var writer = new StreamWriter(pipe, new UTF8Encoding(false), 4096, true) { AutoFlush = true };
                var line = await reader.ReadLineAsync().ConfigureAwait(false);
                if (line == null || line.Length > 4096) { await writer.WriteLineAsync("{}"); continue; }
                try
                {
                    var request = Json.Decode<BrokerRequest>(Encoding.UTF8.GetBytes(line));
                    BrokerConfig snapshot = null;
                    if (request?.instanceKey != null) lock (configurations) configurations.TryGetValue(request.instanceKey, out snapshot);
                    if (snapshot == null || request.nonce == null || request.nonce.Length < 32 || request.nonce.Length > 64
                        || !System.Text.RegularExpressions.Regex.IsMatch(request.nonce, "^[a-f0-9]+$")
                        || request.server == null || Array.IndexOf(snapshot.trustedServers, request.server.ToLowerInvariant()) < 0)
                    { await writer.WriteLineAsync("{}"); continue; }
                    var issued = await issue(request.server, request.nonce, stop.Token).ConfigureAwait(false);
                    if (issued == null || issued.networkId != snapshot.networkId || string.IsNullOrWhiteSpace(issued.code))
                    { await writer.WriteLineAsync("{}"); continue; }
                    await writer.WriteLineAsync(Encoding.UTF8.GetString(Json.Encode(new BrokerReply { ok = true, code = issued.code, networkId = issued.networkId }))).ConfigureAwait(false);
                }
                catch { await writer.WriteLineAsync("{}").ConfigureAwait(false); }
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }
    }

    internal void Remove(string folder)
    {
        if (string.IsNullOrWhiteSpace(folder)) return;
        try
        {
            var path = Path.Combine(Paths.Local(folder, false), "config", ConfigName);
            if (File.Exists(path))
            {
                try
                {
                    var config = Json.Decode<BrokerConfig>(File.ReadAllBytes(path));
                    lock (configurations) configurations.Remove(config.instanceKey);
                }
                catch { }
                File.Delete(path);
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        stop.Cancel();
        try { worker?.Wait(1000); } catch { }
        stop.Dispose();
    }
}
