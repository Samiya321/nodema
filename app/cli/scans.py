"""Commands that plan, run and publish health checks."""

import json
import os
from datetime import date

import typer

from app.cli import common
from app.cli.common import safe_command
from app.config import Settings
from app.domain import AssetError
from app.scans.service import ScanService

scan_app = typer.Typer(no_args_is_help=True)


@scan_app.command("prepare")
@safe_command
def scan_prepare(
    run_id: str | None = None,
    scan_date: str | None = None,
    scope: str = "ALL",
    trigger: str = "manual",
):
    """trigger=schedule follows the dashboard's daily setting; manual always retests."""
    if trigger not in ("manual", "schedule"):
        raise AssetError("INVALID_SCAN_TRIGGER")
    scans = ScanService(common.service(), Settings())
    if run_id:
        plan = scans.plan(common.identifier(run_id))
    else:
        try:
            day = date.fromisoformat(scan_date) if scan_date else None
        except ValueError:
            raise AssetError("INVALID_SCAN_DATE") from None
        # Every dashboard click is persisted first; consume all of them.
        runs = scans.consume_requests(day)
        if trigger == "schedule":
            enabled, daily_scope = scans.daily_settings()
            if enabled:
                runs.append(scans.create(day, scope=daily_scope))
        elif not runs:
            runs.append(scans.create(day, scope=scope, manual=True))
        if not runs:
            common.output({"status": "SCHEDULE_DISABLED"})
            write_outputs({"has_tasks": "false", "workers": "[]", "run_ids": "[]"})
            return
        plan = scans.plan(scan_date=day, run=runs[-1])
    result = {k: v for k, v in plan.items() if k not in ("runs", "workers")}
    result["run_ids"] = [r["id"] for r in plan["runs"]]
    detail = scans.get(result["id"])
    shards = [s["shard_no"] for s in detail["shards"] if s["status"] != "COMPLETED"]
    result["shards"] = shards
    common.output(result)
    workers = [{"tasks_json": json.dumps(tasks)} for tasks in plan["workers"]]
    write_outputs(
        {
            "run_id": str(result["id"]),
            "shards": json.dumps(shards),
            "has_work": "true" if shards else "false",
            "workers": json.dumps(workers),
            "run_ids": json.dumps([str(r["id"]) for r in plan["runs"]]),
            "has_tasks": "true" if plan["workers"] else "false",
        }
    )


def write_outputs(values):
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            for key, value in values.items():
                stream.write(f"{key}={value}\n")


def json_list(value):
    try:
        result = json.loads(value)
        if not isinstance(result, list) or len(result) > 10000:
            raise ValueError
        return result
    except (ValueError, TypeError):
        raise AssetError("INVALID_SCAN_PLAN") from None


@scan_app.command("worker-batch")
@safe_command
def scan_worker_batch(tasks_json: str = typer.Option(...)):
    scans = ScanService(common.service(), Settings())
    tasks = json_list(tasks_json)
    parsed = []
    for task in tasks:
        if not isinstance(task, dict) or type(task.get("shard")) is not int or task["shard"] < 0:
            raise AssetError("INVALID_SCAN_PLAN")
        parsed.append((common.identifier(str(task.get("run_id"))), task["shard"]))
    results, failed = [], False
    for run_id, shard in parsed:
        try:
            result = scans.run_shard(run_id, shard)
        except AssetError as error:
            result, failed = {"error_code": error.code}, True
        if result.get("status") != "COMPLETED":
            failed = True
        results.append({"run_id": run_id, "shard": shard, **result})
    common.output(results)
    if failed:
        raise typer.Exit(2)


@scan_app.command("plan-recovery")
@safe_command
def scan_plan_recovery(run_ids_json: str = typer.Option(...)):
    scans = ScanService(common.service(), Settings())
    ids = [common.identifier(str(value)) for value in json_list(run_ids_json)]
    batches = scans.recovery_workers(ids, wait_seconds=315)
    write_outputs(
        {
            "workers": json.dumps([{"tasks_json": json.dumps(batch)} for batch in batches]),
            "has_tasks": "true" if batches else "false",
        }
    )
    common.output({"recoverable_shards": sum(map(len, batches))})


@scan_app.command("finalize-batch")
@safe_command
def scan_finalize_batch(run_ids_json: str = typer.Option(...)):
    scans = ScanService(common.service(), Settings())
    ids = [common.identifier(str(value)) for value in json_list(run_ids_json)]
    results = []

    def report(event):
        typer.echo(json.dumps({"event": "scan_publication", **event}), err=True)

    for run_id in ids:
        try:
            results.append(scans.finalize(run_id, report=report))
        except AssetError as error:
            results.append({"id": run_id, "status": "FAILED", "error_code": error.code})
    common.output(results)
    if any(r["status"] != "COMPLETED" for r in results):
        raise typer.Exit(2)


@scan_app.command("worker")
@safe_command
def scan_worker(run_id: str = typer.Option(...), shard: int = typer.Option(..., min=0)):
    common.output(
        ScanService(common.service(), Settings()).run_shard(common.identifier(run_id), shard)
    )


@scan_app.command("finalize")
@safe_command
def scan_finalize(run_id: str = typer.Option(...)):
    result = ScanService(common.service(), Settings()).finalize(common.identifier(run_id))
    common.output(result)
    if result["status"] != "COMPLETED":
        raise typer.Exit(2)


@scan_app.command("list")
@safe_command
def scan_list():
    common.output(ScanService(common.service(), Settings()).list())


@scan_app.command("show")
@safe_command
def scan_show(run_id: str):
    common.output(ScanService(common.service(), Settings()).get(common.identifier(run_id)))


@scan_app.command("run-local")
@safe_command
def scan_local():
    scans = ScanService(common.service(), Settings())
    plan = scans.plan()
    for run in plan["runs"]:
        for shard in run["shards"]:
            if shard["status"] != "COMPLETED":
                scans.run_shard(run["id"], shard["shard_no"])
        scans.finalize(run["id"])
    common.output(scans.get(plan["id"]))
