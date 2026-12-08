from datetime import UTC, datetime, timedelta

from scripts import maintenance_watch


def test_repeated_workflow_failures_alert_while_a_backup_is_still_fresh(monkeypatch):
    now = datetime(2026, 12, 8, tzinfo=UTC)
    failed = {"status": "completed", "conclusion": "failure"}
    succeeded = {
        "status": "completed",
        "conclusion": "success",
        "updated_at": (now - timedelta(hours=10)).isoformat(),
    }
    queued = {"status": "queued", "conclusion": None}
    monkeypatch.setattr(maintenance_watch, "backup_timestamp", lambda runs, now: now.isoformat())

    issues, repairs = maintenance_watch.inspect(
        None, [queued, failed, failed, succeeded], [succeeded], [failed, failed], now
    )
    assert "加密备份连续失败" in issues
    assert "历史归档连续失败" in issues
    assert not repairs

    issues, _ = maintenance_watch.inspect(
        None, [succeeded, failed, failed], [succeeded], [succeeded, failed, failed], now
    )
    assert "加密备份连续失败" not in issues
    assert "历史归档连续失败" not in issues
