using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace MediaChat;

public sealed class Session
{
    public string Token { get; set; }
    public string Folder { get; set; }
    public bool Automatic { get; set; }
}

internal sealed class Storage
{
    private readonly string root;
    private readonly byte[] entropy;
    private readonly string sessionPath;
    internal string Root => root;

    internal Storage(string root, string origin)
    {
        this.root = root;
        entropy = Encoding.UTF8.GetBytes("MediaChat/Desktop/v1/" + origin);
        sessionPath = Path.Combine(root, Hash(entropy) + ".session");
    }

    private static string Hex(byte[] data) => BitConverter.ToString(data).Replace("-", "").ToLowerInvariant();
    private static string Hash(byte[] bytes)
    {
        using var sha = SHA256.Create();
        return Hex(sha.ComputeHash(bytes));
    }

    internal static string Digest(string path)
    {
        using var sha = SHA256.Create();
        using var file = File.OpenRead(path);
        return Hex(sha.ComputeHash(file));
    }

    private string Ledger(string folder) =>
        Path.Combine(root, Hash(Encoding.UTF8.GetBytes(Convert.ToBase64String(entropy) + "/" + folder.ToUpperInvariant())) + ".mods");

    private T Read<T>(string path) where T : class
    {
        Paths.Local(root, false);
        if (!Paths.Exists(path)) return null;
        return Json.Decode<T>(ProtectedData.Unprotect(File.ReadAllBytes(path), entropy, DataProtectionScope.CurrentUser));
    }

    private void Save<T>(string path, T value)
    {
        Directory.CreateDirectory(Paths.Local(root, false));
        var data = ProtectedData.Protect(Json.Encode(value), entropy, DataProtectionScope.CurrentUser);
        var temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            stream.Write(data, 0, data.Length);
            stream.Flush(true);
        }
        try
        {
            if (Paths.Exists(path)) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }
        finally { File.Delete(temp); }
    }

    internal Session Load() => Read<Session>(sessionPath);
    internal void Remember(Session session) => Save(sessionPath, session);
    internal void Forget()
    {
        Paths.Local(root, false);
        if (Paths.Exists(sessionPath)) File.Delete(sessionPath);
    }

    internal Dictionary<string, string> Managed(string folder)
    {
        var stored = Read<Dictionary<string, string>>(Ledger(folder)) ?? new();
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in stored)
        {
            var path = pair.Key.IndexOf('/') < 0 && pair.Key.IndexOf('\\') < 0
                ? "mods/" + pair.Key
                : pair.Key.Replace('\\', '/');
            result[path] = pair.Value;
        }
        return result;
    }
    internal void Commit(string folder, Dictionary<string, string> files) => Save(Ledger(folder), files);
}
