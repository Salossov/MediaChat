#!/usr/bin/env python3
"""Create and restore MediaChat backups without overwriting existing targets."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlsplit
from uuid import uuid4

SAFE_CONFIG_KEYS = (
    "MEDIA_CHAT_DB_DRIVER",
    "MEDIA_CHAT_DATA",
    "MEDIA_CHAT_PORT",
    "MEDIA_CHAT_URL",
    "MEDIA_CHAT_NEW_WORLD",
    "MEDIA_CHAT_TRUSTED_GAME_SERVERS",
)
DATA_FOLDERS = ("blobs", "chat-media", "mods", "pack-build", "updater")
FORMAT_VERSION = 1


def _tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"Required PostgreSQL client tool not found: {name}")
    return path


def _run(args: list[str], *, env: dict[str, str] | None = None) -> None:
    subprocess.run(args, check=True, env=env)


def _pg_environment(url: str) -> dict[str, str]:
    if urlsplit(url).scheme not in ("postgres", "postgresql"):
        raise ValueError("Database URL must use postgres:// or postgresql://")
    env = os.environ.copy()
    env["PGCONNECT_TIMEOUT"] = env.get("PGCONNECT_TIMEOUT", "10")
    return env


def _pg_backup(url: str, dest: Path) -> None:
    env = _pg_environment(url)
    _run([_tool("pg_dump"), "--format=custom", "--no-owner", "--no-privileges", "--file", str(dest), url], env=env)


def _pg_restore(url: str, dump: Path) -> None:
    env = _pg_environment(url)
    query = "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S','f');"
    result = subprocess.run([_tool("psql"), "--no-psqlrc", "--tuples-only", "--no-align", "--command", query, url], check=True, capture_output=True, text=True, env=env)
    if result.stdout.strip() != "0":
        raise ValueError("PostgreSQL restore target must be an empty database")
    _run([_tool("pg_restore"), "--exit-on-error", "--no-owner", "--no-privileges", "--dbname", url, str(dump)], env=env)


def _safe_config() -> dict[str, str]:
    return {key: os.environ[key] for key in SAFE_CONFIG_KEYS if key in os.environ}


def backup(data_dir: Path, output: Path, driver: str, database_url: str | None) -> None:
    data_dir = data_dir.resolve(strict=True)
    output = output.resolve()
    if output.exists():
        raise FileExistsError(f"Backup output already exists: {output}")
    if driver not in ("sqlite", "postgres"):
        raise ValueError("Driver must be sqlite or postgres")
    if driver == "postgres" and not database_url:
        raise ValueError("PostgreSQL backup requires a database URL")
    if driver == "sqlite" and not (data_dir / "mediachat.sqlite").is_file():
        raise FileNotFoundError(f"SQLite database not found in {data_dir}")

    output.parent.mkdir(parents=True, exist_ok=True)
    stage = output.parent / (".mediachat-backup-" + uuid4().hex)
    stage.mkdir()
    try:
        files = stage / "data-files"
        files.mkdir()
        for folder in DATA_FOLDERS:
            source_dir = data_dir / folder
            if not source_dir.exists():
                continue
            if output.is_relative_to(source_dir):
                raise ValueError("Choose a backup directory outside the managed folders")
            def refuse_links(directory, names):
                for name in names:
                    path = Path(directory) / name
                    if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
                        raise ValueError("Linked paths are not included in backups")
                return []
            refuse_links(data_dir, [folder])
            shutil.copytree(source_dir, files / folder, ignore=refuse_links)
        if driver == "sqlite":
            source = sqlite3.connect(f"file:{data_dir / 'mediachat.sqlite'}?mode=ro", uri=True)
            target = sqlite3.connect(files / "mediachat.sqlite")
            try:
                source.backup(target)
            finally:
                target.close()
                source.close()
        else:
            _pg_backup(database_url or "", stage / "database.dump")
        manifest = {"format": FORMAT_VERSION, "driver": driver, "database": "database.dump" if driver == "postgres" else "data-files/mediachat.sqlite"}
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        (stage / "safe-config.json").write_text(json.dumps(_safe_config(), indent=2) + "\n", encoding="utf-8")
        temp_archive = output.with_name(output.name + "." + uuid4().hex + ".partial")
        try:
            with tarfile.open(temp_archive, "w:gz") as archive:
                for path in sorted(stage.rglob("*")):
                    archive.add(path, arcname=path.relative_to(stage).as_posix(), recursive=False)
            os.replace(temp_archive, output)
        finally:
            temp_archive.unlink(missing_ok=True)
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def _extract(archive_path: Path, destination: Path) -> dict[str, object]:
    with tarfile.open(archive_path, "r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts or "\\" in member.name or ":" in member.name or member.issym() or member.islnk() or not (member.isfile() or member.isdir()):
                raise ValueError("Backup contains an unsafe archive entry")
        archive.extractall(destination, members=members, filter="data")
    manifest = json.loads((destination / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("format") != FORMAT_VERSION or manifest.get("driver") not in ("sqlite", "postgres"):
        raise ValueError("Unsupported backup manifest")
    return manifest


def restore(archive_path: Path, data_dir: Path, driver: str, database_url: str | None) -> None:
    data_dir = data_dir.resolve()
    if data_dir.exists() and any(data_dir.iterdir()):
        raise FileExistsError(f"Restore data directory must be new or empty: {data_dir}")
    owner = os.environ.get("MEDIA_CHAT_RESTORE_OWNER")
    if owner:
        uid, gid = map(int, owner.split(":"))
        if os.name != "posix" or os.geteuid() != 0 or min(uid, gid) < 1:
            raise ValueError("Restore owner requires root and a non-root uid:gid")
    if driver not in ("sqlite", "postgres"):
        raise ValueError("Driver must be sqlite or postgres")
    if driver == "postgres" and not database_url:
        raise ValueError("PostgreSQL restore requires a database URL")
    data_dir.parent.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    stage = data_dir.parent / (".mediachat-restore-" + uuid4().hex)
    stage.mkdir()
    try:
        manifest = _extract(archive_path, stage)
        if manifest["driver"] != driver:
            raise ValueError("Backup driver does not match restore driver")
        files = stage / "data-files"
        if driver == "sqlite":
            database = files / "mediachat.sqlite"
            if not database.is_file():
                raise ValueError("Backup SQLite database is missing")
            db = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
            try:
                if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                    raise ValueError("Backup SQLite database failed quick_check")
            finally:
                db.close()
            shutil.copy2(database, data_dir / "mediachat.sqlite")
        else:
            if not (stage / "database.dump").is_file():
                raise ValueError("Backup PostgreSQL dump is missing")
            _pg_restore(database_url or "", stage / "database.dump")
        for folder in DATA_FOLDERS:
            if (files / folder).is_dir():
                shutil.copytree(files / folder, data_dir / folder)
        if owner:
            for path in data_dir.rglob("*"):
                os.chown(path, uid, gid, follow_symlinks=False)
            os.chown(data_dir, uid, gid)
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def main() -> int:
    if password_path := os.getenv("MEDIA_CHAT_DB_PASSWORD_FILE"):
        password = quote(Path(password_path).read_text(encoding="utf-8"), safe="")
        os.environ["MEDIA_CHAT_DATABASE_URL"] = f"postgresql://mediachat:{password}@postgres:5432/mediachat"
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    make = commands.add_parser("backup")
    make.add_argument("--data-dir", type=Path, required=True)
    make.add_argument("--output", type=Path, required=True)
    make.add_argument("--driver", choices=("sqlite", "postgres"), default=os.getenv("MEDIA_CHAT_DB_DRIVER", "sqlite"))
    make.add_argument("--database-url", default=os.getenv("MEDIA_CHAT_DATABASE_URL"))
    put = commands.add_parser("restore")
    put.add_argument("--archive", type=Path, required=True)
    put.add_argument("--data-dir", type=Path, required=True)
    put.add_argument("--driver", choices=("sqlite", "postgres"), required=True)
    put.add_argument("--database-url", default=os.getenv("MEDIA_CHAT_DATABASE_URL"))
    args = parser.parse_args()
    try:
        if args.command == "backup":
            backup(args.data_dir, args.output, args.driver, args.database_url)
        else:
            restore(args.archive, args.data_dir, args.driver, args.database_url)
    except subprocess.CalledProcessError as error:
        print(f"PostgreSQL command failed with exit code {error.returncode}", file=sys.stderr)
        return 1
    except (OSError, ValueError, RuntimeError, tarfile.TarError) as error:
        print(f"backup utility: {error}", file=sys.stderr)
        return 1
    print(f"{args.command} complete")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
