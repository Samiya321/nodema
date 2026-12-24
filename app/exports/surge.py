"""Surge proxy lines, translated from the Mihomo configuration the node was tested with.

Needs Surge iOS 6.0 / Mac 6.12 for VLESS. A node Surge cannot express is refused.
"""

from collections.abc import Mapping
from typing import Any

from app.domain import Unsupported, field_label
from app.exports.compat import compatible, without_client_preferences
from app.exports.conversion import to_mihomo

# Handled by Surge itself: ClientHello, ALPN, UDP encoding, session pooling, upload rate.
AUTOMATIC = {
    "client-fingerprint",
    "alpn",
    "packet-encoding",
    "idle-session-check-interval",
    "idle-session-timeout",
    "min-idle-session",
    "up",
}
VMESS_CIPHERS = {
    "auto": None,
    "aes-128-gcm": "aes-128-gcm",
    "chacha20-poly1305": "chacha20-ietf-poly1305",
}
SS_CIPHERS = {
    "2022-blake3-aes-128-gcm",
    "2022-blake3-aes-256-gcm",
    "aes-128-gcm",
    "aes-192-gcm",
    "aes-256-gcm",
    "chacha20-ietf-poly1305",
    "xchacha20-ietf-poly1305",
    "rc4-md5",
    "aes-128-cfb",
    "aes-192-cfb",
    "aes-256-cfb",
    "aes-128-ctr",
    "aes-192-ctr",
    "aes-256-ctr",
    "chacha20-ietf",
    "none",
}


def surge_name(name: str) -> str:
    """Surge ends a name at "=", a list item at "," and ignores lines starting like a comment."""
    return name.replace("=", "-").replace(",", " ").replace('"', "'").lstrip("#;/[ ").strip()


def _value(value: Any) -> str:
    text = "true" if value is True else "false" if value is False else str(value)
    if '"' in text or any(ord(c) < 32 for c in text):
        raise Unsupported("surge_value")
    # Quotes keep separators and comment marks inside the value.
    quoted = text != text.strip() or any(c in text for c in (",", ";", "#", "=", "//"))
    return f'"{text}"' if quoted else text


def _websocket(options: dict[str, Any]) -> dict[str, Any]:
    path, headers = options.pop("path", None) or "/", options.pop("headers", {})
    if options:
        raise Unsupported("surge_ws:" + field_label(options))
    if any(not isinstance(v, str) or "|" in v for v in headers.values()):
        raise Unsupported("surge_ws_headers")
    return {
        "ws": True,
        "ws-path": path if path.startswith("/") else "/" + path,
        **({"ws-headers": "|".join(f"{k}:{v}" for k, v in headers.items())} if headers else {}),
    }


def _transport(proxy: dict[str, Any]) -> dict[str, Any]:
    network = proxy.pop("network", "tcp")
    if network == "tcp":
        return {}
    if network == "ws":
        return _websocket(dict(proxy.pop("ws-opts", {})))
    if network == "grpc" and proxy["type"] == "vless":
        service = proxy.pop("grpc-opts", {}).get("grpc-service-name")
        return {"grpc": True, **({"grpc-service-name": service} if service else {})}
    raise Unsupported("surge_transport:" + field_label([network]))


def _tls(proxy: dict[str, Any], transport: Mapping[str, Any]) -> dict[str, Any]:
    """TLS parameters. Mihomo falls back to the WebSocket Host for SNI; Surge must be told."""
    sni = proxy.pop("servername", None) or proxy.pop("sni", None)
    if not sni and proxy["type"] in ("vless", "vmess") and "ws-headers" in transport:
        headers = dict(h.split(":", 1) for h in transport["ws-headers"].split("|"))
        sni = headers.get("Host")
    insecure = proxy.pop("skip-cert-verify", False)
    return {**({"sni": sni} if sni else {}), **({"skip-cert-verify": True} if insecure else {})}


def _v2ray(proxy: dict[str, Any]) -> dict[str, Any]:
    out = {"username": proxy.pop("uuid")}
    transport, tls, reality = (
        _transport(proxy),
        proxy.pop("tls", False),
        proxy.pop("reality-opts", None),
    )
    if transport.get("grpc") and not tls:
        raise Unsupported("surge_grpc_without_tls")
    if reality and transport.get("ws"):
        raise Unsupported("surge_reality_ws")
    encrypted = _tls(proxy, transport)  # always taken out, only meaningful with TLS
    if reality:
        if "sni" not in encrypted:
            raise Unsupported("surge_reality_sni")
        short_id = reality.get("short-id")
        out |= {
            "reality-public-key": reality["public-key"],
            **({"reality-short-id": short_id} if short_id else {}),
            "sni": encrypted["sni"],
        }
    elif tls:
        out |= {"tls": True, **encrypted}
    if proxy["type"] == "vmess":
        cipher = proxy.pop("cipher")
        if cipher not in VMESS_CIPHERS:
            raise Unsupported("surge_cipher:" + field_label([cipher]))
        if VMESS_CIPHERS[cipher]:
            out["encrypt-method"] = VMESS_CIPHERS[cipher]
        out["vmess-aead"] = int(proxy.pop("alterId")) == 0
    else:
        flow, encryption = proxy.pop("flow", None), proxy.pop("encryption", None)
        if flow not in (None, "", "xtls-rprx-vision"):
            raise Unsupported("surge_flow")
        if flow:
            out["flow"] = flow
        if encryption not in (None, "", "none"):
            out["encryption"] = encryption
    return out | transport


def _hysteria2(proxy: dict[str, Any]) -> dict[str, Any]:
    out = {"password": proxy.pop("password"), **_tls(proxy, {})}
    if ports := proxy.pop("ports", None):
        out["port-hopping"] = ports.replace(",", ";")
    if "hop-interval" in proxy:
        out["port-hopping-interval"] = proxy.pop("hop-interval")
    if "down" in proxy:
        out["download-bandwidth"] = proxy.pop("down")
    if proxy.pop("obfs", None):
        out["salamander-password"] = proxy.pop("obfs-password")
    return out


def _shadowsocks(proxy: dict[str, Any]) -> dict[str, Any]:
    cipher = proxy.pop("cipher")
    if cipher not in SS_CIPHERS:
        raise Unsupported("surge_cipher:" + field_label([cipher]))
    proxy.pop("skip-cert-verify", None)  # Shadowsocks has no certificate to verify
    out = {
        "encrypt-method": cipher,
        "password": proxy.pop("password"),
        "udp-relay": proxy.get("udp") is not False,
    }
    if plugin := proxy.pop("plugin", None):
        if plugin != "obfs":
            raise Unsupported("surge_plugin:" + field_label([plugin]))
        options = proxy.pop("plugin-opts")
        out["obfs"] = options["mode"]
        if "host" in options:
            out["obfs-host"] = options["host"]
    return out


def _password(proxy: dict[str, Any]) -> dict[str, Any]:
    if "reality-opts" in proxy:
        raise Unsupported("surge_reality")
    transport = _transport(proxy)
    return {"password": proxy.pop("password"), **_tls(proxy, transport), **transport}


CONVERTERS = {
    "vless": _v2ray,
    "vmess": _v2ray,
    "trojan": _password,
    "anytls": _password,
    "hysteria2": _hysteria2,
    "ss": _shadowsocks,
}


def to_surge(identity: dict[str, Any], name: str) -> str:
    tested = to_mihomo(without_client_preferences(compatible(identity)), name)
    proxy = {k: v for k, v in tested.items() if k not in AUTOMATIC}
    parameters = CONVERTERS[proxy["type"]](proxy)
    unknown = set(proxy) - {"name", "type", "server", "port", "udp"}
    if unknown:
        raise Unsupported("surge:" + field_label(unknown))
    fields = [proxy["type"], proxy["server"], str(proxy["port"])]
    fields += [f"{key}={_value(value)}" for key, value in parameters.items()]
    return f"{surge_name(name)} = {', '.join(fields)}"
