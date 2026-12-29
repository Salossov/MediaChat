import hashlib
import json
import re
import shutil
import sys
from pathlib import Path
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
build = root / "build"
version = (root / "desktop/version.txt").read_text().strip()
if not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", version) or sys.argv[1:] != ["v" + version]:
    raise SystemExit("Tag and release version differ")
manifest, = (build / "signed").rglob("manifest.json")
meta = json.loads(manifest.read_bytes())["metadata"]
exe = build / "MediaChat.exe"
digest = hashlib.sha256(exe.read_bytes()).hexdigest()
if (meta["version"] != version or meta["channel"] != "stable" or meta["fileName"] != exe.name
        or meta["sha256"] != digest or meta["size"] != exe.stat().st_size
        or (manifest.parent / "files" / (digest + ".exe")).read_bytes() != exe.read_bytes()):
    raise SystemExit("EXE and signed update differ")
jar = build / "libs/mediachat.jar"
with ZipFile(jar) as archive:
    if f'version="{version}"' not in archive.read("META-INF/neoforge.mods.toml").decode().splitlines():
        raise SystemExit("Incorrect NeoForge version")
out = build / "github-release"
out.mkdir()
checksums = []
for path in [exe, jar, manifest, root / "LICENSE", build / "compose.yaml", build / "MediaChat-network-preview-win-x64.zip"]:
    shutil.copyfile(path, out / path.name)
    with path.open("rb") as f:
        checksums.append(hashlib.file_digest(f, "sha256").hexdigest() + "  " + path.name)
(out / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="ascii")
