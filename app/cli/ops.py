"""Commands for keys, backups, GeoIP data, retention and usage."""

import base64
import os
import re
import secrets
import tempfile
from pathlib import Path
from uuid import NAMESPACE_URL, uuid4, uuid5

import typer

from app.cli import common
from app.cli.common import safe_command
from app.config import Settings
from app.domain import AssetError
from app.exports.service import ExportService
from app.scans.service import ScanService
from app.security.crypto import Cipher

keys_app = typer.Typer(no_args_is_help=True)
usage_app = typer.Typer(no_args_is_help=True)
root_app = typer.Typer()


@keys_app.command("init")
@safe_command
def keys_init(env_file: str = ".env", admin_only: bool = False):
    path = Path(env_file)
    if path.is_symlink():
        raise AssetError("ENV_SYMLINK_FORBIDDEN")
    content = path.read_text() if path.exists() else "ENCRYPTION_KEY_ID=local-v1\n"
    lines = content.splitlines()
    keys = (
        ("ADMIN_PASSWORD",)
        if admin_only
        else ("ENCRYPTION_KEY_B64", "FINGERPRINT_KEY_B64", "ADMIN_PASSWORD")
    )
    for key in keys:
        positions = [i for i, line in enumerate(lines) if line.strip().startswith(key + "=")]
        if len(positions) > 1 or positions and lines[positions[0]].split("=", 1)[1].strip():
            raise AssetError("KEY_ALREADY_EXISTS")
        assignment = f"{key}={base64.b64encode(secrets.token_bytes(32)).decode()}"
        if positions:
            lines[positions[0]] = assignment
        else:
            lines.append(assignment)
    fd, temporary = tempfile.mkstemp(prefix=".nodema-keys-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write("\n".join(lines) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    common.output({"status": "KEYS_INITIALIZED"})


@root_app.command("cleanup")
@safe_command
def cleanup():
    assets, settings = common.service(), Settings()
    from app.ops.usage import Usage
    from app.probes.runner import cleanup as probe_cleanup

    common.output(
        {
            **ScanService(assets, settings).cleanup(),
            "deleted_exports": ExportService(assets, settings).cleanup(),
            "deleted_usage": Usage(assets.sessions).cleanup(settings.stats_retention_days),
            "deleted_probe_results": probe_cleanup(assets.sessions),
        }
    )


@usage_app.command("show")
@safe_command
def usage_show(days: int = 30):
    from app.ops.usage import Usage

    common.output(Usage(common.service().sessions).summary(days))


@usage_app.command("sample")
@safe_command
def usage_sample():
    from app.ops.usage import Usage

    common.output(Usage(common.service().sessions).database_sample())


@usage_app.command("collect-actions")
@safe_command
def usage_actions(
    run_id: int = typer.Option(..., min=1),
    attempt: int = typer.Option(..., min=1),
    trusted_branch: str | None = None,
):
    from app.ops.actions_usage import collect_actions

    settings = Settings()
    common.output(
        collect_actions(
            common.service().sessions,
            settings.github_repository,
            os.environ.get("GITHUB_TOKEN", ""),
            run_id,
            attempt,
            trusted_branch=trusted_branch or settings.github_workflow_ref,
        )
    )


@usage_app.command("record-job")
@safe_command
def usage_record_job(sample_file: str = typer.Option(...), outcome: str = "success"):
    from app.ops.job_network import finish
    from app.ops.usage import Usage

    states = {"success": "COMPLETED", "failure": "FAILED", "cancelled": "FAILED"}
    if outcome not in states:
        raise AssetError("INVALID_JOB_OUTCOME")
    key = os.environ.get("USAGE_JOB_KEY") or os.environ.get("GITHUB_JOB", "local")
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", key):
        raise AssetError("INVALID_JOB_KEY")
    run_id, attempt = os.environ.get("GITHUB_RUN_ID", ""), os.environ.get("GITHUB_RUN_ATTEMPT", "")
    if run_id and (not run_id.isdigit() or not attempt.isdigit()):
        raise AssetError("INVALID_ACTIONS_RUN")
    event_id = (
        uuid5(NAMESPACE_URL, f"nodema-job:{Settings().github_repository}:{run_id}:{attempt}:{key}")
        if run_id
        else uuid4()
    )
    values = finish(sample_file)
    recorded = Usage(common.service().sessions).best_effort(
        event_id, "JOB", outcome=states[outcome], **values
    )
    common.output({"recorded": recorded, "network_available": bool(values["network_samples"])})


@root_app.command("doctor")
@safe_command
def doctor(network: bool = False):
    from app.ops.readiness import readiness

    result = readiness(common.service(), Settings(), network=network)
    common.output(result)
    if not result["ready"]:
        raise typer.Exit(2)


@root_app.command("backup")
@safe_command
def backup(output_file: str = typer.Option(...), docker_client: bool = False):
    from app.ops.backup import backup_database

    settings = Settings()
    aes, _ = settings.keys()
    common.output(
        backup_database(
            settings.database_url.get_secret_value(),
            Cipher(aes, settings.encryption_key_id),
            output_file,
            docker_client=docker_client,
        )
    )


@root_app.command("restore")
@safe_command
def restore(
    input_file: str = typer.Option(...), confirm_restore: bool = False, docker_client: bool = False
):
    from app.ops.backup import restore_database

    settings = Settings()
    aes, _ = settings.keys()
    common.output(
        restore_database(
            settings.database_url.get_secret_value(),
            Cipher(aes, settings.encryption_key_id),
            input_file,
            confirmed=confirm_restore,
            docker_client=docker_client,
        )
    )


@root_app.command("geoip-update")
@safe_command
def geoip_update(directory: str = "private/geoip"):
    from app.ops.geoip_update import download_databases

    common.output(download_databases(Settings(), directory))


@root_app.command("geoip-pack")
@safe_command
def geoip_pack(
    output_file: str = typer.Option(...),
    directory: str = "private/geoip",
    reuse_days: int = typer.Option(0, help="Reuse cached databases built within N days."),
):
    from app.ops.geoip_update import (
        cached_databases,
        download_databases,
        download_provider,
        pack_databases,
    )

    settings = Settings()
    ready = False
    result = {"provider": download_provider(settings)}
    if result["provider"] != "disabled":
        try:
            aes, _ = settings.keys()
            cached = cached_databases(directory, reuse_days)
            result["cache"] = "HIT" if cached else "MISS"
            result["databases"] = cached or download_databases(settings, directory)
            pack_databases(directory, output_file, Cipher(aes, settings.encryption_key_id))
            ready = True
        except AssetError as error:
            # GeoIP enrichment is optional: an upstream outage must not stop health checks.
            result["error_code"] = error.code
    common.output(
        {
            **result,
            "status": "PACKED"
            if ready
            else "UNAVAILABLE"
            if "error_code" in result
            else "DISABLED",
            "geoip_ready": ready,
        }
    )
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            stream.write(f"geoip_ready={'true' if ready else 'false'}\n")


@root_app.command("geoip-install")
@safe_command
def geoip_install(input_file: str = typer.Option(...), directory: str = "private/geoip"):
    from app.ops.geoip_update import install_databases

    settings = Settings()
    aes, _ = settings.keys()
    common.output(install_databases(input_file, directory, Cipher(aes, settings.encryption_key_id)))
