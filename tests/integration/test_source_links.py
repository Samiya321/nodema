import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app.domain import AssetError, SourceType
from app.ingestion.fetcher import subscription_url

pytestmark = pytest.mark.integration


def add(service, url):
    return service.create_source(
        name="link", source_type=SourceType.SUBSCRIPTION_URL, payload=url.encode()
    )


def test_link_validation_matches_the_worker_fixture(fixture_bytes):
    for case in json.loads(fixture_bytes("bulk_links.json")):
        if "url" in case:
            assert subscription_url(case["value"]) == case["url"]
        else:
            with pytest.raises(AssetError):
                subscription_url(case["value"])


def test_the_same_link_is_one_source_even_when_added_concurrently(service):
    barrier = Barrier(2)

    def submit(_):
        barrier.wait(timeout=5)
        return add(service, "https://concurrent.example/api/subs")

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, range(2)))
    assert results[0]["id"] == results[1]["id"]
    assert sum(bool(r.get("duplicate")) for r in results) == 1


def test_a_renewed_link_keeps_its_source_and_cannot_take_another(service):
    original = add(service, "https://store.example/api/subs?token=first")["id"]
    assert add(service, "https://STORE.example:443/api/subs?token=first")["duplicate"]
    renewed = service.update_source(
        original, payload=b"https://store.example/api/subs?token=second"
    )
    assert renewed["id"] == original
    add(service, "https://store.example/api/subs?token=third")
    with pytest.raises(AssetError, match="SOURCE_URL_ALREADY_EXISTS"):
        service.update_source(original, payload=b"https://store.example/api/subs?token=third")
