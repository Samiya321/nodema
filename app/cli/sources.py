"""Commands that add, edit and sync sources."""

from collections import Counter
from time import perf_counter

import typer

from app.cli import common
from app.cli.common import safe_command
from app.config import Settings
from app.domain import AssetError, InputFormat, SourceType
from app.ingestion.service import source_dormant, source_due
from app.scans.common import now

source_app = typer.Typer(no_args_is_help=True)


@source_app.command("create")
@safe_command
def source_create(
    name: str = typer.Option(...),
    type_: SourceType = typer.Option(..., "--type", case_sensitive=False),
    input_file: str = typer.Option(...),
    format_hint: InputFormat = InputFormat.AUTO,
):
    common.output(
        common.service().create_source(
            name=name,
            source_type=type_,
            payload=common.read_input(input_file),
            format_hint=format_hint,
        )
    )


@source_app.command("list")
@safe_command
def source_list(include_deleted: bool = False):
    common.output(common.service().list_sources(include_deleted=include_deleted))


@source_app.command("show")
@safe_command
def source_show(source_id: str):
    common.output(common.service().get_source(common.identifier(source_id)))


@source_app.command("update")
@safe_command
def source_update(
    source_id: str,
    name: str | None = None,
    enabled: bool | None = None,
    input_file: str | None = None,
    format_hint: InputFormat | None = None,
    sync_interval_seconds: int | None = None,
):
    common.output(
        common.service().update_source(
            common.identifier(source_id),
            name=name,
            enabled=enabled,
            format_hint=format_hint,
            payload=common.read_input(input_file) if input_file is not None else None,
            sync_interval_seconds=sync_interval_seconds,
        )
    )


@source_app.command("delete")
@safe_command
def source_delete(source_id: str):
    common.service().delete_source(common.identifier(source_id))
    common.output({"status": "DELETED"})


@source_app.command("sync")
@safe_command
def source_sync(source_id: str, force: bool = False):
    result = common.service().sync_source(common.identifier(source_id), force=force)
    common.output(result)
    if result["status"] in ("PARTIAL", "FAILED"):
        raise typer.Exit(2)


# A slow server or a busy moment in the shared runner network times out now and then;
# one more attempt at the end of the run, with fewer parallel downloads, usually works.
RETRIED_ERRORS = frozenset({"FETCH_TIMEOUT"})
RETRY_FETCH_WORKERS = 4


def _sync_one(assets, source_id, timings=None):
    try:
        return assets.sync_source(source_id, timings=timings)
    except AssetError as error:
        return {"source_id": source_id, "status": "FAILED", "error_code": error.code}
    except Exception as error:  # noqa: BLE001 - one source must not stop the run
        # The source keeps its sync request and is retried next run.
        typer.echo(f"source sync failed: {common.diagnose(error)}", err=True)
        return {"source_id": source_id, "status": "FAILED", "error_code": "SYNC_INTERNAL_ERROR"}


def _source_batches(assets, ids, timings, deadline, *, workers=None):
    # Bound prefetched bodies in memory and start applying after the first group.
    for offset in range(0, len(ids), 32):
        if deadline is not None and perf_counter() >= deadline:
            break
        batch = ids[offset : offset + 32]
        started = perf_counter()
        assets.fetcher.prefetch(assets.fetch_targets(batch), workers=workers)
        timings["prefetch"] += perf_counter() - started
        for source_id in batch:
            if deadline is not None and perf_counter() >= deadline:
                return
            yield source_id, _sync_one(assets, source_id, timings)


def _retry_timeouts(assets, results, timings, deadline):
    """Sync every source that timed out once more; its result replaces the first one."""
    positions = {
        result["source_id"]: index
        for index, result in enumerate(results)
        if result.get("error_code") in RETRIED_ERRORS
    }
    if not positions:
        return
    for source_id, result in _source_batches(
        assets, list(positions), timings, deadline, workers=RETRY_FETCH_WORKERS
    ):
        results[positions[source_id]] = {**result, "retried": True}


@source_app.command("encoding-summary")
@safe_command
def source_encoding_summary():
    from app.ops.diagnose import encoding_summary

    common.output(encoding_summary(common.service().sessions))


@source_app.command("sync-all")
@safe_command
def source_sync_all(
    due_only: bool = False,
    fetch_workers: int = 16,
    pending_only: bool = False,
    budget_seconds: int = typer.Option(0, min=0),
    summary: bool = False,
):
    from app.ingestion.prefetch import PrefetchingFetcher

    assets = common.service()
    # Downloads run in parallel; parsing and database writes stay sequential.
    assets.fetcher = PrefetchingFetcher(assets.fetcher, workers=fetch_workers)
    results, seen = [], set()
    timings = Counter()
    deadline = perf_counter() + budget_seconds if budget_seconds else None
    deferred = 0
    scan_timezone = Settings().scan_timezone if due_only else None
    # Sub-Store indexes create child sources during a sync; follow them for a few rounds.
    for _round in range(4):
        batch = []
        at = now()
        if deadline is not None and perf_counter() >= deadline:
            break
        for source in assets.sync_schedule():
            if not source["enabled"] or source["id"] in seen:
                continue
            requested = source["sync_requested_at"] is not None
            first_sync = source["last_sync_status"] == "NEVER"
            if pending_only and not (requested or first_sync):
                continue
            if due_only and not requested and source_dormant(source, at):
                continue
            if (
                due_only
                and not (requested or first_sync)
                and not source_due(
                    source["last_checked_at"],
                    source["sync_interval_seconds"],
                    at,
                    scan_timezone,
                )
            ):
                continue
            batch.append(source)
        if not batch:
            break
        if due_only:
            # A budget stop leaves timestamps intact and gives older sources priority next round.
            batch.sort(
                key=lambda source: (
                    source["sync_requested_at"] is None,
                    source["last_checked_at"] is not None,
                    source["last_checked_at"],
                )
            )
        ids = [source["id"] for source in batch]
        for source_id, result in _source_batches(assets, ids, timings, deadline):
            seen.add(source_id)
            results.append(result)
        deferred = sum(source_id not in seen for source_id in ids)
        if deferred:
            break
    _retry_timeouts(assets, results, timings, deadline)
    from app.exports import share_links

    if not deferred and (deadline is None or perf_counter() < deadline):
        try:
            share_links.fill_missing(assets.sessions)
        except Exception as error:  # noqa: BLE001 - QR links must never fail a source sync
            typer.echo(f"share links skipped: {type(error).__name__}", err=True)
    if summary:
        common.output(
            {
                "source_sync": {
                    "outcomes": Counter(result["status"] for result in results),
                    "errors": Counter(r["error_code"] for r in results if r.get("error_code")),
                    "parse_issue_codes": Counter(
                        issue["code"] for r in results for issue in r.get("issues", ())
                    ),
                    "wall_seconds": {key: round(value, 3) for key, value in timings.items()},
                    "deferred": deferred,
                }
            }
        )
    else:
        common.output(results)
    if deferred or any(result["status"] in ("FAILED", "PARTIAL") for result in results):
        raise typer.Exit(2)
