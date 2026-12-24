"""Commands for nodes, names, landing-IP details, entry probes and grades."""

import json

import typer

from app.cli import common
from app.cli.common import safe_command
from app.config import Settings
from app.nodes.catalog import Catalog

node_app = typer.Typer(no_args_is_help=True)
naming_app = typer.Typer(no_args_is_help=True)
ipinfo_app = typer.Typer(no_args_is_help=True)
probe_app = typer.Typer(no_args_is_help=True)
grade_app = typer.Typer(no_args_is_help=True)


@node_app.command("list")
@safe_command
def node_list(
    filters_file: str | None = None,
    sort: str = "short_id:asc",
    offset: int = 0,
    limit: int = 100,
    with_total: bool = False,
):
    filters = json.loads(common.read_input(filters_file)) if filters_file else {}
    result = Catalog(common.service(), Settings()).page(
        filters, sort=sort, offset=offset, limit=limit
    )
    common.output(result if with_total else result["items"])


@node_app.command("unsupported-reasons")
@safe_command
def node_unsupported_reasons(limit: int = 30):
    """Counts of why UNSUPPORTED nodes cannot be converted (field names, no values)."""
    from app.ops.diagnose import unsupported_reasons

    common.output(unsupported_reasons(common.service().sessions, limit=limit))


@node_app.command("mapping-outcomes")
@safe_command
def node_mapping_outcomes(hours: int = 30):
    """UP/DOWN of recently checked nodes per new conversion mapping (labels and counts)."""
    from app.ops.diagnose import mapping_outcomes, unsupported_protocol_names

    current = common.service()
    common.output(
        {
            "mappings": mapping_outcomes(current.sessions, hours=hours),
            "unsupported_protocols": unsupported_protocol_names(current.sessions),
        }
    )


@node_app.command("show")
@safe_command
def node_show(node_id: str):
    common.output(Catalog(common.service(), Settings()).node(common.identifier(node_id)))


@node_app.command("enable")
@safe_command
def node_enable(node_id: str):
    common.service().set_node_enabled(common.identifier(node_id), True)
    common.output({"status": "ENABLED"})


@node_app.command("disable")
@safe_command
def node_disable(node_id: str):
    common.service().set_node_enabled(common.identifier(node_id), False)
    common.output({"status": "DISABLED"})


@naming_app.command("preview")
@safe_command
def naming_preview(template_file: str | None = None):
    current = common.service()
    catalog = Catalog(current, Settings())
    template = (
        common.read_input(template_file).decode().strip() if template_file else catalog.template()
    )
    common.output(catalog.preview(template))


@naming_app.command("apply")
@safe_command
def naming_apply(template_file: str = typer.Option(...)):
    common.output(
        Catalog(common.service(), Settings()).set_template(
            common.read_input(template_file).decode().strip()
        )
    )


@ipinfo_app.command("refresh")
@safe_command
def ipinfo_refresh():
    """Look up new landing IPs (org/ISP/region) and renumber names. Never fails a run."""
    from app.nodes import ipinfo

    common.output(ipinfo.refresh(common.service().sessions, Settings()))


@probe_app.command("run")
@safe_command
def probe_run():
    """One Globalping round within this hour's remaining budget (counts only)."""
    from app.probes import runner

    result = runner.run(common.service().sessions, Settings())
    common.output(result)
    if result.get("status") == "API_ERROR":
        raise typer.Exit(2)


@grade_app.command("refresh")
@safe_command
def grade_refresh(if_due: bool = False):
    """Recompute per-vantage node grades from measurements and daily stats."""
    from app.probes import refresh

    common.output(refresh.refresh(common.service().sessions, Settings(), if_due=if_due))


@node_app.command("share-links")
@safe_command
def node_share_links():
    """Create share links (for dashboard QR codes) for nodes that have none yet."""
    from app.exports import share_links

    common.output(share_links.fill_missing(common.service().sessions))
