"""Bound history cleanup and align source retry estimates with the scheduler."""

import sqlalchemy as sa

from alembic import op

revision = "0029_maintenance_performance"
down_revision = "0028_node_classification"
branch_labels = None
depends_on = None

INDEXES = (
    ("idx_current_last_result", "node_current_status", ["last_result_id"]),
    ("idx_test_results_expiration", "test_results", ["checked_at", "id"]),
    ("idx_node_daily_stats_expiration", "node_daily_stats", ["stat_date", "node_id"]),
)
PUBLICATION_TABLES = ("node_current_status", "runner_node_summaries")
EXPORT_CHANGE_OPERATIONS = ("INSERT", "UPDATE", "DELETE")
RUNNER_SUMMARIES = "nodema_refresh_runner_summaries(uuid[])"
SUMMARY_PATCHES = (
    (
        "ids IS NULL OR node_id=ANY(ids)",
        "ids IS NULL OR node_id IN (SELECT unnest(ids))",
    ),
    (
        "SELECT DISTINCT ON(t.scan_run_id,t.node_id) t.*",
        "SELECT DISTINCT ON(t.scan_run_id,t.node_id) t.node_id,t.probe_key,t.status,"
        "t.timeout_stages,t.http_duration_ms,t.measurement_kind",
    ),
    (
        "ids IS NULL OR t.node_id=ANY(ids)",
        "ids IS NULL OR t.node_id IN (SELECT unnest(ids))",
    ),
)


def source_retry_time(previous, replacement):
    definition = op.get_bind().scalar(
        sa.text("SELECT pg_get_functiondef('nodema_source_next_attempt(sources)'::regprocedure)")
    )
    if definition.count(previous) != 2:
        raise RuntimeError("SOURCE_RETRY_SCHEDULE_MIGRATION_MISMATCH")
    op.execute(definition.replace(previous, replacement))


def narrow_runner_summary_scan(*, reverse=False):
    definition = op.get_bind().scalar(
        sa.text("SELECT pg_get_functiondef(to_regprocedure(:signature))"),
        {"signature": RUNNER_SUMMARIES},
    )
    for before, after in SUMMARY_PATCHES:
        if reverse:
            before, after = after, before
        if definition.count(before) != 1:
            raise RuntimeError("RUNNER_SUMMARY_MIGRATION_MISMATCH")
        definition = definition.replace(before, after)
    op.execute(sa.text(definition.replace(":", r"\:")))


def batch_status_invalidation():
    op.execute("""
        CREATE FUNCTION nodema_export_publication_changed() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE ids uuid[];
        BEGIN
          SELECT array_agg(DISTINCT node_id) INTO ids FROM changed_rows;
          IF ids IS NOT NULL THEN
            PERFORM nodema_bump_catalog();
            PERFORM nodema_invalidate_exports(ids);
          END IF;
          RETURN NULL;
        END;
        $$
    """)
    for table in PUBLICATION_TABLES:
        op.execute(f"DROP TRIGGER nodema_exports_changed ON {table}")
        for event in EXPORT_CHANGE_OPERATIONS:
            rows = "OLD" if event == "DELETE" else "NEW"
            op.execute(f"""
                CREATE TRIGGER nodema_exports_{event.lower()} AFTER {event} ON {table}
                REFERENCING {rows} TABLE AS changed_rows FOR EACH STATEMENT
                EXECUTE FUNCTION nodema_export_publication_changed()
            """)


def upgrade():
    for name, table, columns in INDEXES:
        op.create_index(name, table, columns)
    source_retry_time("4h 17m", "2h 30m")
    batch_status_invalidation()
    narrow_runner_summary_scan()


def downgrade():
    narrow_runner_summary_scan(reverse=True)
    for table in PUBLICATION_TABLES:
        for event in EXPORT_CHANGE_OPERATIONS:
            op.execute(f"DROP TRIGGER nodema_exports_{event.lower()} ON {table}")
        op.execute(f"""
            CREATE TRIGGER nodema_exports_changed AFTER INSERT OR UPDATE OR DELETE ON {table}
            FOR EACH ROW EXECUTE FUNCTION nodema_export_catalog_changed()
        """)
    op.execute("DROP FUNCTION nodema_export_publication_changed()")
    source_retry_time("2h 30m", "4h 17m")
    for name, table, _ in reversed(INDEXES):
        op.drop_index(name, table_name=table)
