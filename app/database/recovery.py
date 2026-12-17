"""Retry only operations whose transaction can safely be replayed."""

import logging
import re
from functools import wraps
from time import sleep

from sqlalchemy.exc import DBAPIError


def sqlstate(error):
    state = getattr(getattr(error, "orig", error), "sqlstate", None)
    return state if isinstance(state, str) and re.fullmatch("[0-9A-Z]{5}", state) else "unknown"


def reconnect(stage):
    def decorate(operation):
        @wraps(operation)
        def run(*args, **kwargs):
            for attempt in range(2):
                try:
                    return operation(*args, **kwargs)
                except DBAPIError as error:
                    state = sqlstate(error)
                    retry = not attempt and (
                        error.connection_invalidated
                        or state in {"25P03", "57P01", "57P02", "57P03"}
                        or state.startswith("08")
                    )
                    logging.getLogger(__name__).warning(
                        "database stage=%s sqlstate=%s retry=%s", stage, state, retry
                    )
                    if not retry:
                        raise
                    sleep(0.5)

        return run

    return decorate
