import io
import json
import random
import urllib.error
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest

from app.domain import AssetError
from app.nodes.grading import (
    DEFAULT_GRADING,
    Access,
    NodeFacts,
    Sample,
    access_band,
    combine_cn,
    grade_node,
    is_peak,
    minutes,
    prefix_access,
    recent_failure,
    stability_band,
    validate_grading,
)
from app.probes import globalping, planner

POLICY = validate_grading({})
NOW = datetime(2026, 11, 13, 13, 0, tzinfo=UTC)  # 21:00 Beijing


def access_stats(samples, own_target, carrier, policy):
    access, dead = prefix_access(samples, carrier, policy)
    return replace(access, unreachable=own_target in dead)


def samples(rtts, *, target="198.51.100.1:443", peak=True, received=16, probes=2, jitter=2.0):
    return [
        Sample(
            target,
            16,
            received,
            rtt if received else None,
            jitter,
            peak,
            f"p{i % probes}",
            NOW - timedelta(hours=i),
        )
        for i, rtt in enumerate(rtts)
    ]


def test_policy_defaults_and_validation():
    assert validate_grading({}) == DEFAULT_GRADING
    assert validate_grading({"default_vantage": "CN-CT"})["default_vantage"] == "CN-CT"
    for bad in (
        {"unknown": 1},
        {"default_vantage": "US"},
        {"min_probes": 0},
        {"peak_start": "25:00"},
        {"peak_start": "20:00", "peak_end": "20:00"},
        {"stability_pct": {"S": 50, "A": 80, "B": 60}},
        {"probe_enabled": "yes"},
        {"bands": {"CN": DEFAULT_GRADING["bands"]["CN"]}},
    ):
        with pytest.raises(AssetError, match="INVALID_GRADING_POLICY"):
            validate_grading(bad)
    bands = json.loads(json.dumps(DEFAULT_GRADING["bands"]))
    bands["CN"]["A"]["rtt_ms"] = 60  # looser band cannot be stricter than S
    with pytest.raises(AssetError):
        validate_grading({"bands": bands})


def test_peak_window_wraps_midnight():
    assert is_peak(minutes("21:00"), POLICY) and not is_peak(minutes("12:00"), POLICY)
    late = {**POLICY, "peak_start": "22:00", "peak_end": "01:00"}
    assert is_peak(minutes("00:30"), late) and is_peak(minutes("23:00"), late)
    assert not is_peak(minutes("01:00"), late)


def test_access_bands_from_peak_samples():
    good = access_stats(samples([40, 42, 44, 41]), None, True, POLICY)
    assert good.sufficient and good.rtt == 41.5 and good.loss == 0 and good.probes == 2
    assert access_band(good, "CN-CT", POLICY) == "S"
    jittery = access_stats(samples([40, 42], jitter=30), None, True, POLICY)
    assert access_band(jittery, "CN-CT", POLICY) == "A"
    risen = access_stats(samples([70, 72]) + samples([30, 31], peak=False), None, True, POLICY)
    assert risen.idle_rtt == 30.5 and access_band(risen, "CN-CU", POLICY) == "A"
    slow = access_stats(samples([260, 280]), None, True, POLICY)
    assert access_band(slow, "CN-CM", POLICY) == "C"
    one_probe = access_stats(samples([40, 41], probes=1), None, True, POLICY)
    assert not one_probe.sufficient and access_band(one_probe, "CN-CT", POLICY) is None
    idle_only = access_stats(samples([40, 41], peak=False), None, True, POLICY)
    assert idle_only.samples == 0 and access_band(idle_only, "CN-CT", POLICY) is None
    # HK/SG use every sample, with stricter overseas bands.
    assert (
        access_band(access_stats(samples([20, 22], peak=False), None, False, POLICY), "HK", POLICY)
        == "S"
    )
    assert access_band(access_stats(samples([90, 95]), None, False, POLICY), "SG", POLICY) == "B"


def test_dead_target_is_excluded_and_marks_only_its_nodes():
    dead = samples([0, 0], target="198.51.100.9:443", received=0)
    alive = samples([50, 52])
    shared = access_stats(dead + alive, "198.51.100.1:443", True, POLICY)
    assert not shared.unreachable and shared.loss == 0 and shared.rtt == 51
    own = access_stats(dead + alive, "198.51.100.9:443", True, POLICY)
    assert own.unreachable


def test_one_failed_round_does_not_prove_unreachability():
    from dataclasses import replace

    failed = samples([0, 0], received=0)
    same_round = [replace(s, measured_at=NOW) for s in failed]
    assert not access_stats(same_round, failed[0].target, True, POLICY).unreachable
    assert access_stats(failed, failed[0].target, True, POLICY).unreachable


def test_grades_take_the_worse_band_and_explain_it():
    access = replace(
        access_stats(samples([40, 42]), "198.51.100.1:443", True, POLICY),
        evidence="ENDPOINT",
        successful_days=2,
    )
    facts = NodeFacts("vless", "198.51.100.1:443", 7, 7)
    best = grade_node(facts, "CN-CT", access, POLICY)
    assert best.grade == "S" and best.access_band == "S" and best.stability_band == "S"
    assert any("电信晚高峰 RTT 41 ms" in r for r in best.reasons)
    assert best.endpoint_verified
    assert (
        grade_node(replace(facts, checked_days=3, available_days=3), "CN-CT", access, POLICY).grade
        == "A"
    )
    assert grade_node(facts, "CN-CT", replace(access, successful_days=1), POLICY).grade == "A"
    assert grade_node(facts, "CN-CT", replace(access, evidence="PREFIX"), POLICY).grade == "B"
    shaky = grade_node(NodeFacts("vless", "198.51.100.1:443", 5, 7), "CN-CT", access, POLICY)
    assert shaky.grade == "B" and shaky.stability_band == "B"
    assert grade_node(NodeFacts("vless", "x", 2, 2), "CN-CT", access, POLICY).grade == "PENDING"
    assert grade_node(facts, "CN-CT", Access(), POLICY).grade == "B"  # unmeasured: capped
    assert grade_node(NodeFacts("vless", None, 7, 7), "HK", Access(), POLICY).grade == "B"
    cdn = grade_node(
        NodeFacts("vless", "104.16.0.1:443", 7, 7, cdn_entry=True), "SG", Access(), POLICY
    )
    assert cdn.grade == "B" and cdn.access_band is None
    assert any("Cloudflare CDN" in r for r in cdn.reasons)
    assert (
        grade_node(
            NodeFacts("hysteria2", "198.51.100.1", 7, 7),
            "CN-CT",
            replace(access, evidence="ICMP"),
            POLICY,
        ).grade
        == "B"
    )
    blocked = grade_node(facts, "CN-CU", Access(unreachable=True), POLICY)
    assert blocked.grade == "D" and blocked.unreachable
    assert grade_node(facts, "HK", access, POLICY).grade == "A"
    clean = {**POLICY, "s_requires_clean_exit": True}
    flagged = NodeFacts("vless", "198.51.100.1:443", 7, 7, exit_ip_proxy=True)
    assert grade_node(flagged, "CN-CT", access, clean).grade == "A"
    assert stability_band(6, 7, POLICY) == "A" and stability_band(4, 7, POLICY) == "C"


def test_three_carrier_grade_is_the_worst_carrier():
    facts = NodeFacts("vless", "198.51.100.1:443", 7, 7)
    fast = replace(
        access_stats(samples([40, 42]), None, True, POLICY),
        evidence="ENDPOINT",
        successful_days=2,
        loss=0.09,
    )
    slow = replace(
        access_stats(samples([130, 132]), None, True, POLICY),
        evidence="ENDPOINT",
        successful_days=2,
    )
    result = combine_cn(
        {
            "CN-CT": grade_node(facts, "CN-CT", fast, POLICY),
            "CN-CU": grade_node(facts, "CN-CU", slow, POLICY),
            "CN-CM": grade_node(facts, "CN-CM", fast, POLICY),
        }
    )
    assert result.grade == "C" and result.access.rtt == 41 and result.access.loss == 0.09
    assert result.limiting_vantage == "CN-CT" and result.endpoint_verified
    blocked = {
        c: grade_node(facts, c, Access(unreachable=True), POLICY)
        for c in ("CN-CT", "CN-CU", "CN-CM")
    }
    assert combine_cn(blocked).grade == "D" and combine_cn(blocked).unreachable


def test_recent_endpoint_failure_ignores_old_success_and_recovers_on_new_success():
    failed = samples([0, 0], received=0)
    good = samples([40])[0]
    older_success = replace(good, measured_at=NOW - timedelta(days=3))
    new_success = replace(good, measured_at=NOW + timedelta(minutes=1))
    assert recent_failure([older_success, *failed], NOW) == NOW
    assert recent_failure(failed, NOW + timedelta(hours=49)) is None
    assert recent_failure([*failed, new_success], NOW + timedelta(minutes=2)) is None


def test_multi_address_nodes_cannot_inherit_either_candidates_endpoint_grade(monkeypatch):
    from types import SimpleNamespace

    from app.probes import refresh

    monkeypatch.setattr(planner, "ALLOW_NON_GLOBAL", True)
    first, second = "198.51.100.1", "198.51.100.2"
    quality = {
        ("198.51.100", "CN-CT"): samples([0, 0], target=f"{first}:443", received=0)
        + samples([40, 42], target=f"{second}:443")
    }
    node = SimpleNamespace(
        id=1,
        protocol="vless",
        server_port=443,
        entry_asn=64500,
        is_proxy=False,
        server_key="fixture",
    )
    for addresses in ([first, second], [second, first], [first, "2001:db8::1"]):
        assert planner.confirmed_ipv4(addresses) is None
        node.entry_ips = addresses
        rows = refresh.compute([node], {1: (7, 7)}, quality, {}, {}, POLICY, now=NOW)
        row = next(r for r in rows if r["vantage"] == "CN-CT")
        assert row["grade"] == "B"
        assert not row["endpoint_verified"] and not row["unreachable"]
        assert any("多个候选地址" in reason for reason in row["reasons"])


def test_generic_mainland_failures_are_reported_without_marking_carriers_down(monkeypatch):
    from types import SimpleNamespace

    from app.probes import refresh

    monkeypatch.setattr(planner, "ALLOW_NON_GLOBAL", True)
    node = SimpleNamespace(
        id=1,
        protocol="vless",
        server_port=443,
        entry_asn=64500,
        entry_ips=["198.51.100.1"],
        is_proxy=False,
        server_key="server",
    )
    target = "198.51.100.1:443"
    bad = samples([0, 0], received=0)
    quality = {("198.51.100", "CN-CT"): samples([40, 42])}
    grades = {
        row["vantage"]: row
        for row in refresh.compute([node], {1: (7, 7)}, quality, {target: bad}, {}, POLICY, now=NOW)
    }
    assert grades["CN-CT"]["grade"] == "A"
    assert not grades["CN"]["unreachable"]
    assert any("证据分歧" in reason for reason in grades["CN"]["reasons"])
    quality[("198.51.100", "CN-CU")] = bad
    grades = {
        row["vantage"]: row
        for row in refresh.compute([node], {1: (7, 7)}, quality, {target: bad}, {}, POLICY, now=NOW)
    }
    assert grades["CN"]["grade"] == "D"
    assert any("触发 D 的运营商视角：联通" in reason for reason in grades["CN"]["reasons"])
    still_pending = {
        row["vantage"]: row for row in refresh.compute([node], {}, quality, {}, {}, POLICY, now=NOW)
    }
    assert still_pending["CN"]["grade"] == "D"


def nodes():
    return [
        planner.EntryNode(1, "vless", "198.51.100.1", 443, 64500),
        planner.EntryNode(2, "trojan", "198.51.100.1", 443, 64500),
        planner.EntryNode(3, "vmess", "198.51.100.7", 8443, 64500),
        planner.EntryNode(4, "hysteria2", "203.0.113.5", 443, 64501),
        planner.EntryNode(5, "vless", "104.16.0.1", 443, 13335),
        planner.EntryNode(6, "vless", "104.17.0.1", 443, 13335),
        planner.EntryNode(7, "vless", None, 443, None),
    ]


CARRIERS = {"CN-CT": [4134], "CN-CU": [4837], "CN-CM": [9808]}


def test_prefixes_group_routes_cloudflare_and_udp_entries():
    groups = planner.group(nodes())
    assert set(groups) == {"198.51.100", "203.0.113", "cf"}
    assert groups["198.51.100"].tcp == {"198.51.100.1:443": 2, "198.51.100.7:8443": 1}
    assert planner.representative(groups["198.51.100"], frozenset(), 0) == (
        "198.51.100.1:443",
        "TCP",
    )
    assert (
        planner.representative(groups["198.51.100"], frozenset({"198.51.100.1:443"}), 0)[0]
        == "198.51.100.7:8443"
    )
    assert planner.representative(groups["203.0.113"], frozenset(), 0) == ("203.0.113.5", "ICMP")
    picks = {planner.representative(groups["cf"], frozenset(), r)[0] for r in range(4)}
    assert len(picks) == 2  # the anycast class rotates its representative
    assert planner.ipv4(["2001:db8::1", "10.0.0.1"]) is None


def test_peak_plan_buys_only_carrier_samples_within_budget():
    groups = planner.group(nodes())
    tasks = planner.plan(
        groups, planner.History(), CARRIERS, now=NOW, peak=True, budget=7, min_probes=2
    )
    assert [t.kind for t in tasks] == ["QUALITY_CN"] and sum(t.cost for t in tasks) == 6
    request = tasks[0].request()
    assert request["type"] == "ping" and request["measurementOptions"]["packets"] == 16
    assert {loc["asn"] for loc in request["locations"]} == {4134, 4837, 9808}
    assert all(loc["tags"] == ["eyeball-network"] for loc in request["locations"])
    poor = planner.History(
        idle_poor=frozenset({"198.51.100", "203.0.113", "cf"}), peak_probes={p: 2 for p in groups}
    )
    assert planner.plan(groups, poor, CARRIERS, now=NOW, peak=True, budget=99, min_probes=2)


def test_endpoint_confirmations_prioritize_recovery_then_published_members():
    pool = nodes()
    member = replace(pool[0], exported=True)
    recovery = pool[2]
    history = planner.History(
        endpoints={
            (recovery.target, "CN-CU", True): planner.EndpointHistory(
                last=NOW - timedelta(hours=1), failure=NOW - timedelta(hours=1)
            )
        }
    )
    tasks = planner.confirmations(
        [member, recovery],
        history,
        CARRIERS,
        [],
        now=NOW,
        peak=True,
        budget=3,
        min_probes=2,
        rng=random.Random(7),
    )
    assert [(t.target, t.cost) for t in tasks] == [(recovery.target, 1), (member.target, 2)]
    assert all(t.protocol == "TCP" and len(t.locations) == 1 for t in tasks)


def test_off_peak_plan_covers_reach_overseas_idle_and_routes():
    groups = planner.group(nodes())
    tasks = planner.plan(
        groups, planner.History(), CARRIERS, now=NOW, peak=False, budget=999, min_probes=2
    )
    kinds = {t.kind for t in tasks}
    assert kinds == {"QUALITY_CN", "QUALITY_OVERSEAS", "REACH", "TRACE"}
    reach = [t for t in tasks if t.kind == "REACH"]
    assert {t.target for t in reach} == {"198.51.100.1:443", "198.51.100.7:8443"}  # not CF/UDP
    trace = next(t for t in tasks if t.kind == "TRACE").request()
    assert trace["type"] == "mtr" and trace["measurementOptions"]["protocol"] == "TCP"
    icmp = next(t for t in tasks if t.prefix == "203.0.113" and t.kind == "QUALITY_OVERSEAS")
    assert icmp.request()["measurementOptions"] == {"packets": 16, "protocol": "ICMP"}
    # HK/SG: home-broadband probes; the Cloudflare edge is never measured from there.
    overseas = [t for t in tasks if t.kind == "QUALITY_OVERSEAS"]
    assert overseas and all(t.prefix != planner.CF_PREFIX for t in overseas)
    assert all(
        loc["tags"] == ["eyeball-network"] for t in overseas for loc in t.request()["locations"]
    )
    assert any(t.prefix == planner.CF_PREFIX and t.kind == "QUALITY_CN" for t in tasks)
    # HK fresh, SG missing: only SG is bought again, one location per measurement.
    half = planner.History(
        last_overseas={(p, "HK"): NOW for p in groups},
        overseas_probes={(p, "HK"): 2 for p in groups},
    )
    again = planner.plan(groups, half, CARRIERS, now=NOW, peak=False, budget=999, min_probes=2)
    regions = {loc["country"] for t in again if t.kind == "QUALITY_OVERSEAS" for loc in t.locations}
    assert regions == {"SG", "GB"} and all(
        t.cost == 2 for t in again if t.kind == "QUALITY_OVERSEAS"
    )
    recent = planner.History(
        last_reach={t.target: NOW for t in reach},
        last_overseas={(p, r): NOW for p in groups for r in planner.OVERSEAS},
        overseas_probes={(p, r): 2 for p in groups for r in planner.OVERSEAS},
        last_idle={p: NOW for p in groups},
        last_trace={p: NOW - timedelta(days=1) for p in groups},
    )
    assert (
        planner.plan(groups, recent, CARRIERS, now=NOW, peak=False, budget=999, min_probes=2) == []
    )
    small = planner.plan(
        groups,
        planner.History(),
        CARRIERS,
        now=NOW,
        peak=False,
        budget=4,
        min_probes=2,
        rng=random.Random(1),
    )
    assert sum(t.cost for t in small) <= 4


def test_carrier_classification():
    assert planner.carrier_of(4134, None) == "CN-CT"
    assert planner.carrier_of(64999, "China Unicom Shanghai network") == "CN-CU"
    assert planner.carrier_of(56048, "China Mobile Communicaitons") == "CN-CM"
    assert planner.carrier_of(37963, "Hangzhou Alibaba Advertising") is None
    assert planner.vantage_of("HK", 1, None) == "HK" and planner.vantage_of("JP", 1, None) is None
    assert planner.vantage_of("GB", 1, None) == "GB"


def test_incomplete_samples_are_bought_again_even_when_recent_or_poor():
    groups = planner.group(nodes())
    history = planner.History(
        last_overseas={(p, r): NOW for p in groups for r in planner.OVERSEAS},
        overseas_probes={(p, r): 1 for p in groups for r in planner.OVERSEAS},
        idle_poor=frozenset(groups),
        peak_probes={p: 1 for p in groups},
    )
    tasks = planner.plan(groups, history, CARRIERS, now=NOW, peak=False, budget=99, min_probes=2)
    assert {t.locations[0]["country"] for t in tasks if t.kind == "QUALITY_OVERSEAS"} == {
        "HK",
        "SG",
        "GB",
    }
    assert all(t.cost == 2 for t in tasks if t.kind == "QUALITY_OVERSEAS")
    peak = planner.plan(groups, history, CARRIERS, now=NOW, peak=True, budget=99, min_probes=2)
    assert peak and all(t.cost == 6 for t in peak)


def test_service_rejected_ip_is_not_bought_or_used_as_representative():
    groups = planner.group(nodes())
    blocked = frozenset(n.ip for n in nodes() if n.ip)
    for peak in (False, True):
        assert not planner.plan(
            groups,
            planner.History(blocked=blocked),
            CARRIERS,
            now=NOW,
            peak=peak,
            budget=99,
            min_probes=2,
        )


@pytest.mark.parametrize(
    "detail,code",
    [
        (
            {"error": {"params": {"target": '"target" is a blacklisted address or domain'}}},
            "TARGET_NOT_ALLOWED",
        ),
        ({"error": {"params": {"port": "sensitive response body"}}}, "HTTP_400"),
        ([], "HTTP_400"),
    ],
)
def test_client_only_classifies_allowlisted_target_rejection(detail, code):
    def opener(request, timeout):
        raise urllib.error.HTTPError(
            request.full_url, 400, "bad request", {}, io.BytesIO(json.dumps(detail).encode())
        )

    with pytest.raises(globalping.ApiError) as error:
        globalping.Client("https://api.example.test/v1", opener=opener).create({})
    assert str(error.value) == code


RESULT = {
    "probe": {
        "country": "CN",
        "city": "Shanghai",
        "asn": 4134,
        "network": "Chinanet",
        "tags": ["eyeball-network"],
    },
    "result": {
        "status": "finished",
        "stats": {"min": 30, "avg": 32.5, "max": 35, "total": 4, "rcv": 4, "drop": 0, "loss": 0},
        "timings": [{"rtt": 30}, {"rtt": 32}, {"rtt": 33}, {"rtt": 35}],
    },
}


def test_parse_ping_and_trace_results():
    ping = globalping.parse_ping(RESULT, 4)
    assert (ping.sent, ping.received, ping.rtt_avg, ping.probe.asn) == (4, 4, 32.5, 4134)
    assert ping.jitter == 1.8
    lost = {
        "probe": RESULT["probe"],
        "result": {"status": "finished", "stats": {"total": 4, "rcv": 0}, "timings": []},
    }
    assert (
        globalping.parse_ping(lost, 4).received == 0
        and globalping.parse_ping(lost, 4).rtt_avg is None
    )
    assert globalping.parse_ping({"probe": {}, "result": {"status": "failed"}}, 4) is None
    trace = {
        "probe": RESULT["probe"],
        "result": {
            "status": "finished",
            "hops": [
                {"asn": [], "resolvedAddress": "10.0.0.1"},
                {"asn": [4134]},
                {"asn": [4134]},
                {"asn": [4809], "resolvedAddress": "x"},
                {"asn": [64500], "resolvedAddress": "198.51.100.1"},
            ],
        },
    }
    outcome = globalping.parse_trace(trace, "198.51.100.1")
    assert outcome.hop_asns == (4134, 4809, 64500) and outcome.reached


class FakeResponse(io.BytesIO):
    def __init__(self, body, status=200, headers=None):
        super().__init__(json.dumps(body).encode())
        self.status, self.headers = status, headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_client_creates_polls_and_stops_on_rate_limit():
    calls = []

    def opener(request, timeout):
        calls.append((request.get_method(), request.full_url, request.get_header("Authorization")))
        if request.get_method() == "POST":
            return FakeResponse({"id": "abc123"}, 202, {"X-RateLimit-Remaining": "41"})
        if len([c for c in calls if c[0] == "GET"]) == 1:
            return FakeResponse({"status": "in-progress"})
        return FakeResponse({"status": "finished", "results": [RESULT]})

    client = globalping.Client("https://api.example.test/v1", "token-1", opener=opener)
    identifier = client.create({"type": "ping"})
    assert identifier == "abc123" and client.remaining == 41
    assert client.wait(identifier, sleep=lambda s: None) == [RESULT]
    assert calls[0][2] == "Bearer token-1" and calls[-1][1].endswith("/measurements/abc123")

    def limited(request, timeout):
        raise urllib.error.HTTPError(request.full_url, 429, "limit", {}, None)

    with pytest.raises(globalping.RateLimited):
        globalping.Client("https://api.example.test/v1", opener=limited).create({})
    anonymous = globalping.Client("https://api.example.test/v1", opener=opener)
    anonymous.create({})
    assert calls[-1][2] is None and not anonymous.authenticated

    # A brand-new measurement may read as 404 for a moment; a lasting 404 still fails.
    lookups = []

    def late(request, timeout):
        lookups.append(1)
        if len(lookups) < 3:
            raise urllib.error.HTTPError(request.full_url, 404, "missing", {}, None)
        return FakeResponse({"status": "finished", "results": [RESULT]})

    slept = []
    late_client = globalping.Client("https://api.example.test/v1", opener=late)
    assert late_client.wait("abc123", sleep=slept.append) == [RESULT] and slept == [1.0, 1.0]

    def gone(request, timeout):
        raise urllib.error.HTTPError(request.full_url, 404, "missing", {}, None)

    clock = iter([0.0, 0.0, 11.0])
    original = globalping.time.monotonic
    globalping.time.monotonic = lambda: next(clock)
    try:
        with pytest.raises(globalping.ApiError, match="HTTP_404"):
            globalping.Client("https://api.example.test/v1", opener=gone).wait(
                "abc123", sleep=slept.append
            )
    finally:
        globalping.time.monotonic = original


def test_grade_recompute_is_due_after_the_evening_peak_or_twelve_hours():
    from app.probes.refresh import due

    evening_end = datetime(2026, 11, 13, 15, 30, tzinfo=UTC)  # 23:30 Beijing
    assert due(None, NOW, POLICY)
    assert not due(NOW - timedelta(hours=1), NOW, POLICY)  # 21:00, inside the window
    assert due(evening_end - timedelta(minutes=5), evening_end + timedelta(minutes=10), POLICY)
    assert not due(evening_end + timedelta(minutes=1), evening_end + timedelta(hours=3), POLICY)
    assert due(evening_end, evening_end + timedelta(hours=13), POLICY)


def test_compute_caches_prefix_figures_without_changing_results():
    """One shared prefix (all Cloudflare entries are "cf"): computed once, same rows."""
    import random
    import uuid
    from datetime import UTC, datetime
    from types import SimpleNamespace

    from app.nodes.grading import CARRIERS
    from app.probes import refresh

    rng = random.Random(7)
    targets = [f"104.16.0.{i}:443" for i in range(1, 30)]
    now = datetime.now(UTC)
    quality = {
        ("cf", v): [
            Sample(
                rng.choice(targets),
                3,
                0 if t_dead else rng.choice([0, 3, 3]),
                rng.uniform(40, 300),
                rng.uniform(1, 20),
                rng.random() < 0.7,
                f"p{rng.randint(1, 6)}",
                now,
            )
            for t_dead in [False] * 300
        ]
        for v in (*CARRIERS, "HK", "SG")
    }
    dead_target = "104.16.0.99:443"
    for v in CARRIERS:
        quality[("cf", v)] += [
            Sample(dead_target, 3, 0, None, None, True, f"p{i}", now - timedelta(hours=i))
            for i in range(4)
        ]
    nodes = [
        SimpleNamespace(
            id=uuid.uuid4(),
            protocol="vless",
            server_port=443,
            entry_asn=13335,
            entry_ips=[t.split(":")[0]],
            is_proxy=False,
            server_key=str(i),
        )
        for i, t in enumerate([*targets, dead_target])
    ]
    rows = refresh.compute(nodes, {}, quality, {}, {}, POLICY)
    for row in rows:
        if row["vantage"] not in CARRIERS:
            continue
        node = next(n for n in nodes if n.id == row["node_id"])
        target = f"{node.entry_ips[0]}:443"
        samples_for_vantage = quality[("cf", row["vantage"])]
        exact = access_stats(
            [s for s in samples_for_vantage if s.target == target], target, True, POLICY
        )
        expected = (
            exact
            if exact.sufficient or exact.unreachable
            else access_stats(samples_for_vantage, target, True, POLICY)
        )
        assert (row["peak_rtt_ms"], row["loss"], row["samples"]) == (
            expected.rtt,
            expected.loss,
            expected.samples,
        )
    assert any(r["unreachable"] for r in rows if r["vantage"] in CARRIERS)
