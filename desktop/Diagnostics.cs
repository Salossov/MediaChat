using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MediaChat;

internal static class Diagnostics
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Memory
    {
        internal uint Size, Load;
        internal ulong Total, Available, TotalPageFile, AvailablePageFile, TotalVirtual, AvailableVirtual, Extended;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GlobalMemoryStatusEx(ref Memory info);

    [DllImport("kernel32.dll")]
    private static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    [DllImport("ntdll.dll")]
    private static extern int RtlGetVersion(IntPtr version);

    private static string Version()
    {
        var buffer = Marshal.AllocHGlobal(284);
        try
        {
            Marshal.WriteInt32(buffer, 284);
            if (RtlGetVersion(buffer) != 0) return "Windows";
            int build = Marshal.ReadInt32(buffer, 12);
            return "Windows " + (build >= 22000 ? 11 : Marshal.ReadInt32(buffer, 4)) + ", сборка " + build;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    internal static async Task<string> Collect(string folder, bool includeLogs, CancellationToken ct)
    {
        var result = new StringBuilder();
        result.AppendLine(Version() + (Environment.Is64BitOperatingSystem ? " (64 бит)" : " (32 бита)"));
        result.AppendLine("Логических процессоров: " + Environment.ProcessorCount);
        var memory = new Memory { Size = (uint)Marshal.SizeOf(typeof(Memory)) };
        if (GlobalMemoryStatusEx(ref memory))
            result.AppendLine($"Память: {memory.Total / 1048576} МиБ, свободно {memory.Available / 1048576} МиБ");
        if (GetSystemTimes(out long idle, out long kernel, out long user))
        {
            await Task.Delay(1000, ct).ConfigureAwait(false);
            if (GetSystemTimes(out long endIdle, out long endKernel, out long endUser))
            {
                var total = endKernel - kernel + endUser - user;
                if (total > 0) result.AppendLine($"Загрузка ЦП за секунду: {100 - (endIdle - idle) * 100 / total}%");
            }
        }
        if (includeLogs) result.AppendLine(Log(folder));
        return result.ToString();
    }

    private static readonly Regex Entry = new(
        @"^\[(?<time>(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)\] \[[^\]\r\n]{1,160}/(?<level>WARN|ERROR|FATAL)\]",
        RegexOptions.CultureInvariant);

    internal static string Log(string folder)
    {
        var logs = Paths.Local(Path.Combine(Paths.Local(folder), "logs"), false);
        var file = Path.Combine(logs, "latest.log");
        if (!File.Exists(file)) return "Файл logs/latest.log не найден.";
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var data = new byte[(int)Math.Min(stream.Length, 64 * 1024)];
        stream.Position = stream.Length - data.Length;
        int offset = 0, count;
        while (offset < data.Length && (count = stream.Read(data, offset, data.Length - offset)) > 0) offset += count;
        var entries = new Queue<string>();
        foreach (var line in Encoding.UTF8.GetString(data, 0, offset).Split('\n'))
        {
            var match = Entry.Match(line);
            if (!match.Success) continue;
            var category = line.Contains("OutOfMemoryError") ? "нехватка памяти" :
                line.Contains("ClassNotFoundException") || line.Contains("NoClassDefFoundError") ? "класс не найден" :
                line.Contains("Mixin") ? "Mixin" : line.Contains("Exception") ? "исключение" : "сообщение скрыто";
            entries.Enqueue($"{match.Groups["time"].Value} {match.Groups["level"].Value} | {category}");
            if (entries.Count > 40) entries.Dequeue();
        }
        return entries.Count == 0 ? "В конце latest.log нет распознанных ошибок или предупреждений." :
            "События latest.log без текста сообщений:" + Environment.NewLine + string.Join(Environment.NewLine, entries);
    }

    internal static string[] LogCategories(string folder, int maxEntries = 20)
    {
        if (string.IsNullOrWhiteSpace(folder) || maxEntries <= 0) return Array.Empty<string>();
        var logs = Paths.Local(Path.Combine(Paths.Local(folder), "logs"), false);
        var file = Path.Combine(logs, "latest.log");
        if (!File.Exists(file)) return Array.Empty<string>();
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var data = new byte[(int)Math.Min(stream.Length, 64 * 1024)];
        stream.Position = stream.Length - data.Length;
        int offset = 0, count;
        while (offset < data.Length && (count = stream.Read(data, offset, data.Length - offset)) > 0) offset += count;
        var categories = new Queue<string>();
        foreach (var line in Encoding.UTF8.GetString(data, 0, offset).Split('\n'))
        {
            var match = Entry.Match(line);
            if (!match.Success) continue;
            var category = line.Contains("OutOfMemoryError") ? "memory" :
                line.Contains("ClassNotFoundException") || line.Contains("NoClassDefFoundError") ? "class_missing" :
                line.Contains("Mixin") ? "mixin" :
                line.Contains("ConnectException") || line.Contains("SocketTimeoutException") ||
                line.Contains("UnknownHostException") || line.Contains("SocketException") ||
                line.Contains("SSLException") ? "network" :
                "other";
            categories.Enqueue(category);
            if (categories.Count > maxEntries) categories.Dequeue();
        }
        return categories.ToArray();
    }
}
