"""Helpers shared by scan planning, execution, publication and archiving."""

import time
from datetime import UTC, datetime

import sqlalchemy as sa

from app.database.models import (
    Node,
)
from app.domain import AssetError

TERMINAL = ("UP", "DOWN", "DEGRADED", "UNKNOWN", "UNSUPPORTED")


def now():
    return datetime.now(UTC)


SCOPES = ("ALL", "SELF_HOSTED", "AIRPORT")
# Single definition shared with the dashboard/export catalog (nodema_catalog_base).
node_scope = sa.table(
    "nodema_node_scope",
    sa.column("node_id"),
    sa.column("eligible"),
    sa.column("node_group"),
)


def scope_clause(scope="ALL"):
    if scope not in SCOPES:
        raise AssetError("INVALID_SCAN_SCOPE")
    query = sa.select(node_scope.c.node_id).where(
        node_scope.c.node_id == Node.id, node_scope.c.eligible.is_(True)
    )
    if scope != "ALL":
        query = query.where(node_scope.c.node_group == scope)
    return sa.exists(query)


def elapsed_ms(started):
    return max(0, round((time.monotonic() - started) * 1000))
