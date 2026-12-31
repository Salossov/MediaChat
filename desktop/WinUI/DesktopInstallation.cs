using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;
using Microsoft.Win32;

namespace MediaChat;

internal static class DesktopInstallation
{
    private static readonly string InstallDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "MediaChat");
    private static readonly string Executable = Path.Combine(InstallDirectory, "MediaChat.exe");
    private const string SettingsKey = @"Software\MediaChat\Desktop";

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
        SetStartup(WindowsBackgroundService.IsEnabled);
    }

    internal static bool IsInstalled() => string.Equals(Environment.ProcessPath, Executable, StringComparison.OrdinalIgnoreCase);

    internal static bool ClaimBackgroundSetup()
    {
        try
        {
            using var settings = Registry.CurrentUser.CreateSubKey(SettingsKey);
            if (settings.GetValue("BackgroundSetupOffered") is 1) return false;
            settings.SetValue("BackgroundSetupOffered", 1, RegistryValueKind.DWord);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or SecurityException)
        {
            Trace.TraceWarning("MediaChat background setup preference: {0}", ex.GetType().Name);
            return false;
        }
    }

    internal static void SetStartup(bool enabled)
    {
        if (IsInstalled()) TryShortcut(Environment.SpecialFolder.Startup, SelfUpdateApplier.BackgroundArg, remove: !enabled);
    }

    private static void TryShortcut(Environment.SpecialFolder folder, string args, bool remove = false)
    {
        var directory = Environment.GetFolderPath(folder);
        if (directory.Length == 0) return;
        var path = Path.Combine(directory, "MediaChat.lnk");
        try
        {
            if (remove && !File.Exists(path)) return;
            var type = Type.GetTypeFromProgID("WScript.Shell", throwOnError: true);
            dynamic shell = Activator.CreateInstance(type);
            try
            {
                dynamic shortcut = shell.CreateShortcut(path);
                try
                {
                    var isCurrent = string.Equals((string)shortcut.TargetPath, Executable, StringComparison.OrdinalIgnoreCase) &&
                        (string)shortcut.Arguments == args;
                    if (remove)
                    {
                        if (isCurrent) File.Delete(path);
                        return;
                    }
                    if (isCurrent) return;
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
