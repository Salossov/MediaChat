"""Package only deployable sources and the binaries from this CI build."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
files = [
    "compose.yaml", "Dockerfile", ".dockerignore", "ops/init_env.py", "ops/backup.py",
    "desktop/updater-public.json",
    "build/MediaChat.exe", "build/libs/mediachat-0.1.0-preview.jar",
    "backend/bun.lock", "backend/package.json", "backend/schema.sql", "backend/tsconfig.json",
    "web/index.html", "web/build.mjs", "web/media-worker.ts", "web/style.css",
    "web/package.json", "web/package-lock.json", "web/tsconfig.json", "web/tsconfig.worker.json",
]
for folder, patterns in {
    "backend": ["*.ts"], "web/src": ["*.vue", "*.ts", "*.css", "OFL.txt"], "web/assets": ["*.png"],
}.items():
    for pattern in patterns:
        for path in sorted((root / folder).glob(pattern)):
            if not path.name.endswith(".test.ts"):
                files.append(path.relative_to(root).as_posix())
target = root / "build/MediaChat-docker.zip"
with ZipFile(target, "w", ZIP_DEFLATED) as out:
    for name in files:
        path = root / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Expected local file: {name}")
        out.write(path, name)
print(f"Packaged {target.name} ({target.stat().st_size} bytes)")
