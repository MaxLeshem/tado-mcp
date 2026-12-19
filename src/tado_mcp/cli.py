"""Command line: `tado-mcp` (MCP over stdio), `tado-mcp http` (remote server),
`tado-mcp login`, `tado-mcp status`."""

from __future__ import annotations

import argparse
import json
import logging
import sys

from PyTado.exceptions import TadoException

from .auth import NotLoggedInError, UnsupportedHomeError, has_token, login
from .config import Settings
from .ratelimit import QuotaTracker


def _cmd_login(settings: Settings) -> int:
    tracker = QuotaTracker()
    try:
        tado = login(settings.token_file, tracker)
    except (NotLoggedInError, UnsupportedHomeError, TadoException) as exc:
        print(f"Login failed: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nLogin cancelled.", file=sys.stderr)
        return 1
    zones = tado.get_zones()
    print(f"\nSigned in. Token saved to {settings.token_file}")
    print("Zones: " + ", ".join(f"{z['name']} ({z['type']})" for z in zones))
    remaining = tracker.snapshot().remaining
    if remaining is not None:
        print(f"API calls left today: {remaining}")
    print("\nNow restart Claude Desktop / Claude Code so it picks up the server.")
    return 0


def _cmd_status(settings: Settings) -> int:
    from .server import make_service

    if not has_token(settings.token_file):
        print(f"Not signed in (no token at {settings.token_file}). Run `tado-mcp login`.")
        return 1
    service = make_service(settings)
    try:
        print(json.dumps(service.get_zone_state(), indent=2))
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(service.api_usage(), indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="tado-mcp", description=__doc__)
    parser.add_argument("command", nargs="?", default="serve",
                        choices=["serve", "http", "login", "status"],
                        help="serve (default): run the MCP server over stdio; "
                             "http: run it as a remote server for claude.ai and the mobile apps; "
                             "login: sign in to tado once; status: print current zone states")
    args = parser.parse_args(argv)

    # stdout carries the MCP protocol when serving, so logs go to stderr.
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)

    try:
        settings = Settings.from_env()
    except ValueError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2

    if args.command == "login":
        return _cmd_login(settings)
    if args.command == "status":
        return _cmd_status(settings)

    if args.command == "http":
        from .remote import run_http

        try:
            run_http(settings)
        except ValueError as exc:
            print(f"Configuration error: {exc}", file=sys.stderr)
            return 2
        return 0

    from .server import run

    run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
