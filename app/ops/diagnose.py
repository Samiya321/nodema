"""Why nodes cannot be tested: counts of conversion rejection reasons.

Read-only. Output holds protocol names, field names and counts only (never values),
so it is safe in public Actions logs.
"""

import json
import re
from collections import Counter

import sqlalchemy as sa

from app.domain import AssetError, Unsupported
from app.exports.conversion import to_mihomo
from app.ingestion.fetcher import read_body
from app.parsers.core import MAX_BYTES, _decode64, parse_document

BATCH = 1000


def _encoding_class(body):
    if not body:
        return "MISSING"
    try:
        text = body.decode("utf-8-sig").strip()
    except UnicodeError:
        return _binary_class(body)
    if len(text) % 2 == 0 and re.fullmatch("[0-9a-fA-F]{32,}", text):
        return "HEX_TEXT"
    try:
        inner = _decode64(text)
    except AssetError:
        return "UTF8_OTHER"
    if b"\x00" in inner:
        return "BASE64_" + _binary_class(inner)
    try:
        inner.decode("utf-8-sig")
    except UnicodeError:
        return "BASE64_" + _binary_class(inner)
    return "BASE64_UTF8"


def _parsed(body):
    try:
        return bool(parse_document(body).nodes)
    except AssetError:
        return False


def _binary_class(body):
    if body.startswith(b"\x1f\x8b"):
        try:
            unpacked = read_body([body], b"gzip", MAX_BYTES)
        except AssetError:
            return "GZIP_INVALID"
        return "GZIP_PARSED" if _parsed(unpacked) else "GZIP_OTHER"
    for signature, kind in (
        (b"Salted__", "SALTED"),
        (b"\x89PNG\r\n\x1a\n", "PNG"),
        (b"\xff\xd8\xff", "JPEG"),
        (b"GIF8", "GIF"),
        (b"RIFF", "RIFF"),
        (b"PK\x03\x04", "ZIP"),
        (b"%PDF-", "PDF"),
        (b"\x7fELF", "ELF"),
        (b"\x00asm", "WASM"),
        (b"\xfd7zXZ", "XZ"),
    ):
        if body.startswith(signature):
            return kind
    markers = any(term in body for term in (b"://", b"proxies:", b'"outbounds"', b"[Proxy]"))
    if body.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        encoding, label = "utf-32", "UTF32_BOM"
    elif body.startswith((b"\xff\xfe", b"\xfe\xff")):
        encoding, label = "utf-16", "UTF16_BOM"
    elif b"\x00" in body:
        if len(body) % 2 == 0:
            for offset, codec, kind in ((1, "utf-16-le", "UTF16_LE"), (0, "utf-16-be", "UTF16_BE")):
                if body[offset::2].count(0) > len(body) // 4:
                    try:
                        if _parsed(body.decode(codec).encode()):
                            return kind + "_PARSED"
                    except UnicodeError:
                        pass
        return "SUBSCRIPTION_MARKERS" if markers else "BINARY_NUL"
    else:
        encoding, label = "gb18030", "POSSIBLE_GB18030"
    try:
        text = body.decode(encoding)
    except UnicodeError:
        if markers:
            return "SUBSCRIPTION_MARKERS"
        return "BINARY_CONTROL" if re.search(rb"[\x01-\x08\x0e-\x1f]", body) else "UNRECOGNIZED"
    if _parsed(text.encode()):
        return label + "_PARSED"
    if text.lstrip().lower().startswith(("<html", "<!doctype html")):
        return label + "_HTML"
    if "://" in text or "proxies:" in text or '"outbounds"' in text:
        return label + "_SUBSCRIPTION_MARKERS"
    return label + "_OTHER"


def encoding_summary(sessions):
    """Classify stored failures only. Content-Type isn't retained by ingestion."""
    counts = Counter()
    with sessions.begin() as session:
        session.execute(sa.text("SET TRANSACTION READ ONLY"))
        snapshots = session.scalars(
            sa.text(
                "SELECT payload_data FROM sources WHERE deleted_at IS NULL"
                " AND last_error_code='INVALID_ENCODING'"
            ).execution_options(yield_per=8)
        )
        for body in snapshots:
            size = len(body or b"")
            bucket = "lt1K" if size < 1024 else "lt64K" if size < 65536 else "ge64K"
            counts[f"{bucket}_{_encoding_class(body)}"] += 1
    return dict(counts)


def unsupported_reasons(sessions, *, limit: int = 30) -> dict:
    """Re-run the runtime conversion for every node whose current status is UNSUPPORTED."""
    reasons: Counter = Counter()
    total = 0
    query = sa.text(
        "SELECT n.protocol, n.config_data FROM nodes n"
        " JOIN node_current_status c ON c.node_id=n.id"
        " WHERE c.status='UNSUPPORTED' AND n.enabled"
    )
    with sessions() as session:
        for row in session.execute(query.execution_options(yield_per=BATCH)):
            total += 1
            reasons[(row.protocol, _reason(row.config_data))] += 1
    return {
        "nodes": total,
        "reasons": [
            {"protocol": protocol, "reason": reason, "nodes": count}
            for (protocol, reason), count in reasons.most_common(limit)
        ],
        "other_reasons": sum(reasons.values()) - sum(c for _, c in reasons.most_common(limit)),
    }


def _reason(config_data) -> str:
    try:
        to_mihomo(json.loads(bytes(config_data)), "diagnose")
    except Unsupported as error:
        return error.reason
    except AssetError as error:
        return "error:" + error.code
    except (KeyError, TypeError, ValueError):
        return "malformed"
    return "convertible_now"  # rejected earlier by an older converter; a retest fixes it


def _features(identity: dict) -> list[str]:
    """Which new conversion mappings a node relies on (labels only)."""
    from app.exports.compat import compatible

    d = compatible(identity)
    tls, options = d.get("tls", {}), d.get("transport_options", {})
    found = []
    if identity.get("transport") == "raw":
        found.append("raw")
    if options.get("header_type") == "http":
        found.append("tcp_http_header")
    if "spider_x" in tls.get("reality", {}):
        found.append("reality_spider_x")
    return found or ["baseline"]


def mapping_outcomes(sessions, *, hours: int = 30) -> dict:
    """Recently checked nodes by new mapping: UP vs DOWN and the top DOWN error codes.
    A mapping that is systematically wrong shows as near 0% UP with its own errors."""
    stats: dict = {}
    query = sa.text(
        "SELECT n.config_data, c.status, c.last_error_code FROM nodes n"
        " JOIN node_current_status c ON c.node_id=n.id"
        " WHERE n.enabled AND c.status IN ('UP','DEGRADED','DOWN')"
        " AND c.last_checked_at > now() - make_interval(hours => :hours)"
    )
    with sessions() as session:
        for row in session.execute(query.execution_options(yield_per=BATCH), {"hours": hours}):
            try:
                features = _features(json.loads(bytes(row.config_data)))
            except (KeyError, TypeError, ValueError):
                continue
            for feature in features:
                entry = stats.setdefault(feature, {"up": 0, "down": 0, "errors": Counter()})
                if row.status == "DOWN":
                    entry["down"] += 1
                    entry["errors"][row.last_error_code or "none"] += 1
                else:
                    entry["up"] += 1
    return {
        feature: {
            "up": e["up"],
            "down": e["down"],
            "up_ratio": round(e["up"] / (e["up"] + e["down"]), 3),
            "down_errors": dict(e["errors"].most_common(5)),
        }
        for feature, e in sorted(stats.items())
    }


def unsupported_protocol_names(sessions) -> dict:
    """Protocol names the parser could not read, summed over sources' last parse."""
    query = sa.text(
        "SELECT p.key, sum(p.value::bigint) AS n FROM sources s,"
        " jsonb_each_text(coalesce(s.last_parse_summary->'unsupported_protocols','{}')) p"
        " WHERE s.deleted_at IS NULL GROUP BY p.key ORDER BY n DESC LIMIT 40"
    )
    with sessions() as session:
        return {row.key: int(row.n) for row in session.execute(query)}
