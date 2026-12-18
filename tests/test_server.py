from pathlib import Path

import anyio
import pytest

from tado_mcp.auth import NotLoggedInError, connect, ensure_private_file
from tado_mcp.config import Settings
from tado_mcp.ratelimit import QuotaTracker
from tado_mcp.server import build_server
from tado_mcp.service import TadoService

from test_service import FakeTado

EXPECTED_TOOLS = {
    "list_zones", "get_zone_state", "get_home_state", "get_weather", "api_usage",
    "set_temperature", "turn_off_zone", "resume_schedule", "set_presence",
    "boost_all", "resume_all_schedules",
}


def _server(factory):
    svc = TadoService(Settings(token_file=Path("/nonexistent")), factory)
    return build_server(svc)


def test_tools_registered():
    mcp = _server(FakeTado)
    tools = anyio.run(mcp.list_tools)
    assert {t.name for t in tools} == EXPECTED_TOOLS
    by_name = {t.name: t for t in tools}
    assert by_name["get_zone_state"].annotations.read_only_hint is True
    assert by_name["boost_all"].annotations.destructive_hint is True


def _call(mcp, name, args):
    async def go():
        return await mcp.call_tool(name, args)
    return anyio.run(go)


def test_call_tool_roundtrip():
    fake = FakeTado()
    mcp = _server(lambda: fake)
    result = _call(mcp, "set_temperature", {"zone": "living", "temperature": 21, "duration_minutes": 60})
    assert "Living Room" in str(result)
    assert fake.calls[-1][0] == "set_zone_overlay"


def test_errors_are_readable():
    mcp = _server(FakeTado)
    with pytest.raises(Exception, match="outside the allowed range"):
        _call(mcp, "set_temperature", {"zone": "living", "temperature": 35})


def test_not_logged_in_message(tmp_path):
    with pytest.raises(NotLoggedInError, match="tado-mcp login"):
        connect(tmp_path / "missing.json", QuotaTracker())

    def factory():
        return connect(tmp_path / "missing.json", QuotaTracker())

    mcp = _server(factory)
    with pytest.raises(Exception, match="tado-mcp login"):
        _call(mcp, "list_zones", {})


def test_token_file_is_private(tmp_path):
    p = tmp_path / "sub" / "token.json"
    ensure_private_file(p)
    assert p.exists()
    assert (p.stat().st_mode & 0o777) == 0o600
