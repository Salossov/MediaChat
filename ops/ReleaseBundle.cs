using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;

namespace MediaChat;

// Inspect the SDK's v6 bundle in memory. Never load the downloaded assembly into the signing process.
public static class ReleaseBundle
{
    private static readonly byte[] Marker = Convert.FromHexString(
        "8B1202B96A612038727B930214D7A03213F5B9E6EFAE3318EE3B2DCE24B36AAE");

    private static string ReadName(BinaryReader reader)
    {
        int length = reader.Read7BitEncodedInt();
        if (length <= 0 || length > 1024) throw new InvalidDataException("Invalid bundle name.");
        var bytes = reader.ReadBytes(length);
        if (bytes.Length != length) throw new EndOfStreamException();
        return new UTF8Encoding(false, true).GetString(bytes);
    }

    private static byte[] ReadApplication(byte[] bundle)
    {
        using var stream = new MemoryStream(bundle, false);
        using var reader = new BinaryReader(stream);
        using var host = new PEReader(stream, PEStreamOptions.LeaveOpen);
        if (host.PEHeaders.CoffHeader.Machine != Machine.Amd64 || host.HasMetadata)
            throw new InvalidDataException("Expected a native x64 apphost.");
        int hostEnd = host.PEHeaders.SectionHeaders.Max(s => checked(s.PointerToRawData + s.SizeOfRawData));
        int marker = bundle.AsSpan(0, hostEnd).IndexOf(Marker);
        if (marker < sizeof(long)) throw new InvalidDataException("Missing .NET bundle marker.");
        long offset = BitConverter.ToInt64(bundle, marker - sizeof(long));
        if (offset < hostEnd || offset >= bundle.Length) throw new InvalidDataException("Invalid bundle header.");
        stream.Position = offset;
        if (reader.ReadUInt32() != 6 || reader.ReadUInt32() != 0)
            throw new InvalidDataException("Unsupported .NET bundle version.");
        int count = reader.ReadInt32();
        if (count < 1 || count > 8192) throw new InvalidDataException("Invalid bundle file count.");
        ReadName(reader);
        stream.Position += 40; // deps.json and runtimeconfig.json ranges, then extraction flags.
        byte[] app = null;
        for (int i = 0; i < count; i++)
        {
            long start = reader.ReadInt64(), size = reader.ReadInt64(), compressed = reader.ReadInt64();
            byte type = reader.ReadByte();
            string path = ReadName(reader);
            long stored = compressed == 0 ? size : compressed;
            if (start < hostEnd || size < 0 || compressed < 0 || stored > offset - start)
                throw new InvalidDataException("Invalid bundle entry range.");
            if (!path.Equals("MediaChat.dll", StringComparison.OrdinalIgnoreCase)) continue;
            if (app != null || type != 1 || size is < 1 or > 16777216)
                throw new InvalidDataException("Invalid application entry.");
            app = new byte[(int)size];
            using var file = new MemoryStream(bundle, (int)start, (int)stored, false);
            using Stream content = compressed == 0 ? file : new DeflateStream(file, CompressionMode.Decompress);
            content.ReadExactly(app);
            if (content.ReadByte() != -1) throw new InvalidDataException("Application size mismatch.");
        }
        return app ?? throw new InvalidDataException("Missing MediaChat.dll.");
    }

    public static SelfUpdateKey Inspect(byte[] bundle, Version expectedVersion, byte[] expectedPin)
    {
        if (bundle.Length > SelfUpdateVerifier.MaxArtifactBytes) throw new InvalidDataException("EXE too large.");
        using var pe = new PEReader(new MemoryStream(ReadApplication(bundle), false));
        var metadata = pe.GetMetadataReader();
        var assembly = metadata.GetAssemblyDefinition();
        if (metadata.GetString(assembly.Name) != "MediaChat" || assembly.Version != expectedVersion)
            throw new InvalidDataException("Unexpected application assembly or version.");
        var resource = metadata.ManifestResources.Select(metadata.GetManifestResource)
            .Single(r => metadata.GetString(r.Name) == "MediaChat.UpdatePublicKey");
        var directory = pe.PEHeaders.CorHeader.ResourcesDirectory;
        if (!resource.Implementation.IsNil || resource.Offset > directory.Size - sizeof(int))
            throw new InvalidDataException("Invalid embedded public key.");
        var block = pe.GetSectionData(directory.RelativeVirtualAddress)
            .GetReader((int)resource.Offset, directory.Size - (int)resource.Offset);
        int length = block.ReadInt32();
        if (length != expectedPin.Length || !block.ReadBytes(length).AsSpan().SequenceEqual(expectedPin))
            throw new InvalidDataException("Unexpected public key in EXE.");
        var key = Json.Decode<SelfUpdateKey>(expectedPin);
        key.id = SelfUpdateVerifier.ComputeKeyId(key.x, key.y);
        return key;
    }

    public static byte[] Payload(SelfUpdateMetadata metadata, string keyId) =>
        SelfUpdateVerifier.CanonicalPayload(metadata, keyId);

    public static void Verify(byte[] manifest, SelfUpdateKey key) =>
        SelfUpdateVerifier.VerifyEnvelopeJson(manifest, new[] { key }, "stable", new Version(0, 0, 0, 0),
            DateTimeOffset.UtcNow, out _);
}
