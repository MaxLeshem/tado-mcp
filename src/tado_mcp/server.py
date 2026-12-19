"""MCP server exposing tado° heating controls as tools."""

from __future__ import annotations

import functools
import logging
from typing import Any, Callable, Literal

import anyio
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from PyTado.exceptions import TadoException

from .auth import NotLoggedInError, UnsupportedHomeError, connect
from .config import Settings
from .ratelimit import QuotaTracker
from .service import TadoError, TadoService

log = logging.getLogger(__name__)

INSTRUCTIONS = """\
Controls a tado° V3/V3+ heating system.
- Zones can be named loosely ("living room", "bath"); call list_zones if unsure.
- tado limits API calls per day (100 without Auto-Assist). Readings are cached for a few
  minutes, so don't re-read state just to double-check a change.
- set_presence, boost_all and resume_all_schedules affect the whole house: call once
  without confirm to get a preview, show it to the user, and only call with confirm=true
  after the user agrees.
"""

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, open_world_hint=True)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True,
                        open_world_hint=True)
HOUSE = ToolAnnotations(read_only_hint=False, destructive_hint=True, idempotent_hint=True,
                        open_world_hint=True)


def _friendly(fn: Callable[..., Any]) -> Callable[..., Any]:
    """Run blocking tado calls off the event loop and turn errors into readable messages."""

    @functools.wraps(fn)
    async def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return await anyio.to_thread.run_sync(functools.partial(fn, *args, **kwargs))
        except (TadoError, NotLoggedInError, UnsupportedHomeError) as exc:
            raise ToolError(str(exc)) from exc
        except TadoException as exc:
            raise ToolError(f"tado API error: {exc}") from exc

    return wrapper


def build_server(service: TadoService, **server_kwargs: Any) -> MCPServer:
    """Register the tools. Extra kwargs (auth settings for remote mode) go to MCPServer."""
    mcp = MCPServer(name="tado", instructions=INSTRUCTIONS, version="0.2.0", **server_kwargs)

    @mcp.tool(annotations=READ)
    @_friendly
    def list_zones() -> dict:
        """List the rooms/zones (id, name, type) and the allowed temperature range."""
        return service.list_zones()

    @mcp.tool(annotations=READ)
    @_friendly
    def get_zone_state(zone: str | None = None) -> dict:
        """Current temperature, humidity, target, heating power and mode.

        Args:
            zone: Zone name or id. Leave empty for every zone (still one API call).
        """
        return service.get_zone_state(zone)

    @mcp.tool(annotations=READ)
    @_friendly
    def get_home_state() -> dict:
        """Whether the home is in HOME or AWAY mode, and whether that is locked manually."""
        return service.get_home_state()

    @mcp.tool(annotations=READ)
    @_friendly
    def get_weather() -> dict:
        """Outside temperature, solar intensity and conditions at the home, as tado sees them."""
        return service.get_weather()

    @mcp.tool(annotations=ToolAnnotations(read_only_hint=True, open_world_hint=False))
    def api_usage() -> dict:
        """How many tado API calls are left today, and cache settings. Uses no API call."""
        return service.api_usage()

    @mcp.tool(annotations=WRITE)
    @_friendly
    def set_temperature(
        zone: str,
        temperature: float,
        duration_minutes: int | None = None,
        mode: Literal["next_schedule", "timer", "manual"] | None = None,
    ) -> dict:
        """Set a heating zone to a temperature (°C), overriding the schedule.

        Args:
            zone: Zone name or id.
            temperature: Target in °C, within the configured limits.
            duration_minutes: Hold for this long, then go back to the schedule.
            mode: How long the override lasts when no duration is given:
                "next_schedule" (default) until the next schedule change, or
                "manual" until resume_schedule is called.
        """
        return service.set_temperature(zone, temperature, duration_minutes, mode)

    @mcp.tool(annotations=WRITE)
    @_friendly
    def turn_off_zone(
        zone: str,
        duration_minutes: int | None = None,
        mode: Literal["next_schedule", "timer", "manual"] | None = None,
    ) -> dict:
        """Turn a zone's heating off (frost protection stays on).

        Args:
            zone: Zone name or id.
            duration_minutes: Stay off this long, then go back to the schedule.
            mode: "next_schedule" (default) or "manual" when no duration is given.
        """
        return service.turn_off_zone(zone, duration_minutes, mode)

    @mcp.tool(annotations=WRITE)
    @_friendly
    def resume_schedule(zone: str) -> dict:
        """Cancel any manual override in a zone and go back to its smart schedule."""
        return service.resume_schedule(zone)

    @mcp.tool(annotations=HOUSE)
    @_friendly
    def set_presence(presence: Literal["home", "away", "auto"], confirm: bool = False) -> dict:
        """Switch the whole house to HOME or AWAY, or back to automatic geofencing.

        Without confirm=true this only returns a preview. Confirm with the user first.
        """
        return service.set_presence(presence, confirm)

    @mcp.tool(annotations=HOUSE)
    @_friendly
    def boost_all(
        duration_minutes: int = 30,
        temperature: float | None = None,
        confirm: bool = False,
    ) -> dict:
        """Heat every heating zone for a while (default: max allowed temperature, 30 minutes).

        Without confirm=true this only returns a preview. Confirm with the user first.
        Uses one API call per heating zone.
        """
        return service.boost_all(duration_minutes, temperature, confirm)

    @mcp.tool(annotations=HOUSE)
    @_friendly
    def resume_all_schedules(confirm: bool = False) -> dict:
        """Cancel manual overrides in every zone and go back to the schedules.

        Without confirm=true this only returns a preview. Confirm with the user first.
        Uses one API call per zone.
        """
        return service.resume_all_schedules(confirm)

    return mcp


def make_service(settings: Settings | None = None) -> TadoService:
    settings = settings or Settings.from_env()
    tracker = QuotaTracker()
    return TadoService(settings, lambda: connect(settings.token_file, tracker), tracker=tracker)


def run() -> None:
    build_server(make_service()).run()
