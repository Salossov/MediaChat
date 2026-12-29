"""Prepare a loopback-only Compose deployment. Never overwrite operator input."""
import os
import argparse
from pathlib import Path
import re
import secrets

root = Path(__file__).resolve().parents[1]
path = root / ".env"
parser = argparse.ArgumentParser()
parser.add_argument("--image", help="Registry/repository without tag")
args = parser.parse_args()
default = root / "image.txt"
image = args.image or (default.read_text(encoding="utf-8").strip() if default.exists() else "mediachat-local")
if not re.fullmatch(r"(?:[a-z0-9.-]+(?::[0-9]+)?/)?[a-z0-9][a-z0-9._/-]*", image):
    parser.error("Expected a lowercase registry/repository without tag")
owner = "1000:1000"
if os.name == "posix" and os.getuid() and os.getgid():
    owner = f"{os.getuid()}:{os.getgid()}"
settings = {
    "MEDIA_CHAT_IMAGE": image,
    "MEDIA_CHAT_TAG": "stable",
    "MEDIA_CHAT_OWNER": owner,
    "POSTGRES_PASSWORD": secrets.token_hex(32),
    "MEDIA_CHAT_SERVER_KEY": secrets.token_hex(32),
    "MEDIA_CHAT_URL": "http://127.0.0.1:3210",
    "MEDIA_CHAT_TRUSTED_GAME_SERVERS": "127.0.0.1:25565",
    "MEDIA_CHAT_NEW_WORLD": "false",
}
try:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    raise SystemExit("Existing .env left unchanged.")
with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as out:
    for key, value in settings.items():
        out.write(f"{key}={value}\n")
for name in ["storage/mediachat", "storage/postgres", "backups"]:
    folder = root / name
    if not folder.exists():
        folder.mkdir(parents=True, mode=0o700)
        if name == "storage/mediachat" and os.name == "posix" and not os.getuid():
            os.chown(folder, 1000, 1000)
print("Created .env. Keep it private and back it up separately.")
