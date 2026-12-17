import hashlib
import hmac
import json
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from time import perf_counter
from urllib.parse import urlsplit
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import defer

from app.database.models import Node, NodeSource, Source, short_id_sequence
from app.database.recovery import reconnect
from app.domain import (
    AssetError,
    InputFormat,
    NormalizedNode,
    SourceType,
    credential_key,
    issue_dicts,
)
from app.ingestion.airport import is_info_node, parse_airport_headers
from app.ingestion.bulk import subscription_url
from app.ingestion.children import apply_airport, materialize
from app.ingestion.fetcher import Fetcher
from app.naming import DEFAULT_TEMPLATE, render_name
from app.parsers import PARSER_VERSION, parse_document
from app.parsers.substore import parse_substore_index
from app.security.crypto import FINGERPRINT_VERSION, canonical_json, fingerprint

SOURCE_KINDS = ("AUTO", "AIRPORT", "SELF_HOSTED")


def utcnow():
    return datetime.now(UTC)


def source_due(last_checked, interval, at, timezone="Asia/Shanghai"):
    if last_checked is None:
        return True
    if interval % 86400 == 0:
        zone = ZoneInfo(timezone)
        days = (at.astimezone(zone).date() - last_checked.astimezone(zone).date()).days
        return days >= interval // 86400
    return (at - last_checked).total_seconds() >= interval


# A link failing for this long (or never working since it was added) is synced weekly
# instead of daily: dead upstreams stop costing every run, a manual sync still works.
DORMANT_AFTER = timedelta(days=7)
LOCAL_BINARY = "SUBSTORE_LOCAL_BASE64_NOT_UTF8"


def source_dormant(source, at):
    if source["last_sync_status"] != "FAILED" or source["sync_requested_at"] is not None:
        return False
    since, checked = source["last_success_at"] or source["created_at"], source["last_checked_at"]
    return (
        since is not None
        and checked is not None
        and at - since >= DORMANT_AFTER
        and at - checked < DORMANT_AFTER
    )


class AssetService:
    def __init__(
        self,
        sessions,
        fingerprint_key: bytes,
        *,
        fetcher=None,
        max_bytes=10_485_760,
        max_items=200_000,
        sync_interval=86400,
        name_template=DEFAULT_TEMPLATE,
        substore_max_fetches=256,
        substore_max_depth=3,
        substore_timeout=120,
        substore_max_items=200_000,
    ):
        self.sessions, self.fingerprint_key = sessions, fingerprint_key
        self.fetcher = fetcher or Fetcher(max_bytes=max_bytes, allow_http=True)
        self.max_bytes, self.max_items, self.sync_interval = max_bytes, max_items, sync_interval
        render_name("N000001", "vless", None, None, name_template)
        self.name_template = name_template
        self.substore_limits = dict(
            max_fetches=substore_max_fetches,
            max_depth=substore_max_depth,
            timeout=substore_timeout,
            max_total_items=substore_max_items,
        )

    @staticmethod
    def _source_dto(source):
        return {
            k: getattr(source, k)
            for k in (
                "id",
                "name",
                "type",
                "format_hint",
                "enabled",
                "sync_interval_seconds",
                "content_hash",
                "applied_hash",
                "parser_version",
                "last_checked_at",
                "sync_requested_at",
                "last_synced_at",
                "last_sync_status",
                "last_error_code",
                "last_parse_summary",
                "revision",
                "deleted_at",
                "kind",
                "detected_kind",
                "parent_source_id",
                "origin_label",
                "user_agent",
                "provider_id",
                "traffic_upload",
                "traffic_download",
                "traffic_total",
                "expires_at",
                "userinfo_at",
                "profile_title",
                "profile_url",
                "last_success_at",
                "created_at",
            )
        }

    @staticmethod
    def _source(session, source_id, *, lock=False, skip_body=False):
        query = sa.select(Source).where(Source.id == source_id, Source.deleted_at.is_(None))
        if skip_body:
            query = query.options(defer(Source.payload_data, raiseload=True))
        if lock:
            query = query.with_for_update()
        source = session.scalar(query)
        if source is None:
            raise AssetError("SOURCE_NOT_FOUND")
        return source

    @staticmethod
    def _label(name):
        if (
            not isinstance(name, str)
            or not 1 <= len(name) <= 80
            or "://" in name
            or any(ord(c) < 32 for c in name)
        ):
            raise AssetError("INVALID_SOURCE_LABEL")
        return name

    def _input(self, source_id, source_type, payload):
        if not isinstance(payload, bytes) or not payload.strip():
            raise AssetError("EMPTY_INPUT")
        if len(payload) > self.max_bytes:
            raise AssetError("INPUT_TOO_LARGE")
        if source_type == SourceType.SUBSCRIPTION_URL:
            try:
                url = subscription_url(payload.decode("utf-8"))
            except UnicodeError:
                raise AssetError("UNSAFE_SUBSCRIPTION_URL") from None
            return {
                "url_data": bytes(url.encode()),
                "payload_data": None,
            }
        return {
            "url_data": None,
            "payload_data": bytes(payload),
        }

    @staticmethod
    def _kind(value):
        if value not in SOURCE_KINDS:
            raise AssetError("INVALID_SOURCE_KIND")
        return value

    @staticmethod
    def _user_agent(value):
        if value is None or value == "":
            return None
        if (
            not isinstance(value, str)
            or len(value) > 512
            or any(ord(c) < 32 or ord(c) > 126 for c in value)
        ):
            raise AssetError("INVALID_SUBSCRIPTION_USER_AGENT")
        return value

    @staticmethod
    def _lock_source_urls(session):
        session.execute(
            sa.text(
                "SELECT pg_advisory_xact_lock(hashtextextended("
                "current_schema() || ':nodema:source-bulk', 0))"
            )
        )

    @staticmethod
    def _existing_url(session, value):
        return session.scalar(
            sa.select(Source)
            .where(
                Source.deleted_at.is_(None),
                Source.type == SourceType.SUBSCRIPTION_URL.value,
                Source.url_data == value,
            )
            .order_by(Source.created_at, Source.id)
            .limit(1)
        )

    def create_source(
        self,
        *,
        name: str,
        source_type: SourceType,
        payload: bytes,
        format_hint=InputFormat.AUTO,
        kind="AUTO",
        user_agent=None,
    ):
        try:
            source_type, format_hint = SourceType(source_type), InputFormat(format_hint)
        except ValueError:
            raise AssetError("INVALID_SOURCE_TYPE_OR_FORMAT") from None
        source_id = uuid4()
        values = self._input(source_id, source_type, payload)
        with self.sessions.begin() as session:
            self._verify_keys(session)
            name, kind, user_agent = (
                self._label(name),
                self._kind(kind),
                self._user_agent(user_agent),
            )
            if values["url_data"]:
                self._lock_source_urls(session)
                existing = self._existing_url(session, values["url_data"])
                if existing:
                    return {**self._source_dto(existing), "duplicate": True}
            source = Source(
                id=source_id,
                name=name,
                type=source_type.value,
                format_hint=format_hint.value,
                sync_interval_seconds=self.sync_interval,
                sync_requested_at=utcnow(),
                kind=kind,
                user_agent=user_agent,
                **values,
            )
            session.add(source)
            session.flush()
            return self._source_dto(source)

    @reconnect("sync_schedule")
    def sync_schedule(self):
        with self.sessions() as session:
            return (
                session.execute(
                    sa.select(
                        Source.id,
                        Source.enabled,
                        Source.created_at,
                        Source.sync_interval_seconds,
                        Source.last_checked_at,
                        Source.last_success_at,
                        Source.last_sync_status,
                        Source.sync_requested_at,
                    )
                    .where(Source.enabled, Source.deleted_at.is_(None))
                    .order_by(Source.created_at, Source.id)
                )
                .mappings()
                .all()
            )

    def list_sources(self, *, include_deleted=False):
        with self.sessions() as session:
            query = sa.select(Source).order_by(Source.created_at, Source.id)
            if not include_deleted:
                query = query.where(Source.deleted_at.is_(None))
            return [self._source_dto(s) for s in session.scalars(query)]

    def create_sources_bulk(self, urls, *, name_prefix="批量订阅"):
        from app.ingestion.bulk import bulk_result, prepare_links

        items = prepare_links(urls, name_prefix)
        candidates = {item["url"].encode() for item in items if "url" in item}
        if not candidates:
            return bulk_result(items)
        with self.sessions.begin() as session:
            # Serialize concurrent bulk imports in this schema, including empty catalogs.
            self._lock_source_urls(session)
            self._verify_keys(session)
            existing = {
                bytes(source.url_data): source
                for source in session.scalars(
                    sa.select(Source)
                    .where(
                        Source.deleted_at.is_(None),
                        Source.type == SourceType.SUBSCRIPTION_URL.value,
                        Source.url_data.in_(candidates),
                    )
                    .order_by(Source.created_at.desc(), Source.id.desc())
                )
            }
            for item in items:
                if "url" not in item:
                    continue
                value = item["url"].encode()
                source = existing.get(value)
                if source is not None:
                    item["status"] = "DUPLICATE"
                else:
                    source = Source(
                        id=uuid4(),
                        name=item["name"],
                        type=SourceType.SUBSCRIPTION_URL.value,
                        format_hint=InputFormat.AUTO.value,
                        url_data=value,
                        sync_interval_seconds=self.sync_interval,
                        sync_requested_at=utcnow(),
                    )
                    session.add(source)
                    existing[value] = source
                    item["status"] = "CREATED"
                item.update(id=str(source.id), name=source.name)
            session.flush()
        return bulk_result(items)

    def get_source(self, source_id: UUID):
        with self.sessions() as session:
            value = self._source_dto(self._source(session, source_id))
            counts = (
                session.execute(
                    sa.select(
                        sa.func.count().label("linked_nodes"),
                        sa.func.count()
                        .filter(NodeSource.is_present.is_(True))
                        .label("present_nodes"),
                        sa.func.count()
                        .filter(NodeSource.is_present.is_(True), Node.enabled.is_(True))
                        .label("enabled_nodes"),
                    )
                    .select_from(NodeSource)
                    .join(Node)
                    .where(NodeSource.source_id == source_id)
                )
                .mappings()
                .one()
            )
            return {**value, **dict(counts)}

    def update_source(
        self,
        source_id: UUID,
        *,
        name=None,
        enabled=None,
        payload=None,
        format_hint=None,
        sync_interval_seconds=None,
        kind=None,
        user_agent=...,
    ):
        with self.sessions.begin() as session:
            if payload is not None:
                self._lock_source_urls(session)
            source = self._source(session, source_id, lock=True)
            if kind is not None:
                source.kind = self._kind(kind)
            if user_agent is not ...:
                source.user_agent = self._user_agent(user_agent)
            if name is not None:
                source.name = self._label(name)
            if enabled is not None:
                if not isinstance(enabled, bool):
                    raise AssetError("INVALID_BOOLEAN")
                source.enabled = enabled
            if sync_interval_seconds is not None:
                if type(sync_interval_seconds) is not int or sync_interval_seconds <= 0:
                    raise AssetError("INVALID_SYNC_INTERVAL")
                source.sync_interval_seconds = sync_interval_seconds
            if format_hint is not None:
                try:
                    source.format_hint = InputFormat(format_hint).value
                except ValueError:
                    raise AssetError("INVALID_FORMAT") from None
            if payload is not None:
                self._verify_keys(session)
                values = self._input(source.id, source.type, payload)
                url = values["url_data"]
                if url and url != source.url_data and self._existing_url(session, url):
                    raise AssetError("SOURCE_URL_ALREADY_EXISTS")
                for k, v in values.items():
                    setattr(source, k, v)
                source.content_hash = None
            if payload is not None or format_hint is not None:
                source.applied_hash = source.parser_version = None
                source.last_sync_status = "NEVER"
                source.last_error_code = None
                source.last_parse_summary = {}
            if payload is not None or format_hint is not None or enabled is True:
                source.sync_requested_at = utcnow()
            source.revision += 1
            source.updated_at = utcnow()
            session.flush()
            return self._source_dto(source)

    def delete_source(self, source_id: UUID):
        with self.sessions.begin() as session:
            source = self._source(session, source_id, lock=True)
            source.enabled = False
            source.deleted_at = source.updated_at = utcnow()
            source.revision += 1

    def request_sync(self, source_id: UUID):
        with self.sessions.begin() as session:
            source = self._source(session, source_id, lock=True)
            if not source.enabled:
                raise AssetError("SOURCE_DISABLED")
            source.sync_requested_at = source.updated_at = utcnow()
            source.revision += 1

    def _verify_keys(self, session):
        # Verify the deduplication key against the existing canonical identity.
        node = session.scalar(sa.select(Node).order_by(Node.id).limit(1))
        if node is not None:
            if node.fingerprint_version != FINGERPRINT_VERSION:
                raise AssetError("FINGERPRINT_MIGRATION_REQUIRED")
            identity = json.loads(bytes(node.config_data))
            actual = fingerprint(NormalizedNode(identity), self.fingerprint_key)
            if not hmac.compare_digest(actual, node.fingerprint):
                raise AssetError("FINGERPRINT_KEY_MISMATCH")

    def sync_source(self, source_id: UUID, *, force=False, timings=None):
        from app.usage import Usage

        event_id, started = uuid4(), utcnow()
        if hasattr(self.fetcher, "reset_metrics"):
            self.fetcher.reset_metrics()
        outcome = "FAILED"
        try:
            result = self._sync_source(source_id, force=force, timings=timings)
            outcome = result["status"]
            return result
        except AssetError as error:
            if error.code == "SOURCE_CHANGED_RETRY":
                outcome = "CONFLICT"
            raise
        finally:
            metrics = getattr(self.fetcher, "metrics", {})
            Usage(self.sessions).best_effort(
                event_id,
                "SOURCE",
                outcome=outcome,
                started_at=started,
                entity_id=source_id,
                **{k: metrics.get(k, 0) for k in ("source_requests", "source_response_bytes")},
            )

    @reconnect("sync_targets")
    def fetch_targets(self, source_ids) -> list[tuple[str, str | None]]:
        """(url, user_agent) of the enabled subscription sources among source_ids."""
        if not source_ids:
            return []
        with self.sessions() as session:
            rows = session.execute(
                sa.select(Source.url_data, Source.user_agent).where(
                    Source.id.in_(list(source_ids)),
                    Source.type == SourceType.SUBSCRIPTION_URL,
                    Source.enabled.is_(True),
                    Source.deleted_at.is_(None),
                )
            ).all()
        return [(bytes(url).decode(), agent) for url, agent in rows if url is not None]

    def _fetch(self, url, user_agent):
        meta = getattr(self.fetcher, "fetch_meta", None)
        if meta is not None:
            return meta(url, user_agent=user_agent)
        body = (
            self.fetcher.fetch(url, user_agent=user_agent)
            if user_agent
            else self.fetcher.fetch(url)
        )
        return body, {}

    @reconnect("sync_read")
    def _read_input(self, source_id, *, force=False):
        stored_data = sa.func.coalesce(Source.url_data, Source.payload_data)
        if not force:
            cached_failure = sa.and_(
                Source.type == SourceType.RAW_TEXT,
                Source.parent_source_id.is_not(None),
                Source.last_error_code == LOCAL_BINARY,
                Source.content_hash.is_not(None),
                Source.sync_requested_at.is_(None),
                Source.last_checked_at > utcnow() - DORMANT_AFTER,
                Source.last_parse_summary["parser_version"].astext == PARSER_VERSION,
            )
            stored_data = sa.case((cached_failure, None), else_=stored_data)
        with self.sessions() as session:
            source = session.execute(
                sa.select(
                    Source.enabled,
                    Source.revision,
                    Source.type,
                    Source.format_hint,
                    Source.applied_hash,
                    Source.parser_version,
                    Source.detected_kind,
                    Source.user_agent,
                    stored_data,
                ).where(Source.id == source_id, Source.deleted_at.is_(None))
            ).one_or_none()
            if source is None:
                raise AssetError("SOURCE_NOT_FOUND")
            if not source.enabled:
                raise AssetError("SOURCE_DISABLED")
            self._verify_keys(session)
            return source

    def _sync_source(self, source_id: UUID, *, force=False, timings=None):
        def record(phase, started):
            if timings is not None:
                timings[phase] = timings.get(phase, 0) + perf_counter() - started

        read_started = perf_counter()
        _, revision, source_type, hint, old_hash, old_parser, kind, user_agent, stored_data = (
            self._read_input(source_id, force=force)
        )
        was_substore = kind == "SUBSTORE"
        record("database_read", read_started)
        payload, report, error, digest = None, None, None, None
        airport, index, url_host = None, None, None
        fetch_started = perf_counter()
        try:
            if stored_data is None:
                raise AssetError(LOCAL_BINARY)
            raw = bytes(stored_data)
            if source_type == SourceType.SUBSCRIPTION_URL:
                url = raw.decode()
                url_host = urlsplit(url).hostname
                payload, headers = self._fetch(url, user_agent)
                airport = parse_airport_headers(headers)
            else:
                payload = raw
            if len(payload) > self.max_bytes:
                raise AssetError("INPUT_TOO_LARGE")
        except AssetError as exc:
            error = exc.code
        finally:
            record("fetch", fetch_started)
        parse_started = perf_counter()
        unchanged = False
        try:
            if not error:
                digest = hashlib.sha256(payload).hexdigest()
                unchanged = not force and digest == old_hash and old_parser == PARSER_VERSION
                if (
                    source_type == SourceType.SUBSCRIPTION_URL
                    and InputFormat(hint) == InputFormat.AUTO
                    and (not unchanged or was_substore)
                ):
                    index = parse_substore_index(
                        payload,
                        required=urlsplit(url).path.rstrip("/").endswith("/api/subs"),
                        max_items=self.max_items,
                    )
                if not unchanged and index is None:
                    report = parse_document(
                        payload,
                        InputFormat(hint),
                        max_bytes=self.max_bytes,
                        max_items=self.max_items,
                    )
                    if source_type == SourceType.SINGLE_URI and (
                        len(report.nodes) != 1 or report.issues
                    ):
                        raise AssetError("SINGLE_URI_REQUIRES_ONE_NODE")
        except AssetError as exc:
            error = exc.code
            unchanged = False
        finally:
            record("parse", parse_started)
        write_started = perf_counter()
        try:
            return self._apply_sync(
                source_id,
                revision,
                payload,
                digest,
                airport,
                url_host,
                index,
                report,
                unchanged,
                error,
                timings,
            )
        finally:
            record("database_write", write_started)

    @reconnect("sync_write")
    def _apply_sync(
        self,
        source_id,
        revision,
        payload,
        digest,
        airport,
        url_host,
        index,
        report,
        unchanged,
        error,
        timings,
    ):
        now = utcnow()
        with self.sessions.begin() as session:
            if index is not None:
                self._lock_source_urls(session)
            source = self._source(session, source_id, lock=True, skip_body=True)
            if source.revision != revision:
                raise AssetError("SOURCE_CHANGED_RETRY")
            source.last_checked_at = source.updated_at = now
            source.sync_requested_at = None
            source.revision += 1
            # Usage headers are refreshed even when the body is unchanged or unparsable.
            if airport is not None:
                apply_airport(session, source, airport, url_host, now)
            elif source.detected_kind == "UNKNOWN" and error is None:
                source.detected_kind = "SELF_HOSTED"
            if payload is not None and digest is not None:
                if source.content_hash != digest:
                    source.payload_data = bytes(payload)
                source.content_hash = digest
            if error:
                # A failing link never removes or hides what it produced before.
                if (
                    error == "INVALID_ENCODING"
                    and source.type == SourceType.RAW_TEXT
                    and source.parent_source_id is not None
                    and source.format_hint in (InputFormat.AUTO, InputFormat.BASE64)
                ):
                    with suppress(UnicodeError):
                        payload.decode("utf-8-sig")
                        error = LOCAL_BINARY
                source.last_sync_status, source.last_error_code = "FAILED", error
                source.last_parse_summary = {"issue_count": 1, "issues": [{"code": error}]}
                if error == LOCAL_BINARY:
                    source.last_parse_summary["parser_version"] = PARSER_VERSION
                    source.last_parse_summary["issues"][0]["detail"] = (
                        "本地内容按 Base64 解码后不是 UTF-8 文本，请在父来源中提供 UTF-8 订阅文本。"
                    )
                return {"source_id": source_id, "status": "FAILED", "error_code": error}
            source.last_success_at = now
            if index is not None:
                return self._apply_index(session, source, index, digest, now)
            if unchanged:
                present_ids = sa.select(NodeSource.node_id).where(
                    NodeSource.source_id == source_id, NodeSource.is_present.is_(True)
                )
                session.execute(
                    sa.update(Node)
                    .where(Node.id.in_(present_ids))
                    .values(last_seen_at=sa.func.greatest(Node.last_seen_at, now))
                )
                session.execute(
                    sa.update(NodeSource)
                    .where(NodeSource.source_id == source_id, NodeSource.is_present.is_(True))
                    .values(last_seen_at=now)
                )
                source.last_sync_status, source.last_error_code = "SUCCESS", None
                source.last_parse_summary = {
                    **(report.summary() if report else {}),
                    **{
                        k: v
                        for k, v in (source.last_parse_summary or {}).items()
                        if k == "info_nodes"
                    },
                    "issue_count": 0,
                    "issues": [],
                    "parsed": False,
                }
                return {"source_id": source_id, "status": "UNCHANGED", "parsed": False}
            return self._apply(session, source, report, digest, now, timings=timings)

    def _apply_index(self, session, source, index, digest, now):
        source.detected_kind = "SUBSTORE"
        summary = materialize(session, source, index, now, source.sync_interval_seconds)
        issues = issue_dicts(index.issues)
        source.applied_hash, source.parser_version = digest, PARSER_VERSION
        source.last_synced_at = now
        source.last_sync_status = "PARTIAL" if issues else "SUCCESS"
        source.last_error_code = "PARTIAL_PARSE" if issues else None
        source.last_parse_summary = {
            "kind": "substore",
            "children": summary,
            "issue_count": len(issues),
            "issues": issues[:50],
        }
        return {
            "source_id": source.id,
            "status": source.last_sync_status,
            "parsed": True,
            "children": summary,
        }

    def _apply(self, session, source, report, digest, now, *, timings=None):
        grouped, info_nodes = {}, 0
        airport = source.kind == "AIRPORT" or (
            source.kind == "AUTO" and source.detected_kind == "AIRPORT"
        )
        for parsed in report.nodes:
            if airport and is_info_node(parsed.original_name):
                info_nodes += 1  # account notices (traffic/expiry/website), not servers
                continue
            fp = fingerprint(parsed, self.fingerprint_key)
            if fp not in grouped:
                grouped[fp] = (parsed, set())
            grouped[fp][1].add(parsed.original_name)
        # Serialize node writes with scan publication before either holds node row locks.
        session.execute(
            sa.text("SELECT pg_advisory_xact_lock(hashtext('nodema_shared_credentials'))")
        )
        observed, created, new_keys = [], 0, set()
        ordered = sorted(grouped)  # deterministic lock order across concurrent sources
        for offset in range(0, len(ordered), 250):
            batch = ordered[offset : offset + 250]
            numbers = session.scalars(
                sa.select(short_id_sequence.next_value()).select_from(
                    sa.func.generate_series(1, len(batch))
                )
            ).all()
            candidates = []
            for fp, number in zip(batch, numbers, strict=True):
                identity = grouped[fp][0].identity
                candidate = uuid4()
                candidates.append(
                    dict(
                        id=candidate,
                        short_id=f"N{number:06d}",
                        fingerprint=fp,
                        fingerprint_version=FINGERPRINT_VERSION,
                        protocol=identity["protocol"],
                        server_host=identity["server_host"],
                        server_port=identity["server_port"],
                        transport=identity.get("transport"),
                        security=identity.get("security"),
                        config_data=bytes(canonical_json(identity)),
                        credential_key=credential_key(identity),
                        first_seen_at=now,
                        last_seen_at=now,
                    )
                )
            rows = session.execute(
                insert(Node)
                .values(candidates)
                .on_conflict_do_update(
                    index_elements=[Node.fingerprint_version, Node.fingerprint],
                    set_={"last_seen_at": sa.func.greatest(Node.last_seen_at, now)},
                )
                .returning(Node.id, Node.fingerprint)
            ).all()
            resolved = {fp: node_id for node_id, fp in rows}
            for value in candidates:
                if value["id"] == resolved[value["fingerprint"]]:
                    created += 1
                    if value["credential_key"]:
                        new_keys.add(value["credential_key"])
            observed.extend(resolved.values())
            old_links = {}
            if not report.complete:
                old_links = {
                    link.node_id: link
                    for link in session.scalars(
                        sa.select(NodeSource).where(
                            NodeSource.source_id == source.id,
                            NodeSource.node_id.in_(resolved.values()),
                        )
                    )
                }
            links = []
            for fp in batch:
                node_id, aliases = resolved[fp], grouped[fp][1]
                if node_id in old_links:
                    aliases |= set(json.loads(bytes(old_links[node_id].aliases_data)))
                links.append(
                    dict(
                        node_id=node_id,
                        source_id=source.id,
                        aliases_data=bytes(canonical_json(sorted(aliases))),
                        is_present=True,
                        first_seen_at=now,
                        last_seen_at=now,
                    )
                )
            statement = insert(NodeSource).values(links)
            session.execute(
                statement.on_conflict_do_update(
                    index_elements=[NodeSource.node_id, NodeSource.source_id],
                    set_={
                        key: statement.excluded[key]
                        for key in ("aliases_data", "is_present", "last_seen_at")
                    },
                )
            )
        # Names derive from scan results, which imports do not modify.
        if new_keys:
            started = perf_counter()
            session.execute(
                sa.text("SELECT nodema_mark_imported_credentials(CAST(:keys AS text[]))"),
                {"keys": sorted(new_keys)},
            )
            if timings is not None:
                timings["classify_credentials"] = (
                    timings.get("classify_credentials", 0) + perf_counter() - started
                )
        if report.complete:
            session.execute(
                sa.update(NodeSource)
                .where(NodeSource.source_id == source.id, NodeSource.node_id.not_in(observed))
                .values(is_present=False)
            )
            source.applied_hash, source.parser_version = digest, PARSER_VERSION
            source.last_synced_at = now
        source.last_sync_status = "SUCCESS" if report.complete else "PARTIAL"
        source.last_error_code = None if report.complete else "PARTIAL_PARSE"
        source.last_parse_summary = {**report.summary(), "info_nodes": info_nodes}
        return {
            "source_id": source.id,
            "status": source.last_sync_status,
            "parsed": True,
            "unique_nodes": len(observed),
            "created_nodes": created,
            "reused_nodes": len(observed) - created,
            "info_nodes": info_nodes,
            **report.summary(),
        }

    def list_nodes(self, *, node_id: UUID | None = None):
        with self.sessions() as session:
            from app.scans import scope_clause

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

    def set_node_enabled(self, node_id: UUID, enabled: bool):
        if not isinstance(enabled, bool):
            raise AssetError("INVALID_BOOLEAN")
        with self.sessions.begin() as session:
            result = session.execute(
                sa.update(Node).where(Node.id == node_id).values(enabled=enabled)
            )
            if not result.rowcount:
                raise AssetError("NODE_NOT_FOUND")

    def protected_aliases(self, node_id: UUID):
        self.get_node(node_id)
        with self.sessions() as session:
            rows = session.execute(
                sa.select(NodeSource, Source.name).join(Source).where(NodeSource.node_id == node_id)
            ).all()
            return [
                {
                    "source_name": name,
                    "is_present": link.is_present,
                    "aliases": json.loads(bytes(link.aliases_data)),
                }
                for link, name in rows
            ]

    def preview_names(self, template=None):
        template = self.name_template if template is None else template
        return [
            {
                "id": n["id"],
                "name": render_name(
                    n["short_id"], n["protocol"], n["transport"], n["security"], template
                ),
            }
            for n in self.list_nodes()
        ]
