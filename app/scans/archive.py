"""Retention: archive finished runs and delete expired history in small batches."""

from datetime import timedelta
from zoneinfo import ZoneInfo

import sqlalchemy as sa

from app.database.models import (
    CatalogState,
    Node,
    NodeDailyStats,
    ScanItem,
    ScanRun,
    ScanShard,
    TestResult,
    UsageEvent,
)
from app.scans.common import now

# Storage per enabled node per day, measured on synthetic 20k-node data plus headroom
# for real results' GeoIP/probe metadata: test result + scan item, and a daily stats row.
DETAIL_BYTES = 1100
STATS_BYTES = 150
HISTORY_DELETE_BATCH_SIZE = 2000


class ArchiveMixin:
    def retention_days(self) -> tuple[int, int]:
        """(detail, stats) days that fit the storage budgets for the current library.

        Each enabled node adds about DETAIL_BYTES of per-test detail and STATS_BYTES of
        daily statistics per day; large libraries keep fewer days, never less than the
        7 days quality grading reads (detail) or 30 days (stats).
        """
        with self.sessions() as session:
            nodes = session.scalar(sa.select(sa.func.count()).where(Node.enabled.is_(True))) or 0
        mb = 1024 * 1024
        detail_cap = self.settings.detail_storage_budget_mb * mb // max(1, nodes * DETAIL_BYTES)
        stats_cap = self.settings.stats_storage_budget_mb * mb // max(1, nodes * STATS_BYTES)
        return (
            max(7, min(self.settings.detail_retention_days, detail_cap)),
            max(30, min(self.settings.stats_retention_days, stats_cap)),
        )

    def _delete_history_batches(self, statement):
        count = 0
        while True:
            with self.sessions.begin() as session:
                deleted = session.execute(
                    statement.execution_options(synchronize_session=False)
                ).rowcount
            count += deleted
            if deleted < HISTORY_DELETE_BATCH_SIZE:
                return count

    def cleanup(self):
        at = now()
        detail_days, stats_days = self.retention_days()
        raw_cutoff = at - timedelta(days=detail_days)
        local_day = at.astimezone(ZoneInfo(self.settings.scan_timezone)).date()
        day_cutoff = local_day - timedelta(days=detail_days - 1)
        total = {
            "detail_retention_days": detail_days,
            "stats_retention_days": stats_days,
            "deleted_results": 0,
            "deleted_daily_stats": 0,
            "archived_runs": 0,
            "deleted_scan_items": 0,
            "deleted_scan_shards": 0,
        }
        with self.sessions.begin() as session:
            state = session.get(CatalogState, 1, with_for_update=True)
            state.closed_before = max(state.closed_before or day_cutoff, day_cutoff)
        expired_results = (
            sa.select(TestResult.id)
            .where(
                TestResult.checked_at < raw_cutoff,
                sa.exists(
                    sa.select(ScanRun.id).where(
                        ScanRun.id == TestResult.scan_run_id, ScanRun.status == "COMPLETED"
                    )
                ),
            )
            .order_by(TestResult.checked_at, TestResult.id)
            .limit(HISTORY_DELETE_BATCH_SIZE)
        )
        total["deleted_results"] = self._delete_history_batches(
            sa.delete(TestResult).where(TestResult.id.in_(expired_results))
        )
        daily_key = (NodeDailyStats.stat_date, NodeDailyStats.node_id)
        expired_stats = (
            sa.select(*daily_key)
            .where(NodeDailyStats.stat_date < local_day - timedelta(days=stats_days - 1))
            .order_by(*daily_key)
            .limit(HISTORY_DELETE_BATCH_SIZE)
        )
        total["deleted_daily_stats"] = self._delete_history_batches(
            sa.delete(NodeDailyStats).where(sa.tuple_(*daily_key).in_(expired_stats))
        )
        while True:
            with self.sessions.begin() as session:
                active = sa.exists(
                    sa.select(ScanShard.shard_no).where(
                        ScanShard.scan_run_id == ScanRun.id, ScanShard.lease_until > at
                    )
                )
                recent = sa.exists(
                    sa.select(TestResult.id).where(
                        TestResult.scan_run_id == ScanRun.id, TestResult.checked_at >= raw_cutoff
                    )
                )
                runs = session.scalars(
                    sa.select(ScanRun)
                    .where(
                        ScanRun.archived_at.is_(None),
                        ScanRun.scan_date < day_cutoff,
                        sa.func.coalesce(ScanRun.finished_at, ScanRun.started_at) < raw_cutoff,
                        ~active,
                        ~recent,
                    )
                    .order_by(ScanRun.scan_date, ScanRun.id)
                    .limit(1)
                    .with_for_update(skip_locked=True)
                ).all()
                if not runs:
                    break
                for run in runs:
                    # All writers lock the parent before the shard; no new claim can enter here.
                    shards = session.scalars(
                        sa.select(ScanShard)
                        .where(ScanShard.scan_run_id == run.id)
                        .with_for_update()
                    ).all()
                    if any(s.lease_until and s.lease_until > now() for s in shards):
                        continue
                    items = dict(
                        session.execute(
                            sa.select(ScanItem.status, sa.func.count())
                            .where(ScanItem.scan_run_id == run.id)
                            .group_by(ScanItem.status)
                        ).all()
                    )
                    statuses = {}
                    for shard in shards:
                        statuses[shard.status] = statuses.get(shard.status, 0) + 1
                    run.archive_summary = {
                        "items": items,
                        "shards": statuses,
                        "node_count": run.node_count,
                        "shard_count": run.shard_count,
                    }
                    run.archived_at = at
                    total["deleted_results"] += session.execute(
                        sa.delete(TestResult).where(TestResult.scan_run_id == run.id)
                    ).rowcount
                    total["deleted_scan_items"] += session.execute(
                        sa.delete(ScanItem).where(ScanItem.scan_run_id == run.id)
                    ).rowcount
                    # Keep numeric usage history, detach its expiring shard detail FK.
                    session.execute(
                        sa.update(UsageEvent)
                        .where(UsageEvent.scan_run_id == run.id)
                        .values(shard_no=None)
                    )
                    total["deleted_scan_shards"] += session.execute(
                        sa.delete(ScanShard).where(ScanShard.scan_run_id == run.id)
                    ).rowcount
                    total["archived_runs"] += 1
        return total
