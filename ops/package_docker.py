"""Deployment configuration for the prebuilt release images."""
import os
import re
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
files = ["compose.yaml", "ops/init_env.py"]
image = os.environ.get("MEDIA_CHAT_IMAGE", "mediachat-local").lower()
if not re.fullmatch(r"(?:[a-z0-9.-]+(?::[0-9]+)?/)?[a-z0-9][a-z0-9._/-]*", image):
    raise ValueError("Invalid image name")
target = root / "build/MediaChat-docker.zip"
with ZipFile(target, "w", ZIP_DEFLATED) as out:
    out.writestr("image.txt", image + "\n")
    for name in files:
        path = root / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Expected local file: {name}")
        out.write(path, name)
print(f"Packaged {target.name} ({target.stat().st_size} bytes)")
