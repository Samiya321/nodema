from collections import Counter

import sqlalchemy as sa
from sqlalchemy.exc import InternalError

from app.cli import common, sources
from app.database.models import NodeDailyStats, Source
from app.database.recovery import sqlstate
from app.domain import SourceType
from app.probes import refresh
from app.scans.service import ScanService
from tests.integration.test_catalog import seed
from tests.integration.test_monitoring import Checker, imported


def interrupt_once(engine, pattern):
    interrupted = []

    def before(conn, cursor, statement, params, context, many):
        if pattern in statement and not interrupted:
            pid = conn.connection.driver_connection.info.backend_pid
            interrupted.append(pid)
            with engine.connect() as control:
                assert control.scalar(
                    sa.text("SELECT pg_terminate_backend(:pid, 3000)"), {"pid": pid}
                )

    sa.event.listen(engine, "before_cursor_execute", before)
    return interrupted


def test_schedule_is_narrow_and_reconnects(service, db_engine, fixture_bytes):
    source_id = imported(service, fixture_bytes)
    interrupted = interrupt_once(db_engine, "FROM sources")
    rows = service.sync_schedule()
    assert interrupted and rows[0]["id"] == source_id
    assert set(rows[0]) == {
        "id",
        "sync_interval_seconds",
        "last_checked_at",
        "sync_requested_at",
        "last_sync_status",
        "last_success_at",
        "created_at",
        "enabled",
    }


def test_disconnect_during_source_apply_preserves_work(service, db_engine, fixture_bytes):
    source = service.create_source(
        name="synthetic", source_type=SourceType.RAW_TEXT, payload=fixture_bytes("sample_vless.txt")
    )
    interrupted = interrupt_once(db_engine, "UPDATE sources")
    result = service.sync_source(source["id"])
    assert interrupted and result["status"] == "SUCCESS"
    with service.sessions() as session:
        assert session.scalar(sa.select(Source.revision)) == source["revision"] + 1
    assert len(service.list_nodes()) == 1


def test_grade_disconnect_preserves_one_publication(
    service, db_engine, monitor_settings, fixture_bytes
):
    seed(service, monitor_settings, fixture_bytes)
    interrupted = interrupt_once(db_engine, "DELETE FROM node_grades")
    result = refresh.refresh(service.sessions, monitor_settings)
    assert interrupted and result["rows"] > 0
    assert not refresh.refresh(service.sessions, monitor_settings)["changed"]


def test_publish_disconnect_does_not_double_count(
    service, db_engine, monitor_settings, fixture_bytes
):
    imported(service, fixture_bytes)
    scans = ScanService(service, monitor_settings, checker_factory=Checker)
    run = scans.create()
    scans.run_shard(run["id"], 0)
    interrupted = interrupt_once(db_engine, "INSERT INTO node_daily_stats")
    assert scans.finalize(run["id"])["status"] == "COMPLETED"
    assert interrupted
    with service.sessions() as session:
        assert session.scalars(sa.select(NodeDailyStats.scheduled_count)).one() == 1


def test_budget_stops_inside_a_batch(monkeypatch):
    clock = [0]

    class Assets:
        def fetch_targets(self, ids):
            return []

        def prefetch(self, targets, workers=None):
            pass

        def sync_source(self, source_id, timings):
            clock[0] += 1
            return {"status": "SUCCESS"}

    assets = Assets()
    assets.fetcher = assets
    monkeypatch.setattr(sources, "perf_counter", lambda: clock[0])
    assert len(list(sources._source_batches(assets, list(range(10)), Counter(), 2))) == 2


def test_diagnose_rejects_raw_driver_text():
    cause = RuntimeError("sensitive")
    cause.sqlstate = "25P03"
    error = InternalError("private", {}, cause)
    assert sqlstate(error) == "25P03"
    assert common.diagnose(error) == "InternalError sqlstate=25P03"
    cause.sqlstate = "25P03 sensitive"
    assert "sensitive" not in common.diagnose(error)


def test_idle_timeout_while_consuming_schedule(service, db_engine, fixture_bytes):
    import time

    source_id = imported(service, fixture_bytes)
    delayed = []

    def stall(conn, cursor, statement, params, context, many):
        if "FROM sources" in statement and not delayed:
            delayed.append(True)
            cursor.connection.execute("SET LOCAL idle_in_transaction_session_timeout = '100ms'")
            time.sleep(0.25)

    sa.event.listen(db_engine, "after_cursor_execute", stall)
    assert service.sync_schedule()[0]["id"] == source_id
    assert delayed


def test_publication_does_not_ship_result_rows_to_runner(
    service, db_engine, monitor_settings, fixture_bytes
):
    imported(service, fixture_bytes)
    scans = ScanService(service, monitor_settings, checker_factory=Checker)
    run = scans.create()
    scans.run_shard(run["id"], 0)
    transfers = []

    def inspect(conn, cursor, statement, params, context, many):
        if cursor.description:
            transfers.append({column.name for column in cursor.description})

    sa.event.listen(db_engine, "after_cursor_execute", inspect)
    assert scans.finalize(run["id"])["status"] == "COMPLETED"
    assert not any("exit_ip" in columns for columns in transfers)


def test_publication_requires_only_dml(service, db_engine, monitor_settings, fixture_bytes):
    imported(service, fixture_bytes)
    scans = ScanService(service, monitor_settings, checker_factory=Checker)
    run = scans.create()
    scans.run_shard(run["id"], 0)

    def require_dml(conn, cursor, statement, params, context, many):
        assert statement.strip().split()[0].upper() not in {"CREATE", "DROP", "ALTER", "GRANT"}

    sa.event.listen(db_engine, "before_cursor_execute", require_dml)
    try:
        assert scans.finalize(run["id"])["status"] == "COMPLETED"
    finally:
        sa.event.remove(db_engine, "before_cursor_execute", require_dml)
