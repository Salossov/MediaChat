using System;
using System.Globalization;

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
