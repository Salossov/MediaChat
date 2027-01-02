import argparse
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / "ops" / "server"


def write_server_archive(jar: Path, destination: Path, version: str, origin: str | None = None):
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+([+-][A-Za-z0-9][A-Za-z0-9.+-]*)?", version):
        raise ValueError("Invalid MediaChat version for a server JAR name")
    loader, sha256 = (TEMPLATES / "neoforge.txt").read_text(encoding="ascii").split()
    gradle = (ROOT / "build.gradle").read_text(encoding="utf-8")
    if not re.fullmatch(r"21\.1\.\d+", loader) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
        raise ValueError("Invalid NeoForge installer pin")
    if not re.search(r"(?m)^neoForge \{\n\s*version = '" + re.escape(loader) + r"'", gradle):
        raise ValueError("Server installer pin differs from the NeoForge build")
    if origin and not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin):
        raise ValueError("Expected an HTTPS origin without a path")
    with ZipFile(jar) as artifact:
        metadata = artifact.read("META-INF/neoforge.mods.toml").decode("utf-8")
        if f'version="{version}"' not in metadata.splitlines():
            raise ValueError("Server JAR version does not match the archive version")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(destination, "w", ZIP_DEFLATED) as archive:
        for name in ("README.md", "neoforge.txt", "Install.cmd", "Start.cmd", "mediachat-server.sh", "mediachat-server.ps1", "server.env.example"):
            content = (TEMPLATES / name).read_text(encoding="utf-8")
            if name == "server.env.example" and origin:
                content = content.replace("https://media.example.org", origin)
            if name.endswith(".cmd"):
                content = content.replace("\n", "\r\n")
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
            archive.writestr(info, content, ZIP_DEFLATED)
        archive.write(ROOT / "LICENSE", "LICENSE")
        archive.write(ROOT / "update-mod.ps1", "update-mod.ps1")
        archive.write(jar, f"mods/mediachat-{version}.jar")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Package the MediaChat dedicated server kit")
    parser.add_argument("--jar", type=Path, default=ROOT / "build" / "libs" / "mediachat.jar")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--origin")
    options = parser.parse_args()
    release_version = (ROOT / "desktop" / "version.txt").read_text().strip()
    output = options.output or ROOT / "build" / f"MediaChat-server-v{release_version}.zip"
    write_server_archive(options.jar, output, release_version, options.origin)
    print(output)
