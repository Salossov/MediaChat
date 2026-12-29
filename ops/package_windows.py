"""Build a Windows x64 preview from local build outputs and smoke-test its contents."""
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "build/MediaChat-network-preview-win-x64.zip"
RUNTIME = """
@borewit @img @sinclair @tokenizer cookie debug detect-libc elysia exact-mirror
fast-decode-uri-component file-type ieee754 memoirist ms openapi-types semver
sharp strtok3 token-types uint8array-extras
""".split()


def files():
    for name in (
        "LICENSE", "Start-MediaChat.cmd", "Start-MediaChat.ps1", "build/MediaChat.exe",
        "build/libs/mediachat.jar", "web/index.html", "web/src/OFL.txt",
        "web/generated/site/app.js", "web/generated/site/app.css", "web/generated/codecs.js",
        "backend/schema.sql", "backend/package.json", "backend/tsconfig.json",
        "backend/bun.lock", "desktop/updater-public.json", "desktop/version.txt", "ops/backup.py",
    ):
        yield ROOT / name
    for path in sorted((ROOT / "backend").glob("*.ts")):
        if not path.name.endswith(".test.ts") and path.name != "container-init.ts":
            yield path
    for package in RUNTIME:
        folder = ROOT / "backend/node_modules" / package
        if not folder.is_dir():
            raise FileNotFoundError(folder)
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                yield path


def smoke(directory):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("MEDIA_CHAT_", "MICROSOFT_"))}
    env.update(MEDIA_CHAT_PORT=str(port), MEDIA_CHAT_DB_DRIVER="sqlite",
               MEDIA_CHAT_BIND="127.0.0.1", MEDIA_CHAT_DATA=str(directory / "data"))
    subprocess.run(["pwsh", "-NoProfile", "-File", "Start-MediaChat.ps1", "-CheckOnly"],
                   cwd=directory, env=env, check=True, stdout=subprocess.DEVNULL)
    with subprocess.Popen([shutil.which("bun"), "run", "index.ts"], cwd=directory / "backend",
                          env=env, creationflags=subprocess.CREATE_NO_WINDOW) as server:
        try:
            http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for _ in range(60):
                if server.poll() is not None:
                    raise RuntimeError("Packaged server exited during startup")
                try:
                    with http.open(origin + "/api/health", timeout=1) as response:
                        if json.load(response)["ok"]:
                            break
                except OSError:
                    time.sleep(.15)
            else:
                raise TimeoutError("Packaged API did not start")
            for route in ["/", "/generated/site/app.js", "/generated/site/app.css", "/generated/codecs.js"]:
                with http.open(origin + route, timeout=5) as response:
                    if not response.read(1):
                        raise ValueError(f"Empty resource {route}")
            account = dict(name="Fixture", email="test@example.test", password=secrets.token_urlsafe(24))
            request = urllib.request.Request(origin + "/api/register", json.dumps(account).encode(),
                                             {"Content-Type": "application/json", "Origin": origin})
            with http.open(request, timeout=5) as response:
                if not json.load(response).get("id"):
                    raise ValueError("Registration failed")
        finally:
            if server.poll() is None:
                server.terminate()
            server.wait(timeout=10)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=OUTPUT.parent) as tmp:
        staged = Path(tmp) / OUTPUT.name
        with zipfile.ZipFile(staged, "w", zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
            for path in files():
                if path.name.startswith(".env") or path.suffix in {".pem", ".key", ".sqlite", ".pfx"}:
                    raise ValueError(f"Unexpected private file {path}")
                if path.resolve() != path or not path.is_file():
                    raise ValueError(f"Expected a regular local file {path}")
                archive.write(path, path.relative_to(ROOT).as_posix())
        unpacked = Path(tmp) / "smoke"
        with zipfile.ZipFile(staged) as archive:
            archive.extractall(unpacked)
        smoke(unpacked)
        staged.replace(OUTPUT)
    print(f"Verified {OUTPUT} ({OUTPUT.stat().st_size} bytes)")
