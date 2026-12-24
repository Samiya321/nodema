"""Leased, resumable execution of one shard."""

import json
import logging
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import timedelta
from queue import Queue
from uuid import UUID, uuid4

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from app.checker.batch import ListenerPool
from app.checker.health import GLOBAL_ENVIRONMENT_ERRORS, HealthChecker
from app.checker.precheck import EndpointCache
from app.database.models import (
    Node,
    NodeCurrentStatus,
    ScanItem,
    ScanRun,
    ScanShard,
    TestResult,
)
from app.domain import AssetError
from app.scans.batching import Batching
from app.scans.common import TERMINAL, now


class ExecutionMixin:
    def _owned(self, session, run_id, shard_no, owner):
        run = session.scalar(
            sa.select(ScanRun).where(ScanRun.id == run_id).with_for_update(read=True)
        )
        if run is None or run.archived_at is not None:
            raise AssetError("SCAN_ARCHIVED" if run else "SCAN_NOT_FOUND")
        shard = session.scalar(
            sa.select(ScanShard)
            .where(ScanShard.scan_run_id == run_id, ScanShard.shard_no == shard_no)
            .with_for_update()
        )
        if shard is None:
            raise AssetError("SHARD_NOT_FOUND")
        if shard.lease_owner != owner or shard.lease_until is None or shard.lease_until <= now():
            raise AssetError("SHARD_LEASE_LOST")
        shard.last_heartbeat_at = now()
        shard.lease_until = now() + timedelta(seconds=self.settings.shard_lease_seconds)
        return shard, run

    def claim(self, run_id, shard_no, owner):
        with self.sessions.begin() as session:
            run = session.scalar(sa.select(ScanRun).where(ScanRun.id == run_id).with_for_update())
            if run is None or run.archived_at is not None:
                raise AssetError("SCAN_ARCHIVED" if run else "SCAN_NOT_FOUND")
            shard = session.scalar(
                sa.select(ScanShard)
                .where(ScanShard.scan_run_id == run_id, ScanShard.shard_no == shard_no)
                .with_for_update()
            )
            if shard is None:
                raise AssetError("SHARD_NOT_FOUND")
            if shard.status == "COMPLETED":
                return False
            if shard.lease_owner is not None and shard.lease_until and shard.lease_until > now():
                raise AssetError("SHARD_BUSY")
            shard.status, shard.lease_owner = "RUNNING", owner
            shard.lease_until = now() + timedelta(seconds=self.settings.shard_lease_seconds)
            shard.last_heartbeat_at = now()
            shard.started_at = shard.started_at or now()
            shard.error_summary = {}
            session.execute(
                sa.update(ScanRun)
                .where(ScanRun.id == run_id)
                .values(status="RUNNING", finished_at=None)
            )
            return True

    def _record_many(self, run_id, shard_no, owner, records, usage=None):
        with self.sessions.begin() as session:
            shard, _ = self._owned(session, run_id, shard_no, owner)
            items = {
                item.node_id: item
                for item in session.scalars(
                    sa.select(ScanItem)
                    .where(
                        ScanItem.scan_run_id == run_id,
                        ScanItem.node_id.in_([r[0] for r in records]),
                    )
                    .with_for_update()
                )
            }
            values = []
            for node_id, attempt, result, terminal in records:
                item = items.get(node_id)
                if item is None or item.attempts != attempt or item.status == "DONE":
                    raise AssetError("ATTEMPT_CONFLICT")
                values.append(
                    dict(
                        scan_run_id=run_id,
                        node_id=node_id,
                        attempt_no=attempt,
                        checked_at=result.checked_at or now(),
                        **result.values(),
                    )
                )
                item.last_error_code, item.updated_at = result.error_code, now()
                item.status = "DONE" if terminal else "RETRYABLE"
                if terminal:
                    shard.completed_count += 1
                    shard.failed_count += int(result.status == "DOWN")
            if values:
                session.execute(
                    insert(TestResult)
                    .values(values)
                    .on_conflict_do_nothing(
                        index_elements=[
                            TestResult.scan_run_id,
                            TestResult.node_id,
                            TestResult.attempt_no,
                        ]
                    )
                )
            if usage is not None:
                from app.ops.usage import snapshot_event

                try:
                    with session.begin_nested():
                        snapshot_event(session, owner, "CHECK", **usage)
                except Exception:
                    logging.getLogger("nodema.usage").warning("USAGE_WRITE_FAILED")

    def _reserve(self, run_id, shard_no, owner, ids):
        with self.sessions.begin() as session:
            _, run = self._owned(session, run_id, shard_no, owner)
            attempts = dict(
                session.execute(
                    sa.update(ScanItem)
                    .where(
                        ScanItem.scan_run_id == run_id,
                        ScanItem.node_id.in_(ids),
                        ScanItem.status != "DONE",
                    )
                    .values(attempts=ScanItem.attempts + 1, updated_at=now())
                    .returning(ScanItem.node_id, ScanItem.attempts)
                ).all()
            )
            rows = session.execute(
                sa.select(Node, NodeCurrentStatus)
                .outerjoin(NodeCurrentStatus, Node.id == NodeCurrentStatus.node_id)
                .where(Node.id.in_(attempts))
            )
            jobs = []
            recent = now() - timedelta(hours=self.settings.freshness_hours)
            for node, current in rows:
                identity = json.loads(bytes(node.config_data))
                context = dict(
                    round_id=str(run_id),
                    force_full=run.force_full,
                    next_full_check_at=current.next_full_check_at if current else None,
                    probe_key=current.probe_key if current else None,
                    retry_echo_timeout=bool(
                        current
                        and current.status in ("UP", "DEGRADED")
                        and current.last_success_at
                        and current.last_success_at >= recent
                        and attempts[node.id] == 1
                    ),
                )
                jobs.append((node.id, attempts[node.id], identity, node.short_id, context))
            return sorted(jobs, key=lambda job: str(job[0]))

    def _classify(self, result, final, breaker):
        """Return (terminal, abort_code) for one observation.

        Runner-wide failures abort immediately; isolated per-node runtime/DNS errors are
        retried once and then stored as UNKNOWN instead of discarding the whole shard.
        """
        if result.status == "ENVIRONMENT_ERROR" and result.error_code == "MIHOMO_BATCH_CRASHED":
            # One shared runtime died: its nodes are retried in a new batch, not judged.
            if not final:
                return False, None
            result.status = "UNKNOWN"
            return True, None
        if result.status == "ENVIRONMENT_ERROR":
            code = result.error_code or "CHECK_ENVIRONMENT_ERROR"
            breaker["streak"] += 1
            if (
                code in GLOBAL_ENVIRONMENT_ERRORS
                or breaker["streak"] >= self.settings.environment_error_limit
            ):
                return False, code
            if not final:
                return False, None
            result.status = "UNKNOWN"
            return True, None
        breaker["streak"] = 0
        failed = result.status == "UNKNOWN" and result.measurement_kind != "SKIPPED"
        if failed and final:
            result.status = "DOWN"
        return result.status in TERMINAL and not (failed and not final), None

    def _pass(
        self,
        run_id,
        shard_no,
        owner,
        ids,
        executor,
        check,
        counts,
        usage,
        breaker,
        final,
        batching=None,
    ):
        """Keep every worker busy (no per-batch barrier); persist results in small chunks.

        With batching, workers first prepare nodes (DNS, TCP, cooldown); prepared nodes
        are loaded batching.size at a time into a shared runtime and probed there.
        """
        window = max(1, executor._max_workers) * 2
        queue, futures, records, pending = list(ids), set(), [], []
        preparing, prepared = set(), []
        heartbeat = flushed = time.monotonic()

        def flush():
            nonlocal flushed, heartbeat
            if records:
                self._record_many(run_id, shard_no, owner, list(records), usage("RUNNING"))
                records.clear()
                heartbeat = time.monotonic()
            flushed = time.monotonic()

        abort = None
        while (queue or futures or prepared) and abort is None:
            while queue and len(futures) < window:
                chunk = queue[: self.settings.check_batch_size]
                del queue[: len(chunk)]
                jobs = self._reserve(run_id, shard_no, owner, chunk)
                if batching:
                    submitted = {executor.submit(batching.prepare, job) for job in jobs}
                    preparing |= submitted
                    futures |= submitted
                else:
                    futures |= {executor.submit(check, job) for job in jobs}
            while prepared and (len(prepared) >= batching.size or not (queue or preparing)):
                # Results already in hand are saved before a load that may wait for a slot.
                flush()
                futures |= batching.dispatch(prepared[: batching.size], executor)
                prepared = prepared[batching.size :]
            if not futures:
                continue
            done, futures = wait(futures, timeout=2, return_when=FIRST_COMPLETED)
            for future in done:
                outcome = future.result()
                preparing.discard(future)
                if batching:
                    if outcome[0] == "ready":
                        prepared.append(outcome[1:])
                        continue
                    outcome = outcome[1:]
                node_id, attempt, result = outcome
                counts["check_count"] += 1
                counts["check_duration_ms"] += result.check_duration_ms
                counts["timeout_checks"] += int(bool(result.timeout_stages))
                terminal, code = self._classify(result, final, breaker)
                abort = abort or code
                records.append((node_id, attempt, result, terminal))
                if not terminal:
                    pending.append(node_id)
            # Commit promptly (at most ~1 s late) so a killed Runner loses little work.
            if records and (
                len(records) >= self.settings.check_batch_size or time.monotonic() - flushed >= 1
            ):
                flush()
            if time.monotonic() - heartbeat >= 10:
                with self.sessions.begin() as session:
                    self._owned(session, run_id, shard_no, owner)
                heartbeat = time.monotonic()
        if abort is not None:
            # Let in-flight checks finish so their attempts are recorded consistently.
            for future in futures:
                outcome = future.result()
                if batching:
                    if outcome[0] == "ready":
                        prepared.append(outcome[1:])
                        continue
                    outcome = outcome[1:]
                node_id, attempt, result = outcome
                records.append((node_id, attempt, result, False))
            # Prepared but never probed: recorded as not terminal, retried later.
            for node_id, attempt, result, _ready, _short_id in prepared:
                result.status, result.error_code = "ENVIRONMENT_ERROR", abort
                result.checked_at = result.checked_at or now()
                result.check_duration_ms = result.check_duration_ms or 0
                records.append((node_id, attempt, result, False))
        flush()
        if abort is not None:
            raise AssetError(abort)
        return pending

    def run_shard(self, run_id: UUID, shard_no: int):
        owner = uuid4()
        if not self.claim(run_id, shard_no, owner):
            return {"status": "COMPLETED", "skipped": True}
        from app.ops.usage import COUNTERS, Usage

        started_at, outcome = now(), "ENVIRONMENT_ERROR"
        counts = {"check_count": 0, "check_duration_ms": 0, "timeout_checks": 0}
        checkers, available = [], Queue()
        cache = EndpointCache(self.settings)
        pool = batching = None

        def usage(status):
            metrics = dict(counts)
            for checker in checkers:
                for source in (
                    getattr(checker, "metrics", {}),
                    getattr(getattr(checker, "echo", None), "metrics", {}),
                    getattr(getattr(checker, "runtime", None), "metrics", {}),
                ):
                    for key, value in source.items():
                        if key in COUNTERS:
                            metrics[key] = metrics.get(key, 0) + value
            caches = {id(cache): cache}
            caches.update(
                {
                    id(checker.cache): checker.cache
                    for checker in checkers
                    if hasattr(checker, "cache")
                }
            )
            for shared in caches.values():
                for key, value in shared.metrics.items():
                    metrics[key] = metrics.get(key, 0) + value
            return dict(
                started_at=started_at,
                scan_run_id=run_id,
                shard_no=shard_no,
                outcome=status,
                **metrics,
            )

        def check(job):
            checker = available.get()
            try:
                node_id, attempt, identity, short_id, context = job
                if hasattr(checker, "set_context"):
                    checker.set_context(**context)
                started = time.monotonic()
                result = checker.check(identity, short_id)
                result.checked_at = result.checked_at or now()
                if result.check_duration_ms is None:
                    result.check_duration_ms = max(0, round((time.monotonic() - started) * 1000))
                return node_id, attempt, result
            finally:
                available.put(checker)

        Usage(self.sessions).best_effort(owner, "CHECK", **usage("RUNNING"))
        try:
            with self.sessions() as session:
                self.assets._verify_keys(session)
                ids = list(
                    session.scalars(
                        sa.select(ScanItem.node_id)
                        .where(
                            ScanItem.scan_run_id == run_id,
                            ScanItem.shard_no == shard_no,
                            ScanItem.status != "DONE",
                        )
                        .order_by(ScanItem.node_id)
                    )
                )
            concurrency = min(self.settings.check_concurrency, max(1, len(ids)))
            for _ in range(concurrency):
                checker = (
                    self.checker_factory()
                    if self.checker_factory
                    else HealthChecker(self.settings, cache=cache)
                )
                adopt = getattr(checker, "adopt_preflight", None)
                if checkers and adopt is not None:
                    adopt(checkers[0])  # one core/Echo preflight per shard
                else:
                    # Serial preflights may exceed the original lease at high concurrency.
                    with self.sessions.begin() as session:
                        self._owned(session, run_id, shard_no, owner)
                    checker.preflight()
                checkers.append(checker)
                available.put(checker)
            # Real checkers share batch runtimes; injected test checkers keep per-node checks.
            if (
                self.settings.mihomo_batch_size
                and (self.pool_factory or not self.checker_factory)
                and all(hasattr(c, "prepare") and hasattr(c, "probe") for c in checkers)
            ):
                pool = (
                    self.pool_factory()
                    if self.pool_factory
                    else ListenerPool(
                        self.settings.mihomo_binary,
                        processes=self.settings.mihomo_batch_processes,
                    )
                )
                batching = Batching(pool, available, self.settings.mihomo_batch_size)
            with ThreadPoolExecutor(
                max_workers=concurrency, thread_name_prefix="nodema-check"
            ) as executor:
                breaker = {"streak": 0}
                pending_ids = self._pass(
                    run_id,
                    shard_no,
                    owner,
                    ids,
                    executor,
                    check,
                    counts,
                    usage,
                    breaker,
                    False,
                    batching,
                )
                if pending_ids:
                    # One retry pass at the end instead of a sleep after every batch.
                    time.sleep(self.settings.retry_delay_seconds)
                    self._pass(
                        run_id,
                        shard_no,
                        owner,
                        pending_ids,
                        executor,
                        check,
                        counts,
                        usage,
                        breaker,
                        True,
                        batching,
                    )
            with self.sessions.begin() as session:
                shard, _ = self._owned(session, run_id, shard_no, owner)
                pending = session.scalar(
                    sa.select(sa.func.count())
                    .select_from(ScanItem)
                    .where(
                        ScanItem.scan_run_id == run_id,
                        ScanItem.shard_no == shard_no,
                        ScanItem.status != "DONE",
                    )
                )
                shard.status = "COMPLETED" if not pending else "PARTIAL"
                shard.finished_at = now() if not pending else None
                shard.lease_owner = shard.lease_until = None
            outcome = "COMPLETED" if not pending else "PARTIAL"
            return {"status": outcome}
        except Exception as error:
            code = error.code if isinstance(error, AssetError) else "WORKER_ENVIRONMENT_ERROR"
            with self.sessions.begin() as session:
                session.scalar(
                    sa.select(ScanRun).where(ScanRun.id == run_id).with_for_update(read=True)
                )
                shard = session.scalar(
                    sa.select(ScanShard)
                    .where(ScanShard.scan_run_id == run_id, ScanShard.shard_no == shard_no)
                    .with_for_update()
                )
                if shard and shard.lease_owner == owner:
                    shard.status, shard.error_summary = "ENVIRONMENT_ERROR", {"code": code}
                    shard.lease_owner = shard.lease_until = None
            raise AssetError(code) from None
        finally:
            if pool is not None:
                pool.close()
            for checker in checkers:
                checker.close()
            Usage(self.sessions).best_effort(owner, "CHECK", **usage(outcome))
