"""Command line used by GitHub Actions and for local work.

Credentials are accepted through files or stdin, never as URL arguments.
"""

import typer

from app.cli.exports import export_app
from app.cli.nodes import grade_app, ipinfo_app, naming_app, node_app, probe_app
from app.cli.ops import keys_app, root_app, usage_app
from app.cli.scans import scan_app
from app.cli.sources import source_app
from app.security.logging import configure_logging

app = typer.Typer(pretty_exceptions_enable=False, no_args_is_help=True)
app.add_typer(root_app)
for name, group in {
    "source": source_app,
    "node": node_app,
    "keys": keys_app,
    "naming": naming_app,
    "scan": scan_app,
    "export": export_app,
    "usage": usage_app,
    "ipinfo": ipinfo_app,
    "probe": probe_app,
    "grade": grade_app,
}.items():
    app.add_typer(group, name=name)


def main():
    configure_logging()
    app()
