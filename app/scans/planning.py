"""Daily, supplemental and manual snapshots, and the runs that execute them."""

import hashlib
import hmac
import json
import math
import time
from datetime import date, timedelta
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import ARRAY, insert

from app.database.models import (
    AppSettings,
    CatalogState,
    Node,
    ScanItem,
    ScanRequest,
    ScanRun,
    ScanShard,
)
from app.domain import AssetError
from app.scans.common import now, scope_clause


class PlanningMixin:
    def create(self, scan_date: date | None = None, *, scope="ALL", manual=False, node_ids=None):
        """Daily/supplemental runs test each node once per day (nodes failing for a week:
        once per week); manual runs always retest.

        Manual runs skip only nodes still pending in another unfinished batch.
        """
        scope_filter = scope_clause(scope)
        scan_date = scan_date or now().astimezone(ZoneInfo(self.settings.scan_timezone)).date()
        lock = int.from_bytes(
            hashlib.sha256(f"nodema-scan:{scan_date}".encode()).digest()[:8], "big", signed=True
        )
        with self.sessions.begin() as session:
            session.execute(sa.select(sa.func.pg_advisory_xact_lock(lock)))
            existing = session.scalars(
                sa.select(ScanRun)
                .where(ScanRun.scan_date == scan_date, ScanRun.kind != "MANUAL")
                .order_by(ScanRun.started_at, ScanRun.id)
            ).all()
            cutoff = session.scalar(
                sa.select(CatalogState.closed_before)
                .where(CatalogState.id == 1)
                .with_for_update(read=True)
            )
            if cutoff is not None and scan_date < cutoff:
                if existing:
                    return self._run_dto(existing[-1])
                raise AssetError("SCAN_DATE_ARCHIVED")
            # Never change a running snapshot. Reserve each node once per calendar day,
            # including nodes in failed/unfinished runs, which will be resumed separately.
            if manual:
                reserved = sa.exists(
                    sa.select(ScanItem.node_id)
                    .join(ScanRun)
                    .where(
                        ScanItem.node_id == Node.id,
                        ScanItem.status != "DONE",
                        ScanRun.status != "COMPLETED",
                        ScanRun.archived_at.is_(None),
                    )
                )
            else:
                reserved = sa.exists(
                    sa.select(ScanItem.node_id)
                    .join(ScanRun)
                    .where(ScanItem.node_id == Node.id, ScanRun.scan_date == scan_date)
                )
            rows = session.execute(
                sa.select(
                    Node.id, Node.fingerprint, Node.server_host, Node.server_port, Node.protocol
                )
                .where(
                    Node.enabled.is_(True),
                    scope_filter,
                    ~reserved,
                    sa.true() if manual else sa.func.nodema_check_due(Node.id, scan_date),
                    # One array parameter, so tens of thousands of ids stay one bind value.
                    Node.id == sa.any_(sa.literal(node_ids, type_=ARRAY(sa.Uuid)))
                    if node_ids
                    else sa.true(),
                )
                .order_by(Node.fingerprint)
            ).all()
            if existing and not rows and not manual:
                return self._run_dto(
                    next((r for r in existing if r.status != "COMPLETED"), existing[-1])
                )
            # Large libraries get bigger shards instead of hundreds of tiny Actions
            # jobs (each job spends about a minute on setup).
            shard_size = max(
                self.settings.shard_size, math.ceil(len(rows) / self.settings.max_shards)
            )
            count = math.ceil(len(rows) / shard_size)
            run = ScanRun(
                id=uuid4(),
                scan_date=scan_date,
                kind="MANUAL" if manual else "SUPPLEMENTAL" if existing else "DAILY",
                scope=scope,
                force_full=bool(manual and node_ids and len(set(node_ids)) <= 50),
                status="PENDING" if rows else "COMPLETED",
                node_count=len(rows),
                shard_count=count,
                finished_at=None if rows else now(),
            )
            session.add(run)
            session.flush()
            items, sizes = [], [0] * count
            groups = {}
            for node_id, _fingerprint, host, port, protocol in rows:
                key = hmac.digest(
                    self.assets.fingerprint_key,
                    b"nodema:shard:endpoint:v2\0"
                    + json.dumps(
                        [host, port, "UDP" if protocol == "hysteria2" else "TCP"],
                        separators=(",", ":"),
                    ).encode(),
                    "sha256",
                )
                groups.setdefault(key, []).append(node_id)
            # Keep shared endpoints together, split very large groups, and balance
            # deterministically. Credentials never affect grouping or reachability.
            for key in sorted(groups, key=lambda key: (-len(groups[key]), key)):
                group = groups[key]
                for offset in range(0, len(group), shard_size):
                    shard = min(range(count), key=lambda index: (sizes[index], index))
                    chunk = group[offset : offset + shard_size]
                    items.extend(
                        {"scan_run_id": run.id, "node_id": node_id, "shard_no": shard}
                        for node_id in chunk
                    )
                    sizes[shard] += len(chunk)
            if count:
                session.execute(
                    insert(ScanShard),
                    [
                        {
                            "scan_run_id": run.id,
                            "shard_no": i,
                            "planned_count": size,
                            "status": "PENDING" if size else "COMPLETED",
                        }
                        for i, size in enumerate(sizes)
                    ],
                )
                for offset in range(0, len(items), 500):
                    session.execute(insert(ScanItem), items[offset : offset + 500])
            return self._run_dto(run)

    def daily_settings(self):
        with self.sessions() as session:
            row = session.get(AppSettings, 1)
            if row is None:
                return True, "SELF_HOSTED"
            return row.daily_scan_enabled, row.daily_scan_scope

    @staticmethod
    def _run_dto(run):
        return {
            key: getattr(run, key)
            for key in (
                "id",
                "scan_date",
                "kind",
                "status",
                "node_count",
                "shard_count",
                "started_at",
                "finished_at",
                "error_summary",
                "archived_at",
                "archive_summary",
                "scope",
            )
        }

    def list(self):
        with self.sessions() as session:
            return [
                self._run_dto(r)
                for r in session.scalars(
                    sa.select(ScanRun)
                    .order_by(ScanRun.scan_date.desc(), ScanRun.started_at.desc())
                    .limit(100)
                )
            ]

    def get(self, run_id):
        with self.sessions() as session:
            run = session.get(ScanRun, run_id)
            if run is None:
                raise AssetError("SCAN_NOT_FOUND")
            result = self._run_dto(run)
            result["shards"] = [
                {
                    key: getattr(s, key)
                    for key in (
                        "shard_no",
                        "status",
                        "planned_count",
                        "completed_count",
                        "failed_count",
                        "last_heartbeat_at",
                        "started_at",
                        "finished_at",
                        "error_summary",
                    )
                }
                for s in session.scalars(
                    sa.select(ScanShard)
                    .where(ScanShard.scan_run_id == run_id)
                    .order_by(ScanShard.shard_no)
                )
            ]
            result["items"] = dict(
                session.execute(
                    sa.select(ScanItem.status, sa.func.count())
                    .where(ScanItem.scan_run_id == run_id)
                    .group_by(ScanItem.status)
                ).all()
            )
            if run.archived_at is not None:
                result["items"] = run.archive_summary.get("items", {})
            return result

    def request(self, scope="ALL", node_ids=None):
        """Persist a test request (a scope, or specific nodes); the next run consumes it."""
        scope_clause(scope)
        chunks = [None]
        if node_ids is not None:
            node_ids = sorted({UUID(str(value)) for value in node_ids})
            if not node_ids:
                raise AssetError("INVALID_SELECTION")
            # One row holds at most 5000 nodes; the next run merges every row.
            chunks = [node_ids[i : i + 5000] for i in range(0, len(node_ids), 5000)]
        with self.sessions.begin() as session:
            rows = [ScanRequest(id=uuid4(), scope=scope, node_ids=chunk) for chunk in chunks]
            session.add_all(rows)
            session.flush()
            return {"id": rows[0].id, "scope": scope, "nodes": len(node_ids or [])}

    def consume_requests(self, scan_date=None):
        """Turn every pending request into MANUAL runs: one per requested scope (ALL
        subsumes the others) plus one run for all explicitly selected nodes.

        GitHub keeps one pending run per concurrency group, so a dispatch input can be
        lost; persisted requests are never lost.
        """
        with self.sessions() as session:
            pending = session.scalars(
                sa.select(ScanRequest)
                .where(ScanRequest.consumed_at.is_(None))
                .order_by(ScanRequest.requested_at)
            ).all()
            scopes = {row.scope for row in pending if not row.node_ids}
            selected = {node for row in pending if row.node_ids for node in row.node_ids}
            ids = [row.id for row in pending]
        if not ids:
            return []
        targets = ["ALL"] if "ALL" in scopes else sorted(scopes)
        runs = {scope: self.create(scan_date, scope=scope, manual=True) for scope in targets}
        if selected:
            runs["NODES"] = self.create(
                scan_date, scope="ALL", manual=True, node_ids=sorted(selected)
            )
        with self.sessions.begin() as session:
            for row in session.scalars(
                sa.select(ScanRequest).where(ScanRequest.id.in_(ids)).with_for_update()
            ):
                key = "NODES" if row.node_ids else ("ALL" if "ALL" in runs else row.scope)
                row.consumed_at, row.scan_run_id = now(), runs[key]["id"]
        return list(runs.values())

    def plan(self, run_id=None, scan_date=None, *, scope="ALL", manual=False, run=None):
        """Plan every unfinished run that the serialized Actions pipeline can resume."""
        if run is None:
            run = self.get(run_id) if run_id else self.create(scan_date, scope=scope, manual=manual)
        if run.get("archived_at") is not None:
            raise AssetError("SCAN_ARCHIVED")
        with self.sessions() as session:
            query = sa.select(ScanRun).where(
                ScanRun.status != "COMPLETED", ScanRun.archived_at.is_(None)
            )
            if run_id:
                query = query.where(ScanRun.id == run_id)
            else:
                # Don't revive historical batches beyond raw-result retention.
                query = query.where(
                    ScanRun.scan_date
                    >= run["scan_date"] - timedelta(days=self.settings.detail_retention_days - 1),
                    ScanRun.scan_date <= run["scan_date"],
                )
            ids = list(
                session.scalars(
                    query.with_only_columns(ScanRun.id).order_by(
                        ScanRun.scan_date, ScanRun.started_at, ScanRun.id
                    )
                )
            )
        runs = [self.get(run_id) for run_id in ids]
        tasks = [
            {"run_id": str(r["id"]), "shard": s["shard_no"]}
            for r in runs
            for s in r["shards"]
            if s["status"] != "COMPLETED"
        ]
        # Normally one shard per job; cap matrix expansion at GitHub's 256 jobs.
        size = max(1, math.ceil(len(tasks) / 256))
        workers = [tasks[i : i + size] for i in range(0, len(tasks), size)]
        return {**run, "runs": runs, "workers": workers}

    def recovery_workers(self, run_ids, *, wait_seconds=0):
        """Resume only unfinished shards of this dispatch once their leases allow it."""
        deadline = time.monotonic() + wait_seconds
        query = (
            sa.select(ScanShard.scan_run_id, ScanShard.shard_no, ScanShard.lease_until)
            .join(ScanRun, ScanRun.id == ScanShard.scan_run_id)
            .where(
                ScanRun.id.in_(run_ids),
                ScanRun.archived_at.is_(None),
                ScanRun.status != "COMPLETED",
                ScanShard.status != "COMPLETED",
            )
            .order_by(ScanRun.scan_date, ScanRun.id, ScanShard.shard_no)
        )
        while True:
            with self.sessions() as session:
                rows = session.execute(query).all()
            at = now()
            active = [until for _, _, until in rows if until and until > at]
            remaining = deadline - time.monotonic()
            if not active or remaining <= 0:
                break
            time.sleep(min(15, remaining, (min(active) - at).total_seconds()))
        tasks = [
            {"run_id": str(run_id), "shard": shard}
            for run_id, shard, until in rows
            if until is None or until <= at
        ]
        size = max(1, math.ceil(len(tasks) / 256))
        return [tasks[i : i + size] for i in range(0, len(tasks), size)]
