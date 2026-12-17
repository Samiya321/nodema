import base64
import json

import sqlalchemy as sa

from app import diagnose
from app.database.models import Source
from app.domain import SourceType


def test_group_saved_failures_without_exposing_snapshot(service):
    for body in (b"\x89PNG\r\n\x1a\nprivate", b"\xff\xfeh\x00i\x00", b"\x80\x00private"):
        source = service.create_source(
            name="private", source_type=SourceType.RAW_TEXT, payload=body
        )
        assert service.sync_source(source["id"])["error_code"] == "INVALID_ENCODING"

    with service.sessions() as session:
        before = dict(session.execute(sa.select(Source.id, Source.revision)).all())
    summary = diagnose.encoding_summary(service.sessions)
    assert sum(summary.values()) == 3
    assert "private" not in json.dumps(summary)
    assert any("PNG" in key for key in summary)
    assert any("UTF16" in key for key in summary)
    with service.sessions() as session:
        assert dict(session.execute(sa.select(Source.id, Source.revision)).all()) == before


def test_diagnosis_checks_the_inner_bytes_that_failed(fixture_bytes):
    binary = base64.b64encode(b"\x89PNG\r\n\x1a\nprivate")
    assert diagnose._encoding_class(binary) == "BASE64_PNG"
    encoded = fixture_bytes("sample_vless.txt").decode().encode("utf-16")
    assert diagnose._encoding_class(base64.b64encode(encoded)) == "BASE64_UTF16_BOM_PARSED"
    assert diagnose._encoding_class(b"ordinary text!") == "UTF8_OTHER"
