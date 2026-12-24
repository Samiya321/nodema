from datetime import UTC, datetime, timedelta

import pytest
import sqlalchemy as sa

from app.checker.health import Observation
from app.database.models import NodeCurrentStatus
from app.domain import AssetError, SourceType
from app.scans.service import ScanService
from tests.support import CatalogReader, ExportClient

pytestmark = pytest.mark.integration
PROBE = "synthetic:JP:64500:4:echo-v1"


def seed(service, settings, fixture_bytes, days=3):
    raw = fixture_bytes("sample_vless.txt")
    source = service.create_source(
        name="synthetic",
        source_type=SourceType.RAW_TEXT,
        payload=raw + raw.replace(b"000001", b"000002"),
    )
    service.sync_source(source["id"])

    class Checker:
        def preflight(self):
            pass

        def close(self):
            pass

        def check(self, identity, short_id):
            return Observation(
                status="UP",
                entry_country="SG",
                entry_asn=64510,
                entry_ips=["198.51.100.1"],
                exit_country="JP",
                exit_asn=64520,
                exit_ip="203.0.113.1",
                http_duration_ms=10 if identity["uuid"].endswith("1") else 50,
                probe_key=PROBE,
                probe_metadata={"country": "JP", "asn": 64500},
            )

    scans = ScanService(service, settings, checker_factory=Checker)
    for day in range(days):
        run = scans.create(datetime.now(UTC).date() - timedelta(days=day))
        for shard in scans.get(run["id"])["shards"]:
            scans.run_shard(run["id"], shard["shard_no"])
        scans.finalize(run["id"])
    return source["id"], CatalogReader(service, settings)


def test_catalog_filters_sort_nulls_and_stable_pagination_apply_to_exports(
    service, monitor_settings, fixture_bytes, monkeypatch
):
    source, catalog = seed(service, monitor_settings, fixture_bytes)
    monkeypatch.setattr(service, "list_nodes", lambda: pytest.fail("catalog fetched every node"))
    filtered = catalog.nodes(
        status="UP",
        source_id=str(source),
        entry_country="SG",
        exit_asn=64520,
        entry_ip="198.51.100.1",
        min_lifetime_availability=0.9,
        sort="current_http_ms:desc,short_id:asc",
    )
    assert filtered["total"] == 2
    assert [n["current_http_ms"] for n in filtered["items"]] == [50, 10]
    assert len(catalog.nodes(offset=1, limit=1)["items"]) == 1
    assert catalog.nodes(entry_asn=64520)["total"] == 0  # Entry and exit are independent.
    assert catalog.nodes(asn=64520)["total"] == 2
    exports = ExportClient(service, monitor_settings)
    artifact = exports.create(
        "json", {"sort": "current_http_ms:asc", "limit": 1, "source_id": str(source)}, build=True
    )
    assert artifact["node_count"] == 1
    data, _, _ = exports.download(artifact["id"], artifact["token"])
    assert b'"http_duration_ms": 10' in data
    for kwargs in (
        {"sort": "short_id;DROP TABLE nodes:asc"},
        {"sort": "unknown:desc"},
        {"entry_asn": "secret"},
        {"mystery": "private"},
    ):
        with pytest.raises(AssetError):
            catalog.nodes(**kwargs)
    assert catalog.nodes()["total"] == 2


def test_a_country_limit_keeps_the_best_nodes_of_each_country(
    service, monitor_settings, fixture_bytes
):
    _, catalog = seed(service, monitor_settings, fixture_bytes, days=1)

    def limited():
        page = catalog.nodes(max_per_country=1, sort="current_http_ms:desc")
        assert page["total"] == len(page["items"])
        return [node["current_http_ms"] for node in page["items"]]

    assert limited() == [50]
    with service.sessions.begin() as session:
        session.execute(
            sa.text(
                "UPDATE node_current_status SET last_exit_country='US'"
                " WHERE last_http_duration_ms=10"
            )
        )
    assert limited() == [50, 10]


def test_best_per_server_chooses_among_matching_nodes(service, monitor_settings, fixture_bytes):
    _, catalog = seed(service, monitor_settings, fixture_bytes)
    best = catalog.nodes(best_per_server=True)["items"]
    assert len(best) == 1  # both nodes run on one server
    with service.sessions.begin() as session:
        session.execute(sa.text("UPDATE nodes SET available_days=1 WHERE id=:id"), best[0])
    kept = catalog.nodes(best_per_server=True, min_available_days=3)["items"]
    assert len(kept) == 1 and kept[0]["id"] != best[0]["id"]


def test_available_nodes_keep_fresh_status_totals_and_page_bounds(
    service, monitor_settings, fixture_bytes
):
    source, catalog = seed(service, monitor_settings, fixture_bytes, days=1)
    first, second = catalog.nodes()["items"]
    with service.sessions.begin() as session:
        session.get(NodeCurrentStatus, second["id"]).status = "DEGRADED"

    filters = {"status": "AVAILABLE", "source_id": str(source)}
    page = catalog.page(filters, limit=1)
    assert page["total"] == 2
    assert [node["id"] for node in page["items"]] == [first["id"]]
    next_page = catalog.page(filters, offset=1, limit=1)
    assert next_page["total"] == 2
    assert [node["status"] for node in next_page["items"]] == ["DEGRADED"]
    past_end = catalog.page(filters, offset=2, limit=1)
    assert past_end["total"] == 2 and past_end["items"] == []
    assert catalog.page({**filters, "best_per_server": True})["total"] == 1

    with service.sessions.begin() as session:
        session.get(NodeCurrentStatus, second["id"]).last_checked_at -= timedelta(days=3)
    assert catalog.page(filters)["total"] == 1
    assert catalog.page({**filters, "status": "DEGRADED"})["total"] == 0
    assert catalog.page({**filters, "status": "STALE"})["total"] == 1


def test_trace_from_generated_members_through_every_recorded_parent(
    service, monitor_settings, fixture_bytes
):
    direct, catalog = seed(service, monitor_settings, fixture_bytes, days=1)
    root = service.create_source(
        name="Synthetic root", source_type=SourceType.RAW_TEXT, payload=b"synthetic"
    )["id"]
    middle = service.create_source(
        name="Synthetic middle", source_type=SourceType.RAW_TEXT, payload=b"synthetic"
    )["id"]
    from app.database.models import Source

    with service.sessions.begin() as session:
        session.get(Source, middle).parent_source_id = root
        session.get(Source, direct).parent_source_id = middle
    detail = catalog.source_lineage(direct, "current", limit=1)
    assert [item["id"] for item in detail["chain"]] == list(map(str, [root, middle, direct]))
    assert detail["page"]["total"] == 2 and len(detail["page"]["items"]) == 1
    exports = ExportClient(service, monitor_settings)
    filters = {"source_id": str(direct), "limit": 1, "quality_buckets": ["NONE", "S"]}
    assert exports.preview("json", filters) == {"count": 1}
    assert exports.preview("json", {**filters, "quality_buckets": ["OFF", "S"]}) == {"count": 0}
    profile = exports.create("json", filters, build=True)
    members = exports.member_page(profile["id"])
    assert members["version"] == 1 and members["total"] == 1
    assert exports.member_page(profile["id"], version=0)["changed"]
    assert profile["token"] not in str(members)
    from uuid import UUID

    node = catalog.node(UUID(members["items"][0]["id"]))
    assert node["sources"][0]["chain"] == detail["chain"]
    assert [(item["id"], item["version"]) for item in node["exports"]] == [(profile["id"], 1)]


def test_catalog_projection_allows_postgres_to_push_down_index_filters(
    service, monitor_settings, fixture_bytes
):
    seed(service, monitor_settings, fixture_bytes, days=1)
    with service.sessions() as session:
        session.execute(sa.text("SET LOCAL enable_seqscan=off"))
        plan = session.scalar(
            sa.text("""EXPLAIN (FORMAT JSON)
            SELECT id FROM nodema_catalog(36,'{SHORT_ID}')
            WHERE protocol='vless' ORDER BY short_id LIMIT 10""")
        )[0]["Plan"]

    def flatten(node):
        return [node] + [child for p in node.get("Plans", []) for child in flatten(p)]

    nodes = flatten(plan)
    assert not any(n["Node Type"] == "Function Scan" for n in nodes)
    assert any(
        n.get("Index Name") == "idx_nodes_protocol" and "protocol" in n.get("Index Cond", "")
        for n in nodes
    )


def test_database_names_escape_braces_and_query_rejects_invalid_ranges(
    service, monitor_settings, fixture_bytes
):
    _, catalog = seed(service, monitor_settings, fixture_bytes, days=1)
    catalog.set_template("{{{SHORT_ID}}} {PROTOCOL}")
    row = catalog.nodes(limit=1)["items"][0]
    assert row["name"] == "{" + row["short_id"] + "} VLESS"
    assert catalog.nodes(offset=999)["items"] == []
    assert catalog.nodes(q="no-synthetic-match")["total"] == 0
    for filters in (
        [],
        {"entry_asn": None},
        {"min_avail_7d": 1.1},
        {"max_peak_loss": 2},
        {"server_port": 65536},
        {"min_age_days": 1.5},
        {"quality_buckets": [123]},
        {"archived": "yes"},
        {"max_per_country": 0},
        {"entry_ip": {}},
        {"last_checked_after": "2026-11-09"},
    ):
        with pytest.raises(AssetError):
            catalog.page(filters)


def test_export_projection_omits_large_observation_details_and_evidence(
    service, monitor_settings, fixture_bytes
):
    import json

    from app.database.models import TestResult as Result

    _, catalog = seed(service, monitor_settings, fixture_bytes, days=1)
    node = catalog.nodes(limit=1)["items"][0]
    with service.sessions.begin() as session:
        current = session.get(NodeCurrentStatus, node["id"])
        session.get(Result, current.last_result_id).precheck_metadata = {
            "diagnostic": "x" * 1_000_000
        }
    with service.sessions() as session:
        params = {"filters": json.dumps({"id": str(node["id"])}), "template": catalog.template()}
        result = session.scalar(
            sa.text(
                "SELECT nodema_node_page(CAST(:filters AS jsonb),"
                "'short_id:asc',0,1,36,:template,'identity')"
            ),
            params,
        )
        assert set(result["items"][0]) == {"id", "short_id", "name", "last_success_at"}
        assert len(json.dumps(result)) < 500
        report = session.scalar(
            sa.text(
                "SELECT nodema_node_page(CAST(:filters AS jsonb),"
                "'short_id:asc',0,1,36,:template,'report')"
            ),
            params,
        )
        assert report["items"][0]["server_host"]
        assert "precheck_metadata" not in report["items"][0]
        assert len(json.dumps(report)) < 2000
    assert len(json.dumps(catalog.nodes(id=str(node["id"])), default=str)) < 5000
    assert len(json.dumps(catalog.node(node["id"]), default=str)) > 1_000_000
