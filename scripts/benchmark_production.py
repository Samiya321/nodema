"""Reproduce batch traffic against a dedicated disposable local PG17 test container."""

import argparse
import asyncio
import base64
import json
import os
import secrets
import subprocess
import sys
from collections import Counter
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import sqlalchemy as sa
from alembic.config import Config

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from alembic import command  # noqa: E402
from app.config import Settings  # noqa: E402
from app.database.session import make_engine, session_factory  # noqa: E402
from app.domain import NormalizedNode, SourceType  # noqa: E402
from app.ingestion.service import AssetService  # noqa: E402
from app.naming import DEFAULT_TEMPLATE  # noqa: E402
from app.probes.refresh import refresh  # noqa: E402
from app.scans import ScanService  # noqa: E402
from app.security.crypto import fingerprint  # noqa: E402


class Link:
    def __init__(self, port, rtt, bandwidth):
        self.port = port
        self.delay = rtt / 2000
        self.rate = bandwidth * 1024
        self.traffic = Counter()

    async def pipe(self, reader, writer, direction):
        pending = asyncio.Queue(maxsize=32)

        async def receive():
            end = 0
            while chunk := await reader.read(65536):
                end = max(end, perf_counter()) + len(chunk) / self.rate
                await pending.put((end + self.delay, chunk))
            await pending.put(None)

        task = asyncio.create_task(receive())
        try:
            while item := await pending.get():
                at, chunk = item
                await asyncio.sleep(max(0, at - perf_counter()))
                writer.write(chunk)
                self.traffic[direction] += len(chunk)
                await writer.drain()
        finally:
            task.cancel()
            writer.close()

    async def connect(self, reader, writer):
        upstream, downstream = await asyncio.open_connection("127.0.0.1", self.port)
        await asyncio.gather(
            self.pipe(reader, downstream, "sent"),
            self.pipe(upstream, writer, "received"),
        )


def seed(conn, size, key):
    config = Config("alembic.ini")
    config.attributes["connection"] = conn
    command.upgrade(config, "head")
    count = max(1, round(31234 * size))
    run = uuid4()
    params = dict(
        nodes=round(146619 * size),
        current=round(65763 * size),
        daily=count,
        up=round(12703 * size),
        down=round(36788 * size),
        fresh=round(2499 * size),
        attempts=round(51000 * size),
        samples=round(55764 * size),
        run=run,
    )
    for query in (
        """CREATE TEMP TABLE mock ON COMMIT DROP AS
           SELECT number,gen_random_uuid() id FROM generate_series(1,:nodes) number""",
        """INSERT INTO nodes (id,short_id,fingerprint,protocol,server_host,server_port,
             config_data,first_seen_at,last_seen_at)
           SELECT id,'N'||lpad(number::text,7,'0'),sha256(uuid_send(id)),'vless',
             number||'.invalid',443,convert_to(json_build_object('protocol','vless',
             'server_host',number||'.invalid','server_port',443,'uuid',id)::text,'UTF8'),
             now()-interval '30 days',now() FROM mock""",
        """INSERT INTO node_current_status(node_id,status,last_checked_at,probe_key)
           SELECT id,CASE WHEN number<=:up THEN 'UP' WHEN number<=:up+:down
             THEN 'DOWN' ELSE 'UNKNOWN' END,now()-interval '3 days','synthetic'
             FROM mock WHERE number<=:current""",
        """INSERT INTO scan_runs(id,scan_date,status,node_count,shard_count,started_at,finished_at)
           SELECT CASE WHEN age=0 THEN :run ELSE gen_random_uuid() END,
             (now() AT TIME ZONE 'Asia/Shanghai')::date-age,
             CASE WHEN age=0 THEN 'RUNNING' ELSE 'COMPLETED' END,:daily,1,
             now()-age*interval '1 day',CASE WHEN age>0 THEN now()-age*interval '1 day' END
           FROM generate_series(0,6) age""",
        """INSERT INTO scan_shards(scan_run_id,shard_no,status,planned_count,completed_count)
           SELECT id,0,'COMPLETED',:daily,:daily FROM scan_runs""",
        """INSERT INTO scan_items(scan_run_id,node_id,shard_no,status,attempts)
           SELECT r.id,m.id,0,'DONE',CASE WHEN number<=:attempts-:daily THEN 2 ELSE 1 END
           FROM scan_runs r CROSS JOIN mock m WHERE number<=:daily""",
        """INSERT INTO test_results(scan_run_id,node_id,attempt_no,checked_at,parse_ok,
             dns_status,entry_ips,tcp_status,proxy_status,http_status,status,geoip_metadata,
             probe_key,http_duration_ms,entry_country,exit_country)
           SELECT i.scan_run_id,i.node_id,a,r.started_at+a*interval '1 second',true,
             'SUCCESS','[]','SUCCESS','SUCCESS','SUCCESS',
             CASE WHEN a<i.attempts THEN 'UNKNOWN' WHEN m.number<=:fresh THEN 'UP'
               WHEN m.number%5=0 THEN 'UNSUPPORTED' ELSE 'DOWN' END,
             jsonb_build_object('padding',repeat('x',250)),'synthetic',100,'SG','JP'
           FROM scan_items i JOIN mock m ON m.id=i.node_id JOIN scan_runs r ON r.id=i.scan_run_id
           CROSS JOIN LATERAL generate_series(1,i.attempts) a""",
        """INSERT INTO node_daily_stats(node_id,stat_date,scheduled_count,successful_count,
             failed_count)
           SELECT id,(now() AT TIME ZONE 'Asia/Shanghai')::date-age,1,
             (number<=:fresh)::int,(number>:fresh)::int
           FROM mock CROSS JOIN generate_series(1,20) age WHERE number<=:daily""",
        """INSERT INTO entry_probe_results(target,prefix,purpose,vantage,protocol,peak,
             measured_at,probe_asn,probe_city,sent,received,rtt_avg,jitter)
           SELECT 'synthetic-'||n,'synthetic-'||(n%300),'QUALITY','CN-CT','TCP',true,
             now()-(n%144)*interval '1 hour',64512+n%6,'synthetic',16,15,150,10
           FROM generate_series(1,:samples) n""",
    ):
        conn.execute(sa.text(query), params)
    node_id, body = conn.execute(
        sa.text("SELECT id,config_data FROM nodes ORDER BY id LIMIT 1")
    ).one()
    conn.execute(
        sa.text("UPDATE nodes SET fingerprint=:fp WHERE id=:id"),
        {"id": node_id, "fp": fingerprint(NormalizedNode(json.loads(body)), key)},
    )
    return run


def run_suite(args, link, local, forwarded):
    schema = "bench_" + uuid4().hex
    admin = make_engine(local.render_as_string(hide_password=False))
    key = secrets.token_bytes(32)
    try:
        with admin.begin() as conn:
            if conn.dialect.server_version_info[0] != 17:
                raise ValueError("PG17_REQUIRED")
            conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
            conn.execute(sa.text(f'SET LOCAL search_path TO "{schema}"'))
            run_id = seed(conn, args.scale, key)
        with admin.begin() as conn:
            for table in (
                "nodes",
                "node_current_status",
                "node_daily_stats",
                "scan_items",
                "test_results",
                "entry_probe_results",
                "scan_runs",
            ):
                conn.execute(sa.text(f'ANALYZE "{schema}".{table}'))
        url = forwarded.update_query_dict({"options": f"-csearch_path={schema}"}).render_as_string(
            hide_password=False
        )
        engine = make_engine(url)
        settings = Settings(
            _env_file=None,
            database_url=url,
            fingerprint_key_b64=base64.b64encode(key).decode(),
            encryption_key_b64=base64.b64encode(secrets.token_bytes(32)).decode(),
        )
        sessions = session_factory(engine)
        assets = AssetService(sessions, key)

        def report(phase, **fields):
            print(json.dumps(dict(phase=phase, **fields, **link.traffic)), flush=True)
            link.traffic.clear()

        try:
            with engine.connect() as conn:
                conn.execute(sa.text("SELECT 1"))
                started = perf_counter()
                for _ in range(5):
                    conn.execute(sa.text("SELECT 1"))
                report("link", rtt_ms=round((perf_counter() - started) * 200, 2))

            def event(item):
                if item["status"] == "completed":
                    report(item["stage"], ms=item["elapsed_ms"])

            ScanService(assets, settings).finalize(run_id, report=event)
            timings = Counter()
            source = assets.create_source(
                name="fixture",
                source_type=SourceType.RAW_TEXT,
                payload=Path("tests/fixtures/sample_vless.txt").read_bytes(),
            )
            link.traffic.clear()
            for _ in range(args.sync_count):
                assets.sync_source(source["id"], timings=timings)
            report("sync", count=args.sync_count, seconds=timings)
            grades = refresh(sessions, settings)
            report("grade", timings=grades["timings"], rows=grades["rows"])
            for label, filters in [("available", {"status": "AVAILABLE"}), ("all", {})]:
                started = perf_counter()
                with sessions() as session:
                    page = session.scalar(
                        sa.text(
                            "SELECT nodema_node_page(CAST(:filters AS jsonb),'quality_grade:asc',"
                            "0,50,36,coalesce((SELECT template FROM naming_rules WHERE id=1),"
                            ":template),'dashboard')::text"
                        ),
                        dict(filters=json.dumps(filters), template=DEFAULT_TEMPLATE),
                    )
                report(
                    label,
                    ms=round((perf_counter() - started) * 1000),
                    total=json.loads(page)["total"],
                )
        finally:
            engine.dispose()
    finally:
        with admin.begin() as conn:
            conn.execute(sa.text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scale", type=float, default=1.0)
    parser.add_argument("--rtt-ms", type=float, default=100)
    parser.add_argument("--kib-s", type=int, default=256)
    parser.add_argument("--sync-count", type=int, default=10)
    args = parser.parse_args()
    url = sa.engine.make_url(os.environ["TEST_DATABASE_URL"])
    if not (
        url.host == "127.0.0.1"
        and url.database == "nodema_test"
        and not url.query
        and url.port
        and 0.001 <= args.scale <= 1
        and 0 <= args.rtt_ms <= 1000
        and args.kib_s > 0
        and 1 <= args.sync_count <= 2500
    ):
        raise ValueError("INVALID_LOCAL_BENCHMARK")
    binding = subprocess.check_output(
        ["docker", "port", os.environ["TEST_PG_CONTAINER"], "5432/tcp"], text=True
    )
    if f"{url.host}:{url.port}" not in binding.splitlines():
        raise ValueError("TEST_CONTAINER_MISMATCH")
    link = Link(url.port, args.rtt_ms, args.kib_s)
    async with await asyncio.start_server(link.connect, "127.0.0.1", 0) as server:
        forwarded = url.set(port=server.sockets[0].getsockname()[1])
        await asyncio.to_thread(run_suite, args, link, url, forwarded)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(type(error).__name__, getattr(getattr(error, "orig", None), "sqlstate", None))
        raise SystemExit(1) from None
