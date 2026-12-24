"""Grading rules (single row + revisions), shared by Actions and the local API."""

from app.database.models import GradingPolicy
from app.domain import AssetError
from app.nodes.grading import validate_grading


def load_policy(session) -> dict:
    row = session.get(GradingPolicy, 1)
    try:
        return validate_grading(row.policy if row else {})
    except AssetError:
        return validate_grading({})
