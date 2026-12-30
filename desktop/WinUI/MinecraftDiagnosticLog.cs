using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace MediaChat;

internal static partial class MinecraftDiagnosticLog
{
    [GeneratedRegex(@"token|authorization|password|secret|sessionid|/login\s|/register\s", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Sensitive();

    internal static string ReadTail(string folder)
    {
        var path = Paths.Local(Path.Combine(folder, "logs", "latest.log"));
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var size = Math.Min(file.Length, 36 * 1024);
        file.Position = file.Length - size;
        var fragment = file.Position > 0;
        var bytes = new byte[size];
        file.ReadExactly(bytes);
        var text = Encoding.UTF8.GetString(bytes);
        if (fragment)
        {
            var firstBreak = text.IndexOf('\n');
            text = firstBreak < 0 ? "" : text[(firstBreak + 1)..];
        }
        var localUser = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrEmpty(localUser))
            text = text.Replace(localUser, "%USERPROFILE%", StringComparison.OrdinalIgnoreCase);
        return string.Join('\n',text.Split('\n').Select(line=>line.TrimEnd('\r')).Where(line=>!Sensitive().IsMatch(line) &&
            line.All(ch=>ch=='\t'||!char.IsControl(ch)))).Trim();
    }
}
