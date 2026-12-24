"""Atomic publication of a run into current status and daily statistics."""

import re
import time
from contextlib import contextmanager

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from app.database.models import (
    NodeCurrentStatus,
    NodeDailyStats,
    ScanItem,
    ScanRun,
    ScanShard,
    TestResult,
)
from app.database.recovery import reconnect
from app.domain import AssetError
from app.scans.common import TERMINAL, elapsed_ms, now


def _publication_results(run_id, partial):
    results = (
        sa.select(
            TestResult.id,
            TestResult.node_id,
            TestResult.status,
            TestResult.checked_at,
            TestResult.error_code,
            TestResult.exit_ip,
            TestResult.exit_country,
            TestResult.exit_asn,
            TestResult.exit_asn_org,
            TestResult.http_duration_ms,
            TestResult.entry_country,
            TestResult.entry_asn,
            TestResult.probe_key,
            TestResult.measurement_kind,
            TestResult.udp_status,
            TestResult.udp_duration_ms,
            TestResult.udp_exit_ip,
        )
        .join(
            ScanItem,
            sa.and_(
                ScanItem.scan_run_id == TestResult.scan_run_id,
                ScanItem.node_id == TestResult.node_id,
            ),
        )
        .where(TestResult.scan_run_id == run_id, ScanItem.status == "DONE")
        .prefix_with("DISTINCT ON (test_results.node_id)", dialect="postgresql")
        .order_by(TestResult.node_id, TestResult.attempt_no.desc())
    )
    if partial:
        latest = results.subquery()
        results = sa.select(latest).where(latest.c.status.in_(("UP", "DEGRADED")))
    return results.cte("publication").prefix_with("MATERIALIZED")


@contextmanager
def _publication_stage(name, report):
    if report is None:
        yield
        return
    started = time.monotonic()
    report({"stage": name, "status": "started"})
    try:
        yield
    except Exception as error:
        event = {"stage": name, "status": "failed", "elapsed_ms": elapsed_ms(started)}
        sqlstate = getattr(getattr(error, "orig", None), "sqlstate", None)
        if isinstance(sqlstate, str) and re.fullmatch(r"[A-Z0-9]{5}", sqlstate):
            event["sqlstate"] = sqlstate
        report(event)
        raise
    report({"stage": name, "status": "completed", "elapsed_ms": elapsed_ms(started)})


class PublicationMixin:
    @reconnect("scan_finalize")
    def finalize(self, run_id, *, report=None):
        with _publication_stage("transaction", report), self.sessions.begin() as session:
            run = session.scalar(sa.select(ScanRun).where(ScanRun.id == run_id).with_for_update())
            if run is None:
                raise AssetError("SCAN_NOT_FOUND")
            if run.status == "COMPLETED" or run.archived_at is not None:
                return self._run_dto(run)
            shards = session.scalars(
                sa.select(ScanShard).where(ScanShard.scan_run_id == run_id)
            ).all()
            with _publication_stage("read_results", report):
                pending = session.scalar(
                    sa.select(sa.func.count())
                    .select_from(ScanItem)
                    .where(ScanItem.scan_run_id == run_id, ScanItem.status != "DONE")
                )
                incomplete = [s.shard_no for s in shards if s.status != "COMPLETED"]
            if incomplete or pending:
                run.status = (
                    "ENVIRONMENT_ERROR"
                    if any(s.status == "ENVIRONMENT_ERROR" for s in shards)
                    else "PARTIAL"
                )
                run.error_summary = {
                    "incomplete_shards": sorted(incomplete),
                    "pending_items": pending,
                }
                # Positive evidence is never caused by a broken Runner, so confirmed
                # successes become visible now. Failures wait for a complete batch so an
                # environment fault can never publish a batch of DOWN nodes.
                self._publish(session, run, partial=True, report=report)
                return self._run_dto(run)
            # Runner summaries only aggregate completed batches: mark it before publishing.
            run.status, run.error_summary = "COMPLETED", {}
            run.finished_at = run.finished_at or now()
            self._publish(session, run, partial=False, report=report)
            return self._run_dto(run)

    def _publish(self, session, run, *, partial, report=None):
        results = _publication_results(run.id, partial)
        with _publication_stage("classification_lock", report):
            session.execute(
                sa.text("SELECT pg_advisory_xact_lock(hashtext('nodema_shared_credentials'))")
            )
        with _publication_stage("write_status_and_daily_stats", report):
            session.flush()
            count, invalid = self._write_observations(session, run.scan_date, results.c)
            if invalid or (not partial and count != run.node_count):
                raise AssetError("SCAN_RESULT_MISSING")
            if not count:
                return
        with _publication_stage("refresh_runner_summaries", report):
            ids = (
                sa.select(sa.func.array_agg(results.c.node_id))
                if partial
                else sa.select(sa.func.array_agg(ScanItem.node_id)).where(
                    ScanItem.scan_run_id == run.id
                )
            )
            session.execute(
                sa.select(sa.func.nodema_refresh_runner_summaries(ids.scalar_subquery()))
            )
        # Exit countries just changed: relay entries may now qualify as airport nodes.
        with _publication_stage("classify_shared_credentials", report):
            session.execute(sa.text("SELECT nodema_mark_shared_credentials()"))
        with _publication_stage("assign_names", report):
            session.execute(sa.text("SELECT nodema_assign_names()"))

    def _write_observations(self, session, scan_date, result):
        success = result.status.in_(("UP", "DEGRADED"))
        failure = result.status == "DOWN"
        current = {
            "node_id": result.node_id,
            "status": result.status,
            "last_checked_at": result.checked_at,
            "last_success_at": sa.case((success, result.checked_at)),
            "last_error_code": result.error_code,
            "consecutive_failures": sa.cast(failure, sa.Integer),
            "last_result_id": result.id,
            "last_exit_ip": result.exit_ip,
            "exit_observed_at": sa.case((success & (result.exit_ip != ""), result.checked_at)),
            "last_exit_country": result.exit_country,
            "last_exit_asn": result.exit_asn,
            "last_exit_asn_org": result.exit_asn_org,
            "last_http_duration_ms": result.http_duration_ms,
            "success_http_ms": sa.case((success, result.http_duration_ms)),
            "success_http_at": sa.case(
                (success & result.http_duration_ms.is_not(None), result.checked_at)
            ),
            "entry_country": result.entry_country,
            "entry_asn": result.entry_asn,
            "probe_key": result.probe_key,
            "measurement_kind": result.measurement_kind,
            "next_full_check_at": sa.null(),
            "udp_status": result.udp_status,
            "udp_duration_ms": result.udp_duration_ms,
            "udp_exit_ip": result.udp_exit_ip,
            "udp_checked_at": sa.case((result.udp_status != "", result.checked_at)),
            "udp_success_at": sa.case((result.udp_status == "SUCCESS", result.checked_at)),
        }
        statement = insert(NodeCurrentStatus).from_select(
            list(current), sa.select(*current.values()).order_by(result.node_id)
        )
        excluded = statement.excluded
        updates = {key: excluded[key] for key in current if key != "node_id"}
        updates["last_success_at"] = sa.func.coalesce(
            excluded.last_success_at, NodeCurrentStatus.last_success_at
        )
        updates["udp_success_at"] = sa.func.coalesce(
            excluded.udp_success_at, NodeCurrentStatus.udp_success_at
        )
        same_probe = excluded.probe_key == NodeCurrentStatus.probe_key
        skipped = (excluded.measurement_kind == "SKIPPED") & same_probe
        failures = sa.case(
            (skipped, NodeCurrentStatus.consecutive_failures),
            (
                excluded.status == "DOWN",
                sa.case((same_probe, NodeCurrentStatus.consecutive_failures + 1), else_=1),
            ),
            else_=0,
        )
        updates["consecutive_failures"] = failures
        hours = sa.func.least(
            self.settings.failure_cooldown_max_hours,
            self.settings.failure_cooldown_base_hours
            * sa.func.power(
                2, sa.func.least(30, failures - self.settings.failure_cooldown_threshold)
            ),
        )
        updates["next_full_check_at"] = sa.case(
            (skipped, NodeCurrentStatus.next_full_check_at),
            (
                sa.and_(
                    self.settings.failure_cooldown_enabled,
                    excluded.status == "DOWN",
                    failures >= self.settings.failure_cooldown_threshold,
                ),
                excluded.last_checked_at + hours * sa.text("INTERVAL '1 hour'"),
            ),
            else_=None,
        )
        for key in (
            "last_exit_ip",
            "exit_observed_at",
            "last_exit_country",
            "last_exit_asn",
            "last_exit_asn_org",
            "last_http_duration_ms",
            "success_http_ms",
            "success_http_at",
            "entry_country",
            "entry_asn",
        ):
            # Preserve historical identity on fallback or missing fields for the
            # same IP. Never attach the old IP's country/ASN to a newly seen IP.
            updates[key] = sa.func.coalesce(excluded[key], getattr(NodeCurrentStatus, key))
        new_exit = sa.and_(
            excluded.last_exit_ip.is_not(None),
            excluded.last_exit_ip.is_distinct_from(NodeCurrentStatus.last_exit_ip),
        )
        for key in ("last_exit_country", "last_exit_asn", "last_exit_asn_org"):
            changed = new_exit
            if key == "last_exit_asn_org":
                changed = sa.or_(
                    new_exit,
                    sa.and_(
                        excluded.last_exit_asn.is_not(None),
                        excluded.last_exit_asn.is_distinct_from(NodeCurrentStatus.last_exit_asn),
                    ),
                )
            updates[key] = sa.case((changed, excluded[key]), else_=updates[key])
        write_status = statement.on_conflict_do_update(
            index_elements=[NodeCurrentStatus.node_id],
            set_=updates,
            where=NodeCurrentStatus.last_checked_at < excluded.last_checked_at,
        ).cte("write_status")
        daily = {
            "node_id": result.node_id,
            "stat_date": sa.literal(scan_date),
            "scheduled_count": sa.literal(1),
            "successful_count": sa.cast(success, sa.Integer),
            "failed_count": sa.cast(failure, sa.Integer),
            "availability_ratio": sa.case((success, 1), (failure, 0)),
            "avg_http_duration_ms": result.http_duration_ms,
        }
        stats = insert(NodeDailyStats).from_select(
            list(daily), sa.select(*daily.values()).order_by(result.node_id)
        )
        # Several runs (or a partial then complete publication) can touch one day.
        # GREATEST keeps it idempotent and a day with any success stays available.
        merged = {
            key: sa.func.greatest(getattr(NodeDailyStats, key), stats.excluded[key])
            for key in ("scheduled_count", "successful_count", "failed_count")
        }
        ok, bad = merged["successful_count"], merged["failed_count"]
        merged["availability_ratio"] = sa.case(
            (ok + bad > 0, sa.cast(ok, sa.Numeric) / (ok + bad)), else_=None
        )
        merged["avg_http_duration_ms"] = sa.func.coalesce(
            stats.excluded.avg_http_duration_ms, NodeDailyStats.avg_http_duration_ms
        )
        write_daily = stats.on_conflict_do_update(
            index_elements=[NodeDailyStats.node_id, NodeDailyStats.stat_date],
            set_=merged,
        ).cte("write_daily")
        return session.execute(
            sa.select(
                sa.func.count(result.node_id),
                sa.func.count().filter(result.status.not_in(TERMINAL)),
            ).add_cte(write_status, write_daily)
        ).one()
