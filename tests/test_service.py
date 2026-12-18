from pathlib import Path

import pytest

from tado_mcp.cache import TTLCache
from tado_mcp.config import Settings
from tado_mcp.ratelimit import QuotaTracker, parse_ratelimit
from tado_mcp.service import TadoError, TadoService

ZONES = [
    {"id": 1, "name": "Living Room", "type": "HEATING", "devices": [{}]},
    {"id": 2, "name": "Bathroom", "type": "HEATING", "devices": [{}]},
    {"id": 3, "name": "Bedroom", "type": "HEATING", "devices": [{}, {}]},
    {"id": 0, "name": "Hot Water", "type": "HOT_WATER", "devices": []},
]

STATE = {
    "setting": {"type": "HEATING", "power": "ON", "temperature": {"celsius": 20.0}},
    "overlay": None,
    "sensorDataPoints": {
        "insideTemperature": {"celsius": 19.4},
        "humidity": {"percentage": 55.1},
    },
    "activityDataPoints": {"heatingPower": {"percentage": 40.0}},
    "link": {"state": "ONLINE"},
    "nextScheduleChange": {
        "start": "2026-12-19T06:00:00Z",
        "setting": {"power": "ON", "temperature": {"celsius": 21.0}},
    },
}


class FakeTado:
    def __init__(self):
        self.calls = []

    def _log(self, name, *args, **kwargs):
        self.calls.append((name, args, kwargs))

    def get_zones(self):
        self._log("get_zones")
        return ZONES

    def get_zone_states(self):
        self._log("get_zone_states")
        return {"zoneStates": {"1": STATE, "2": STATE, "3": STATE, "0": {"setting": {"power": "OFF"}}}}

    def get_home_state(self):
        self._log("get_home_state")
        return {"presence": "HOME", "presenceLocked": False}

    def get_weather(self):
        self._log("get_weather")
        return {"outsideTemperature": {"celsius": 4.2}, "solarIntensity": {"percentage": 10},
                "weatherState": {"value": "CLOUDY"}}

    def set_zone_overlay(self, zone, overlay_mode, set_temp=None, duration=None,
                         device_type="HEATING", power="ON", **kw):
        self._log("set_zone_overlay", zone, overlay_mode, set_temp=set_temp, duration=duration,
                  device_type=device_type, power=power)

    def reset_zone_overlay(self, zone):
        self._log("reset_zone_overlay", zone)

    def set_home(self):
        self._log("set_home")

    def set_away(self):
        self._log("set_away")

    def set_auto(self):
        self._log("set_auto")


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


@pytest.fixture
def env():
    fake = FakeTado()
    clock = Clock()
    tracker = QuotaTracker()
    svc = TadoService(Settings(token_file=Path("/nonexistent")), lambda: fake,
                      tracker=tracker, cache=TTLCache(clock))
    return svc, fake, clock, tracker


def names(fake):
    return [c[0] for c in fake.calls]


def test_parse_ratelimit():
    assert parse_ratelimit('"perday";r=87') == (87, None)
    assert parse_ratelimit('"perday";r=0;t=3600') == (0, 3600)
    assert parse_ratelimit(None) == (None, None)


def test_zone_state_summary_and_caching(env):
    svc, fake, clock, _ = env
    out = svc.get_zone_state("living")
    z = out["zones"][0]
    assert z["name"] == "Living Room"
    assert z["current_celsius"] == 19.4
    assert z["target_celsius"] == 20.0
    assert z["humidity_percent"] == 55.1
    assert z["mode"] == "schedule"
    assert z["next_schedule_change"]["target_celsius"] == 21.0
    # Second read within the cache window makes no API call.
    svc.get_zone_state()
    assert names(fake).count("get_zone_states") == 1
    clock.t += 301
    svc.get_zone_state()
    assert names(fake).count("get_zone_states") == 2


def test_zone_resolution(env):
    svc, *_ = env
    assert svc.resolve_zone("2")["name"] == "Bathroom"
    assert svc.resolve_zone("bedroom")["id"] == 3
    with pytest.raises(TadoError, match="more than one"):
        svc.resolve_zone("b")  # Bathroom, Bedroom
    with pytest.raises(TadoError, match="No zone"):
        svc.resolve_zone("garage")


def test_set_temperature_timer(env):
    svc, fake, *_ = env
    svc.get_zone_state()  # warm cache
    out = svc.set_temperature("living room", 21, duration_minutes=120)
    assert out["until"] == "for 120 minutes"
    call = fake.calls[-1]
    assert call[1] == (1, "TIMER")
    assert call[2]["set_temp"] == 21.0 and call[2]["duration"] == 7200
    # Writes invalidate cached state so the next read is fresh.
    svc.get_zone_state()
    assert names(fake).count("get_zone_states") == 2


def test_set_temperature_default_until_next_schedule(env):
    svc, fake, *_ = env
    svc.set_temperature("Bathroom", 22.5)
    assert fake.calls[-1][1] == (2, "NEXT_TIME_BLOCK")
    assert fake.calls[-1][2]["duration"] is None


@pytest.mark.parametrize("temp", [4, 24.5, 30])
def test_temperature_limits(env, temp):
    svc, fake, *_ = env
    with pytest.raises(TadoError, match="outside the allowed range"):
        svc.set_temperature("Bathroom", temp)
    assert "set_zone_overlay" not in names(fake)


def test_bad_duration_and_mode(env):
    svc, *_ = env
    with pytest.raises(TadoError):
        svc.set_temperature("Bathroom", 20, duration_minutes=0)
    with pytest.raises(TadoError):
        svc.set_temperature("Bathroom", 20, duration_minutes=10_000)
    with pytest.raises(TadoError):
        svc.set_temperature("Bathroom", 20, mode="timer")
    with pytest.raises(TadoError):
        svc.set_temperature("Bathroom", 20, duration_minutes=30, mode="manual")


def test_hot_water_rejects_temperature(env):
    svc, *_ = env
    with pytest.raises(TadoError, match="HOT_WATER"):
        svc.set_temperature("Hot Water", 20)


def test_turn_off_and_resume(env):
    svc, fake, *_ = env
    svc.turn_off_zone("Hot Water", mode="manual")
    assert fake.calls[-1][1] == (0, "MANUAL")
    assert fake.calls[-1][2]["power"] == "OFF"
    assert fake.calls[-1][2]["device_type"] == "HOT_WATER"
    svc.resume_schedule("bedroom")
    assert fake.calls[-1] == ("reset_zone_overlay", (3,), {})


def test_whole_house_needs_confirmation(env):
    svc, fake, *_ = env
    preview = svc.set_presence("away")
    assert preview["needs_confirmation"] and "set_away" not in names(fake)
    svc.set_presence("away", confirm=True)
    assert names(fake)[-1] == "set_away"

    preview = svc.boost_all()
    assert preview["needs_confirmation"]
    assert "set_zone_overlay" not in names(fake)
    out = svc.boost_all(duration_minutes=15, confirm=True)
    overlays = [c for c in fake.calls if c[0] == "set_zone_overlay"]
    assert len(overlays) == 3  # heating zones only
    assert all(c[2]["set_temp"] == 24.0 and c[2]["duration"] == 900 for c in overlays)
    assert out["ok"]

    assert svc.resume_all_schedules()["needs_confirmation"]
    svc.resume_all_schedules(confirm=True)
    assert names(fake).count("reset_zone_overlay") == 4


def test_quota_exhausted_blocks_writes(env):
    svc, fake, _, tracker = env
    svc.get_zone_state()
    tracker.record('"perday";r=0;t=600')
    with pytest.raises(TadoError, match="used up"):
        svc.set_temperature("Bathroom", 20)
    assert "set_zone_overlay" not in names(fake)


def test_low_quota_serves_stale_reads_but_allows_writes(env):
    svc, fake, clock, tracker = env
    svc.get_zone_state()
    clock.t += 1000  # cache expired
    tracker.record('"perday";r=3')  # below the reserve of 5
    out = svc.get_zone_state()
    assert out["stale"] is True
    assert names(fake).count("get_zone_states") == 1
    svc.set_temperature("Bathroom", 20)  # writes may use the reserve
    assert names(fake)[-1] == "set_zone_overlay"


def test_low_quota_without_cache_errors(env):
    svc, _, _, tracker = env
    tracker.record('"perday";r=2')
    with pytest.raises(TadoError, match="keeping them for changes"):
        svc.get_weather()


def test_weather_and_home(env):
    svc, *_ = env
    assert svc.get_weather()["outside_celsius"] == 4.2
    assert svc.get_home_state()["presence"] == "HOME"


def test_settings_validation():
    with pytest.raises(ValueError):
        Settings(token_file=Path("x"), min_temp=20, max_temp=18).validate()
    with pytest.raises(ValueError):
        Settings(token_file=Path("x"), max_temp=30).validate()
