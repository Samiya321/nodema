"""Prepare nodes on worker threads, then probe them through shared batch runtimes."""

import time

from app.scans.common import elapsed_ms, now


class Batching:
    def __init__(self, pool, available, size):
        self.pool, self.available, self.size = pool, available, size

    def prepare(self, job):
        node_id, attempt, identity, short_id, context = job
        checker = self.available.get()
        try:
            checker.set_context(**context)
            started = time.monotonic()
            result, ready = checker.prepare(identity, short_id)
            result.check_duration_ms = elapsed_ms(started)
        finally:
            self.available.put(checker)
        if ready is None:
            result.checked_at = result.checked_at or now()
            return ("done", node_id, attempt, result)
        return ("ready", node_id, attempt, result, ready, short_id)

    def dispatch(self, prepared, executor):
        batch = self.pool.load({item[3]["proxy"]["name"]: item[3] for item in prepared})
        return {executor.submit(self.probe, item, batch) for item in prepared}

    def probe(self, item, batch):
        node_id, attempt, result, ready, _short_id = item
        listener = batch.listener(ready["proxy"]["name"])
        checker = self.available.get()
        started = time.monotonic()
        try:
            # No listener (config refused in a batch, port not bound): own runtime.
            result = checker.probe(result, ready, listener)
        finally:
            self.available.put(checker)
            if listener is not None:
                batch.release()
        result.check_duration_ms = (result.check_duration_ms or 0) + elapsed_ms(started)
        result.checked_at = now()
        return ("done", node_id, attempt, result)
