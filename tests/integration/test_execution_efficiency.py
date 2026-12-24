import threading
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import sqlalchemy as sa

from app.checker.health import Observation
from app.database.models import Node, NodeCurrentStatus, NodeDailyStats, ScanItem
from app.database.models import TestResult as Result
from app.domain import SourceType
from app.nodes.catalog import Catalog
from app.ops.usage import Usage
from app.scans.service import ScanService
from tests.support import set_scan_clock

pytestmark = pytest.mark.integration
PROBE = "located:synthetic:JP:64512:4:echo:https-v1"


def source(service, count=1):
    row = service.create_source(
        name="synthetic",
        source_type=SourceType.RAW_TEXT,
        payload="\n".join(
            f"vless://{uuid4()}@fixture.example:443?security=tls" for _ in range(count)
        ).encode(),
    )
    service.sync_source(row["id"])


def finish(scans, day):
    run = scans.create(datetime.now(UTC).date() - timedelta(days=day))
    for shard in scans.get(run["id"])["shards"]:
        scans.run_shard(run["id"], shard["shard_no"])
    assert scans.finalize(run["id"])["status"] == "COMPLETED"
    return run


def test_parallel_batches_reduce_roundtrips_and_isolate_workers(
    service, monitor_settings, db_engine
):
    source(service, 24)
    lock, state = (
        threading.Lock(),
        {"active": 0, "peak": 0, "queries": 0, "seen": {}, "created": 0, "closed": 0},
    )

    class Checker:
        busy = False

        def __init__(self):
            state["created"] += 1

        def preflight(self):
            pass

        def close(self):
            state["closed"] += 1

        def check(self, identity, short_id):
            assert not self.busy
            self.busy = True
            with lock:
                state["active"] += 1
                state["peak"] = max(state["peak"], state["active"])
                calls = state["seen"].get(short_id, 0)
                state["seen"][short_id] = calls + 1
            time.sleep(0.01)
            with lock:
                state["active"] -= 1
            self.busy = False
            return Observation(status="UNKNOWN" if not calls else "UP", probe_key=PROBE)

    def count(*args):
        state["queries"] += 1

    settings = monitor_settings.model_copy(update={"check_concurrency": 4, "check_batch_size": 12})
    scans = ScanService(service, settings, checker_factory=Checker)
    run = scans.create()
    sa.event.listen(db_engine, "before_cursor_execute", count)
    try:
        scans.run_shard(run["id"], 0)
    finally:
        sa.event.remove(db_engine, "before_cursor_execute", count)
    assert 1 < state["peak"] <= 4
    assert state["created"] == state["closed"] == 4
    assert state["queries"] < 24 * 4
    assert scans.finalize(run["id"])["status"] == "COMPLETED"
    with service.sessions() as session:
        assert session.scalar(sa.select(sa.func.count()).select_from(Result)) == 48
        assert (
            session.scalar(
                sa.select(sa.func.count()).select_from(ScanItem).where(ScanItem.status == "DONE")
            )
            == 24
        )
    assert Usage(service.sessions).summary()["totals"]["check_count"] == 48


def test_skipped_checks_do_not_extend_a_failure_streak(service, monitor_settings):
    source(service)

    class Checker:
        status, kind = "DOWN", "FULL"

        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, *args):
            return Observation(status=self.status, measurement_kind=self.kind, probe_key=PROBE)

    checker = Checker()
    scans = ScanService(service, monitor_settings, checker_factory=lambda: checker)

    def failures():
        with service.sessions() as session:
            return session.scalars(sa.select(NodeCurrentStatus)).one().consecutive_failures

    finish(scans, 4)
    finish(scans, 3)
    checker.status, checker.kind = "UNKNOWN", "SKIPPED"
    skipped = finish(scans, 2)
    scans.finalize(skipped["id"])
    assert failures() == 2
    with service.sessions() as session:
        stats = session.scalars(
            sa.select(NodeDailyStats).where(NodeDailyStats.stat_date == skipped["scan_date"])
        ).one()
        assert stats.scheduled_count == 1 and stats.failed_count == stats.successful_count == 0
        assert stats.availability_ratio is None
    checker.status, checker.kind = "DOWN", "FULL"
    finish(scans, 1)
    assert failures() == 3
    checker.status = "UP"
    finish(scans, 0)
    assert failures() == 0


def test_nodes_failing_for_a_week_are_tested_on_one_day_a_week(
    service, monitor_settings, monkeypatch
):
    source(service, 3)
    today = datetime.now(UTC).date()
    down = {"N000001": "DOWN", "N000002": "UNSUPPORTED"}

    class Checker:
        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, identity, short_id):
            return Observation(status=down.get(short_id, "UP"), probe_key=PROBE)

    scans = ScanService(service, monitor_settings, checker_factory=Checker)
    tested = {}
    for offset in range(-6, 15):
        day = today + timedelta(days=offset)
        moment = datetime.combine(day, datetime.min.time(), UTC) + timedelta(hours=4)
        set_scan_clock(monkeypatch, lambda moment=moment: moment)
        run = finish(scans, -offset)
        with service.sessions() as session:
            for short_id in session.scalars(
                sa.select(Node.short_id).join(ScanItem).where(ScanItem.scan_run_id == run["id"])
            ):
                tested.setdefault(short_id, []).append(offset)
    assert tested["N000003"] == list(range(-6, 15))
    assert tested["N000001"][:7] == list(range(-6, 1))  # daily until seven failed days
    for short_id, first in (("N000001", 1), ("N000002", -5)):
        weekly = [offset for offset in tested[short_id] if offset >= first]
        assert {b - a for a, b in zip(weekly, weekly[1:], strict=False)} <= {7}
        assert 1 <= len(weekly) <= (15 - first) // 7 + 1
    manual = scans.create(today, manual=True)
    assert manual["node_count"] == 3


def test_small_selected_recheck_passes_full_probe_context(service, monitor_settings):
    source(service, 2)
    contexts = []

    class Checker:
        def set_context(self, **context):
            contexts.append(context["force_full"])

        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, *args):
            return Observation(status="UP", probe_key=PROBE)

    with service.sessions() as session:
        nodes = list(session.scalars(sa.select(Node.id)))
    scans = ScanService(service, monitor_settings, checker_factory=Checker)
    selected = scans.create(manual=True, node_ids=nodes[:1])
    scans.run_shard(selected["id"], 0)
    scans.finalize(selected["id"])
    whole_scope = scans.create(manual=True)
    scans.run_shard(whole_scope["id"], 0)
    assert contexts == [True, False, False]


def test_recent_checks_use_final_outcomes_of_the_last_week(service, monitor_settings):
    source(service)

    class Checker:
        outcomes = []

        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, *args):
            status = self.outcomes.pop(0)
            return Observation(
                status=status, probe_key=PROBE, http_duration_ms=20 if status == "UP" else None
            )

    checker = Checker()
    scans = ScanService(service, monitor_settings, checker_factory=lambda: checker)
    for day, outcomes in ((6, ["UNKNOWN", "UP"]), (5, ["UNKNOWN", "UNKNOWN"])):
        checker.outcomes = outcomes  # A failed first attempt must not count separately.
        finish(scans, day)
    node = Catalog(service, monitor_settings).nodes()["items"][0]["id"]

    def recent():
        return Catalog(service, monitor_settings).node(node)["observations"]

    assert (recent()["success_rate"], recent()["http_p95_ms"]) == (0.5, 20)
    with service.sessions.begin() as session:
        oldest = session.scalars(sa.select(Result).order_by(Result.id)).first()
        session.execute(
            sa.update(Result)
            .where(Result.scan_run_id == oldest.scan_run_id)
            .values(checked_at=datetime.now(UTC) - timedelta(days=8))
        )
    assert recent()["success_rate"] == 0 and recent()["weekly_check"] is False


def test_slow_preflights_keep_the_shard_lease_alive(service, monitor_settings, monkeypatch):
    source(service, 4)
    clock = [datetime.now(UTC)]
    set_scan_clock(monkeypatch, lambda: clock[0])

    class SlowPreflight:
        def preflight(self):
            clock[0] += timedelta(seconds=80)

        def close(self):
            pass

        def check(self, *args):
            return Observation(status="UP", probe_key=PROBE)

    settings = monitor_settings.model_copy(
        update={"check_concurrency": 4, "check_batch_size": 4, "shard_lease_seconds": 180}
    )
    scans = ScanService(service, settings, checker_factory=SlowPreflight)
    run = scans.create()
    assert scans.run_shard(run["id"], 0)["status"] == "COMPLETED"


def test_batch_publication_preserves_each_observation_completion_time(service, monitor_settings):
    source(service, 4)
    completed_at = datetime.now(UTC) - timedelta(minutes=10)

    class Checker:
        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, *args):
            return Observation(status="UP", probe_key=PROBE, checked_at=completed_at)

    settings = monitor_settings.model_copy(update={"check_concurrency": 4, "check_batch_size": 4})
    scans = ScanService(service, settings, checker_factory=Checker)
    finish(scans, 0)
    with service.sessions() as session:
        assert set(session.scalars(sa.select(Result.checked_at))) == {completed_at}
        assert set(session.scalars(sa.select(NodeCurrentStatus.last_success_at))) == {completed_at}


def test_usage_write_failure_does_not_rollback_successful_checks(service, monitor_settings):
    source(service, 4)
    with service.sessions.begin() as session:
        session.execute(
            sa.text("""CREATE FUNCTION reject_usage() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic telemetry storage failure'; END $$""")
        )
        session.execute(
            sa.text(
                "CREATE TRIGGER reject_usage BEFORE INSERT ON usage_events "
                "FOR EACH ROW EXECUTE FUNCTION reject_usage()"
            )
        )

    class Checker:
        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, *args):
            return Observation(status="UP", probe_key=PROBE)

    settings = monitor_settings.model_copy(update={"check_concurrency": 4, "check_batch_size": 4})
    scans = ScanService(service, settings, checker_factory=Checker)
    finish(scans, 0)
    with service.sessions() as session:
        assert session.scalar(sa.select(sa.func.count()).select_from(Result)) == 4
        assert session.scalar(sa.select(sa.func.count()).select_from(NodeCurrentStatus)) == 4
