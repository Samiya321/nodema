"""Shared CLI plumbing: JSON output, safe error reporting and input limits."""

import functools
import json
import sys
import traceback
from pathlib import Path
from uuid import UUID

import typer
from pydantic import ValidationError
from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout

from app.config import Settings
from app.database.recovery import sqlstate
from app.database.session import make_engine, session_factory
from app.domain import AssetError
from app.ingestion.fetcher import Fetcher
from app.ingestion.service import AssetService
from app.security.logging import configure_logging


def output(value):
    typer.echo(json.dumps(value, default=str, ensure_ascii=False, indent=2))


def diagnose(error):
    """Exception type and the innermost app frame: enough to locate a bug, never the
    message (it may quote URLs, node data or SQL parameters)."""
    frames = [f for f in traceback.extract_tb(error.__traceback__) if "/app/" in f.filename]
    where = (
        f" at {frames[-1].filename.rsplit('/app/', 1)[-1]}:{frames[-1].lineno}" if frames else ""
    )
    return f"{type(error).__name__}{where} sqlstate={sqlstate(error)}"


def safe_command(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        configure_logging()
        try:
            return fn(*args, **kwargs)
        except AssetError as error:
            output({"error_code": error.code})
            raise typer.Exit(1) from None
        except ValidationError:
            output({"error_code": "INVALID_SETTINGS"})
            raise typer.Exit(1) from None
        except (OperationalError, PoolTimeout) as error:
            typer.echo(f"stage={fn.__name__} {diagnose(error)}", err=True)
            output({"error_code": "DATABASE_UNAVAILABLE"})
            raise typer.Exit(1) from None
        except (typer.Exit, KeyboardInterrupt):
            raise
        except Exception as error:
            typer.echo(f"operation failed: {diagnose(error)}", err=True)
            output({"error_code": "OPERATION_FAILED"})
            raise typer.Exit(1) from None

    return wrapper


def service():
    settings = Settings()
    hmac_key = settings.fingerprint_key()
    return AssetService(
        session_factory(make_engine(settings.database_url.get_secret_value())),
        hmac_key,
        max_bytes=settings.source_max_bytes,
        max_items=settings.source_max_items,
        sync_interval=settings.source_sync_interval_seconds,
        name_template=settings.name_template,
        substore_max_fetches=settings.source_substore_max_fetches,
        substore_max_depth=settings.source_substore_max_depth,
        substore_timeout=settings.source_substore_timeout_seconds,
        substore_max_items=settings.source_substore_max_items,
        fetcher=Fetcher(
            max_bytes=settings.source_max_bytes,
            timeout=settings.source_total_timeout_seconds,
            max_redirects=settings.source_max_redirects,
            allow_http=True,
        ),
    )


def identifier(value: str):
    try:
        return UUID(value)
    except ValueError:
        raise AssetError("INVALID_ID") from None


def read_input(path: str) -> bytes:
    # Bound reads even for stdin and special files.
    limit = min(Settings().source_max_bytes, 10_485_760)
    try:
        if path == "-":
            data = sys.stdin.buffer.read(limit + 1)
        else:
            with Path(path).open("rb") as stream:
                data = stream.read(limit + 1)
    except OSError:
        raise AssetError("INPUT_READ_FAILED") from None
    if len(data) > limit:
        raise AssetError("INPUT_TOO_LARGE")
    return data
