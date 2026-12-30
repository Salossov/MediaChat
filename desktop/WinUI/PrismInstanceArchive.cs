using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace MediaChat;

internal static class PrismInstanceArchive
{
    private const string MinecraftVersion = "1.21.1";
    private const string NeoForgeVersion = "21.1.268";

    internal static void Create(string path, string marker, string javaPath)
    {
        using var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create);
        using (var metadata = archive.CreateEntry("mmc-pack.json").Open())
        {
            JsonSerializer.Serialize(metadata, new
            {
                formatVersion = 1,
                components = new[]
                {
                    new { uid = "net.minecraft", version = MinecraftVersion, important = true },
                    new { uid = "net.neoforged", version = NeoForgeVersion, important = false }
                }
            });
        }
        using (var settings = new StreamWriter(archive.CreateEntry("instance.cfg").Open(), new UTF8Encoding(false)))
        {
            settings.Write("InstanceType=OneSix\nname=MediaChat\n");
            if (javaPath != null)
            {
                var java = Paths.LocalFile(javaPath).Replace('\\', '/');
                if (!java.Any(char.IsControl))
                    settings.Write($"OverrideJavaLocation=true\nAutomaticJava=false\nJavaPath={java}\n");
            }
        }
        archive.CreateEntry(".minecraft/" + marker);
    }
}
