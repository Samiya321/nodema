"""Immutable daily/supplemental snapshots, leased execution, and atomic publication."""

from app.scans.archive import ArchiveMixin
from app.scans.execution import ExecutionMixin
from app.scans.planning import PlanningMixin
from app.scans.publication import PublicationMixin


class ScanService(PlanningMixin, ExecutionMixin, PublicationMixin, ArchiveMixin):
    def __init__(self, assets, settings, *, checker_factory=None, pool_factory=None):
        self.assets, self.settings = assets, settings
        self.sessions = assets.sessions
        self.checker_factory = checker_factory
        # Shared batch runtimes: real mihomo by default; tests inject a fake pool. Injected
        # checkers without a pool keep the per-node path (no real process is started).
        self.pool_factory = pool_factory
