"""Reads and edits the Worker performs in production, repeated here so integration
tests can exercise the shared database functions from Python."""

import hashlib
import hmac
import json
import secrets
from datetime import UTC, datetime
from uuid import UUID, uuid4

import sqlalchemy as sa
from sqlalchemy.orm import defer

from app.database.models import (
    ExportArtifact,
    ExportVersion,
    GradingPolicy,
    GradingPolicyRevision,
    Node,
    NodeSource,
    Source,
)
from app.domain import AssetError
from app.exports.render import FORMATS, render_snapshot, validate
from app.exports.service import ExportService
from app.ingestion.service import AssetService, utcnow
from app.nodes.catalog import Catalog
from app.nodes.grading import validate_grading
from app.nodes.naming import render_name
from app.scans.common import now


def set_grading(sessions, policy):
    with sessions.begin() as session:
        row = session.get(GradingPolicy, 1, with_for_update=True)
        row.policy, row.version = validate_grading(policy), row.version + 1
        row.updated_at = datetime.now(UTC)
        session.add(GradingPolicyRevision(version=row.version, policy=row.policy))


class Assets(AssetService):
    def request_sync(self, source_id: UUID):
        with self.sessions.begin() as session:
            source = self._source(session, source_id, lock=True)
            if not source.enabled:
                raise AssetError("SOURCE_DISABLED")
            source.sync_requested_at = source.updated_at = utcnow()
            source.revision += 1

    def list_nodes(self, *, node_id: UUID | None = None):
        with self.sessions() as session:
            from app.scans.common import scope_clause

            # Same rule as scans and the catalog: retained nodes stay eligible; airport
            # nodes follow their subscription's state (paused/expired/out of traffic).
            effective = scope_clause("ALL")
            count = (
                sa.select(sa.func.count())
                .select_from(NodeSource)
                .where(NodeSource.node_id == Node.id)
                .scalar_subquery()
            )
            present = (
                sa.select(sa.func.count())
                .select_from(NodeSource)
                .join(Source)
                .where(
                    NodeSource.node_id == Node.id,
                    NodeSource.is_present.is_(True),
                    Source.deleted_at.is_(None),
                )
                .scalar_subquery()
            )
            query = sa.select(Node, effective.label("has_source"), count, present).order_by(
                Node.short_id
            )
            if node_id is not None:
                query = query.where(Node.id == node_id)
            rows = session.execute(query)
            return [
                {
                    "id": n.id,
                    "short_id": n.short_id,
                    "name": render_name(
                        n.short_id, n.protocol, n.transport, n.security, self.name_template
                    ),
                    "protocol": n.protocol,
                    "server_host": n.server_host,
                    "server_port": n.server_port,
                    "transport": n.transport,
                    "security": n.security,
                    "enabled": n.enabled,
                    "eligible": n.enabled and active,
                    "line_type": n.line_type,
                    "first_seen_at": n.first_seen_at,
                    "last_seen_at": n.last_seen_at,
                    "source_count": source_count,
                    "present_source_count": present_count,
                }
                for n, active, source_count, present_count in rows
            ]

    def get_node(self, node_id: UUID):
        for node in self.list_nodes(node_id=node_id):
            if node["id"] == node_id:
                with self.sessions() as session:
                    node["sources"] = [
                        {
                            "source_id": x.source_id,
                            "is_present": x.is_present,
                            "first_seen_at": x.first_seen_at,
                            "last_seen_at": x.last_seen_at,
                            "name": source.name,
                            "enabled": source.enabled,
                            "deleted": source.deleted_at is not None,
                        }
                        for x, source in session.execute(
                            sa.select(NodeSource, Source)
                            .join(Source)
                            .where(NodeSource.node_id == node_id)
                        )
                    ]
                return node
        raise AssetError("NODE_NOT_FOUND")


class CatalogReader(Catalog):
    def source_lineage(self, source_id, relation="present", offset=0, limit=50):
        if relation not in {"history", "present", "current", "stale", "children", "references"}:
            raise AssetError("INVALID_NODE_QUERY")
        if not 0 <= offset <= 2147483647 or not 1 <= limit <= 100:
            raise AssetError("INVALID_PAGINATION")
        with self.sessions() as session:
            args = dict(
                id=source_id,
                relation=relation,
                off=offset,
                lim=limit,
                fresh=self.settings.freshness_hours,
                tpl=self.settings.name_template,
            )
            detail = session.scalar(
                sa.text("SELECT nodema_source_lineage(:id,:fresh,:tpl,:relation,:off,:lim)"),
                args,
            )
            if detail is None:
                raise AssetError("SOURCE_NOT_FOUND")
            return detail


class ExportClient(ExportService):
    def preview(self, format, filters):
        with self.sessions() as session:
            normalized = validate(session, format, filters)
            count = session.scalar(
                sa.text("SELECT nodema_export_preview_count(CAST(:f AS jsonb),now(),:fresh,:tpl)"),
                dict(
                    f=json.dumps(normalized),
                    fresh=self.settings.freshness_hours,
                    tpl=self.settings.name_template,
                ),
            )
            return {"count": count}

    def preview_members(self, format, filters, offset=0, limit=50, profile=None):
        if not 0 <= offset <= 2147483647 or not 1 <= limit <= 100:
            raise AssetError("INVALID_PAGINATION")
        with self.sessions() as session:
            normalized = validate(session, format, filters)
            return session.scalar(
                sa.text(
                    "SELECT nodema_export_preview_page(CAST(:filters AS jsonb),now(),:fresh,"
                    ":template,:offset,:limit,:profile)"
                ),
                {
                    "filters": json.dumps(normalized),
                    "fresh": self.settings.freshness_hours,
                    "template": self.settings.name_template,
                    "offset": offset,
                    "limit": limit,
                    "profile": profile,
                },
            )

    def member_page(self, export_id, offset=0, limit=50, version=None):
        if not 0 <= offset <= 2147483647 or not 1 <= limit <= 100:
            raise AssetError("INVALID_PAGINATION")
        if version is not None and not 0 <= version <= 2147483647:
            raise AssetError("INVALID_REQUEST")
        with self.sessions() as session:
            result = session.scalar(
                sa.text(
                    "SELECT nodema_export_member_page(:id,:off,:lim,:fresh,"
                    "coalesce((SELECT template FROM naming_rules WHERE id=1),:tpl),:version)"
                ),
                dict(
                    id=export_id,
                    off=offset,
                    lim=limit,
                    version=version,
                    fresh=self.settings.freshness_hours,
                    tpl=self.settings.name_template,
                ),
            )
            if not result:
                raise AssetError("EXPORT_NOT_AVAILABLE")
            return result

    def update(self, export_id, values):
        if not isinstance(values, dict) or set(values) - {
            "name",
            "format",
            "filters",
            "expires_in_hours",
            "expected_revision",
        }:
            raise AssetError("INVALID_EXPORT_FILTER")
        with self.sessions.begin() as session:
            profile = session.get(
                ExportArtifact,
                export_id,
                with_for_update=True,
                options=[defer(ExportArtifact.payload_data, raiseload=True)],
            )
            if profile is None or profile.revoked_at:
                raise AssetError("EXPORT_NOT_AVAILABLE")
            if "expected_revision" in values and (
                type(values["expected_revision"]) is not int
                or values["expected_revision"] != profile.request_revision
            ):
                raise AssetError("EXPORT_REVISION_CONFLICT")
            if "name" in values:
                name = values["name"]
                if (
                    not isinstance(name, str)
                    or not 1 <= len(name.strip()) <= 80
                    or any(ord(c) < 32 for c in name)
                ):
                    raise AssetError("INVALID_EXPORT_NAME")
                profile.name = name.strip()
            if "filters" in values or "format" in values:
                fmt = values.get("format", profile.format)
                profile.filter_spec = validate(
                    session, fmt, values.get("filters", profile.filter_spec)
                )
                profile.format = fmt
            if "expires_in_hours" in values:
                profile.expires_at = self._expiry(values["expires_in_hours"])
        return self.get(export_id)

    def link(self, export_id, *, rotate=False):
        with self.sessions.begin() as session:
            profile = session.get(
                ExportArtifact,
                export_id,
                options=[defer(ExportArtifact.payload_data, raiseload=True)],
                with_for_update=rotate,
            )
            if profile is None or profile.revoked_at:
                raise AssetError("EXPORT_NOT_AVAILABLE")
            if rotate:
                profile.token_value = secrets.token_urlsafe(32)
                profile.token_hash = hashlib.sha256(profile.token_value.encode()).digest()
            if profile.token_value is None:
                raise AssetError("EXPORT_TOKEN_LEGACY")
            return {"id": profile.id, "token": profile.token_value}

    def versions(self, export_id):
        self.get(export_id)
        with self.sessions() as session:
            return [
                dict(row)
                for row in session.execute(
                    sa.select(ExportVersion.__table__)
                    .where(ExportVersion.export_id == export_id)
                    .order_by(ExportVersion.version_no.desc())
                    .limit(20)
                ).mappings()
            ]

    def _render(self, format, filters=None):
        result = render_snapshot(self.assets, self.settings, format, filters, now())
        return result["payload"], result["node_count"]

    def download(self, export_id, token, *, etag=None):
        with self.sessions() as session:
            profile = session.execute(
                sa.select(
                    ExportArtifact.format,
                    ExportArtifact.token_hash,
                    ExportArtifact.expires_at,
                    ExportArtifact.revoked_at,
                ).where(ExportArtifact.id == export_id)
            ).one_or_none()
            if (
                profile is None
                or profile.revoked_at
                or (profile.expires_at and profile.expires_at <= now())
                or not hmac.compare_digest(
                    profile.token_hash, hashlib.sha256(token.encode()).digest()
                )
            ):
                raise AssetError("EXPORT_NOT_AVAILABLE")
            row = session.execute(
                sa.text(
                    "SELECT format,payload_data,payload_hash FROM export_artifacts e "
                    "WHERE id=:id AND token_hash=:hash AND payload_bytes BETWEEN 0 AND 10485760 "
                    "AND octet_length(payload_data)=payload_bytes AND nodema_export_serving(e)"
                ),
                {"id": export_id, "hash": profile.token_hash},
            ).one_or_none()
            if row is None:
                raise AssetError("EXPORT_PENDING")
            payload = bytes(row.payload_data)

        from app.ops.usage import Usage

        Usage(self.sessions).best_effort(
            uuid4(),
            "SUBSCRIPTION",
            entity_id=export_id,
            outcome="COMPLETED",
            subscription_downloads=1,
            subscription_bytes=len(payload),
        )
        return payload, *FORMATS[row.format]


def set_scan_clock(monkeypatch, clock):
    """Every scan step reads the same fake time."""
    for step in ("planning", "batching", "execution", "publication", "archive"):
        monkeypatch.setattr(f"app.scans.{step}.now", clock)
