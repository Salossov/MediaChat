using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

public sealed class MetricsPolicy
{
    public bool enabled { get; set; }
    public int intervalSeconds { get; set; }
    public int retentionDays { get; set; }
    public string updatedAt { get; set; }
}

public sealed class MetricsConfig
{
    public bool enabled { get; set; }
    public int intervalSeconds { get; set; }
}

public sealed class MetricsSample
{
    public string version { get; set; }
    public string session { get; set; }
    public string deviceId { get; set; }
    public Dictionary<string, double> values { get; set; } = new();
    public string[] errors { get; set; } = Array.Empty<string>();
}

internal static class MetricsContract
{
    internal const int MinIntervalSeconds = 15;
    internal const int MaxIntervalSeconds = 3600;
    internal const int MaxErrors = 20;
    internal const double MaxValue = 1000000;

    internal static readonly string[] AllowedKeys =
        { "fps", "frameMs", "pingMs", "cpuPercent", "jvmUsedMb", "jvmMaxMb", "startupMs", "joinMs" };

    internal static readonly string[] AllowedErrorCategories =
        { "mixin", "memory", "class_missing", "network", "other" };

    internal static readonly Regex VersionPattern = new(@"\A[\w.+-]{1,48}\z", RegexOptions.CultureInvariant);
    internal static readonly Regex SessionPattern = new(@"\A[a-f0-9-]{36}\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    internal static void ValidateToken(string token)
    {
        if (string.IsNullOrWhiteSpace(token) || token.Any(char.IsWhiteSpace) || token.Any(char.IsControl))
            throw new ArgumentException("Некорректный токен игрового сеанса.");
    }

    internal static void ValidateConfig(MetricsConfig config)
    {
        if (config == null)
            throw new InvalidDataException("Пустой ответ настроек диагностики.");
        if (config.enabled && (config.intervalSeconds < MinIntervalSeconds || config.intervalSeconds > MaxIntervalSeconds))
            throw new InvalidDataException("Некорректный интервал отправки показателей.");
    }

    internal static void ValidateSample(MetricsSample sample)
    {
        if (sample == null || string.IsNullOrEmpty(sample.version) || !VersionPattern.IsMatch(sample.version)
            || string.IsNullOrEmpty(sample.session) || !SessionPattern.IsMatch(sample.session)
            || sample.values == null || sample.values.Count == 0 || sample.values.Count > AllowedKeys.Length)
            throw new ArgumentException("Некорректный набор показателей.");
        foreach (var pair in sample.values)
        {
            var limit = string.Equals(pair.Key, "cpuPercent", StringComparison.Ordinal) ? 100.0 : MaxValue;
            if (pair.Key == null || !AllowedKeys.Contains(pair.Key, StringComparer.Ordinal)
                || double.IsNaN(pair.Value) || double.IsInfinity(pair.Value) || pair.Value < 0 || pair.Value > limit)
                throw new ArgumentException("Некорректный показатель.");
        }
        if (sample.errors != null)
        {
            if (sample.errors.Length > MaxErrors)
                throw new ArgumentException("Слишком много категорий ошибок.");
            foreach (var category in sample.errors)
                if (category == null || !AllowedErrorCategories.Contains(category, StringComparer.Ordinal))
                    throw new ArgumentException("Недопустимая категория ошибки.");
        }
    }
}

internal sealed class DesktopMetricsTracker
{
    private bool configLoaded;
    internal string ManagedFolder { get; private set; }
    internal bool Enabled { get; private set; }
    internal int IntervalSeconds { get; private set; }
    internal string StatusSummary { get; private set; } = "выключены (войдите и выберите управляемую сборку).";
    internal string[] LastErrorCategories { get; private set; } = Array.Empty<string>();

    internal void Refresh(string selectedFolder, bool signedIn, bool isManagedInstance)
    {
        if (!signedIn || string.IsNullOrWhiteSpace(selectedFolder))
        {
            Enabled = false;
            IntervalSeconds = 0;
            configLoaded = false;
            ManagedFolder = null;
            LastErrorCategories = Array.Empty<string>();
            StatusSummary = "выключены (войдите и выберите управляемую сборку).";
            return;
        }
        if (!isManagedInstance)
        {
            Enabled = false;
            IntervalSeconds = 0;
            configLoaded = false;
            ManagedFolder = null;
            LastErrorCategories = Array.Empty<string>();
            StatusSummary = "выключены (папка еще не является управляемой сборкой MediaChat).";
            return;
        }
        if (!string.Equals(ManagedFolder, selectedFolder, StringComparison.OrdinalIgnoreCase))
        {
            Enabled = false;
            IntervalSeconds = 0;
            configLoaded = false;
            LastErrorCategories = Array.Empty<string>();
            ManagedFolder = selectedFolder;
        }
        if (!configLoaded)
        {
            StatusSummary = "выключены до проверки политики сети (управляемая сборка выбрана; собираются только ЦП/ОЗУ приложения и игры и категории ошибок без личных данных).";
        }
    }

    internal async Task<bool> RefreshConfigAsync(string selectedFolder, bool signedIn, bool isManagedInstance,
        MetricsClient client, string token, CancellationToken ct)
    {
        Refresh(selectedFolder, signedIn, isManagedInstance);
        if (!signedIn || !isManagedInstance || string.IsNullOrWhiteSpace(selectedFolder) || client == null)
            return false;
        try
        {
            var config = await client.Configuration(token, ct).ConfigureAwait(false);
            ManagedFolder = selectedFolder;
            configLoaded = true;
            Enabled = config.enabled;
            IntervalSeconds = config.intervalSeconds;
            StatusSummary = config.enabled
                ? $"включены администратором (интервал {config.intervalSeconds} с): только во время активной управляемой сборки собираются ЦП/ОЗУ приложения и игры, показатели производительности и категории ошибок logs/latest.log без личных данных."
                : "выключены администратором сети (выбрана управляемая сборка).";
            return config.enabled;
        }
        catch (Exception ex) when (ex is HttpRequestException || ex is IOException || ex is InvalidDataException
            || ex is OperationCanceledException || ex is ArgumentException)
        {
            Enabled = false;
            IntervalSeconds = 0;
            configLoaded = false;
            StatusSummary = "выключены (не удалось получить политику сети; повтор при следующем обновлении).";
            return false;
        }
    }

    internal string[] InspectManagedLogCategories(string folder)
    {
        if (string.IsNullOrWhiteSpace(ManagedFolder) || string.IsNullOrWhiteSpace(folder) ||
            !string.Equals(Path.GetFullPath(ManagedFolder), Path.GetFullPath(folder), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Категории логов доступны только для выбранной управляемой сборки.");
        LastErrorCategories = Diagnostics.LogCategories(ManagedFolder, MetricsContract.MaxErrors);
        return LastErrorCategories;
    }
}

internal sealed class MetricsClient : IDisposable
{
    private readonly HttpClient http;
    private readonly Uri origin;
    internal Uri Origin => origin;

    internal MetricsClient(string apiOrigin, HttpMessageHandler handler = null)
    {
        if (!Uri.TryCreate(apiOrigin, UriKind.Absolute, out var uri)
            || !(uri.Scheme == "https" || uri.Scheme == "http" && uri.IsLoopback)
            || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "")
            throw new ArgumentException("Адрес сервера метрик должен использовать HTTPS или локальный HTTP без пути.");
        origin = uri;
        http = new HttpClient(handler ?? new HttpClientHandler
        {
            AllowAutoRedirect = false, UseCookies = false, UseProxy = !uri.IsLoopback
        }) { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(10), MaxResponseContentBufferSize = 8192 };
    }

    internal async Task<MetricsConfig> Configuration(string token, CancellationToken ct)
    {
        MetricsContract.ValidateToken(token);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/metrics/config");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var response = await http.SendAsync(request, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        var config = Json.Decode<MetricsConfig>(await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false));
        MetricsContract.ValidateConfig(config);
        return config;
    }

    internal async Task Submit(string token, MetricsSample sample, CancellationToken ct)
    {
        MetricsContract.ValidateToken(token);
        MetricsContract.ValidateSample(sample);
        var payload = new MetricsSample
        {
            version = sample.version,
            session = sample.session,
            values = new Dictionary<string, double>(sample.values, StringComparer.Ordinal),
            errors = sample.errors ?? Array.Empty<string>()
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/metrics/sample");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        request.Content = new StringContent(Encoding.UTF8.GetString(Json.Encode(payload)), Encoding.UTF8, "application/json");
        using var response = await http.SendAsync(request, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
    }

    public void Dispose() => http.Dispose();
}
