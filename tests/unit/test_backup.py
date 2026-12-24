import subprocess

import pytest

from app.domain import AssetError
from app.ops import backup
from app.ops.backup import backup_database, restore_database

URL = "postgresql+psycopg://user:synthetic-password@db.example/assets"


def test_backup_is_encrypted_and_password_never_in_argv(cipher, tmp_path, monkeypatch):
    calls = []
    raw = b"PGDMP-synthetic-private-database"

    def run(args, **kwargs):
        assert all("synthetic-password" not in arg for arg in args)
        calls.append((args, kwargs))
        return subprocess.CompletedProcess(args, 0, stdout=raw)

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(backup, "dump_database", lambda url, docker: (raw, b""))
    url = URL + "?sslmode=verify-full&sslrootcert=system&channel_binding=require"
    path = tmp_path / "backup.nma"
    assert backup_database(url, cipher, path)["status"] == "BACKED_UP"
    assert raw not in path.read_bytes() and path.stat().st_mode & 0o777 == 0o600
    with pytest.raises(AssetError, match="RESTORE_CONFIRMATION_REQUIRED"):
        restore_database(url, cipher, path)
    restore_database(url, cipher, path, confirmed=True)
    args, kwargs = calls[-1]
    assert args[0] == "psql" and "--single-transaction" in args
    assert kwargs["env"]["PGDATABASE"] == "assets"
    assert kwargs["env"]["PGPASSWORD"] == "synthetic-password"
    assert kwargs["env"]["PGSSLMODE"] == "verify-full"
    assert kwargs["env"]["PGSSLROOTCERT"] == "system"
    assert kwargs["env"]["PGCHANNELBINDING"] == "require"


def test_backups_made_before_the_split_format_still_restore(cipher, tmp_path, monkeypatch):
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda args, **kwargs: subprocess.CompletedProcess(args, 0, stdout=kwargs["input"]),
    )
    raw = b"PGDMP-single-archive"
    assert backup.unpack(raw) == (raw, b"")
    assert backup.unpack(backup.pack(raw, b"rows")) == (raw, b"rows")
    path = tmp_path / "old.nma"
    path.write_bytes(cipher.encrypt(raw, context="database-backup:v1"))
    assert restore_database(URL, cipher, path, confirmed=True) == {"status": "RESTORED"}


def test_backup_size_limit(cipher, tmp_path, monkeypatch):
    monkeypatch.setattr(backup, "MAX_BACKUP_BYTES", 64)
    monkeypatch.setattr(backup, "dump_database", lambda url, docker: (b"x" * 65, b""))
    path = tmp_path / "bounded.nma"
    with pytest.raises(AssetError, match="BACKUP_TOO_LARGE"):
        backup_database(URL, cipher, path)
    path.write_bytes(cipher.encrypt(b"x" * 65, context="database-backup:v1"))
    with pytest.raises(AssetError, match="BACKUP_TOO_LARGE"):
        restore_database(URL, cipher, path, confirmed=True)


def test_backup_reports_a_redacted_timeout(cipher, tmp_path, monkeypatch):
    def dump(url, docker):
        raise subprocess.TimeoutExpired("pg_dump", 720, stderr=b"private dump details")

    monkeypatch.setattr(backup, "dump_database", dump)
    output = tmp_path / "timeout.nma"
    with pytest.raises(AssetError, match="^DATABASE_BACKUP_TIMEOUT$"):
        backup_database(URL, cipher, output)
    assert not output.exists()
