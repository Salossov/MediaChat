import json
import os
import shutil
import sqlite3
import tarfile
import unittest
from uuid import uuid4
from pathlib import Path
from unittest.mock import patch

import backup


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).parent / (".test-fixture-" + uuid4().hex)
        self.root.mkdir()
        self.source = self.root / "source"
        self.source.mkdir()
        (self.source / "blobs").mkdir()
        (self.source / "blobs" / "sample.bin").write_bytes(b"fixture media")
        db = sqlite3.connect(self.source / "mediachat.sqlite")
        with db:
            db.execute("CREATE TABLE fixture (value TEXT NOT NULL)")
            db.execute("INSERT INTO fixture VALUES (?)", ("saved",))
        db.close()
        self.archive = self.root / "backup.tar.gz"

    def tearDown(self):
        shutil.rmtree(self.root)

    def test_sqlite_backup_restore_fresh_target_and_safe_config(self):
        for folder in ("chat-media", "mods", "pack-build", "updater"):
            (self.source / folder).mkdir()
            (self.source / folder / "test.bin").write_bytes(folder.encode())
        with patch.dict(os.environ, {"MEDIA_CHAT_PORT": "3210", "MEDIA_CHAT_SERVER_KEY": "secret-marker", "MEDIA_CHAT_DATABASE_URL": "postgres://secret"}, clear=True):
            backup.backup(self.source, self.archive, "sqlite", None)
        target = self.root / "restored"
        backup.restore(self.archive, target, "sqlite", None)
        db = sqlite3.connect(target / "mediachat.sqlite")
        with db:
            self.assertEqual(db.execute("SELECT value FROM fixture").fetchone(), ("saved",))
        db.close()
        self.assertEqual((target / "blobs" / "sample.bin").read_bytes(), b"fixture media")
        for folder in ("chat-media", "mods", "pack-build", "updater"):
            self.assertEqual((target / folder / "test.bin").read_bytes(), folder.encode())
        with tarfile.open(self.archive) as tar:
            config = json.load(tar.extractfile("safe-config.json"))
        self.assertEqual(config, {"MEDIA_CHAT_PORT": "3210"})

    def test_backup_will_not_overwrite_archive_or_restore_nonempty_directory(self):
        self.archive.write_bytes(b"keep")
        with self.assertRaises(FileExistsError):
            backup.backup(self.source, self.archive, "sqlite", None)
        target = self.root / "existing"
        target.mkdir()
        (target / "keep").write_text("keep")
        with self.assertRaises(FileExistsError):
            backup.restore(self.root / "missing.tar.gz", target, "sqlite", None)
        self.assertEqual((target / "keep").read_text(), "keep")

    def test_postgres_backup_and_restore_use_native_tools_and_require_empty_target(self):
        calls = []

        def fake_run(args, **kwargs):
            calls.append(args)
            if args[0] == "psql":
                return type("Result", (), {"stdout": "0\n"})()

        with patch.object(backup, "_tool", side_effect=lambda name: name), patch.object(backup, "_run", side_effect=lambda args, **kwargs: calls.append(args)), patch.object(backup.subprocess, "run", side_effect=fake_run):
            backup._pg_backup("postgresql://user:pass@db/media", self.root / "database.dump")
            backup._pg_restore("postgresql://user:pass@db/fresh", self.root / "database.dump")
        self.assertEqual(calls[0][0], "pg_dump")
        self.assertIn("--format=custom", calls[0])
        self.assertEqual(calls[-1][0], "pg_restore")

        with patch.object(backup, "_tool", side_effect=lambda name: name), patch.object(backup.subprocess, "run", return_value=type("Result", (), {"stdout": "1\n"})()):
            with self.assertRaises(ValueError):
                backup._pg_restore("postgresql://user:pass@db/occupied", self.root / "database.dump")

    def test_rejects_archive_path_traversal(self):
        evil = self.root / "evil.tar.gz"
        with tarfile.open(evil, "w:gz") as tar:
            info = tarfile.TarInfo("../outside")
            info.size = 4
            tar.addfile(info, __import__("io").BytesIO(b"oops"))
        with self.assertRaises(ValueError):
            backup._extract(evil, self.root / "extract")


if __name__ == "__main__":
    unittest.main()
