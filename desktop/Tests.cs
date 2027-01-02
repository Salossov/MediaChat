using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace MediaChat;

internal static class Tests
{
    private const string Origin = "http://127.0.0.1:3210";
    private const string Token = "test-token-only";
    private static int checks;
    private static readonly CancellationToken CT = CancellationToken.None;

    private static void Assert(bool condition, string description)
    {
        if (!condition) throw new Exception(description);
        Interlocked.Increment(ref checks);
    }

    private static async Task Reject<T>(Func<Task> run) where T : Exception
    {
        try { await run(); }
        catch (T) { Interlocked.Increment(ref checks); return; }
        throw new Exception("Expected " + typeof(T).Name);
    }

    private static async Task RejectFileAccess(Func<Task> run)
    {
        try { await run(); }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
        {
            Interlocked.Increment(ref checks);
            return;
        }
        throw new Exception("Expected a file access failure");
    }

    private static string Sha(string bytes)
    {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(bytes))).Replace("-", "").ToLowerInvariant();
    }

    private static Mod Item(string name, string bytes) => new()
    {
        name = name, sha256 = Sha(bytes), size = Encoding.UTF8.GetByteCount(bytes), url = "/api/pack/files/" + Sha(bytes)
    };

    private static Pack Bundle(params Mod[] items) => new() { version = "test", mods = items };
    private static Pack BundleWith(Mod[] mods, params Mod[] files) => new() { version = "test", mods = mods, files = files };

    private sealed class Fake : HttpMessageHandler
    {
        internal readonly Dictionary<string, string> Data = new();
        internal readonly Dictionary<string, byte[]> Artifacts = new();
        internal Pack Manifest;
        internal Pack MediaChatManifest;
        internal HttpStatusCode MediaChatStatus;
        internal int MediaChatRequests;
        internal Action DuringDownload;
        internal string Link = Origin + "/?device=ABCD";
        internal int Polls, Downloads, Reports, Logouts;
        internal HttpStatusCode Failure;
        internal string LastReport;
        internal string Secret = "poll-only";

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            var url = req.RequestUri;
            Assert(url.GetLeftPart(UriPartial.Authority) == Origin, "origin");
            var path = url.AbsolutePath;
            bool anonymous = path.StartsWith("/api/device/", StringComparison.Ordinal);
            Assert(anonymous ? req.Headers.Authorization == null : req.Headers.Authorization?.ToString() == "Bearer " + Token, "authorization");
            var post = anonymous || path == "/api/logout" || path == "/api/reports" || path == "/api/chat/name-preference";
            Assert(req.Method == (post ? HttpMethod.Post : HttpMethod.Get), "method");
            if (Failure != 0) return new HttpResponseMessage(Failure);
            var body = post ? await req.Content.ReadAsStringAsync() : null;
            if (post) Assert(req.Content.Headers.ContentType.MediaType == "application/json", "JSON body");
            string reply;
            switch (path)
            {
                case "/api/device/start":
                    Assert(body == "{\"kind\":\"desktop\"}", "device kind");
                    reply = Encoding.UTF8.GetString(Json.Encode(new Device { code = "ABCD", secret = Secret, expiresIn = 300, verificationUrl = Link }));
                    break;
                case "/api/device/poll":
                    Assert(body == "{\"secret\":\"poll-only\"}", "poll secret");
                    reply = ++Polls == 1 ? "{\"pending\":true}" : "{\"user\":{\"id\":\"7\",\"name\":\"Игрок\",\"used\":123},\"token\":\"test-token-only\"}";
                    break;
                case "/api/me":
                    reply = "{\"id\":\"7\",\"name\":\"Игрок\",\"handle\":\"player\",\"minecraftName\":\"PlayerMC\",\"chatNameStyle\":\"minecraft\"}";
                    break;
                case "/api/chat/name-preference":
                    Assert(Json.Decode<ChatNamePreference>(Encoding.UTF8.GetBytes(body)).nameStyle == "display", "sender name preference request");
                    reply = "{\"nameStyle\":\"display\"}";
                    break;
                case "/api/profile/events":
                    return new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent("event: profile\ndata: {\"type\":\"profile\",\"userId\":\"7\"}\n\n",
                            Encoding.UTF8, "text/event-stream")
                    };
                case "/api/pack": reply = Encoding.UTF8.GetString(Json.Encode(Manifest)); break;
                case "/api/pack/mediachat":
                    MediaChatRequests++;
                    if (MediaChatStatus != 0) return new HttpResponseMessage(MediaChatStatus);
                    reply = Encoding.UTF8.GetString(Json.Encode(MediaChatManifest));
                    break;
                case "/api/reports":
                    Reports++;
                    LastReport = Json.Decode<Dictionary<string, string>>(Encoding.UTF8.GetBytes(body))["text"];
                    reply = "{\"ok\":true}";
                    break;
                case "/api/logout":
                    Assert(body == "{}", "logout body");
                    Logouts++;
                    reply = "{\"ok\":true}";
                    break;
                default:
                    Downloads++;
                    DuringDownload?.Invoke();
                    var hash = path.Substring("/api/pack/files/".Length);
                    if (Artifacts.TryGetValue(hash, out var artifact))
                        return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(artifact) };
                    var file = (Manifest?.mods ?? Array.Empty<Mod>())
                        .Concat(Manifest?.files ?? Array.Empty<Mod>())
                        .Concat(MediaChatManifest?.mods ?? Array.Empty<Mod>())
                        .FirstOrDefault(m => string.Equals(m.sha256, hash, StringComparison.OrdinalIgnoreCase));
                    reply = Data[file?.name ?? hash];
                    break;
            }
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(Encoding.UTF8.GetBytes(reply)) };
        }
    }

    private sealed class Cdn : HttpMessageHandler
    {
        internal string Body = "";
        internal HttpStatusCode Status = HttpStatusCode.OK;
        internal Exception Fault;
        internal int Calls;
        internal bool AuthorizationSent;
        internal bool CookieSent;
        internal Uri LastUri;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            LastUri = request.RequestUri;
            AuthorizationSent = request.Headers.Authorization != null;
            CookieSent = request.Headers.Contains("Cookie");
            if (Fault != null) throw Fault;
            return Task.FromResult(new HttpResponseMessage(Status)
            {
                Content = new ByteArrayContent(Encoding.UTF8.GetBytes(Body))
            });
        }
    }

    private static async Task DownloadSources(string root)
    {
        var server = new Fake();
        var cdn = new Cdn { Body = "source bytes" };
        var mod = Item("source.jar", cdn.Body);
        mod.modrinthUrl = "https://cdn.modrinth.com/data/project/versions/version/source.jar";
        server.Manifest = Bundle(mod);
        server.Data[mod.name] = cdn.Body;
        using var api = new Api(Origin, server, cdn);
        using var output = new MemoryStream();
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == cdn.Body && server.Downloads == 0 &&
            cdn.Calls == 1 && !cdn.AuthorizationSent && !cdn.CookieSent &&
            cdn.LastUri?.Host == "cdn.modrinth.com", "verified Modrinth download has no MediaChat credentials");

        cdn.Body = "corruptbytes";
        Assert(cdn.Body.Length == "source bytes".Length, "same-size corrupt body");
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == "source bytes" && server.Downloads == 1 &&
            cdn.Calls == 2 && !cdn.AuthorizationSent && !cdn.CookieSent, "wrong Modrinth SHA-256 falls back to private mirror");

        cdn.Body = "wrong size";
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == "source bytes" && server.Downloads == 2 &&
            cdn.Calls == 3 && !cdn.AuthorizationSent, "wrong Modrinth size falls back to private mirror");

        cdn.Status = HttpStatusCode.NotFound;
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == "source bytes" && server.Downloads == 3 &&
            cdn.Calls == 4 && !cdn.AuthorizationSent, "unavailable Modrinth file falls back to private mirror");

        cdn.Status = HttpStatusCode.Redirect;
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == "source bytes" && server.Downloads == 4 &&
            cdn.Calls == 5 && !cdn.AuthorizationSent, "redirected Modrinth response falls back to private mirror");

        cdn.Fault = new HttpRequestException("simulated network error");
        await api.Download(mod, Token, output, CT);
        Assert(Encoding.UTF8.GetString(output.ToArray()) == "source bytes" && server.Downloads == 5 &&
            cdn.Calls == 6 && !cdn.AuthorizationSent, "Modrinth network error falls back to private mirror");

        server.Failure = HttpStatusCode.BadGateway;
        await Reject<IOException>(() => api.Download(mod, Token, output, CT));
        server.Failure = 0;

        cdn.Fault = null;
        cdn.Status = HttpStatusCode.OK;
        cdn.Body = "badhashbytes";
        var folder = Directory.CreateDirectory(Path.Combine(root, "fallback-game")).FullName;
        var store = new Storage(Path.Combine(root, "fallback-state"), Origin);
        var installer = new Installer(store, api, _ => null);
        await installer.Install(folder, server.Manifest, Token, CT);
        var installed = Path.Combine(folder, "mods", "source.jar");
        Assert(File.ReadAllText(installed) == "source bytes" && server.Downloads == 6 &&
            cdn.Calls == 8 && !cdn.AuthorizationSent && Directory.GetFiles(Path.Combine(folder, "mods")).Length == 1,
            "installer falls back from Modrinth bad hash to mirror and cleans staging");
    }

    private static async Task Auth()
    {
        var fake = new Fake();
        using var api = new Api(Origin, fake);
        var clock = Stopwatch.StartNew();
        var result = await api.SignIn((url, code) => Assert(url.AbsoluteUri == fake.Link && !url.AbsoluteUri.Contains(fake.Secret) && code == "ABCD", "open link"), CT);
        Assert(result.token == Token && result.user.name == "Игрок" && fake.Polls == 2 && clock.ElapsedMilliseconds >= 3900, "delayed pending poll");
        var me = await api.Me(Token, CT);
        Assert(me.id == "7" && me.name == "Игрок" && me.handle == "player" && me.minecraftName == "PlayerMC" &&
            me.chatNameStyle == "minecraft", "account identity fields are independent");
        Assert((await api.UpdateChatNamePreference(Token, "display", CT)).nameStyle == "display",
            "desktop accepts the backend name preference");
        using (var events = await api.ProfileEvents(Token, CT))
            Assert(events.Content.Headers.ContentType.MediaType == "text/event-stream" &&
                (await events.Content.ReadAsStringAsync()).StartsWith("event: profile\n", StringComparison.Ordinal),
                "desktop opens the authenticated profile invalidation stream");
        fake.Link = "https://example.invalid/?device=ABCD";
        await Reject<InvalidDataException>(() => api.SignIn((_, _) => throw new Exception("browser opened"), CT));
        fake.Link = Origin + "/?device=ABCD&secret=poll-only";
        await Reject<InvalidDataException>(() => api.SignIn((_, _) => throw new Exception("secret exposed"), CT));
        fake.Link = Origin + "/?device=ABCD";
        using var stop = new CancellationTokenSource();
        await Reject<OperationCanceledException>(() => api.SignIn((_, _) => stop.Cancel(), stop.Token));
        fake.Failure = HttpStatusCode.Redirect;
        await Reject<ApiError>(() => api.Manifest(Token, CT));
        fake.Failure = HttpStatusCode.Gone;
        await Reject<ApiError>(() => api.SignIn((_, _) => throw new Exception(), CT));
        fake.Failure = 0;
        await api.Logout(Token, CT);
        Assert(fake.Logouts == 1, "logout");
    }

    private static async Task Validate()
    {
        foreach (var name in new[] { "../bad.jar", @"..\bad.jar", "a.exe", "bad.jar.", "CON.jar", "nul .fix.jar", "c:ads.jar", "COM1.JAR", "LPT2.jar", "a\n.jar", ".jar", "mod.jar:other.jar" })
        {
            await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(Item(name, "A")))));
        }
        foreach (var url in new[] { "https://bad.invalid/x", "//host/x", "/api/other", "/api/pack/files/../other", "/api/pack/files/%2e%2E/s", "/api/pack/files/%2f", "/api/pack/files/a?b=1" })
        {
            var bad = Item("bad.jar", "A");
            bad.url = url;
            await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(bad))));
        }
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(Item("A.jar", "a"), Item("a.JAR", "a")))));
        var excessive = Item("huge.jar", "a");
        excessive.size = long.MaxValue;
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(excessive))));
        var malformed = Item("broken.jar", "a");
        malformed.sha256 = "abc";
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(malformed))));
        var nested = Item("controls.toml", "safe");
        nested.path = "config/sub/controls.toml";
        Installer.Validate(BundleWith(new[] { Item("core.jar", "core") }, nested));
        var defaults = Item("server.toml", "safe");
        defaults.path = "defaultconfigs/server.toml";
        Installer.Validate(BundleWith(new[] { Item("core.jar", "core") }, defaults));
        var configInMods = Item("settings.toml", "safe");
        configInMods.path = "config/settings.toml";
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(configInMods))));
        var modInFiles = Item("extra.jar", "safe");
        modInFiles.path = "mods/extra.jar";
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(BundleWith(new[] { Item("core.jar", "core") }, modInFiles))));
        var legacyPack = BundleWith(new[] { Item("core.jar", "core") }, new[]
        {
            "config/jei/world/local/New World (1)/lookupHistory.json",
            "config/jei/world/local/Новый мир/lookupHistory.json",
            "config/spark/tmp-client/about.txt",
            "config/spark/tmp/about.txt",
            nested.path
        }.Select(path =>
        {
            var file = Item(Path.GetFileName(path), "fixture");
            file.path = path;
            return file;
        }).ToArray());
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(legacyPack)));
        var prepared = Installer.PreparePublishedPack(legacyPack);
        Assert(prepared.files.Single().path == nested.path && prepared.mods.Single().name == "core.jar",
            "legacy JEI and Spark files are excluded while preparing a published pack");
        var unsafeFile = Item("lookupHistory.json", "fixture");
        unsafeFile.path = "config/jei/world/local/../lookupHistory.json";
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.PreparePublishedPack(
            BundleWith(Array.Empty<Mod>(), unsafeFile))));
        foreach (var badPath in new[] {
                     "mods/sub/a.jar", "config/../outside.toml", "config/%2e%2e/x.toml",
                     "resourcepacks/sub/pack.zip", "shaderpacks/pack.jar", "other/file.toml",
                     "config/a.conf", "config/a.exe", "config/a.bat", "config/a.sh",
                     "config/nul/a.toml", "config/com1/a.toml", "config/lpt2/a.toml",
                     "config/options.txt", "config/servers.dat", "config/usercache.json",
                     "config/launcher_profiles.json", "config/log/debug.txt", "config/logs/debug.txt",
                     "config/saves/data.json", "config/screenshots/a.txt", "config/journeymap/cfg.json",
                     "xaero/minimap/waypoints.txt", "config/spark/tmp-client/about.txt", "config/auth/cfg.json", "config/token/cfg.json",
                     "config/password/cfg.json", "config/account/cfg.json",
                     "config/jei/world/bookmarks.ini", "config/cache/a.json", "config/backups/a.json",
                     "config/crash-reports/a.txt", "config/secrets/a.json", "config/command_history.txt",
                     "kubejs/local/client.json", "kubejs/exported/dump.json",
                     "kubejs/config/web_server.json", "kubejs/config/web_server.properties",
                     "kubejs/script.exe", "kubejs/sub/../escape.js",
                     "tacz/backups/gun.json", "tacz/tacz_backups/gun.json", "tacz/run.bat", "tacz/mod.jar",
                     "defaultconfigs/auth/secret.json", "defaultconfigs/options.txt" })
        {
            var bad = Item(Path.GetFileName(badPath), "x");
            bad.path = badPath;
            await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(BundleWith(Array.Empty<Mod>(), bad))));
        }
        foreach (var okPath in new[] {
                     "config/a.toml", "config/a.json", "config/a.json5", "config/a.snbt", "config/a.ini",
                     "config/a.cfg", "config/a.properties", "config/a.yml", "config/a.yaml", "config/a.txt",
                     "config/a.md", "config/a.css",
                     "config/logging.toml", "config/mod_auth.toml", "config/my_options.txt",
                     "defaultconfigs/server.toml", "defaultconfigs/a.json5", "defaultconfigs/a.snbt", "defaultconfigs/a.ini",
                     "kubejs/server_scripts/recipes.js", "kubejs/startup_scripts/items.js",
                     "kubejs/client_scripts/lang.json", "kubejs/assets/pack/textures/item.png",
                     "kubejs/data/pack/recipes/a.json5", "kubejs/assets/pack/sounds/hit.ogg",
                     "kubejs/scripts/craft.zs", "kubejs/assets/pack/lang/ru_ru.lang",
                     "tacz/custom_pack/data/guns/rifle.json", "tacz/custom_pack/assets/sounds/fire.ogg",
                     "tacz/custom_pack/assets/models/rifle.bbmodel", "tacz/custom_pack/scripts/logic.lua",
                     "tacz/custom_pack/pack.zip", "tacz/custom_pack/assets/models/mesh.obj",
                     "tacz/custom_pack/assets/models/part.geo",
                     "resourcepacks/common.zip", "shaderpacks/glow.zip" })
        {
            var ok = Item(Path.GetFileName(okPath), "safe");
            ok.path = okPath;
            Installer.Validate(BundleWith(new[] { Item("MediaChat.jar", "core") }, ok));
        }
        // Large pack sample (~5300 entries) validates cleanly; above MaxPackEntries is rejected
        var manyFiles = Enumerable.Range(0, 5300).Select(i =>
        {
            var entry = Item($"f{i}.json", "x");
            entry.path = $"kubejs/data/pack/recipes/f{i}.json";
            return entry;
        }).ToArray();
        var largePack = BundleWith(new[] { Item("MediaChat.jar", "core") }, manyFiles);
        Installer.Validate(largePack);
        var encodedLarge = Json.Encode(largePack);
        Assert(Json.Decode<Pack>(encodedLarge).files.Length == 5300, "large 5300-file manifest JSON roundtrips");
        var overLimitFiles = Enumerable.Range(0, Installer.MaxPackEntries + 1).Select(i =>
        {
            var entry = Item($"f{i}.json", "x");
            entry.path = $"kubejs/data/pack/f{i}.json";
            return entry;
        }).ToArray();
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(BundleWith(Array.Empty<Mod>(), overLimitFiles))));

        var mismatched = Item("other.toml", "safe");
        mismatched.path = "config/settings.toml";
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(mismatched))));
        foreach (var url in new[] {
                     "http://cdn.modrinth.com/data/a",
                     "https://cdn.modrinth.com.evil.invalid/data/a",
                     "https://cdn.modrinth.com/data/a?token=secret",
                     "https://cdn.modrinth.com/data/a#frag",
                     "https://user@cdn.modrinth.com/data/a",
                     "https://cdn.modrinth.com:8443/data/a",
                     "https://cdn.modrinth.com/data/%2e%2e/a",
                     "https://cdn.modrinth.com/data/a%2fb",
                     "https://cdn.modrinth.com/data/a%5cb",
                     "https://cdn.modrinth.com/other/a" })
        {
            var bad = Item("a.jar", "a");
            bad.modrinthUrl = url;
            await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(Bundle(bad))));
        }
        await Reject<InvalidDataException>(() => Task.Run(() => new Api("http://example.invalid")));
        Installer.Validate(Bundle(Item("[MC] мод 1.0+build.jar", "a")));

        var optional = Bundle(Item("MediaChat.jar", "core"));
        var shader = Item("iris.jar", "iris");
        shader.id = "iris";
        shader.requires = new[] { "sodium" };
        var renderer = Item("sodium.jar", "sodium");
        renderer.id = "sodium";
        var extra = Item("zoom.jar", "zoom");
        extra.id = "zoom";
        optional.optionalGroups = new[]
        {
            new OptionalModGroup { id = "visuals", name = "Visuals", mods = new[] { shader, extra } },
            new OptionalModGroup { id = "performance", name = "Performance", mods = new[] { renderer } }
        };
        var selected = OptionalMods.Select(optional, new[] { shader.id });
        Assert(selected.mods.Select(mod => mod.name).SequenceEqual(new[] { "MediaChat.jar", "iris.jar", "sodium.jar" }),
            "single optional mod brings its dependency from a different group");
        shader.requires = new[] { "missing" };
        await Reject<InvalidDataException>(() => Task.Run(() => OptionalMods.Select(optional, new[] { shader.id })));
    }

    private static async Task Files(string root)
    {
        var folder = Directory.CreateDirectory(Path.Combine(root, "game")).FullName;
        var state = Path.Combine(root, "state");
        var store = new Storage(state, Origin);
        Assert(store.LoadPreferences(automaticAppUpdatesForNew: true).AutomaticAppUpdates,
            "new WinUI preferences default to automatic app updates");
        var savedPreferences = new Storage(Path.Combine(root, "saved-preferences"), Origin);
        savedPreferences.RememberPreferences(new DesktopPreferences { AutomaticAppUpdates = false });
        Assert(!savedPreferences.LoadPreferences(automaticAppUpdatesForNew: true).AutomaticAppUpdates,
            "existing automatic update choice stays off");
        Assert(Storage.PreferredLanguage(savedPreferences.Root) == "ru", "existing installations default to Russian");
        savedPreferences.RememberLanguage("en");
        var otherOrigin = new Storage(savedPreferences.Root, "https://example.invalid");
        Assert(Storage.PreferredLanguage(otherOrigin.Root) == "en", "language persists across server changes");
        otherOrigin.RememberLanguage("ru");
        Assert(Storage.PreferredLanguage(savedPreferences.Root) == "ru", "language can switch back");
        store.Remember(new Session { Token = Token, Folder = folder, Automatic = true });
        Assert(store.Load().Token == Token && store.Load().Automatic && store.Load().Folder == folder, "DPAPI roundtrip");
        Assert(!Encoding.UTF8.GetString(File.ReadAllBytes(Directory.GetFiles(state).Single())).Contains(Token), "encrypted on disk");
        Assert(new Storage(state, "https://example.invalid").Load() == null, "origin isolation");
        store.Forget();
        Assert(store.Load() == null, "cleared");
        store.RememberOptionalGroups(folder, new[] { "sodium", "iris" });
        Assert(new Storage(state, Origin).LoadOptionalGroups(folder).SequenceEqual(new[] { "iris", "sodium" }),
            "optional mods survive reopening storage");
        Assert(new Storage(state, "https://example.invalid").LoadOptionalGroups(folder) == null, "optional mods are scoped to the server");

        var fake = new Fake();
        using var api = new Api(Origin, fake);
        var installer = new Installer(store, api, _ => null);
        var mods = Path.Combine(folder, "mods");
        string FileAt(string name) => Path.Combine(mods, name);
        Task Apply(params Mod[] items)
        {
            fake.Manifest = Bundle(items);
            return installer.Install(folder, fake.Manifest, Token, CT);
        }
        Task ApplyPack(Pack pack)
        {
            fake.Manifest = pack;
            return installer.Install(folder, pack, Token, CT);
        }
        fake.Data["a.jar"] = "old";
        fake.Manifest = Bundle(Item("a.jar", "old"));
        Assert(!Installer.HasInstalledPack(folder, store.Managed(folder)), "empty folder has no installed pack");
        await installer.Install(folder, await api.Manifest(Token, CT), Token, CT);
        Assert(File.ReadAllText(FileAt("a.jar")) == "old", "install");
        Assert(Installer.HasInstalledPack(folder, store.Managed(folder)), "present managed files mark the pack installed");
        await Apply(Item("a.jar", "old"));
        Assert(fake.Downloads == 1, "up to date");
        var configPath = Path.Combine(folder, "config", "sub", "controls.toml");
        var packPath = Path.Combine(folder, "resourcepacks", "common.zip");
        fake.Data["controls.toml"] = "server settings";
        fake.Data["common.zip"] = "zip bytes";
        var config = Item("controls.toml", "server settings");
        config.path = "config/sub/controls.toml";
        var resourcePack = Item("common.zip", "zip bytes");
        resourcePack.path = "resourcepacks/common.zip";
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack));
        Assert(File.ReadAllText(configPath) == "server settings" && File.ReadAllText(packPath) == "zip bytes", "nested config and resource pack install");
        File.WriteAllText(configPath, "player settings");
        fake.Data["controls.toml"] = "new server settings";
        config = Item("controls.toml", "new server settings");
        config.path = "config/sub/controls.toml";
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack));
        Assert(File.ReadAllText(configPath) == "player settings", "player config edits preserved");
        File.Delete(packPath);
        Assert(!Installer.HasInstalledPack(folder, store.Managed(folder)), "missing managed file changes install status");
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack));
        Assert(!File.Exists(packPath), "deleted tracked file is not silently restored");
        Assert(Installer.HasInstalledPack(folder, store.Managed(folder)), "explicit exclusions do not invalidate installed pack status");
        var delCfg = Item("deleted.toml", "v1");
        delCfg.path = "config/deleted.toml";
        fake.Data["deleted.toml"] = "v1";
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack, delCfg));
        var delCfgPath = Path.Combine(folder, "config", "deleted.toml");
        Assert(File.ReadAllText(delCfgPath) == "v1", "tracked config installed");
        File.Delete(delCfgPath);
        fake.Data["deleted.toml"] = "v2";
        delCfg = Item("deleted.toml", "v2");
        delCfg.path = "config/deleted.toml";
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack, delCfg));
        Assert(!File.Exists(delCfgPath), "deleted tracked config stays deleted after update");
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, config, resourcePack, delCfg));
        Assert(!File.Exists(delCfgPath), "deleted tracked config stays deleted across repeated installs");
        await ApplyPack(BundleWith(new[] { Item("a.jar", "old") }, resourcePack));
        Assert(File.ReadAllText(configPath) == "player settings", "modified tracked config preserved on removal");
        File.WriteAllText(FileAt("own.jar"), "mine");
        fake.Data["a.jar"] = "new";
        await Apply(Item("a.jar", "new"), Item("own.jar", "mine"));
        Assert(File.ReadAllText(FileAt("a.jar")) == "new" && File.ReadAllText(FileAt("own.jar")) == "mine", "never adopt user file");
        fake.Data["b.jar"] = "bad";
        await Reject<InvalidDataException>(() => Apply(Item("a.jar", "new"), Item("b.jar", "abc")));
        await Reject<InvalidDataException>(() => Apply(Item("a.jar", "new"), Item("b.jar", "long")));
        await Reject<InvalidDataException>(() => Apply(Item("a.jar", "new"), Item("b.jar", "x")));
        Assert(File.ReadAllText(FileAt("a.jar")) == "new" && Directory.GetFiles(mods).Length == 2, "staging cleanup");
        fake.Data["a.jar"] = "v2";
        fake.DuringDownload = () => File.WriteAllText(FileAt("a.jar"), "user edit");
        await Reject<IOException>(() => Apply(Item("a.jar", "v2")));
        fake.DuringDownload = null;
        Assert(File.ReadAllText(FileAt("a.jar")) == "user edit", "race and modified file protected");
        var staged = Path.Combine(root, "staged.jar");
        File.WriteAllText(staged, "edited after download");
        await Reject<InvalidDataException>(() => Task.Run(() => Installer.VerifyStaged(staged, Sha("v2"))));
        File.WriteAllText(FileAt("a.jar"), "new");
        fake.Data["b.jar"] = "abc";
        await Apply(Item("a.jar", "v2"), Item("b.jar", "abc"));
        Assert(File.ReadAllText(FileAt("a.jar")) == "v2" && File.ReadAllText(FileAt("b.jar")) == "abc", "atomic update");
        using (var locked = File.Open(Directory.GetFiles(state, "*.mods").Single(), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            fake.Data["a.jar"] = "v3";
            await RejectFileAccess(() => Apply(Item("a.jar", "v3")));
        }
        Assert(File.ReadAllText(FileAt("a.jar")) == "v2" && File.ReadAllText(FileAt("b.jar")) == "abc", "rollback after ledger failure");
        await Apply();
        Assert(File.Exists(FileAt("b.jar")), "empty pack preserved");
        fake.Data["a.jar"] = "new";
        await Apply(Item("a.jar", "new"));
        Assert(!File.Exists(FileAt("b.jar")) && File.ReadAllText(Directory.GetFiles(mods, "b.jar.disabled-*").Single()) == "abc", "obsolete disabled");
        File.WriteAllText(FileAt("a.jar"), "my version");
        await Apply(Item("b.jar", "abc"));
        Assert(File.ReadAllText(FileAt("a.jar")) == "my version" && File.ReadAllText(FileAt("own.jar")) == "mine", "foreign files preserved");
        Assert(!store.Managed(folder).ContainsKey("a.jar"), "release modified obsolete file");
        Assert(store.Managed(Path.Combine(root, "other")).Count == 0, "profile isolation");
        await Reject<IOException>(() => Task.Run(() => Paths.Local(@"\\host\share\game")));
    }

    private static void Find(string root)
    {
        var roaming = Path.Combine(root, "roaming");
        string Make(string name) => Directory.CreateDirectory(Path.Combine(roaming, name)).FullName;
        var official = Make(".minecraft");
        var extra = Make("extra");
        Make(@"PrismLauncher\instances\A\.minecraft");
        Make(@"PrismLauncher\instances\B\minecraft");
        Make(@"ModrinthApp\profiles\C");
        Make(@"com.modrinth.theseus\profiles\D");
        Make(@"unrelated\profiles\excluded");
        File.WriteAllBytes(Path.Combine(official, "launcher_profiles.json"), Json.Encode(new Launcher
        {
            profiles = new Dictionary<string, GameProfile>
            {
                ["demo"] = new GameProfile { name = "игра", gameDir = extra },
                ["alias"] = new GameProfile { gameDir = Path.Combine(extra, "..", "EXTRA") },
                ["vanilla"] = new GameProfile { name = "default" }
            }
        }));
        File.WriteAllText(Path.Combine(official, "launcher_profiles_microsoft_store.json"), "{bad");
        var found = Profiles.Find(roaming);
        Assert(found.Count == 6 && found.Any(p => p.Folder == extra) && found.All(p => !p.Folder.Contains("excluded")), "scoped profiles");

        string Stub(string dir, string name)
        {
            var file = Path.Combine(dir, name);
            File.WriteAllBytes(file, Array.Empty<byte>());
            return file;
        }
        var portable = Make("Portable Launcher");
        var prism = Stub(portable, "PrismLauncher.exe");
        var pack = Make(@"Portable Launcher\instances\Мир & Friends\.minecraft");
        var multi = Stub(Make("MultiMC"), "MultiMC.exe");
        var multiPack = Make(@"MultiMC\instances\One Pack\minecraft");
        var vanilla = Stub(Make("Minecraft Launcher"), "MinecraftLauncher.exe");
        var modrinth = Stub(Make("Modrinth App"), "Modrinth App.exe");
        var option = Make(@"Portable Launcher\instances\--help\minecraft");
        Make(@"Portable Launcher\other\instances\excluded\minecraft");
        var profiles = Profiles.FindAsync(roaming, prism, CT).GetAwaiter().GetResult();
        var selected = profiles.Single(p => p.Folder == pack);
        Assert(selected.LauncherExe == prism && selected.LauncherRoot == portable && selected.InstanceId == "Мир & Friends" &&
            profiles.All(p => !p.Folder.Contains("excluded")), "portable Prism discovery uses only the chosen root");
        var start = Profiles.StartInfo(selected);
        Assert(!start.UseShellExecute && start.WorkingDirectory == portable && start.FileName == prism &&
            start.Arguments == $"--dir \"{portable}\" --launch \"Мир & Friends\"", "Prism arguments use folder id and data root");
        var other = profiles.Single(p => p.Folder == multiPack);
        Assert(other.LauncherExe == multi && Profiles.StartInfo(other).Arguments ==
            $"--dir \"{Path.GetDirectoryName(multi)}\" --launch \"One Pack\"", "MultiMC discovered with its own root");
        Assert(profiles.Single(p => p.Folder == extra).LauncherExe == vanilla &&
            profiles.Count(p => p.LauncherExe == modrinth && Profiles.StartInfo(p).Arguments == "") == 2,
            "known vanilla and Modrinth executables");
        var generic = Stub(portable, "Other Launcher.exe");
        var fallback = Profiles.StartInfo(selected, generic);
        Assert(!fallback.UseShellExecute && fallback.FileName == generic && fallback.Arguments == "" &&
            Profiles.StartInfo(null, generic).Arguments == "" && Profiles.StartInfo(selected, multi).Arguments == "" &&
            Profiles.StartInfo(new Profile("Manual", pack), prism).Arguments == "", "manual or mismatched launcher gets no arguments");
        void RejectStart(Profile profile, string exe = null)
        {
            try { Profiles.StartInfo(profile, exe); }
            catch (IOException) { Interlocked.Increment(ref checks); return; }
            throw new Exception("accepted invalid launcher or instance " + exe);
        }
        foreach (var invalid in new[] { "local.exe", @"\\host\share\game.exe", Stub(portable, "test.cmd"),
            Make("directory.exe"), Path.Combine(portable, "missing.exe"), prism + "\" --bad \"a.exe" })
            RejectStart(selected, invalid);
        RejectStart(profiles.Single(p => p.Folder == option));
        RejectStart(new Profile("Unknown", extra, generic));
        RejectStart(new Profile("Missing", extra));
        var canceled = Profiles.FindAsync(roaming, prism, new CancellationToken(true));
        try { canceled.GetAwaiter().GetResult(); }
        catch (OperationCanceledException) { }
        Assert(canceled.IsCanceled, "cancel pending profile search");

        var elyRoot = Make("ElyPrismLauncher");
        var elyExe = Stub(Make("Ely binaries"), "elyprismlauncher.exe");
        var elyGame = Make(@"ElyPrismLauncher\Custom Instances\Ely pack\minecraft");
        File.WriteAllText(Path.Combine(elyRoot, "elyprismlauncher.cfg"), "InstanceDir=Custom Instances");
        var pineExe = Stub(Make("PineconeMC"), "pineconemc.exe");
        var pineRoot = Make(@"PineconeMC\UserData");
        var pineGame = Make(@"PineconeMC\UserData\Migrated Instances\Pinecone pack\minecraft");
        File.WriteAllText(Path.Combine(pineRoot, "elyprismlauncher.cfg"), "InstanceDir=Migrated Instances");
        var freesmRoot = Make("FreesmLauncher");
        var freesmExe = Stub(freesmRoot, "freesmlauncher.exe");
        var freesmGame = Make(@"FreesmLauncher\Games\Freesm pack\.minecraft");
        File.WriteAllText(Path.Combine(freesmRoot, "freesmlauncher.cfg"), "InstanceDir=Games");
        var archive = Path.Combine(portable, "pack to import.zip");
        File.WriteAllBytes(archive, Array.Empty<byte>());

        foreach (var (exe, dataRoot, gameFolder, title) in new[]
        {
            (elyExe, elyRoot, elyGame, "Ely Prism Launcher"),
            (pineExe, pineRoot, pineGame, "PineconeMC"),
            (freesmExe, freesmRoot, freesmGame, "Freesm Launcher")
        })
        {
            var launchers = Profiles.FindLaunchersAsync(roaming, exe, CT).GetAwaiter().GetResult();
            var launcher = launchers.Single(x => x.ExecutablePath == exe);
            Assert(launcher.Name == title && launcher.Root == dataRoot && launcher.SupportsImport &&
                LauncherFormats.ForLauncher(launcher) == LauncherArchiveFormat.PrismZip, title + " launcher discovery and ZIP format");
            var instance = Profiles.FindForLauncherAsync(roaming, launcher, CT).GetAwaiter().GetResult().Single();
            Assert(instance.Folder == gameFolder && instance.LauncherExe == exe, title + " launcher-specific instance directory");
            var instanceId = Path.GetFileName(Path.GetDirectoryName(gameFolder));
            Assert(Profiles.StartInfo(instance).Arguments == $"--dir \"{dataRoot}\" --launch \"{instanceId}\"",
                title + " direct instance command");
            var import = Profiles.ImportPrism(launcher, archive);
            Assert(import.FileName == exe && !import.UseShellExecute &&
                import.Arguments == $"--dir \"{dataRoot}\" --import \"{archive}\"", title + " import command");
        }
        var automaticallyDetected = Profiles.FindLaunchersAsync(roaming, null, CT).GetAwaiter().GetResult();
        Assert(automaticallyDetected.Any(x => x.ExecutablePath == pineExe) &&
            automaticallyDetected.Any(x => x.ExecutablePath == freesmExe), "discover PineconeMC and Freesm from known install directories");
    }

    private static async Task Report(string root)
    {
        var logs = Directory.CreateDirectory(Path.Combine(root, "logs")).FullName;
        var file = Path.Combine(logs, "latest.log");
        File.WriteAllText(file, "[11:22:33] [Render thread/ERROR] [mod]: OutOfMemoryError secret@invalid.test Bearer ey123 C:\\Users\\Alice 10.1.1.1\n" +
            "[11:22:34] [Client/INFO] [chat]: hello\n[11:22:35] [Server thread/WARN] [mod]: /login password");
        var clean = Diagnostics.Log(root);
        Assert(clean.Contains("нехватка памяти") && clean.Contains("WARN") && !clean.Contains("@") && !clean.Contains("password") &&
            !clean.Contains("hello") && !clean.Contains("Alice") && !clean.Contains("ey123") && !clean.Contains("10.1.1.1"), "strict log filter");
        var directoryNamedLog = Path.Combine(root, "directory-case");
        Directory.CreateDirectory(Path.Combine(directoryNamedLog, "logs", "latest.log"));
        Assert(Diagnostics.Log(directoryNamedLog).Contains("не найден"), "latest.log directory is not opened as a file");
        var fake = new Fake();
        using var api = new Api(Origin, fake);
        var report = await Diagnostics.Collect(null, false, CT);
        Assert(report.Contains("ЦП") && report.Contains("МиБ") && !report.Contains("latest.log") && fake.Reports == 0, "local only");
        var edited = "Изменено вручную\r\n\"test\"";
        await api.Report(Token, edited, CT);
        Assert(fake.Reports == 1 && fake.LastReport == edited, "send exactly preview");
        await Reject<InvalidDataException>(() => api.Report(Token, new string('я', 65537), CT));
        Assert(Window.ReportValidationError(" ") != null && Window.ReportValidationError(new string('я', 65536)) == null &&
            Window.ReportValidationError(new string('я', 65537)) != null, "preview validates nonempty UTF-8 byte limit");
    }

    private static void GameGuardAndAutoUpdate(string root)
    {
        var game = Directory.CreateDirectory(Path.Combine(root, "active-game")).FullName;
        var other = Directory.CreateDirectory(Path.Combine(root, "other-game")).FullName;
        Directory.CreateDirectory(Path.Combine(game, "logs"));
        foreach (var path in new[] { ".mediachat-running", @"logs\latest.log" })
        {
            using (var running = new FileStream(Path.Combine(game, path), FileMode.Create, FileAccess.Write, FileShare.ReadWrite))
            {
                Assert(GameProcess.Check(game) != null && GameProcess.IsRunning(game), "active instance defers update");
                Assert(GameProcess.Check(other) == null && !GameProcess.IsRunning(other), "another instance is not blocked");
            }
            Assert(GameProcess.Check(game) == null && !GameProcess.IsRunning(game), "stale marker does not block");
        }
        var missing = Path.Combine(root, "missing-game");
        Assert(GameProcess.Check(missing) != null && !GameProcess.IsRunning(missing), "missing instance blocks install without appearing in game");

        var longTray = Window.FormatTrayText("MediaChat: " + new string('я', 100) + "\r\nline2");
        Assert(longTray.Length == 63 && longTray.EndsWith("...") && !longTray.Contains("\r") && !longTray.Contains("\n"),
            "tray text normalized and capped at 63 chars");

        Exception failure = null;
        var thread = new Thread(() =>
        {
            using var context = new ApplicationContext();
            using var host = new Form();
            context.MainForm = host;
            SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
            async void RunTest()
            {
                try { await RunGameGuardAndAutoUpdateAsync(root); }
                catch (Exception ex) { failure = ex; }
                finally { context.ExitThread(); }
            }
            host.Shown += (_, _) =>
            {
                host.Hide();
                RunTest();
            };
            Application.Run(context);
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        if (!thread.Join(TimeSpan.FromSeconds(30)))
            throw new TimeoutException("GameGuardAndAutoUpdate test timed out.");
        if (failure != null) throw failure;
    }

    private static async Task RunGameGuardAndAutoUpdateAsync(string root)
    {
        var instanceA = Directory.CreateDirectory(Path.Combine(root, "auto-instance-a")).FullName;
        var instanceB = Directory.CreateDirectory(Path.Combine(root, "auto-instance-b")).FullName;
        var state = Path.Combine(root, "auto-state");
        var store = new Storage(state, Origin);
        store.Remember(new Session { Token = Token, Folder = instanceA, Automatic = true });

        var fake = new Fake();
        fake.Data["mod.jar"] = "v1";
        fake.Manifest = Bundle(Item("mod.jar", "v1"));
        using var api = new Api(Origin, fake);

        var blockBefore = new Installer(store, api, _ => "Запущен процесс javaw (Minecraft/Java).");
        await Reject<GameRunningException>(() => blockBefore.Install(instanceA, fake.Manifest, Token, CT));
        Assert(fake.Downloads == 0 && !Directory.Exists(Path.Combine(instanceA, "mods")) &&
            store.Managed(instanceA).Count == 0, "blocked before download leaves files and ledger untouched");

        bool runningNow = false;
        var blockDuring = new Installer(store, api, _ => runningNow ? "Запущен процесс javaw (Minecraft/Java)." : null);
        fake.DuringDownload = () => { runningNow = true; };
        await Reject<GameRunningException>(() => blockDuring.Install(instanceA, fake.Manifest, Token, CT));
        fake.DuringDownload = null;
        Assert(!File.Exists(Path.Combine(instanceA, "mods", "mod.jar")) &&
            Directory.GetFiles(Path.Combine(instanceA, "mods")).Length == 0 &&
            store.Managed(instanceA).Count == 0, "blocked mid-download cleans staging without modifying instance");

        string gameState = "Запущен процесс javaw (Minecraft/Java). Установка отложена до закрытия игры.";
        using var window = new Window(api, store, _ => gameState);
        Assert((await window.Initialize(CT)).Contains("Периодическое"), "auto-update session initialized");
        window.ProfileBox.SelectedIndex = window.ProfileBox.Items.Add(new Profile("Other", instanceB));
        fake.Downloads = 0;

        await window.RunAsync("Проверяем обновления...", ct => window.UpdatePack(true, ct), true);
        Assert(window.IsUpdateDeferred && window.UpdateIntervalMs == Window.DeferredRetryIntervalMs &&
            window.TrayStatus.Length <= 63 && window.TrayStatus.Contains("отложено") &&
            fake.Downloads == 0 && store.Load().Automatic &&
            !File.Exists(Path.Combine(instanceA, "mods", "mod.jar")) &&
            !File.Exists(Path.Combine(instanceB, "mods", "mod.jar")),
            "deferred auto-update sets tray status, schedules retry, keeps auto enabled and touches no files");

        await Reject<GameRunningException>(() => window.UpdatePack(false, CT));
        Assert(store.Load().Folder == instanceA && store.Load().Automatic, "manual deferral preserves saved session");

        gameState = null;
        await window.RunAsync("Проверяем обновления...", ct => window.UpdatePack(true, ct), true);
        Assert(!window.IsUpdateDeferred && window.UpdateIntervalMs == Window.RegularUpdateIntervalMs &&
            window.TrayStatus.Length <= 63 && !window.TrayStatus.Contains("отложено") &&
            File.ReadAllText(Path.Combine(instanceA, "mods", "mod.jar")) == "v1" &&
            !Directory.Exists(Path.Combine(instanceB, "mods")),
            "auto-update applies to once-chosen instance after game closes");
        Assert(fake.Downloads == 0, "resumed update reuses the verified download");

        var managed = Path.Combine(instanceA, "mods", "mod.jar");
        var extra = Path.Combine(instanceA, "mods", "extra.jar");
        Installer.ChangePreview Verify(Pack pack) => Installer.ChangePreview.Preview(instanceA, pack, store.Managed(instanceA),
            store.MediaChatManaged(instanceA), false, true, CT);
        Assert(Verify(fake.Manifest).IsEmpty, "checking all installed files does not propose a repair");
        File.Delete(managed);
        File.WriteAllText(extra, "player mod");
        var repair = new Installer(store, api, _ => null);
        await repair.Install(instanceA, fake.Manifest, Token, CT);
        Assert(!File.Exists(managed), "regular update keeps the user's deletion");
        var repairPack = Bundle(Item("mod.jar", "v1"), Item("extra.jar", "bundled extra mod"));
        var preview = Verify(repairPack);
        Assert(preview.Downloads.SequenceEqual(new[] { "mods/mod.jar" }) && preview.Disables.Length == 0 && preview.Preserved == 1,
            "repair preview lists only the actual missing file and preserves the user's mod");
        File.WriteAllText(managed, "v1");
        await Reject<IOException>(() => repair.Install(instanceA, repairPack, Token, CT, repairMissing: true, confirmed: preview));
        Assert(fake.Downloads == 0, "a stale repair preview cannot start altering files");
        File.Delete(managed);
        await repair.Install(instanceA, repairPack, Token, CT, repairMissing: true, confirmed: preview);
        Assert(File.ReadAllText(managed) == "v1" && File.ReadAllText(extra) == "player mod" && fake.Downloads == 1,
            "explicit repair restores the managed file and leaves the player's mod");
    }

    private static async Task LivePackUpdates(string root)
    {
        var folder = Directory.CreateDirectory(Path.Combine(root, "live-instance")).FullName;
        var state = Path.Combine(root, "live-state");
        var store = new Storage(state, Origin);
        var fake = new Fake();
        using var api = new Api(Origin, fake);
        string FileAt(string relative) => Path.Combine(folder, relative.Replace('/', Path.DirectorySeparatorChar));
        Mod Entry(string relative, string data)
        {
            var item = Item(Path.GetFileName(relative), data);
            item.path = relative;
            fake.Data[item.name] = data;
            return item;
        }

        const string modPath = "mods/core.jar", configPath = "config/client.toml", oldConfig = "config/old.toml";
        const string resourcePath = "resourcepacks/common.zip", shaderPath = "shaderpacks/hot.zip";
        const string retiredPath = "shaderpacks/retired.zip", deletedPath = "resourcepacks/deleted.zip";
        const string userPack = "resourcepacks/custom.zip", legacyPath = "resourcepacks/legacy/nested.zip";
        fake.Manifest = BundleWith(new[] { Entry(modPath, "mod v1") }, Entry(configPath, "cfg v1"), Entry(oldConfig, "old cfg"),
            Entry(resourcePath, "resource v1"), Entry(retiredPath, "retired"), Entry(deletedPath, "deleted"), Entry(userPack, "custom"));
        var installer = new Installer(store, api, _ => null);
        await installer.Install(folder, fake.Manifest, Token, CT);
        File.Delete(FileAt(deletedPath));
        File.WriteAllText(FileAt(userPack), "player edit");
        var stored = store.Managed(folder);
        var legacyConfigKey = oldConfig.Replace('/', '\\');
        stored.Remove(modPath);
        stored.Remove(oldConfig);
        stored.Add("core.jar", Sha("mod v1"));
        stored.Add(legacyConfigKey, Sha("old cfg"));
        stored.Add(legacyPath, Sha("legacy"));
        Directory.CreateDirectory(Path.GetDirectoryName(FileAt(legacyPath)));
        File.WriteAllText(FileAt(legacyPath), "legacy");
        store.Commit(folder, stored);
        var ledger = store.Managed(folder);
        var ledgerFile = Directory.GetFiles(state, "*.mods").Single();

        fake.Manifest = BundleWith(new[] { Entry(modPath, "mod v2") }, Entry(configPath, "cfg v2"), Entry(resourcePath, "resource v2"),
            Entry(shaderPath, "shader v2"), Entry(deletedPath, "reissued"), Entry(userPack, "updated"));
        var frozen = new Installer(store, api, _ => "Игра запущена.");
        var before = fake.Downloads;
        using (File.Open(FileAt(modPath), FileMode.Open, FileAccess.Read, FileShare.None))
        using (File.Open(FileAt(configPath), FileMode.Open, FileAccess.Read, FileShare.None))
        using (File.Open(FileAt(oldConfig), FileMode.Open, FileAccess.Read, FileShare.None))
        using (File.Open(FileAt(legacyPath), FileMode.Open, FileAccess.Read, FileShare.None))
        {
            Assert(Installer.HasPendingChanges(folder, fake.Manifest, ledger, livePacksOnly: true), "live pack changes detected without reading mods or configs");
            await frozen.Install(folder, fake.Manifest, Token, CT, livePacksOnly: true);
        }
        var after = store.Managed(folder);
        Assert(fake.Downloads == before + 2 && File.ReadAllText(FileAt(resourcePath)) == "resource v2" &&
            File.ReadAllText(FileAt(shaderPath)) == "shader v2" && !File.Exists(FileAt(retiredPath)) && !after.ContainsKey(retiredPath),
            "live update installed resource and shader packs and retired a managed shader pack");
        Assert(after[modPath] == ledger[modPath] && after[configPath] == ledger[configPath] && after[oldConfig] == ledger[oldConfig] &&
            after[legacyPath] == ledger[legacyPath] && File.ReadAllText(FileAt(modPath)) == "mod v1" &&
            File.ReadAllText(FileAt(configPath)) == "cfg v1" && File.ReadAllText(FileAt(oldConfig)) == "old cfg" &&
            File.ReadAllText(FileAt(legacyPath)) == "legacy", "live update preserves mod, config and out-of-scope legacy files and ledger");
        Assert(!File.Exists(FileAt(deletedPath)) && after[deletedPath] == Installer.DeletedByUser &&
            File.ReadAllText(FileAt(userPack)) == "player edit", "live update respects deleted and modified packs");
        Assert(Installer.HasPendingChanges(folder, fake.Manifest, after) &&
            !Installer.HasPendingChanges(folder, fake.Manifest, after, livePacksOnly: true), "full update remains pending after live update");

        var savedBytes = File.ReadAllBytes(ledgerFile);
        var entropy = Encoding.UTF8.GetBytes("MediaChat/Desktop/v1/" + Origin);
        var raw = Json.Decode<Dictionary<string, string>>(ProtectedData.Unprotect(savedBytes, entropy, DataProtectionScope.CurrentUser));
        Assert(raw["core.jar"] == stored["core.jar"] && raw[legacyConfigKey] == stored[legacyConfigKey] &&
            !raw.ContainsKey(modPath) && !raw.ContainsKey(oldConfig), "live commit preserves raw legacy ledger keys and values");
        await frozen.Install(folder, fake.Manifest, Token, CT, livePacksOnly: true);
        Assert(fake.Downloads == before + 2 && File.ReadAllBytes(ledgerFile).SequenceEqual(savedBytes), "live no-op leaves ledger untouched");
        await Reject<InvalidDataException>(() => frozen.Install(folder,
            BundleWith(new[] { Item("bad.zip", "invalid mod") }, Entry(resourcePath, "resource v3")), Token, CT, livePacksOnly: true));
        Assert(fake.Downloads == before + 2 && File.ReadAllText(FileAt(resourcePath)) == "resource v2", "full manifest validated before live update");

        fake.Manifest = BundleWith(new[] { Entry(modPath, "mod v2") }, Entry(configPath, "cfg v2"));
        int gameChecks = 0;
        var startsDuringCommit = new Installer(store, api, _ => ++gameChecks >= 4 ? "Игра запущена." : null);
        await Reject<GameRunningException>(() => startsDuringCommit.Install(folder, fake.Manifest, Token, CT));
        Assert(File.ReadAllText(FileAt(modPath)) == "mod v1" && File.ReadAllText(FileAt(configPath)) == "cfg v1" &&
            File.ReadAllBytes(ledgerFile).SequenceEqual(savedBytes), "game starting during commit rolls back full update");
    }

    private static void WindowDefaults(string root)
    {
        Exception failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var fake = new Fake();
                using var api = new Api(Origin, fake);
                var state = Path.Combine(root, "ui");
                using var window = new Window(api, new Storage(state, Origin), _ => null);
                window.PerformLayout();
                var layout = (TableLayoutPanel)window.Controls[0];
                layout.PerformLayout();
                var buttons = layout.Controls.OfType<FlowLayoutPanel>().SelectMany(row => row.Controls.OfType<Button>()).ToList();
                Assert(!window.Visible && !Directory.Exists(state) && fake.Polls == 0 && fake.Downloads == 0, "offline UI creation");
                Assert(!layout.Controls.OfType<CheckBox>().Single().Enabled && !layout.Controls.OfType<CheckBox>().Single().Checked, "no automatic updates");
                Assert(layout.Controls.OfType<ComboBox>().Single().Items.Count == 0, "no launcher search on startup");
                Assert(!buttons.Single(b => b.Text == "Установить или обновить").Enabled, "install requires sign-in and selection");
                Assert(buttons.Single(b => b.Text == "Диагностика").Enabled, "local diagnostics available");
                Assert(window.AppUpdateButton.Enabled, "app update button available");
                Assert(SelfUpdateTrust.PinnedKeys.Length == 1 && window.AppVersionLabel.Text.Contains("подписанные обновления включены"), "release key embedded and update label shown");
                Assert(window.MetricsStatusLabel.Text.Contains("выключены"), "metrics status label shown disabled");
                Assert(window.Icon != null && window.Icon.Width > 0, "tray icon");
            }
            catch (Exception ex) { failure = ex; }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        if (!thread.Join(TimeSpan.FromSeconds(10)))
            throw new TimeoutException("WindowDefaults test timed out.");
        if (failure != null) throw failure;
    }

    private sealed class MetricsFake : HttpMessageHandler
    {
        internal string LastBody;
        internal string LastAuth;
        internal string LastPath;
        internal string ConfigReply = "{\"enabled\":true,\"intervalSeconds\":60}";

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            LastPath = req.RequestUri.AbsolutePath;
            LastAuth = req.Headers.Authorization?.ToString();
            LastBody = req.Content != null ? await req.Content.ReadAsStringAsync().ConfigureAwait(false) : null;
            var reply = LastPath == "/api/metrics/config" ? ConfigReply : "{\"ok\":true}";
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(Encoding.UTF8.GetBytes(reply))
            };
        }
    }

    private sealed class UpdateFake : HttpMessageHandler
    {
        internal int Requests;
        internal byte[] ManifestBytes;
        internal byte[] ArtifactBytes;
        internal string ArtifactPath;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            Requests++;
            var path = req.RequestUri.AbsolutePath;
            if (path == "/api/updater/manifest" && ManifestBytes != null)
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(ManifestBytes) });
            if (path == ArtifactPath && ArtifactBytes != null)
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(ArtifactBytes) });
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }

    private static async Task MetricsAndSelfUpdateUi(string root)
    {
        var managed = Directory.CreateDirectory(Path.Combine(root, "managed-metrics")).FullName;
        var unmanaged = Directory.CreateDirectory(Path.Combine(root, "unmanaged-metrics")).FullName;
        Directory.CreateDirectory(Path.Combine(managed, "logs"));
        File.WriteAllText(Path.Combine(managed, "logs", "latest.log"),
            "[12:00:01] [Render thread/ERROR] [mod]: OutOfMemoryError secret@invalid.test C:\\Users\\Alice\n" +
            "[12:00:02] [Render thread/ERROR] [mod]: java.lang.ClassNotFoundException: com.example.Token\n" +
            "[12:00:03] [Render thread/ERROR] [mixin]: Mixin apply failed for secret.mixins.json\n" +
            "[12:00:04] [Netty/WARN] [net]: ConnectException 192.168.1.5:25565\n" +
            "[12:00:05] [Server/ERROR] [cmd]: /login mypassword123\n");
        var cats = Diagnostics.LogCategories(managed);
        Assert(cats.SequenceEqual(new[] { "memory", "class_missing", "mixin", "network", "other" }),
            "categorized log extraction emits allowlisted categories only");
        Assert(cats.All(c => MetricsContract.AllowedErrorCategories.Contains(c)), "categories strictly allowlisted");

        var tracker = new DesktopMetricsTracker();
        tracker.Refresh(managed, true, false);
        Assert(tracker.ManagedFolder == null && !tracker.Enabled, "unmanaged folder is rejected by tracker");
        tracker.Refresh(managed, true, true);
        Assert(tracker.InspectManagedLogCategories(managed).Length == 5, "managed folder categories read");
        await Reject<InvalidOperationException>(() => Task.Run(() => tracker.InspectManagedLogCategories(unmanaged)));

        await Reject<ArgumentException>(() => Task.Run(() => new MetricsClient("http://example.invalid")));
        var metricsFake = new MetricsFake();
        using var metrics = new MetricsClient(Origin, metricsFake);
        var cfg = await metrics.Configuration(Token, CT);
        Assert(cfg.enabled && cfg.intervalSeconds == 60 && metricsFake.LastAuth == "Bearer " + Token, "metrics config fetched with bearer header");
        metricsFake.ConfigReply = "{\"enabled\":true,\"intervalSeconds\":5}";
        await Reject<InvalidDataException>(() => metrics.Configuration(Token, CT));

        var sample = new MetricsSample
        {
            version = "0.3.0+build.1",
            session = "12345678-1234-1234-1234-1234567890ab",
            values = new Dictionary<string, double> { ["fps"] = 120.5, ["jvmUsedMb"] = 512 },
            errors = new[] { "mixin", "network" }
        };
        await metrics.Submit(Token, sample, CT);
        Assert(metricsFake.LastAuth == "Bearer " + Token && !metricsFake.LastBody.Contains(Token) &&
            metricsFake.LastPath == "/api/metrics/sample", "metrics sample sends token only in header");

        await Reject<ArgumentException>(() => metrics.Submit("bad token", sample, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = "bad version!", session = sample.session, values = sample.values }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = "not-a-uuid", values = sample.values }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = sample.session, values = new Dictionary<string, double>() }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = sample.session, values = new Dictionary<string, double> { ["player"] = 1 } }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = sample.session, values = new Dictionary<string, double> { ["fps"] = double.NaN } }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = sample.session, values = sample.values, errors = new[] { "raw_stack_trace" } }, CT));
        await Reject<ArgumentException>(() => metrics.Submit(Token, new MetricsSample { version = sample.version, session = sample.session, values = sample.values, errors = Enumerable.Repeat("other", 21).ToArray() }, CT));

        Exception uiFailure = null;
        var uiThread = new Thread(() =>
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using var context = new ApplicationContext();
            using var host = new Form();
            context.MainForm = host;
            SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
            async void RunTest()
            {
                try { await RunSelfUpdateUiAsync(root); }
                catch (Exception ex) { uiFailure = ex; }
                finally { context.ExitThread(); }
            }
            host.Shown += (_, _) =>
            {
                host.Hide();
                RunTest();
            };
            Application.Run(context);
        });
        uiThread.SetApartmentState(ApartmentState.STA);
        uiThread.IsBackground = true;
        uiThread.Start();
        if (!uiThread.Join(TimeSpan.FromSeconds(15)))
            throw new TimeoutException("MetricsAndSelfUpdateUi timed out.");
        if (uiFailure != null) throw uiFailure;
    }

    private static async Task RunSelfUpdateUiAsync(string root)
    {
        var updateFake = new UpdateFake();
        using var api = new Api(Origin, new Fake());
        var now = new DateTimeOffset(2026, 12, 29, 10, 0, 0, TimeSpan.Zero);
        using (var disabledUpdater = new SelfUpdateManager(Origin, Path.Combine(root, "ui-upd-disabled"), new Version(0, 3, 0, 0), "stable", Array.Empty<SelfUpdateKey>(), updateFake, () => now))
        using (var win = new Window(api, new Storage(Path.Combine(root, "ui-upd-state"), Origin), _ => null, disabledUpdater))
        {
            var msg = await win.CheckSelfUpdateAsync(false, CT);
            Assert(win.LastSelfUpdateStatus == SelfUpdateStatus.Disabled && updateFake.Requests == 0 && msg.Contains("отключено"),
                "UI self-update fails closed without network requests when no keys pinned");
        }

        using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var p = ecdsa.ExportParameters(false);
        var x = SelfUpdateCodec.Base64UrlEncode(p.Q.X);
        var y = SelfUpdateCodec.Base64UrlEncode(p.Q.Y);
        var keyId = SelfUpdateVerifier.ComputeKeyId(x, y);
        var pinned = new[] { new SelfUpdateKey(keyId, x, y) };
        var artifact = Encoding.UTF8.GetBytes("MZ-SIGNED-TEST-UPDATE-0.4.0.0");
        var sha = SelfUpdateCodec.Sha256Hex(artifact);
        var meta = new SelfUpdateMetadata
        {
            channel = "stable", version = "0.4.0.0", minVersion = "0.3.0.0",
            fileName = SelfUpdateVerifier.ExpectedFileName, size = artifact.Length, sha256 = sha,
            url = "/api/updater/files/" + sha,
            publishedAt = now.AddMinutes(-1).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            expiresAt = now.AddDays(7).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            notes = "Исправлены ошибки"
        };
        var sig = ecdsa.SignData(SelfUpdateVerifier.CanonicalPayload(meta, keyId), HashAlgorithmName.SHA256);
        var env = new SelfUpdateEnvelope
        {
            format = SelfUpdateVerifier.FormatId, keyId = keyId,
            algorithm = SelfUpdateVerifier.AlgorithmId, signature = SelfUpdateCodec.Base64UrlEncode(sig),
            metadata = meta
        };
        updateFake.ManifestBytes = Json.Encode(env);
        updateFake.ArtifactPath = meta.url;
        updateFake.ArtifactBytes = artifact;

        string launchedExe = null, launchedArgs = null;
        using var signedUpdater = new SelfUpdateManager(Origin, Path.Combine(root, "ui-upd-signed"), new Version(0, 3, 0, 0), "stable", pinned, updateFake, () => now);
        using var signedWin = new Window(api, new Storage(Path.Combine(root, "ui-upd-signed-state"), Origin), _ => null, signedUpdater,
            (exe, args) => { launchedExe = exe; launchedArgs = args; return true; },
            (_, _) => true);
        var bgMsg = await signedWin.CheckSelfUpdateAsync(true, CT);
        Assert(signedWin.LastSelfUpdateStatus == SelfUpdateStatus.Staged && bgMsg.Contains("0.4.0.0") && launchedExe == null,
            "background self-update stages without closing window");
        var fgMsg = await signedWin.CheckSelfUpdateAsync(false, CT);
        Assert(signedWin.LastSelfUpdateStatus == SelfUpdateStatus.Staged && fgMsg.Contains("0.4.0.0") &&
            launchedExe != null && File.Exists(launchedExe) && launchedArgs != null && launchedArgs.StartsWith(SelfUpdateApplier.ApplyArg + " "),
            "manual self-update prepares helper copy and launches apply plan");
        Assert(signedWin.AppVersionLabel.Text.Contains("подписанные обновления включены"),
            "trusted self-update status reflected in label");
    }

    private static async Task LauncherArchivesAndProgress(string root)
    {
        Assert(LauncherFormats.ForLauncher(new LauncherOption("Prism Launcher", @"C:\P\prismlauncher.exe", @"C:\P", true)) == LauncherArchiveFormat.PrismZip, "prism format");
        Assert(LauncherFormats.ForLauncher(new LauncherOption("MultiMC", @"C:\M\MultiMC.exe", @"C:\M", false)) == LauncherArchiveFormat.MultiMcZip, "multimc format");
        Assert(LauncherFormats.ForLauncher(new LauncherOption("Modrinth App", @"C:\R\Modrinth App.exe", @"C:\R", false)) == LauncherArchiveFormat.ModrinthMrpack, "modrinth format");
        Assert(LauncherFormats.ForLauncher(new LauncherOption("Modrinth App", @"C:\R\ModrinthApp.exe", @"C:\R", false)) == LauncherArchiveFormat.ModrinthMrpack, "modrinth legacy format");
        Assert(LauncherFormats.ForLauncher(new LauncherOption("Minecraft Launcher", @"C:\V\MinecraftLauncher.exe", @"C:\V", false)) == LauncherArchiveFormat.None, "vanilla has no archive format");
        Assert(LauncherFormats.ForLauncher(new LauncherOption("Custom", @"C:\C\Custom.exe", @"C:\C", false)) == LauncherArchiveFormat.None, "custom has no archive format");
        Assert(PackArchive.SanitizeFileSegment("v1.2/3:bad*name") == "v1.2-3-bad-name", "sanitize archive version");
        Assert(PackArchive.SanitizeFileSegment("...") == "pack", "sanitize fallback");

        foreach (var fmt in new[] { LauncherArchiveFormat.PrismZip, LauncherArchiveFormat.MultiMcZip, LauncherArchiveFormat.ModrinthMrpack, LauncherArchiveFormat.None })
        {
            var text = LauncherFormats.ImportInstructions(fmt);
            Assert(text.IndexOf('ё') < 0 && text.IndexOf('Ё') < 0 && text.IndexOf('—') < 0,
                "import instructions avoid yo and em dash");
        }

        var fake = new Fake();
        var core = Item("core.jar", "core-mod-bytes");
        var cfg = Item("app.toml", "setting=true");
        cfg.path = "config/app.toml";
        var opt = Item("opt.jar", "optional-mod-bytes");
        opt.id = "opt-mod";
        var fullManifest = new Pack
        {
            version = "1.2.3-test",
            mods = new[] { core },
            files = new[] { cfg },
            optionalGroups = new[] { new OptionalModGroup { id = "extras", name = "Extras", mods = new[] { opt } } }
        };
        var selectedPack = OptionalMods.Select(fullManifest, new[] { "opt-mod" });
        fake.Manifest = selectedPack;
        fake.Data[core.name] = "core-mod-bytes";
        fake.Data[cfg.name] = "setting=true";
        fake.Data[opt.name] = "optional-mod-bytes";
        using var api = new Api(Origin, fake);

        var exportRoot = Directory.CreateDirectory(Path.Combine(root, "exports")).FullName;
        var javaStub = Path.Combine(exportRoot, "javaw.exe");
        File.WriteAllText(javaStub, "stub");

        var mmcPath = Path.Combine(exportRoot, "MediaChat.zip");
        var mmcProgress = new List<OperationProgress>();
        var mmcExported = await PackArchive.BuildAsync(LauncherArchiveFormat.MultiMcZip, mmcPath, selectedPack, api, Token, javaStub, CT,
            p => mmcProgress.Add(p), new[] { "opt-mod" });
        Assert(File.Exists(mmcPath) && PackArchive.IsValidExportId(mmcExported.ExportId) &&
            mmcExported.MarkerFileName == PackArchive.ExportMarkerPrefix + mmcExported.ExportId &&
            mmcExported.Files.Count == 3, "MultiMC archive created with export marker and digest map");
        var expectedBytes = core.size + cfg.size + opt.size;
        Assert(mmcProgress.Count > 0 && !mmcProgress.Last().IsIndeterminate &&
            mmcProgress.Last().CompletedBytes == expectedBytes && mmcProgress.Last().TotalBytes == expectedBytes &&
            mmcProgress.Last().CompletedItems == 3 && mmcProgress.Last().TotalItems == 3,
            "MultiMC archive reports determinate bytes and file count");
        using (var zipStream = File.OpenRead(mmcPath))
        using (var zip = new ZipArchive(zipStream, ZipArchiveMode.Read))
        {
            Assert(zip.GetEntry("mmc-pack.json") != null && zip.GetEntry("instance.cfg") != null &&
                zip.GetEntry(".minecraft/" + mmcExported.MarkerFileName) != null &&
                zip.GetEntry(".minecraft/mods/core.jar") != null &&
                zip.GetEntry(".minecraft/mods/opt.jar") != null &&
                zip.GetEntry(".minecraft/config/app.toml") != null,
                "MultiMC archive contains metadata, export marker, mods, optional mod, and config");
            using (var reader = new StreamReader(zip.GetEntry("instance.cfg").Open(), Encoding.UTF8))
            {
                var instanceCfg = reader.ReadToEnd();
                Assert(instanceCfg.Contains("JavaPath=") && !instanceCfg.Contains(Token), "instance.cfg has JavaPath and no token");
            }
            using (var reader = new StreamReader(zip.GetEntry("mmc-pack.json").Open(), Encoding.UTF8))
            {
                var mmcJson = reader.ReadToEnd();
                Assert(mmcJson.Contains(PackArchive.MinecraftVersion) && mmcJson.Contains(PackArchive.NeoForgeVersion) && !mmcJson.Contains(Token),
                    "mmc-pack.json has expected versions and no token");
            }
            foreach (var entry in zip.Entries)
            {
                using var reader = new StreamReader(entry.Open(), Encoding.UTF8);
                Assert(!reader.ReadToEnd().Contains(Token), "no token leaked in MultiMC archive entry " + entry.FullName);
            }
        }

        var mrpackPath = Path.Combine(exportRoot, "MediaChat.mrpack");
        var mrProgress = new List<OperationProgress>();
        var mrExported = await PackArchive.BuildAsync(LauncherArchiveFormat.ModrinthMrpack, mrpackPath, selectedPack, api, Token, null, CT,
            p => mrProgress.Add(p), new[] { "opt-mod" });
        Assert(File.Exists(mrpackPath) && PackArchive.IsValidExportId(mrExported.ExportId), "Modrinth mrpack archive created");
        Assert(mrProgress.Last().CompletedBytes == expectedBytes && mrProgress.Last().TotalBytes == expectedBytes,
            "Modrinth archive reports determinate bytes");
        using (var zipStream = File.OpenRead(mrpackPath))
        using (var zip = new ZipArchive(zipStream, ZipArchiveMode.Read))
        {
            var indexEntry = zip.GetEntry("modrinth.index.json");
            Assert(indexEntry != null && zip.GetEntry("overrides/" + mrExported.MarkerFileName) != null &&
                zip.GetEntry("overrides/mods/core.jar") != null &&
                zip.GetEntry("overrides/mods/opt.jar") != null &&
                zip.GetEntry("overrides/config/app.toml") != null,
                "Modrinth mrpack contains index, export marker, and overrides");
            using var ms = new MemoryStream();
            indexEntry.Open().CopyTo(ms);
            var index = Json.Decode<ModrinthIndex>(ms.ToArray());
            Assert(index.formatVersion == 1 && index.game == "minecraft" && index.versionId == "1.2.3-test" &&
                index.files != null && index.files.Length == 0 &&
                index.dependencies["minecraft"] == PackArchive.MinecraftVersion &&
                index.dependencies["neoforge"] == PackArchive.NeoForgeVersion,
                "Modrinth index matches v1 spec without private URLs");
            foreach (var entry in zip.Entries)
            {
                using var reader = new StreamReader(entry.Open(), Encoding.UTF8);
                Assert(!reader.ReadToEnd().Contains(Token), "no token leaked in mrpack entry " + entry.FullName);
            }
        }

        // Export marker + receipt adoption guard (origin-scoped, hash-verified, preserves manual/colliding mods)
        var exportState = Path.Combine(root, "export-state");
        var exportStore = new Storage(exportState, Origin);
        var otherOriginStore = new Storage(exportState, "https://other.example.invalid");
        exportStore.RememberExportReceipt(mmcExported.ToReceipt());
        var importedFolder = Directory.CreateDirectory(Path.Combine(root, "imported-mmc")).FullName;
        Directory.CreateDirectory(Path.Combine(importedFolder, "mods"));
        Directory.CreateDirectory(Path.Combine(importedFolder, "config"));
        File.WriteAllText(Path.Combine(importedFolder, mmcExported.MarkerFileName), "");
        File.WriteAllText(Path.Combine(importedFolder, "mods", "core.jar"), "core-mod-bytes"); // matches receipt
        File.WriteAllText(Path.Combine(importedFolder, "mods", "opt.jar"), "player-modified-opt"); // name collision / modified
        File.WriteAllText(Path.Combine(importedFolder, "mods", "manual.jar"), "manual-player-mod"); // unrelated manual mod
        // config/app.toml intentionally missing
        Assert(otherOriginStore.FindMatchingExportReceipt(importedFolder) == null,
            "export receipt is scoped to origin and hidden from other backends");
        var foundReceipt = exportStore.FindMatchingExportReceipt(importedFolder);
        Assert(foundReceipt != null && foundReceipt.ExportId == mmcExported.ExportId,
            "export receipt matches imported folder marker");
        var adoption = Installer.AdoptExportReceipt(exportStore, importedFolder, foundReceipt);
        Assert(adoption.Matched.Count == 1 && adoption.Matched.ContainsKey("mods/core.jar") &&
            adoption.PreservedModified == 1 && adoption.Missing == 1 &&
            !File.Exists(Path.Combine(importedFolder, mmcExported.MarkerFileName)) &&
            exportStore.LoadOptionalGroups(importedFolder)?.SequenceEqual(new[] { "opt-mod" }) == true,
            "adoption commits only hash-matching files, preserves modified/missing, saves optional selection, removes marker");
        // Verify subsequent pack update replaces adopted core.jar while preserving modified opt.jar and manual.jar
        var coreV2 = Item("core.jar", "core-mod-v2-bytes");
        var optV2 = Item("opt.jar", "optional-mod-v2-bytes");
        optV2.id = "opt-mod";
        var v2Pack = new Pack { version = "2.0.0", mods = new[] { coreV2, optV2 }, files = new[] { cfg } };
        fake.Manifest = v2Pack;
        fake.Data[coreV2.name] = "core-mod-v2-bytes";
        fake.Data[optV2.name] = "optional-mod-v2-bytes";
        var adoptInstaller = new Installer(exportStore, api, _ => null);
        await adoptInstaller.Install(importedFolder, v2Pack, Token, CT);
        Assert(File.ReadAllText(Path.Combine(importedFolder, "mods", "core.jar")) == "core-mod-v2-bytes" &&
            File.ReadAllText(Path.Combine(importedFolder, "mods", "opt.jar")) == "player-modified-opt" &&
            File.ReadAllText(Path.Combine(importedFolder, "mods", "manual.jar")) == "manual-player-mod",
            "update replaces adopted file and preserves colliding modified and manual mods");
        // Refuse overwriting an existing non-empty ledger
        File.WriteAllText(Path.Combine(importedFolder, mmcExported.MarkerFileName), "");
        await Reject<InvalidOperationException>(() => Task.Run(() => Installer.AdoptExportReceipt(exportStore, importedFolder, foundReceipt)));
        // Restore fake manifest for remaining assertions
        fake.Manifest = selectedPack;
        fake.Data[core.name] = "core-mod-bytes";
        fake.Data[opt.name] = "optional-mod-bytes";

        await Reject<NotSupportedException>(() => PackArchive.BuildAsync(LauncherArchiveFormat.None,
            Path.Combine(exportRoot, "none.zip"), selectedPack, api, Token, null, CT));
        await Reject<InvalidDataException>(() => PackArchive.BuildAsync(LauncherArchiveFormat.MultiMcZip,
            Path.Combine(exportRoot, "empty.zip"), new Pack { version = "1.0", mods = Array.Empty<Mod>() }, api, Token, null, CT));

        var installFolder = Directory.CreateDirectory(Path.Combine(root, "progress-game")).FullName;
        var installStore = new Storage(Path.Combine(root, "progress-state"), Origin);
        var installer = new Installer(installStore, api, _ => null);
        var installProgress = new List<OperationProgress>();
        await installer.Install(installFolder, selectedPack, Token, CT, false, p => installProgress.Add(p));
        Assert(installProgress.Any(p => !p.IsIndeterminate && p.TotalBytes == expectedBytes) &&
            installProgress.Last().CompletedBytes == expectedBytes && installProgress.Last().CompletedItems == 3,
            "installer reports determinate byte and file progress");

        var cdnFallback = new Cdn { Body = "wrong-size-body" };
        var fbMod = Item("fb.jar", "mirror-ok-bytes");
        fbMod.modrinthUrl = "https://cdn.modrinth.com/data/proj/ver/fb.jar";
        var fbServer = new Fake { Manifest = Bundle(fbMod) };
        fbServer.Data[fbMod.name] = "mirror-ok-bytes";
        using var fbApi = new Api(Origin, fbServer, cdnFallback);
        var byteReports = new List<long>();
        using var fbStream = new MemoryStream();
        await fbApi.Download(fbMod, Token, fbStream, CT, b => byteReports.Add(b));
        Assert(byteReports.Contains(0) && byteReports.Last() == fbMod.size,
            "Api.Download resets progress to 0 on fallback and reaches full size");

        var updateFake = new UpdateFake();
        var now = new DateTimeOffset(2026, 12, 29, 10, 0, 0, TimeSpan.Zero);
        using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var p = ecdsa.ExportParameters(false);
        var x = SelfUpdateCodec.Base64UrlEncode(p.Q.X);
        var y = SelfUpdateCodec.Base64UrlEncode(p.Q.Y);
        var keyId = SelfUpdateVerifier.ComputeKeyId(x, y);
        var pinned = new[] { new SelfUpdateKey(keyId, x, y) };
        var artifact = Encoding.UTF8.GetBytes("MZ-PROGRESS-TEST-UPDATE-0.5.0.0");
        var sha = SelfUpdateCodec.Sha256Hex(artifact);
        var meta = new SelfUpdateMetadata
        {
            channel = "stable", version = "0.5.0.0", minVersion = "0.3.0.0",
            fileName = SelfUpdateVerifier.ExpectedFileName, size = artifact.Length, sha256 = sha,
            url = "/api/updater/files/" + sha,
            publishedAt = now.AddMinutes(-1).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            expiresAt = now.AddDays(7).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            notes = "Тест прогресса"
        };
        var sig = ecdsa.SignData(SelfUpdateVerifier.CanonicalPayload(meta, keyId), HashAlgorithmName.SHA256);
        var env = new SelfUpdateEnvelope
        {
            format = SelfUpdateVerifier.FormatId, keyId = keyId,
            algorithm = SelfUpdateVerifier.AlgorithmId, signature = SelfUpdateCodec.Base64UrlEncode(sig),
            metadata = meta
        };
        updateFake.ManifestBytes = Json.Encode(env);
        updateFake.ArtifactPath = meta.url;
        updateFake.ArtifactBytes = artifact;
        var updProgress = new List<OperationProgress>();
        using var upd = new SelfUpdateManager(Origin, Path.Combine(root, "upd-progress"), new Version(0, 3, 0, 0),
            "stable", pinned, updateFake, () => now);
        var updResult = await upd.CheckAndStageAsync(null, CT, pr => updProgress.Add(pr));
        Assert(updResult.Status == SelfUpdateStatus.Staged &&
            updProgress.Any(pr => pr.IsIndeterminate) &&
            updProgress.Any(pr => !pr.IsIndeterminate && pr.TotalBytes == artifact.Length && pr.CompletedBytes == artifact.Length),
            "self-update reports indeterminate manifest check and determinate artifact download progress");
    }

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_open(byte[] filename, out IntPtr db);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_exec(IntPtr db, byte[] sql, IntPtr callback, IntPtr arg, out IntPtr errMsg);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int sqlite3_close(IntPtr db);

    private static void ExecSqlite(string path, string sql)
    {
        var pathBytes = Encoding.UTF8.GetBytes(path + "\0");
        var sqlBytes = Encoding.UTF8.GetBytes(sql + "\0");
        Assert(sqlite3_open(pathBytes, out var db) == 0 && db != IntPtr.Zero, "open test sqlite db");
        try { Assert(sqlite3_exec(db, sqlBytes, IntPtr.Zero, IntPtr.Zero, out _) == 0, "exec test sqlite sql"); }
        finally { sqlite3_close(db); }
    }

    private static async Task NeoForgeAndLoaderCompatibility(string root)
    {
        // Manifest neoForgeVersion defaults, validation, and preservation through OptionalMods.Select
        Assert(PackArchive.ResolveNeoForgeVersion((Pack)null) == PackArchive.NeoForgeVersion, "default NeoForge version when pack null");
        Assert(PackArchive.ResolveNeoForgeVersion(Bundle(Item("a.jar", "a"))) == "21.1.268", "default NeoForge version when omitted");
        var customPack = Bundle(Item("a.jar", "a"));
        customPack.neoForgeVersion = "21.1.172";
        Installer.Validate(customPack);
        Assert(PackArchive.ResolveNeoForgeVersion(customPack) == "21.1.172", "custom NeoForge version resolved");
        customPack.neoForgeVersion = "21.1.172-beta";
        Installer.Validate(customPack);
        var optMod = Item("opt.jar", "opt");
        optMod.id = "opt1";
        customPack.optionalGroups = new[] { new OptionalModGroup { id = "g1", name = "G1", mods = new[] { optMod } } };
        Assert(OptionalMods.Select(customPack, new[] { "opt1" }).neoForgeVersion == "21.1.172-beta",
            "OptionalMods.Select preserves neoForgeVersion");
        foreach (var badVersion in new[] { "", " ", "bad", "21.1;evil", "../1.2.3", "21.1 268", new string('1', 65), "21.1.268\n" })
        {
            var invalid = Bundle(Item("a.jar", "a"));
            invalid.neoForgeVersion = badVersion;
            await Reject<InvalidDataException>(() => Task.Run(() => Installer.Validate(invalid)));
        }

        // Archive writers emit custom neoForgeVersion into both mmc-pack.json and modrinth.index.json
        var fake = new Fake();
        var core = Item("core.jar", "core-bytes");
        var archivePack = new Pack { version = "2.1.0", neoForgeVersion = "21.1.199", mods = new[] { core } };
        fake.Manifest = archivePack;
        fake.Data[core.name] = "core-bytes";
        using var api = new Api(Origin, fake);
        var outDir = Directory.CreateDirectory(Path.Combine(root, "nf-archives")).FullName;
        var mmcZip = Path.Combine(outDir, "custom.zip");
        await PackArchive.BuildAsync(LauncherArchiveFormat.MultiMcZip, mmcZip, archivePack, api, Token, null, CT);
        using (var zip = new ZipArchive(File.OpenRead(mmcZip), ZipArchiveMode.Read))
        {
            using var ms = new MemoryStream();
            zip.GetEntry("mmc-pack.json").Open().CopyTo(ms);
            var mmc = Json.Decode<MmcPackManifest>(ms.ToArray());
            Assert(mmc.components.Single(c => c.uid == "net.neoforged").version == "21.1.199",
                "mmc-pack.json uses manifest neoForgeVersion");
        }
        var mrZip = Path.Combine(outDir, "custom.mrpack");
        await PackArchive.BuildAsync(LauncherArchiveFormat.ModrinthMrpack, mrZip, archivePack, api, Token, null, CT);
        using (var zip = new ZipArchive(File.OpenRead(mrZip), ZipArchiveMode.Read))
        {
            using var ms = new MemoryStream();
            zip.GetEntry("modrinth.index.json").Open().CopyTo(ms);
            var index = Json.Decode<ModrinthIndex>(ms.ToArray());
            Assert(index.dependencies["neoforge"] == "21.1.199" && index.dependencies["minecraft"] == PackArchive.MinecraftVersion,
                "modrinth.index.json uses manifest neoForgeVersion");
        }

        // Targeted Prism/MultiMC mmc-pack.json inspection
        var prismRoot = Directory.CreateDirectory(Path.Combine(root, "loader-prism")).FullName;
        var prismInst = Directory.CreateDirectory(Path.Combine(prismRoot, "instances", "pack1")).FullName;
        var prismGame = Directory.CreateDirectory(Path.Combine(prismInst, ".minecraft")).FullName;
        var prismProfile = new Profile("Prism / pack1", prismGame, @"C:\P\prismlauncher.exe", prismRoot, "prismlauncher.exe");
        var mmcFile = Path.Combine(prismInst, "mmc-pack.json");

        void WriteMmc(params MmcPackComponent[] components) =>
            File.WriteAllBytes(mmcFile, Json.Encode(new MmcPackManifest { formatVersion = 1, components = components }));

        WriteMmc(
            new MmcPackComponent { uid = "net.minecraft", version = "1.21.1", important = true },
            new MmcPackComponent { uid = "net.neoforged", version = "21.1.268", important = false });
        var beforeBytes = File.ReadAllBytes(mmcFile);
        var match = LoaderCompatibility.Check(prismProfile, "21.1.268");
        Assert(match.Status == LoaderCompatibilityStatus.Match && !match.NeedsWarning && !match.IsMismatch &&
            File.ReadAllBytes(mmcFile).SequenceEqual(beforeBytes), "Prism matching NeoForge detected read-only");

        WriteMmc(
            new MmcPackComponent { uid = "net.minecraft", version = "1.21.1", important = true },
            new MmcPackComponent { uid = "net.neoforged", version = "21.1.200", important = false });
        beforeBytes = File.ReadAllBytes(mmcFile);
        var mismatch = LoaderCompatibility.Check(prismProfile, "21.1.268");
        Assert(mismatch.Status == LoaderCompatibilityStatus.NeoForgeMismatch && mismatch.IsMismatch &&
            mismatch.Message.Contains("21.1.200") && mismatch.Message.Contains("21.1.268") &&
            File.ReadAllBytes(mmcFile).SequenceEqual(beforeBytes), "Prism NeoForge mismatch warns without modifying file");
        Assert(LoaderCompatibility.Check(prismProfile, "21.1.200").Status == LoaderCompatibilityStatus.Match,
            "recommended NeoForge change flips compatibility check to match");

        WriteMmc(
            new MmcPackComponent { uid = "net.minecraft", version = "1.21.1", important = true },
            new MmcPackComponent { uid = "net.fabricmc.fabric-loader", version = "0.16.9", important = false });
        var fabric = LoaderCompatibility.Check(prismProfile, "21.1.268");
        Assert(fabric.Status == LoaderCompatibilityStatus.LoaderMismatch && fabric.IsMismatch && fabric.Message.Contains("Fabric 0.16.9"),
            "Prism Fabric loader mismatch detected");

        WriteMmc(new MmcPackComponent { uid = "net.minecraft", version = "1.21.1", important = true });
        var vanilla = LoaderCompatibility.Check(prismProfile, "21.1.268");
        Assert(vanilla.Status == LoaderCompatibilityStatus.LoaderMismatch && vanilla.IsMismatch && vanilla.Message.Contains("Vanilla"),
            "Prism Vanilla mismatch detected");

        WriteMmc(
            new MmcPackComponent { uid = "net.minecraft", version = "1.20.4", important = true },
            new MmcPackComponent { uid = "net.neoforged", version = "21.1.268", important = false });
        var mcMismatch = LoaderCompatibility.Check(prismProfile, "21.1.268");
        Assert(mcMismatch.Status == LoaderCompatibilityStatus.MinecraftMismatch && mcMismatch.IsMismatch && mcMismatch.Message.Contains("1.20.4"),
            "Prism Minecraft version mismatch detected");

        WriteMmc(
            new MmcPackComponent { uid = "net.minecraft", version = "1.21.1", important = true },
            new MmcPackComponent { uid = "net.neoforged", version = "21.1.268", important = false },
            new MmcPackComponent { uid = "net.fabricmc.fabric-loader", version = "0.16.9", important = false });
        Assert(!LoaderCompatibility.Inspect(prismProfile).IsKnown &&
            LoaderCompatibility.Check(prismProfile, "21.1.268").Status == LoaderCompatibilityStatus.Unknown,
            "conflicting loaders reported as Unknown");

        File.WriteAllText(mmcFile, "{broken");
        Assert(LoaderCompatibility.Check(prismProfile, "21.1.268").Status == LoaderCompatibilityStatus.Unknown,
            "corrupt mmc-pack.json reported as Unknown");

        // Modrinth profile.json (string and object loader_version)
        var mrProfileDir = Directory.CreateDirectory(Path.Combine(root, "mr-json-profile")).FullName;
        var mrJsonProfile = new Profile("Modrinth / json", mrProfileDir);
        File.WriteAllText(Path.Combine(mrProfileDir, "profile.json"),
            "{\"metadata\":{\"game_version\":\"1.21.1\",\"loader\":\"neoforge\",\"loader_version\":{\"id\":\"21.1.180\"}}}");
        var mrObj = LoaderCompatibility.Check(mrJsonProfile, "21.1.268");
        Assert(mrObj.Status == LoaderCompatibilityStatus.NeoForgeMismatch && mrObj.Detected.LoaderVersion == "21.1.180" &&
            mrObj.Detected.Source == "profile.json", "Modrinth profile.json object loader_version detected");
        File.WriteAllText(Path.Combine(mrProfileDir, "profile.json"),
            "{\"metadata\":{\"game_version\":\"1.21.1\",\"loader\":\"neoforge\",\"loader_version\":\"21.1.268\"}}");
        Assert(LoaderCompatibility.Check(mrJsonProfile, "21.1.268").Status == LoaderCompatibilityStatus.Match,
            "Modrinth profile.json string loader_version matches");

        // Modrinth app.db SQLite targeted read-only lookup
        var mrAppRoot = Directory.CreateDirectory(Path.Combine(root, "ModrinthApp")).FullName;
        var mrDbProfileDir = Directory.CreateDirectory(Path.Combine(mrAppRoot, "profiles", "MyNeoPack")).FullName;
        Directory.CreateDirectory(Path.Combine(mrAppRoot, "profiles", "MissingRow"));
        var dbPath = Path.Combine(mrAppRoot, "app.db");
        ExecSqlite(dbPath,
            "CREATE TABLE profiles (path TEXT PRIMARY KEY, game_version TEXT, mod_loader TEXT, mod_loader_version TEXT);" +
            "INSERT INTO profiles VALUES ('MyNeoPack', '1.21.1', 'neoforge', '21.1.150');");
        var mrDbBefore = File.ReadAllBytes(dbPath);
        var mrDbCheck = LoaderCompatibility.Check(new Profile("Modrinth / MyNeoPack", mrDbProfileDir), "21.1.268");
        Assert(mrDbCheck.Status == LoaderCompatibilityStatus.NeoForgeMismatch && mrDbCheck.Detected.Source == "app.db" &&
            mrDbCheck.Detected.LoaderVersion == "21.1.150" && File.ReadAllBytes(dbPath).SequenceEqual(mrDbBefore),
            "Modrinth app.db read-only lookup detects NeoForge mismatch");
        Assert(LoaderCompatibility.Check(new Profile("Modrinth / MissingRow", Path.Combine(mrAppRoot, "profiles", "MissingRow")), "21.1.268").Status == LoaderCompatibilityStatus.Unknown,
            "missing Modrinth app.db row reported as Unknown");

        // Manual folder fallback
        var manualDir = Directory.CreateDirectory(Path.Combine(root, "manual-folder")).FullName;
        var manualCheck = LoaderCompatibility.Check(new Profile("Manual", manualDir), "21.1.211");
        Assert(manualCheck.Status == LoaderCompatibilityStatus.Unknown && !manualCheck.IsMismatch && manualCheck.NeedsWarning &&
            manualCheck.Message.Contains("1.21.1") && manualCheck.Message.Contains("21.1.211"),
            "manual folder shows helpful Unknown notice with recommended Minecraft and NeoForge");

        foreach (var result in new[] { mismatch, fabric, vanilla, mcMismatch, mrObj, mrDbCheck, manualCheck })
        {
            Assert(result.Title.IndexOf('ё') < 0 && result.Title.IndexOf('Ё') < 0 && result.Title.IndexOf('—') < 0 &&
                result.Message.IndexOf('ё') < 0 && result.Message.IndexOf('Ё') < 0 && result.Message.IndexOf('—') < 0,
                "compatibility notices avoid yo and em dash");
        }
    }

    private static async Task MediaChatModUpdates(string root)
    {
        // Preferences default to null (treated as true) and preserve explicit true/false choices
        var prefStore = new Storage(Path.Combine(root, "mc-prefs"), Origin);
        Assert(prefStore.LoadPreferences().AutomaticMediaChatUpdates == null,
            "new preferences leave AutomaticMediaChatUpdates unset (default on)");
        prefStore.RememberPreferences(new DesktopPreferences { AutomaticMediaChatUpdates = false });
        Assert(prefStore.LoadPreferences().AutomaticMediaChatUpdates == false,
            "saved false preference for MediaChat auto-updates is preserved");
        prefStore.RememberPreferences(new DesktopPreferences { AutomaticMediaChatUpdates = true });
        Assert(prefStore.LoadPreferences().AutomaticMediaChatUpdates == true,
            "saved true preference for MediaChat auto-updates is preserved");

        // API route contract, validation, and 404 fallback
        var server = new Fake();
        using var api = new Api(Origin, server);
        var mcV1 = Item("MediaChat.jar", "mc-v1");
        mcV1.path = "mods/MediaChat.jar";
        var mcV2 = Item("MediaChat.jar", "mc-v2");
        mcV2.path = "mods/MediaChat.jar";
        var otherV1 = Item("other.jar", "other-v1");
        otherV1.path = "mods/other.jar";
        var otherV2 = Item("other.jar", "other-v2");
        otherV2.path = "mods/other.jar";
        var cfgV1 = Item("client.toml", "cfg-v1");
        cfgV1.path = "config/client.toml";
        server.Data["MediaChat.jar"] = "mc-v1";
        server.Data["other.jar"] = "other-v1";
        server.Data["client.toml"] = "cfg-v1";

        server.MediaChatManifest = new Pack { version = "mc-1", mods = new[] { mcV1 } };
        var fetched = await api.MediaChatManifest(Token, CT);
        Assert(fetched.version == "mc-1" && fetched.mods.Single().sha256 == mcV1.sha256 && server.MediaChatRequests == 1,
            "MediaChatManifest uses /api/pack/mediachat when available");

        // Reject invalid scoped manifests (wrong jar name, extra mod, extra files)
        server.MediaChatManifest = new Pack { version = "bad", mods = new[] { otherV1 } };
        await Reject<InvalidDataException>(() => api.MediaChatManifest(Token, CT));
        server.MediaChatManifest = new Pack { version = "bad", mods = new[] { mcV1, otherV1 } };
        await Reject<InvalidDataException>(() => api.MediaChatManifest(Token, CT));
        server.MediaChatManifest = new Pack { version = "bad", mods = new[] { mcV1 }, files = new[] { cfgV1 } };
        await Reject<InvalidDataException>(() => api.MediaChatManifest(Token, CT));

        // 404 fallback to /api/pack?optional=1 extracts only mods/MediaChat.jar
        server.MediaChatStatus = HttpStatusCode.NotFound;
        server.Manifest = BundleWith(new[] { otherV1, mcV1 }, cfgV1);
        var fallback = await api.MediaChatManifest(Token, CT);
        Assert(fallback.mods.Length == 1 && fallback.mods[0].sha256 == mcV1.sha256 &&
            (fallback.files?.Length ?? 0) == 0, "404 fallback extracts only mods/MediaChat.jar");
        server.Manifest = BundleWith(new[] { otherV1 }, cfgV1);
        await Reject<ApiError>(() => api.MediaChatManifest(Token, CT));
        server.MediaChatStatus = HttpStatusCode.InternalServerError;
        server.Manifest = BundleWith(new[] { otherV1, mcV1 }, cfgV1);
        await Reject<ApiError>(() => api.MediaChatManifest(Token, CT));
        server.MediaChatStatus = 0;

        // Fresh instance: scoped install does not mark full pack installed and leaves .mods untouched
        var state = Path.Combine(root, "mc-state");
        var store = new Storage(state, Origin);
        var fresh = Directory.CreateDirectory(Path.Combine(root, "mc-fresh")).FullName;
        var installer = new Installer(store, api, _ => null);
        server.MediaChatManifest = new Pack { version = "mc-1", mods = new[] { mcV1 } };
        server.Data["MediaChat.jar"] = "mc-v1";
        await installer.InstallMediaChat(fresh, server.MediaChatManifest, Token, CT);
        Assert(File.ReadAllText(Path.Combine(fresh, "mods", "MediaChat.jar")) == "mc-v1" &&
            store.Managed(fresh).Count == 0 && !Installer.HasInstalledPack(fresh, store.Managed(fresh), store.MediaChatManaged(fresh)) &&
            Installer.DescribeMediaChatState(fresh, store.MediaChatManaged(fresh), store.Managed(fresh), out var freshInstalled) == "Мод установлен" &&
            freshInstalled, "scoped install manages MediaChat separately from full pack");
        Assert(new Storage(state, "https://other.example.invalid").MediaChatManaged(fresh).Count == 0,
            "MediaChat ledger is scoped to backend origin");

        // Full pack installs missing MediaChat.jar initially; subsequent independent update is preserved across full pack updates
        var folder = Directory.CreateDirectory(Path.Combine(root, "mc-shared")).FullName;
        string FileAt(string rel) => Path.Combine(folder, rel.Replace('/', Path.DirectorySeparatorChar));
        var userMod = FileAt("mods/user.jar");
        Directory.CreateDirectory(Path.Combine(folder, "mods"));
        File.WriteAllText(userMod, "my-unrelated-mod");

        server.Manifest = BundleWith(new[] { otherV1, mcV1 }, cfgV1);
        await installer.Install(folder, server.Manifest, Token, CT);
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v1" &&
            File.ReadAllText(FileAt("mods/other.jar")) == "other-v1" &&
            File.ReadAllText(FileAt("config/client.toml")) == "cfg-v1" &&
            File.ReadAllText(userMod) == "my-unrelated-mod" &&
            Installer.DescribeMediaChatState(folder, store.MediaChatManaged(folder), store.Managed(folder), out var packMcInstalled) == "Установлен со сборкой" &&
            packMcInstalled, "full pack installs missing MediaChat.jar initially");

        var packLedgerFile = Directory.GetFiles(state, "*.mods").Single();
        var packLedgerBefore = File.ReadAllBytes(packLedgerFile);
        var downloadsBefore = server.Downloads;
        server.Data["MediaChat.jar"] = "mc-v2";
        server.MediaChatManifest = new Pack { version = "mc-2", mods = new[] { mcV2 } };
        Assert(!Installer.HasPendingChanges(folder, BundleWith(new[] { otherV1, mcV2 }, cfgV1), store.Managed(folder)),
            "updating the full pack does not bypass the separate MediaChat update setting");
        Assert(Installer.HasPendingMediaChatChanges(folder, server.MediaChatManifest, store.MediaChatManaged(folder), store.Managed(folder)),
            "pending MediaChat update detected from pack baseline");

        // Game running blocks MediaChat install before download
        var blocked = new Installer(store, api, _ => "Игра запущена.");
        await Reject<GameRunningException>(() => blocked.InstallMediaChat(folder, server.MediaChatManifest, Token, CT));
        Assert(server.Downloads == downloadsBefore && File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v1",
            "running game blocks MediaChat update before download");

        var existingMcLedgers = new HashSet<string>(Directory.GetFiles(state, "*.mediachat"), StringComparer.OrdinalIgnoreCase);

        // Scoped replacement updates only MediaChat.jar and preserves pack ledger and unrelated files
        await installer.InstallMediaChat(folder, server.MediaChatManifest, Token, CT);
        var mcLedgerFile = Directory.GetFiles(state, "*.mediachat").Single(p => !existingMcLedgers.Contains(p));
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v2" &&
            File.ReadAllText(FileAt("mods/other.jar")) == "other-v1" &&
            File.ReadAllText(FileAt("config/client.toml")) == "cfg-v1" &&
            File.ReadAllText(userMod) == "my-unrelated-mod" &&
            File.ReadAllBytes(packLedgerFile).SequenceEqual(packLedgerBefore),
            "scoped update replaces MediaChat.jar while preserving other managed entries, raw .mods ledger, and unrelated files");

        bool VerifyInstalledPack(Pack pack) => Installer.MatchesInstalledPack(folder, pack,
            store.Managed(folder), store.MediaChatManaged(folder), CT);
        File.WriteAllText(FileAt("config/client.toml"), "updated by the game");
        Assert(VerifyInstalledPack(server.Manifest), "a separately updated MediaChat.jar and game-edited config count for the installed release");
        var changedConfig = Item("client.toml", "cfg-v2");
        changedConfig.path = "config/client.toml";
        Assert(!VerifyInstalledPack(BundleWith(new[] { otherV1, mcV1 }, changedConfig)),
            "a local config edit does not count for a new release whose config was never installed");
        Assert(!VerifyInstalledPack(BundleWith(new[] { otherV2, mcV1 }, cfgV1)),
            "an older mod file does not count for the current release");
        File.Delete(FileAt("config/client.toml"));
        Assert(!VerifyInstalledPack(server.Manifest), "a removed config does not count as installed");
        File.WriteAllText(FileAt("config/client.toml"), "cfg-v1");

        // Full pack update with older or removed MediaChat.jar must NOT overwrite or delete independently managed copy
        Assert(!Installer.HasPendingChanges(folder, server.Manifest, store.Managed(folder), false, store.MediaChatManaged(folder)),
            "full pack reports no pending changes when only independently managed MediaChat.jar differs");
        server.Data["other.jar"] = "other-v2";
        server.Data["MediaChat.jar"] = "mc-v1";
        server.Manifest = BundleWith(new[] { otherV2, mcV1 }, cfgV1);
        await installer.Install(folder, server.Manifest, Token, CT);
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v2" &&
            File.ReadAllText(FileAt("mods/other.jar")) == "other-v2" &&
            File.ReadAllText(userMod) == "my-unrelated-mod",
            "full pack updates other mods without overwriting independently managed MediaChat.jar");
        server.Manifest = BundleWith(new[] { otherV2 }, cfgV1);
        await installer.Install(folder, server.Manifest, Token, CT);
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v2",
            "full pack omitting MediaChat.jar does not remove independently managed copy");

        // Rollback on .mediachat ledger failure
        var mcV3 = Item("MediaChat.jar", "mc-v3");
        mcV3.path = "mods/MediaChat.jar";
        server.Data["MediaChat.jar"] = "mc-v3";
        server.MediaChatManifest = new Pack { version = "mc-3", mods = new[] { mcV3 } };
        using (var locked = File.Open(mcLedgerFile, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            await RejectFileAccess(() => installer.InstallMediaChat(folder, server.MediaChatManifest, Token, CT));
        }
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "mc-v2",
            "MediaChat update rolls back on ledger write failure");

        // Local modification preserved by both MediaChat and full pack
        File.WriteAllText(FileAt("mods/MediaChat.jar"), "player-custom-mc");
        Assert(!Installer.HasPendingMediaChatChanges(folder, server.MediaChatManifest, store.MediaChatManaged(folder), store.Managed(folder)),
            "locally modified MediaChat.jar is not marked pending");
        await installer.InstallMediaChat(folder, server.MediaChatManifest, Token, CT);
        Assert(File.ReadAllText(FileAt("mods/MediaChat.jar")) == "player-custom-mc" &&
            Installer.DescribeMediaChatState(folder, store.MediaChatManaged(folder), store.Managed(folder), out _) == "Изменен вручную",
            "locally modified MediaChat.jar is preserved");

        // Local deletion stays deleted and does not break full pack installed status
        File.Delete(FileAt("mods/MediaChat.jar"));
        await installer.InstallMediaChat(folder, server.MediaChatManifest, Token, CT);
        Assert(!File.Exists(FileAt("mods/MediaChat.jar")) &&
            store.MediaChatManaged(folder)[Installer.MediaChatModPath] == Installer.DeletedByUser &&
            Installer.HasInstalledPack(folder, store.Managed(folder), store.MediaChatManaged(folder)) &&
            Installer.DescribeMediaChatState(folder, store.MediaChatManaged(folder), store.Managed(folder), out _) == "Удален вручную",
            "deleted MediaChat.jar stays deleted and does not invalidate full pack status");
        server.Manifest = BundleWith(new[] { otherV2, mcV3 }, cfgV1);
        await installer.Install(folder, server.Manifest, Token, CT);
        Assert(!File.Exists(FileAt("mods/MediaChat.jar")),
            "full pack does not restore independently deleted MediaChat.jar");

        // Untracked user-placed MediaChat.jar is never adopted or overwritten
        var untracked = Directory.CreateDirectory(Path.Combine(root, "mc-untracked")).FullName;
        Directory.CreateDirectory(Path.Combine(untracked, "mods"));
        File.WriteAllText(Path.Combine(untracked, "mods", "MediaChat.jar"), "own-mc-jar");
        Assert(Installer.DescribeMediaChatState(untracked, store.MediaChatManaged(untracked), store.Managed(untracked), out _) == "Найден пользовательский файл",
            "untracked MediaChat.jar reported as user file");
        await installer.InstallMediaChat(untracked, server.MediaChatManifest, Token, CT);
        Assert(File.ReadAllText(Path.Combine(untracked, "mods", "MediaChat.jar")) == "own-mc-jar" &&
            store.MediaChatManaged(untracked).Count == 0,
            "untracked user MediaChat.jar is preserved and never adopted");

        Mod Release(string version)
        {
            using var bytes = new MemoryStream();
            using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, true))
            using (var writer = new StreamWriter(zip.CreateEntry("META-INF/neoforge.mods.toml").Open()))
                writer.Write($"[[mods]]\nmodId=\"mediachat\"\nversion=\"{version}\"\n[[dependencies.mediachat]]\nmodId=\"neoforge\"\n");
            var data = bytes.ToArray();
            var digest = SelfUpdateCodec.Sha256Hex(data);
            server.Artifacts[digest] = data;
            return new Mod { name = "MediaChat.jar", size = data.Length, sha256 = digest, url = "/api/pack/files/" + digest };
        }
        var oldRelease = Release("0.5.2.0");
        var newRelease = Release("0.5.2.1");
        var mods = Path.Combine(fresh, "mods");
        void CheckSingleJar(string version)
        {
            var only = Directory.GetFiles(mods, "*.jar").Single();
            Assert(Path.GetFileName(only) == $"mediachat-{version}.jar", "one versioned MediaChat JAR after update");
        }
        await installer.InstallMediaChat(fresh, Bundle(oldRelease), Token, CT);
        CheckSingleJar("0.5.2.0");
        await installer.InstallMediaChat(fresh, Bundle(newRelease), Token, CT);
        CheckSingleJar("0.5.2.1");
        Assert(!Installer.HasPendingMediaChatChanges(fresh, Bundle(newRelease), store.MediaChatManaged(fresh)),
            "versioned path resolves through the independent mod ledger");
        await installer.Install(fresh, Bundle(oldRelease), Token, CT);
        CheckSingleJar("0.5.2.1");
        var duplicate = Path.Combine(mods, "MediaChat.jar");
        File.WriteAllBytes(duplicate, server.Artifacts[oldRelease.sha256]);
        await Reject<IOException>(() => installer.InstallMediaChat(fresh, Bundle(oldRelease), Token, CT));
        Assert(Storage.Digest(duplicate) == oldRelease.sha256 && Directory.GetFiles(mods, "*.jar").Length == 2,
            "pre-existing duplicates are reported without changing user files");
        var clean = Directory.CreateDirectory(Path.Combine(root, "mc-versioned")).FullName;
        await installer.Install(clean, Bundle(newRelease), Token, CT);
        Assert(File.Exists(Path.Combine(clean, "mods", "mediachat-0.5.2.1.jar")) &&
            Installer.MatchesInstalledPack(clean, Bundle(newRelease), store.Managed(clean), store.MediaChatManaged(clean), CT),
            "pack install and validation use the version from inside the JAR");
        var archivePath = Path.Combine(root, "versioned.mrpack");
        await PackArchive.BuildAsync(LauncherArchiveFormat.ModrinthMrpack, archivePath, Bundle(newRelease), api, Token, null, CT);
        using var export = new ZipArchive(File.OpenRead(archivePath), ZipArchiveMode.Read);
        Assert(export.GetEntry("overrides/mods/mediachat-0.5.2.1.jar") != null, "modpack export includes a versioned JAR");
    }

    public static async Task<int> Main()
    {
        string basePath = AppDomain.CurrentDomain.BaseDirectory;
        string root = Directory.CreateDirectory(Path.Combine(basePath, "test-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            Find(root);
            WindowDefaults(root);
            GameGuardAndAutoUpdate(root);
            await Task.WhenAll(Auth(), Validate(), Files(root), LivePackUpdates(root), Report(root), DownloadSources(root), MetricsAndSelfUpdateUi(root), LauncherArchivesAndProgress(root), NeoForgeAndLoaderCompatibility(root), MediaChatModUpdates(root));
            Console.WriteLine($"PASS: {checks} checks (device login, DPAPI, profiles, Modrinth fallback, pack updates, MediaChat mod updates, game deferral, rollback, diagnostics, metrics, self-update UI, launcher archives, progress, NeoForge compatibility)");
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
        finally
        {
            if (Path.GetDirectoryName(root).Equals(basePath.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) && Path.GetFileName(root).StartsWith("test-", StringComparison.Ordinal))
                Directory.Delete(root, true);
        }
    }
}
