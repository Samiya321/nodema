import copy

import pytest

from app.domain import AssetError
from app.exports.surge import to_surge
from app.parsers import parse_document

UUID = "00000000-0000-4000-8000-00000000000"


@pytest.fixture
def nodes(fixture_bytes):
    return {
        n.identity["protocol"]: n.identity
        for n in parse_document(fixture_bytes("protocols_all.txt")).nodes
    }


def changed(identity, **values):
    return {**copy.deepcopy(identity), **values}


def test_every_protocol_becomes_one_surge_line(nodes):
    assert {protocol: to_surge(node, "JP 01") for protocol, node in nodes.items()} == {
        "shadowsocks": "JP 01 = ss, ss.example, 443, encrypt-method=aes-128-gcm,"
        " password=synthetic:ss@secret, udp-relay=true",
        "trojan": "JP 01 = trojan, trojan.example, 443, password=synthetic:trojan@secret,"
        " sni=tls.example, ws=true, ws-path=/ws, ws-headers=Host:cdn.example",
        "anytls": "JP 01 = anytls, anytls.example, 443, password=synthetic-anytls, sni=tls.example",
        "hysteria2": "JP 01 = hysteria2, hy2.example, 443, password=synthetic-user:synthetic-pass,"
        " sni=tls.example, salamander-password=synthetic-obfs",
        "vmess": f"JP 01 = vmess, vmess.example, 443, username={UUID}1, tls=true,"
        " sni=tls.example, vmess-aead=true, ws=true, ws-path=/ws",
        "vless": f"JP 01 = vless, vless.example, 443, username={UUID}2, tls=true,"
        " sni=tls.example, ws=true, ws-path=/ws",
    }


def test_reality_vision_and_grpc(nodes):
    base = {k: v for k, v in nodes["vless"].items() if k != "transport_options"}
    reality = changed(
        base,
        transport="tcp",
        security="reality",
        tls={
            "sni": "www.example",
            "client_fingerprint": "chrome",
            "reality": {"public_key": "PUBLIC", "short_id": "ab", "spider_x": "/"},
        },
        protocol_options={"flow": "xtls-rprx-vision", "encryption": "none"},
    )
    assert to_surge(reality, "R").endswith(
        f"username={UUID}2, reality-public-key=PUBLIC, reality-short-id=ab,"
        " sni=www.example, flow=xtls-rprx-vision"
    )
    grpc = changed(base, transport="grpc", transport_options={"service_name": "svc"})
    assert to_surge(grpc, "G").endswith("sni=tls.example, grpc=true, grpc-service-name=svc")
    with pytest.raises(AssetError):
        to_surge(changed(grpc, security="none", tls={}), "G")


def test_websocket_host_stands_in_for_a_missing_sni(nodes):
    node = changed(nodes["vless"], tls={}, transport_options={"host": "cdn.example", "path": "/w"})
    assert "tls=true, sni=cdn.example, ws=true" in to_surge(node, "W")


def test_separators_in_names_and_secrets_cannot_add_parameters(nodes):
    line = to_surge(changed(nodes["trojan"], password="a,b=c;d"), 'x = direct, "y"')
    assert line.startswith("x - direct  'y' = trojan, ") and 'password="a,b=c;d"' in line
    assert 'password="a //b"' in to_surge(changed(nodes["trojan"], password="a //b"), "x")
    assert to_surge(nodes["trojan"], "#1 [JP]").startswith("1 [JP] = trojan")
    for secret in ('a"b', "a\nb = direct"):
        with pytest.raises(AssetError):
            to_surge(changed(nodes["trojan"], password=secret), "x")


@pytest.mark.parametrize(
    "protocol,values",
    [
        ("trojan", {"transport": "grpc", "transport_options": {"service_name": "s"}}),
        ("vmess", {"protocol_options": {"cipher": "zero"}}),
        ("shadowsocks", {"protocol_options": {"cipher": "xchacha20"}}),
        ("anytls", {"extensions": {"clash": {"fingerprint": "ab"}}}),
    ],
)
def test_what_surge_cannot_express_is_refused(nodes, protocol, values):
    with pytest.raises(AssetError, match="RUNTIME_UNSUPPORTED"):
        to_surge(changed(nodes[protocol], **values), "x")
