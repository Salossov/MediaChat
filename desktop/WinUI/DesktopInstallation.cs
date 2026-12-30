using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

namespace MediaChat;

internal static class DesktopInstallation
{
    private static readonly string InstallDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "MediaChat");
    private static readonly string Executable = Path.Combine(InstallDirectory, "MediaChat.exe");

    internal static string Prepare()
    {
        var source = Environment.ProcessPath;
        if (source == null || IsInstalled() || File.Exists(Path.Combine(Path.GetDirectoryName(source)!, "MediaChat.dll")))
            return null;

        Paths.Local(InstallDirectory, false);
        Directory.CreateDirectory(InstallDirectory);
        Paths.Local(InstallDirectory);
        if (File.Exists(Executable))
        {
            Paths.Local(Executable);
            var version = FileVersionInfo.GetVersionInfo(Executable);
            var installed = new Version(version.FileMajorPart, version.FileMinorPart, version.FileBuildPart, version.FilePrivatePart);
            if (installed > typeof(DesktopInstallation).Assembly.GetName().Version) return Executable;
        }

        var temporary = Path.Combine(InstallDirectory, ".install-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.Copy(source, temporary);
            File.Move(temporary, Executable, overwrite: true);
        }
        finally { File.Delete(temporary); }
        return Executable;
    }

    internal static void RegisterShortcuts()
    {
        if (!IsInstalled()) return;

        TryShortcut(Environment.SpecialFolder.Programs, "");
        TryShortcut(Environment.SpecialFolder.DesktopDirectory, "");
        TryShortcut(Environment.SpecialFolder.Startup, SelfUpdateApplier.BackgroundArg);
    }

    private static bool IsInstalled() => string.Equals(Environment.ProcessPath, Executable, StringComparison.OrdinalIgnoreCase);

    private static void TryShortcut(Environment.SpecialFolder folder, string args)
    {
        var directory = Environment.GetFolderPath(folder);
        if (directory.Length == 0) return;
        var path = Path.Combine(directory, "MediaChat.lnk");
        try
        {
            var type = Type.GetTypeFromProgID("WScript.Shell", throwOnError: true);
            dynamic shell = Activator.CreateInstance(type);
            try
            {
                dynamic shortcut = shell.CreateShortcut(path);
                try
                {
                    if (string.Equals((string)shortcut.TargetPath, Executable, StringComparison.OrdinalIgnoreCase) &&
                        (string)shortcut.Arguments == args) return;
                    shortcut.TargetPath = Executable;
                    shortcut.Arguments = args;
                    shortcut.WorkingDirectory = InstallDirectory;
                    shortcut.Description = "MediaChat";
                    shortcut.Save();
                }
                finally { Marshal.FinalReleaseComObject(shortcut); }
            }
            finally { Marshal.FinalReleaseComObject(shell); }
        }
        catch (Exception error) when (error is COMException or UnauthorizedAccessException or IOException)
        {
            Trace.TraceWarning("MediaChat shortcut ({0}): {1}", folder, error.GetType().Name);
        }
    }
}
