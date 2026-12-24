"""One bounded Python renderer, used by Actions and local export verification."""

import csv
import io
import json
from datetime import timedelta
from uuid import UUID

import sqlalchemy as sa
import yaml

from app.database.models import CatalogState, NamingRule
from app.domain import AssetError
from app.exports.conversion import to_mihomo, to_singbox, to_uri
from app.exports.surge import surge_name, to_surge

MAX_EXPORT_BYTES = 10_485_760
# A file outlives a few failed daily checks; clients prefer an older list to none.
SERVE_FOR = timedelta(days=7)
# Daily checks finish well within this; without one, results age out and lists shrink.
CHECKS_LATE_AFTER = timedelta(hours=30)
FORMATS = {
    "mihomo": ("text/yaml", "yaml"),
    "singbox": ("application/json", "json"),
    "uri": ("text/plain", "txt"),
    "surge": ("text/plain", "conf"),
    "json": ("application/json", "json"),
    "csv": ("text/csv", "csv"),
}
CSV_FIELDS = [
    "short_id",
    "name",
    "protocol",
    "server_host",
    "server_port",
    "status",
    "quality_grade",
    "entry_country",
    "entry_asn",
    "exit_country",
    "exit_asn",
    "asn_label",
    "http_duration_ms",
    "peak_rtt_ms",
    "peak_loss",
    "avail_7d",
    "checked_7d",
    "udp",
    "first_seen_at",
    "age_days",
    "checked_days",
    "available_days",
    "lifetime_availability",
]
REPORT_FIELDS = set(CSV_FIELDS) | {
    "transport",
    "security",
    "exit_ip",
    "last_checked_at",
    "node_group",
    "vantage",
}


def validate(session, format, filters):
    if format not in FORMATS:
        raise AssetError("INVALID_EXPORT_FORMAT")
    if not isinstance(filters, dict):
        raise AssetError("INVALID_EXPORT_FILTER")
    try:
        return session.scalar(
            sa.text("SELECT nodema_validate_export(:format,CAST(:filters AS jsonb))"),
            {"format": format, "filters": json.dumps(filters, allow_nan=False, default=str)},
        )
    except (sa.exc.DBAPIError, ValueError, TypeError):
        raise AssetError("INVALID_EXPORT_FILTER") from None


class Renderer:
    def __init__(self, format):
        if format not in FORMATS:
            raise AssetError("INVALID_EXPORT_FORMAT")
        self.format, self.body, self.count, self.skipped = format, bytearray(), 0, 0
        self.names = set()
        if format in ("json", "singbox"):
            self.push("[" if format == "json" else '{"outbounds":[')
        elif format == "csv":
            self.push(b"\xef\xbb\xbf")
            self.push(self.csv_row(dict(zip(CSV_FIELDS, CSV_FIELDS, strict=True))))

    def push(self, data):
        raw = data.encode() if isinstance(data, str) else data
        if len(self.body) + len(raw) > MAX_EXPORT_BYTES:
            raise AssetError("EXPORT_TOO_LARGE")
        self.body.extend(raw)

    @staticmethod
    def csv_row(node):
        stream = io.StringIO()
        writer = csv.writer(stream)
        values = [node.get(field) for field in CSV_FIELDS]
        writer.writerow(
            [
                "'" + value
                if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r"))
                else value
                for value in values
            ]
        )
        return stream.getvalue()

    def append(self, node, identity=None):
        """Add one node; False when this format cannot express it (others still can)."""
        if self.format == "surge":
            node = {**node, "name": surge_name(node["name"])}
        # Clients reject duplicate proxy names; never emit one even if a template lacks {SEQ}.
        if node.get("name") in self.names:
            node = {**node, "name": f"{node['name']} {node.get('short_id', self.count)}"}
        proxy = None
        convert = {
            "mihomo": to_mihomo,
            "singbox": to_singbox,
            "uri": to_uri,
            "surge": to_surge,
        }.get(self.format)
        if convert:
            try:
                proxy = convert(identity, node["name"])
            except AssetError as error:
                if error.code != "RUNTIME_UNSUPPORTED":
                    raise
                # E.g. a Reality or plugin option a URI cannot carry: skip the node,
                # never fail the whole subscription for it.
                self.skipped += 1
                return False
            # Clash/mihomo relays UDP (Wi-Fi Calling, QUIC, games) only when asked to;
            # a node that declares TCP only keeps its explicit udp: false.
            if self.format == "mihomo" and proxy.get("udp") is not False:
                proxy = {**proxy, "udp": True}
        self.names.add(node.get("name"))
        if self.format == "json":
            self.push(
                ("," if self.count else "")
                + json.dumps(
                    {k: v for k, v in node.items() if k in REPORT_FIELDS},
                    ensure_ascii=False,
                    default=str,
                )
            )
        elif self.format == "csv":
            self.push(self.csv_row(node))
        elif self.format == "mihomo":
            if not self.count:
                self.push("proxies:\n")
            self.push(yaml.safe_dump([proxy], allow_unicode=True, sort_keys=False))
        elif self.format == "singbox":
            self.push(("," if self.count else "") + json.dumps(proxy, ensure_ascii=False))
        else:
            self.push(proxy + "\n")
        self.count += 1
        return True

    def finish(self):
        if self.format in ("json", "singbox"):
            self.push("]" if self.format == "json" else "]}")
        elif self.format == "mihomo" and not self.count:
            self.push("proxies: []\n")
        return bytes(self.body)


def render_snapshot(assets, settings, format, filters, at, heartbeat=None):
    with assets.sessions() as session:
        session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        session.execute(sa.text("SET TRANSACTION READ ONLY"))
        filters = validate(session, format, filters or {})
        ordering, limit = filters.pop("sort"), filters.pop("limit")
        epoch = session.scalar(sa.select(CatalogState.revision).where(CatalogState.id == 1))
        template = (
            session.scalar(sa.select(NamingRule.template).where(NamingRule.id == 1))
            or settings.name_template
        )
        filters = session.scalar(
            sa.text("SELECT nodema_export_candidate_filters(CAST(:filters AS jsonb),:at,:fresh)"),
            dict(filters=json.dumps(filters), at=at, fresh=settings.freshness_hours),
        )
        skipped_ids = set()
        writer, members = Renderer(format), []
        offset = 0
        while offset < limit:
            if heartbeat:
                heartbeat()
            page = session.scalar(
                sa.text(
                    "SELECT nodema_node_page(CAST(:filters AS jsonb),:sort,:offset,:limit,"
                    ":fresh,:tpl,:projection)"
                ),
                dict(
                    filters=json.dumps(filters),
                    sort=ordering,
                    offset=offset,
                    limit=min(1000, limit - offset),
                    fresh=settings.freshness_hours,
                    tpl=template,
                    projection="report" if format in ("json", "csv") else "identity",
                ),
            )
            items = page["items"]
            if not items:
                break
            members.extend(item["id"] for item in items)
            if format in ("json", "csv"):
                for item in items:
                    writer.append(item)
            else:
                lengths = dict(
                    session.execute(
                        sa.text(
                            "SELECT id,octet_length(config_data) FROM nodes "
                            "WHERE id=ANY(CAST(:ids AS uuid[]))"
                        ),
                        {"ids": [i["id"] for i in items]},
                    ).all()
                )
                start = 0
                while start < len(items):
                    end, size = start, 0
                    while end < len(items):
                        length = lengths[UUID(items[end]["id"])]
                        if length > MAX_EXPORT_BYTES:
                            raise AssetError("EXPORT_TOO_LARGE")
                        if end > start and size + length > 1_048_576:
                            break
                        size += length
                        end += 1
                    chunk = items[start:end]
                    stored = dict(
                        session.execute(
                            sa.text(
                                "SELECT id,config_data FROM nodes "
                                "WHERE id=ANY(CAST(:ids AS uuid[]))"
                            ),
                            {"ids": [i["id"] for i in chunk]},
                        ).all()
                    )
                    for item in chunk:
                        try:
                            identity = json.loads(bytes(stored[UUID(item["id"])]))
                        except (ValueError, TypeError, KeyError):
                            raise AssetError("STORED_DATA_INVALID") from None
                        if not writer.append(item, identity):
                            skipped_ids.add(item["id"])
                    start = end
            offset += len(items)
            if offset >= page["total"]:
                break
        return {
            "payload": writer.finish(),
            "node_count": writer.count,
            "members": [m for m in members if m not in skipped_ids],
            "skipped_unsupported": writer.skipped,
            "catalog_revision": epoch,
            "valid_until": at + SERVE_FOR,
        }
