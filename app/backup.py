"""Encrypted pg_dump/pg_restore. Passwords are passed only via the child environment.

A backup is a tar of the pg_dump archive without test_results rows, plus the few rows
node_current_status still points at. Both parts come from one database snapshot.
"""

import gzip
import io
import os
import subprocess
import sys
import tarfile
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.engine import make_url

from app.database.session import make_engine
from app.domain import AssetError

MAX_BACKUP_BYTES = 268_435_456
MAX_ENVELOPE_OVERHEAD = 65
BACKUP_DUMP_TIMEOUT_SECONDS = 720
RESTORE_TIMEOUT_SECONDS = 900
DUMP_MEMBER = "database.dump"
RESULTS_MEMBER = "test_results.sql.gz"
REFERENCED_RESULTS = (
    "SELECT * FROM test_results WHERE id IN"
    " (SELECT last_result_id FROM node_current_status WHERE last_result_id IS NOT NULL)"
)


def pg_environment(database_url):
    url = make_url(database_url)
    if not url.drivername.startswith("postgresql"):
        raise AssetError("INVALID_DATABASE_URL")
    env = os.environ.copy()
    env.pop("PGSERVICE", None)
    env.pop("PGOPTIONS", None)
    env.update(
        PGHOST=url.host or "localhost",
        PGPORT=str(url.port or 5432),
        PGDATABASE=url.database or "",
        PGUSER=url.username or "",
        PGPASSWORD=url.password or "",
        PGCONNECT_TIMEOUT="10",
        PGSSLMODE=url.query.get(
            "sslmode", "prefer" if url.host in ("localhost", "127.0.0.1") else "require"
        ),
    )
    for option, key in (("sslrootcert", "PGSSLROOTCERT"), ("channel_binding", "PGCHANNELBINDING")):
        if option in url.query:
            value = url.query[option]
            if not isinstance(value, str):
                raise AssetError("INVALID_DATABASE_URL")
            env[key] = value
    return env


def command(tool, docker_client):
    if not docker_client:
        return [tool]
    result = ["docker", "run", "--rm", "-i"]
    tunnel_ca = os.environ.get("NODEMA_POSTGRES_TUNNEL_CA")
    if tunnel_ca or sys.platform == "linux":
        result += ["--network", "host"]
    if tunnel_ca:
        # Actions exposes its SSH forward on the runner loopback interface.
        ca_mount = f"type=bind,src={tunnel_ca},dst={tunnel_ca},readonly"
        result += ["--mount", ca_mount]
    for key in (
        "PGHOST",
        "PGPORT",
        "PGDATABASE",
        "PGUSER",
        "PGPASSWORD",
        "PGCONNECT_TIMEOUT",
        "PGSSLMODE",
        "PGSSLROOTCERT",
        "PGCHANNELBINDING",
    ):
        result.extend(["-e", key])
    return result + ["postgres:17-alpine", tool]


def copy_referenced_results(connection, schema):
    block = io.BytesIO()
    block.write(f"COPY {schema}.test_results FROM stdin;\n".encode())
    with connection.connection.cursor() as cursor:
        with cursor.copy(f"COPY ({REFERENCED_RESULTS}) TO STDOUT") as rows:
            for chunk in rows:
                block.write(chunk)
    block.write(b"\\.\n\n")
    return block.getvalue()


def dump_database(database_url, docker_client):
    engine = make_engine(database_url)
    try:
        with engine.connect().execution_options(isolation_level="REPEATABLE READ") as connection:
            # The exporting transaction sits idle while pg_dump reads the shared snapshot.
            connection.execute(sa.text("SET TRANSACTION READ ONLY"))
            connection.execute(sa.text("SET LOCAL idle_in_transaction_session_timeout = 0"))
            snapshot = connection.scalar(sa.text("SELECT pg_export_snapshot()"))
            schema = connection.scalar(sa.text("SELECT quote_ident(current_schema())"))
            results = copy_referenced_results(connection, schema)
            dump = subprocess.run(
                command("pg_dump", docker_client)
                + [
                    "-Fc",
                    "--no-owner",
                    "--no-acl",
                    "--lock-wait-timeout=10000",
                    f"--snapshot={snapshot}",
                    f"--exclude-table-data={schema}.test_results",
                ],
                env=pg_environment(database_url),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=BACKUP_DUMP_TIMEOUT_SECONDS,
                check=True,
            ).stdout
    finally:
        engine.dispose()
    return dump, results


def pack(dump, results):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        for name, content in ((DUMP_MEMBER, dump), (RESULTS_MEMBER, gzip.compress(results))):
            member = tarfile.TarInfo(name)
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
    return stream.getvalue()


def unpack(raw):
    if raw.startswith(b"PGDMP"):  # Backups made before 2026-12-24 hold the plain archive.
        return raw, b""
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        dump, results = (archive.extractfile(name).read() for name in (DUMP_MEMBER, RESULTS_MEMBER))
    return dump, gzip.decompress(results)


def restore_script(dump, results, docker_client):
    """Place the kept rows after the table data, before indexes and foreign keys."""

    def script(*options):
        return subprocess.run(
            command("pg_restore", docker_client) + ["--no-owner", "--no-acl", *options, "-f", "-"],
            input=dump,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=RESTORE_TIMEOUT_SECONDS,
            check=True,
        ).stdout

    full = script("--clean", "--if-exists")
    if not results:
        return full
    first_index = script("--section=post-data").split(b"\n-- Name: ", 1)[1].split(b"\n", 1)[0]
    before, marker, after = full.partition(b"--\n-- Name: " + first_index + b"\n")
    if not marker:
        raise AssetError("DATABASE_RESTORE_FAILED")
    return before + results + marker + after


def backup_database(database_url, cipher, output, *, docker_client=False):
    try:
        raw = pack(*dump_database(database_url, docker_client))
        if len(raw) > MAX_BACKUP_BYTES:
            raise AssetError("BACKUP_TOO_LARGE")
        encrypted = cipher.encrypt(raw, context="database-backup:v1")
        path = Path(output)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(encrypted)
    except AssetError:
        raise
    except subprocess.TimeoutExpired:
        raise AssetError("DATABASE_BACKUP_TIMEOUT") from None
    except (OSError, subprocess.SubprocessError, sa.exc.DBAPIError):
        raise AssetError("DATABASE_BACKUP_FAILED") from None
    return {"status": "BACKED_UP", "bytes": len(encrypted)}


def restore_database(database_url, cipher, input_path, *, confirmed=False, docker_client=False):
    if not confirmed:
        raise AssetError("RESTORE_CONFIRMATION_REQUIRED")
    try:
        with Path(input_path).open("rb") as stream:
            encrypted = stream.read(MAX_BACKUP_BYTES + MAX_ENVELOPE_OVERHEAD + 1)
        if len(encrypted) > MAX_BACKUP_BYTES + MAX_ENVELOPE_OVERHEAD:
            raise AssetError("BACKUP_TOO_LARGE")
        raw = cipher.decrypt(encrypted, context="database-backup:v1")
        if len(raw) > MAX_BACKUP_BYTES:
            raise AssetError("BACKUP_TOO_LARGE")
        script = restore_script(*unpack(raw), docker_client)
        subprocess.run(
            command("psql", docker_client)
            + ["--quiet", "--no-psqlrc", "--single-transaction", "-v", "ON_ERROR_STOP=1"],
            input=script,
            env=pg_environment(database_url),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=RESTORE_TIMEOUT_SECONDS,
            check=True,
        )
    except AssetError:
        raise
    except (OSError, subprocess.SubprocessError, tarfile.TarError):
        raise AssetError("DATABASE_RESTORE_FAILED") from None
    return {"status": "RESTORED"}
