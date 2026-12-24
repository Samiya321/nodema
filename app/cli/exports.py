"""Commands that manage and build subscriptions."""

import json

import typer

from app.cli import common
from app.cli.common import safe_command
from app.config import Settings
from app.domain import AssetError
from app.exports.service import ExportService

export_app = typer.Typer(no_args_is_help=True)


@export_app.command("create")
@safe_command
def export_create(
    format: str = "mihomo",
    exit_country: str | None = None,
    protocol: str | None = None,
    filters_file: str | None = None,
    sort: str = "short_id:asc",
    limit: int = 100000,
    name: str = "Subscription",
    expires_in_hours: int | None = None,
    build_now: bool = False,
):
    filters = json.loads(common.read_input(filters_file)) if filters_file else {}
    if not isinstance(filters, dict):
        raise AssetError("INVALID_EXPORT_FILTER")
    filters.update(
        {k: v for k, v in {"exit_country": exit_country, "protocol": protocol}.items() if v}
    )
    filters.update(sort=sort, limit=limit)
    common.output(
        ExportService(common.service(), Settings()).create(
            format, filters, name=name, expires_in_hours=expires_in_hours, build=build_now
        )
    )


@export_app.command("budgets")
@safe_command
def export_budgets(
    max_profiles: int | None = None,
    max_payload_bytes: int | None = None,
    max_members: int | None = None,
    version_limit: int | None = None,
):
    values = {
        k: v
        for k, v in {
            "max_profiles": max_profiles,
            "max_payload_bytes": max_payload_bytes,
            "max_members": max_members,
            "version_limit": version_limit,
        }.items()
        if v is not None
    }
    common.output(ExportService(common.service(), Settings()).budgets(values or None))


@export_app.command("build-pending")
@safe_command
def export_build_pending():
    common.output(ExportService(common.service(), Settings()).build_pending())


@export_app.command("retry")
@safe_command
def export_retry(export_id: str):
    common.output(ExportService(common.service(), Settings()).retry(common.identifier(export_id)))


@export_app.command("list")
@safe_command
def export_list():
    common.output(ExportService(common.service(), Settings()).list())


@export_app.command("revoke")
@safe_command
def export_revoke(export_id: str):
    ExportService(common.service(), Settings()).revoke(common.identifier(export_id))
    common.output({"status": "REVOKED"})
