using System.Net;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal sealed partial class Api
{
    internal async Task ReportPackInstallAsync(string token, string releaseId, CancellationToken ct)
    {
        if (!System.Guid.TryParseExact(releaseId, "D", out var id)) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(System.TimeSpan.FromSeconds(5));
        using var response = await Request("/api/pack/install-report", token,
            "{\"releaseId\":\"" + id.ToString("D") + "\"}", timeout.Token).ConfigureAwait(false);
    }

    internal async Task<Pack> Manifest(string token, CancellationToken ct) =>
        Installer.PreparePublishedPack(await Read<Pack>("/api/pack?optional=1", token, null, ct, 32L * 1024 * 1024)
            .ConfigureAwait(false));

    internal async Task<Pack> MediaChatManifest(string token, CancellationToken ct)
    {
        try
        {
            return Installer.PrepareMediaChatPack(
                await Read<Pack>("/api/pack/mediachat", token, null, ct, 2L * 1024 * 1024).ConfigureAwait(false));
        }
        catch (ApiError ex) when (ex.Status == HttpStatusCode.NotFound)
        {
            var pack = await Manifest(token, ct).ConfigureAwait(false);
            return Installer.ExtractMediaChatPack(pack) ?? throw new ApiError(HttpStatusCode.NotFound);
        }
    }
}
