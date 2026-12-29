"""Prepare a loopback-only Compose deployment. Never overwrite operator input."""
import os
from pathlib import Path
import secrets

root = Path(__file__).resolve().parents[1]
path = root / ".env"
settings = {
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
print("Created .env. Keep it private and back it up separately.")
