using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal sealed class OperationProgress
{
    internal bool IsIndeterminate { get; }
    internal double Percent { get; }
    internal long CompletedBytes { get; }
    internal long TotalBytes { get; }
    internal int CompletedItems { get; }
    internal int TotalItems { get; }
    internal string Detail { get; }

    private OperationProgress(bool isIndeterminate, double percent, long completedBytes, long totalBytes,
        int completedItems, int totalItems, string detail)
    {
        IsIndeterminate = isIndeterminate;
        Percent = percent;
        CompletedBytes = completedBytes;
        TotalBytes = totalBytes;
        CompletedItems = completedItems;
        TotalItems = totalItems;
        Detail = detail ?? "";
    }

    internal static OperationProgress Indeterminate(string detail = null) =>
        new(true, 0, 0, 0, 0, 0, detail);

    internal static OperationProgress Bytes(long completedBytes, long totalBytes,
        int completedItems = 0, int totalItems = 0, string detail = null)
    {
        if (totalBytes <= 0) return Indeterminate(detail);
        var clamped = completedBytes < 0 ? 0 : completedBytes > totalBytes ? totalBytes : completedBytes;
        var percent = (double)clamped / totalBytes * 100.0;
        var text = detail ?? FormatBytesSummary(clamped, totalBytes, completedItems, totalItems);
        return new OperationProgress(false, percent, clamped, totalBytes, completedItems, totalItems, text);
    }

    internal static OperationProgress Items(int completedItems, int totalItems, string detail = null)
    {
        if (totalItems <= 0) return Indeterminate(detail);
        var clamped = completedItems < 0 ? 0 : completedItems > totalItems ? totalItems : completedItems;
        var percent = (double)clamped / totalItems * 100.0;
        var text = detail ?? $"{Math.Round(percent)}% · {clamped} / {totalItems}";
        return new OperationProgress(false, percent, 0, 0, clamped, totalItems, text);
    }

    internal static string FormatBytesSummary(long completed, long total, int completedItems, int totalItems)
    {
        var percent = total > 0 ? (int)Math.Round(Math.Min(1.0, Math.Max(0.0, (double)completed / total)) * 100.0) : 0;
        var size = $"{FormatBytes(completed)} / {FormatBytes(total)}";
        return totalItems > 0 ? $"{percent}% · {size} · {completedItems}/{totalItems}" : $"{percent}% · {size}";
    }

    internal static string FormatBytes(long bytes)
    {
        var culture = CultureInfo.GetCultureInfo("ru-RU");
        if (bytes < 1024) return bytes.ToString(culture) + " Б";
        if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.#", culture) + " КБ";
        if (bytes < 1024L * 1024 * 1024) return (bytes / (1024.0 * 1024.0)).ToString("0.#", culture) + " МБ";
        return (bytes / (1024.0 * 1024.0 * 1024.0)).ToString("0.##", culture) + " ГБ";
    }
}

internal sealed class DownloadProgressTracker
{
    internal const string ModsStage = "Моды";
    internal const string OtherFilesStage = "Прочие файлы";
    private const int MaxDisplayNameLength = 48;
    private static readonly long ThrottleTicks = Math.Max(1L, Stopwatch.Frequency / 20);

    internal sealed class Handle
    {
        internal readonly string Label;
        internal long Bytes;
        internal string Source;

        internal Handle(string label)
        {
            Label = label;
        }
    }

    private readonly object gate = new();
    private readonly Action<OperationProgress> report;
    private readonly long totalBytes;
    private readonly int totalItems;
    private readonly List<Handle> active = new();
    private long completedBytes;
    private int completedItems;
    private string stageLabel = "";
    private int stageCompleted;
    private int stageTotal;
    private long lastEmitTicks;

    internal DownloadProgressTracker(Action<OperationProgress> report, long totalBytes, int totalItems)
    {
        this.report = report;
        this.totalBytes = totalBytes;
        this.totalItems = totalItems;
    }

    internal static string FormatSource(DownloadSource source) => source switch
    {
        DownloadSource.Cache => "уже скачан",
        DownloadSource.Modrinth => "Modrinth",
        DownloadSource.Mirror => "зеркало",
        DownloadSource.MirrorFallback => "зеркало, резерв",
        _ => "зеркало"
    };

    internal static string DisplayName(Mod mod)
    {
        var raw = !string.IsNullOrWhiteSpace(mod?.title) ? mod.title.Trim() : mod?.name ?? "";
        var builder = new StringBuilder(Math.Min(raw.Length, MaxDisplayNameLength));
        foreach (var ch in raw)
        {
            if (char.IsControl(ch))
            {
                if (builder.Length > 0 && builder[builder.Length - 1] != ' ')
                    builder.Append(' ');
                continue;
            }
            builder.Append(ch);
            if (builder.Length >= MaxDisplayNameLength) break;
        }
        var cleaned = builder.ToString().Trim();
        if (cleaned.Length >= MaxDisplayNameLength && raw.Length > MaxDisplayNameLength)
            cleaned = cleaned.Substring(0, MaxDisplayNameLength - 1).TrimEnd() + "…";
        return cleaned.Length > 0 ? cleaned : (mod?.name ?? "");
    }

    internal void BeginStage(string label, int count)
    {
        OperationProgress snapshot;
        lock (gate)
        {
            stageLabel = label ?? "";
            stageCompleted = 0;
            stageTotal = count;
            snapshot = BuildSnapshot();
            lastEmitTicks = Stopwatch.GetTimestamp();
        }
        report?.Invoke(snapshot);
    }

    internal Handle Start(Mod mod)
    {
        var handle = new Handle(DisplayName(mod));
        OperationProgress snapshot;
        lock (gate)
        {
            active.Add(handle);
            snapshot = BuildSnapshot();
            lastEmitTicks = Stopwatch.GetTimestamp();
        }
        report?.Invoke(snapshot);
        return handle;
    }

    internal void SetSource(Handle handle, DownloadSource source)
    {
        if (handle == null) return;
        OperationProgress snapshot;
        lock (gate)
        {
            handle.Source = FormatSource(source);
            snapshot = BuildSnapshot();
            lastEmitTicks = Stopwatch.GetTimestamp();
        }
        report?.Invoke(snapshot);
    }

    internal void SetBytes(Handle handle, long fileBytes, long maxBytes)
    {
        if (handle == null) return;
        var clamped = fileBytes < 0 ? 0 : fileBytes > maxBytes ? maxBytes : fileBytes;
        OperationProgress snapshot = null;
        lock (gate)
        {
            handle.Bytes = clamped;
            if (report != null)
            {
                var now = Stopwatch.GetTimestamp();
                if (clamped >= maxBytes || now - lastEmitTicks >= ThrottleTicks)
                {
                    snapshot = BuildSnapshot();
                    lastEmitTicks = now;
                }
            }
        }
        if (snapshot != null) report(snapshot);
    }

    internal void Complete(Handle handle, long size)
    {
        OperationProgress snapshot;
        lock (gate)
        {
            if (handle != null) active.Remove(handle);
            completedBytes += size;
            completedItems++;
            stageCompleted++;
            snapshot = BuildSnapshot();
            lastEmitTicks = Stopwatch.GetTimestamp();
        }
        report?.Invoke(snapshot);
    }

    internal void Cancel(Handle handle)
    {
        if (handle == null) return;
        OperationProgress snapshot = null;
        lock (gate)
        {
            if (active.Remove(handle) && report != null)
            {
                snapshot = BuildSnapshot();
                lastEmitTicks = Stopwatch.GetTimestamp();
            }
        }
        if (snapshot != null) report(snapshot);
    }

    private OperationProgress BuildSnapshot()
    {
        long inFlightBytes = 0;
        for (var i = 0; i < active.Count; i++) inFlightBytes += active[i].Bytes;
        var aggregate = completedBytes + inFlightBytes;
        var clamped = totalBytes > 0
            ? (aggregate < 0 ? 0 : aggregate > totalBytes ? totalBytes : aggregate)
            : 0;
        var percent = totalBytes > 0
            ? (int)Math.Round(Math.Min(1.0, Math.Max(0.0, (double)clamped / totalBytes)) * 100.0)
            : 0;

        var detail = new StringBuilder();
        if (!string.IsNullOrEmpty(stageLabel))
        {
            detail.Append(stageLabel);
            if (stageTotal > 0)
            {
                detail.Append(' ');
                detail.Append(stageCompleted);
                detail.Append('/');
                detail.Append(stageTotal);
            }
            detail.Append(" · ");
        }
        detail.Append(percent);
        detail.Append("% · ");
        detail.Append(OperationProgress.FormatBytes(clamped));
        detail.Append(" / ");
        detail.Append(OperationProgress.FormatBytes(totalBytes));

        if (active.Count > 0)
        {
            detail.Append(" · ");
            for (var i = 0; i < active.Count; i++)
            {
                if (i > 0) detail.Append(", ");
                var item = active[i];
                detail.Append(item.Label);
                if (!string.IsNullOrEmpty(item.Source))
                {
                    detail.Append(" (");
                    detail.Append(item.Source);
                    detail.Append(')');
                }
            }
        }

        return OperationProgress.Bytes(clamped, totalBytes, completedItems, totalItems, detail.ToString());
    }
}

internal static class ParallelDownload
{
    internal static async Task RunAsync<T>(
        IReadOnlyList<T> items,
        int maxConcurrency,
        CancellationToken ct,
        Func<T, CancellationToken, Task> worker)
    {
        if (items.Count == 0) return;
        if (maxConcurrency < 1) maxConcurrency = 1;
        var concurrency = Math.Min(maxConcurrency, items.Count);
        using var batchCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var nextIndex = -1;
        ExceptionDispatchInfo firstError = null;

        async Task Loop()
        {
            while (!batchCts.IsCancellationRequested)
            {
                var index = Interlocked.Increment(ref nextIndex);
                if (index >= items.Count) return;
                try
                {
                    await worker(items[index], batchCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (batchCts.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception ex)
                {
                    if (Interlocked.CompareExchange(ref firstError, ExceptionDispatchInfo.Capture(ex), null) == null)
                        batchCts.Cancel();
                    return;
                }
            }
        }

        var tasks = new Task[concurrency];
        for (var i = 0; i < concurrency; i++)
            tasks[i] = Loop();
        await Task.WhenAll(tasks).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        firstError?.Throw();
    }
}
