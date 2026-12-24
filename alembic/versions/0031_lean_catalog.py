"""Lean node catalog, weekly checks for dead nodes and per-statement change tracking."""

from pathlib import Path

import sqlalchemy as sa

from alembic import op

revision = "0031_lean_catalog"
down_revision = "0030_grading_evidence"
branch_labels = depends_on = None

TRIGGERS = ("nodema_track_lifetime", "nodema_export_catalog_changed")
NEW_TRIGGERS = ("nodema_nodes_changed", "nodema_node_sources_changed")


def _run(suffix, triggers):
    op.execute("SET LOCAL lock_timeout='5s'")
    sql = Path(__file__).with_name("0031_lean_catalog" + suffix).read_text()
    op.execute(sa.text(sql.replace(":", r"\:")))
    bind = op.get_bind()
    schema = bind.dialect.identifier_preparer.quote(bind.scalar(sa.text("SELECT current_schema()")))
    for name in triggers:
        op.execute(f"ALTER FUNCTION {name}() SET search_path TO {schema}, pg_temp")


def upgrade():
    _run(".sql", TRIGGERS + NEW_TRIGGERS)


def downgrade():
    _run(".down.sql", TRIGGERS)
