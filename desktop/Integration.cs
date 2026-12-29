using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class Integration
{
    private static async Task Main(string[] args)
    {
        if (args.Length != 1 || !new Uri(args[0]).IsLoopback) throw new ArgumentException();
        using var api = new Api(args[0]);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var ct = timeout.Token;
        var login = await api.SignIn((url, _) => Console.WriteLine(url.AbsoluteUri), ct);
        if ((await api.Me(login.token,ct)).id != login.user.id) throw new InvalidDataException();
        var profile = Path.Combine(Path.GetTempPath(), "MediaChat-Integration-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(profile);
        try
        {
            var storage = new Storage(Path.Combine(profile, "state"), api.Origin);
            var installer = new Installer(storage,api);
            var manifest = await api.Manifest(login.token,ct);
            if (manifest.mods.Length == 0) throw new InvalidDataException();
            await installer.Install(profile,manifest,login.token,ct);
            await installer.Install(profile,manifest,login.token,ct);
            foreach (var mod in manifest.mods)
                if (Storage.Digest(Path.Combine(profile, "mods", mod.name)) != mod.sha256)
                    throw new InvalidDataException();
            foreach (var item in manifest.files ?? Array.Empty<Mod>())
                if (Storage.Digest(Path.Combine(profile, item.path)) != item.sha256)
                    throw new InvalidDataException();
            if (manifest.version == "integration-1" && File.ReadAllText(Path.Combine(profile, "config", "example", "demo.toml")) != "active=true")
                throw new InvalidDataException("Config missing from desktop installation.");
            await api.Report(login.token,"Integration test",ct);
            await api.Logout(login.token,ct);
            Console.WriteLine("OK");
        }
        finally
        {
            Directory.Delete(profile,true);
        }
    }
}
