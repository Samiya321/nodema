import json
from contextlib import contextmanager

import httpcore
import pytest

from app.domain import AssetError
from app.ingestion.fetcher import Fetcher, validate_url
from app.parsers.substore import parse_substore_index

ROOT = "http://store.example:3000/api/subs"
ONE = "https://subscriptions.example/one"


def manifest(entries):
    return json.dumps({"status": "success", "data": entries}).encode()


def test_api_errors_never_expose_upstream_messages():
    with pytest.raises(AssetError, match="SUBSTORE_API_ERROR") as error:
        parse_substore_index(b'{"status":"failed","data":[],"error":"sensitive-upstream-message"}')
    assert "sensitive-upstream-message" not in str(error.value)
    for raw in (
        b'{"status":"success","data":[]}',
        b'{"status":"success","data":null}',
        b'{"status":"success","data":[],"data":[]}',
    ):
        with pytest.raises(AssetError):
            parse_substore_index(raw)


def test_object_store_and_user_agent_validation():
    index = parse_substore_index(
        manifest({"opaque-name": {"url": ONE, "ua": "SyntheticClient/1.0"}})
    )
    assert index.entries[0].urls == [ONE]
    assert index.entries[0].user_agent == "SyntheticClient/1.0"
    index = parse_substore_index(
        manifest([{"url": ONE, "ua": "bad\r\nsecret"}, {"source": "local", "content": ""}])
    )
    assert [i.code for i in index.issues] == [
        "INVALID_SUBSCRIPTION_USER_AGENT",
        "EMPTY_SUBSTORE_LOCAL",
    ]


def test_http_is_opt_in_for_fetching_and_https_cannot_redirect_downward():
    assert validate_url(ROOT, allow_http=True) == ROOT
    with pytest.raises(AssetError):
        validate_url(ROOT)  # Echo and other HTTPS-only callers keep their policy.

    class Pool:
        @contextmanager
        def stream(self, *args, **kwargs):
            yield httpcore.Response(302, headers={"Location": ROOT})

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

    with pytest.raises(AssetError, match="UNSAFE_SUBSCRIPTION_URL"):
        Fetcher(allow_http=True, pool_factory=lambda _: Pool()).fetch(
            "https://store.example/api/subs"
        )
