"""The heating logic behind the MCP tools: caching, limits and confirmation.

`TadoService` talks to anything with PyTado's method names (`get_zones`,
`get_zone_states`, `set_zone_overlay`, ...), so tests can pass a fake.
"""

from __future__ import annotations

import threading
from datetime import datetime, timezone
from typing import Any, Callable, Literal, Protocol

from .cache import TTLCache
from .config import Settings
from .ratelimit import QuotaTracker

OverlayMode = Literal["next_schedule", "timer", "manual"]
_OVERLAY_TERMINATION = {
    "next_schedule": "NEXT_TIME_BLOCK",
    "timer": "TIMER",
    "manual": "MANUAL",
}


class TadoClient(Protocol):
    def get_zones(self) -> list[dict]: ...
    def get_zone_states(self) -> dict: ...
    def get_home_state(self) -> dict: ...
    def get_weather(self) -> dict: ...
    def set_zone_overlay(self, zone, overlay_mode, set_temp=None, duration=None,
                         device_type="HEATING", power="ON", **kwargs) -> Any: ...
    def reset_zone_overlay(self, zone) -> Any: ...
    def set_home(self) -> None: ...
    def set_away(self) -> None: ...
    def set_auto(self) -> None: ...


class TadoError(RuntimeError):
    """An error to show the user as-is."""


def _get(d: Any, *path: str) -> Any:
    for key in path:
        if not isinstance(d, dict):
            return None
        d = d.get(key)
    return d


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class TadoService:
    def __init__(
        self,
        settings: Settings,
        client_factory: Callable[[], TadoClient],
        tracker: QuotaTracker | None = None,
        cache: TTLCache | None = None,
    ) -> None:
        self.settings = settings
        self._client_factory = client_factory
        self._client: TadoClient | None = None
        self._client_lock = threading.Lock()
        self.tracker = tracker or QuotaTracker()
        self.cache = cache or TTLCache()

    # ------------------------------------------------------------------ plumbing

    @property
    def client(self) -> TadoClient:
        with self._client_lock:
            if self._client is None:
                self._client = self._client_factory()
            return self._client

    def reset_client(self) -> None:
        """Drop the tado connection (e.g. after a new sign-in) and cached data."""
        with self._client_lock:
            self._client = None
        self.cache.invalidate("zones", "zone_states", "home_state", "weather")

    def _check_quota(self, calls_needed: int = 1, *, is_write: bool = False) -> None:
        snap = self.tracker.snapshot()
        if snap.remaining is None:
            return
        if snap.remaining < calls_needed:
            wait = snap.as_dict()["refill_in_seconds"]
            when = f" It refills in about {wait // 60} minutes." if wait else ""
            raise TadoError(
                f"tado's daily API limit is used up ({snap.remaining} calls left).{when}"
            )
        # Keep a few calls in reserve for changes, so polling can't lock you out.
        if not is_write and snap.remaining - calls_needed < self.settings.reserve_calls:
            raise TadoError(
                f"Only {snap.remaining} tado API calls are left today; keeping them for "
                "changes. Cached data is returned where available."
            )

    def _cached_read(
        self, key: str, ttl: int, fetch: Callable[[], Any], *, essential: bool = False
    ) -> tuple[Any, float, bool]:
        """Return (value, age_seconds, stale). Falls back to stale data if quota is low."""
        hit = self.cache.get(key, ttl)
        if hit is not None:
            value, age = hit
            return value, age, False
        try:
            self._check_quota(1, is_write=essential)
        except TadoError:
            stale = self.cache.get_any_age(key)
            if stale is not None:
                return stale[0], stale[1], True
            raise
        value = fetch()
        self.cache.set(key, value)
        return value, 0.0, False

    @staticmethod
    def _meta(age: float, stale: bool) -> dict:
        meta = {"data_age_seconds": int(age), "fetched_at": _now_iso()}
        if stale:
            meta["stale"] = True
            meta["note"] = "Daily API quota is low, so this is older cached data."
        return meta

    # ------------------------------------------------------------------ zones

    def _zones(self) -> list[dict]:
        # Essential: changes need the zone list, so it may dip into the reserve.
        zones, _, _ = self._cached_read("zones", self.settings.zones_cache_seconds,
                                        self.client.get_zones, essential=True)
        return zones

    def resolve_zone(self, zone: str | int) -> dict:
        zones = self._zones()
        key = str(zone).strip()
        for z in zones:
            if str(z.get("id")) == key:
                return z
        lowered = key.lower()
        exact = [z for z in zones if str(z.get("name", "")).lower() == lowered]
        if len(exact) == 1:
            return exact[0]
        partial = [z for z in zones if lowered in str(z.get("name", "")).lower()]
        if len(partial) == 1:
            return partial[0]
        names = ", ".join(f"{z.get('name')} (id {z.get('id')})" for z in zones)
        if len(partial) > 1:
            raise TadoError(f"'{zone}' matches more than one zone. Zones: {names}")
        raise TadoError(f"No zone called '{zone}'. Zones: {names}")

    def list_zones(self) -> dict:
        zones = self._zones()
        return {
            "zones": [
                {"id": z.get("id"), "name": z.get("name"), "type": z.get("type"),
                 "devices": len(z.get("devices") or [])}
                for z in zones
            ],
            "temperature_limits_celsius": [self.settings.min_temp, self.settings.max_temp],
        }

    def _all_states(self) -> tuple[dict, float, bool]:
        data, age, stale = self._cached_read(
            "zone_states", self.settings.state_cache_seconds, self.client.get_zone_states
        )
        return (data or {}).get("zoneStates", {}), age, stale

    @staticmethod
    def summarize_state(zone: dict, state: dict) -> dict:
        setting = state.get("setting") or {}
        overlay = state.get("overlay")
        termination = _get(overlay, "termination") or {}
        summary = {
            "zone_id": zone.get("id"),
            "name": zone.get("name"),
            "type": zone.get("type"),
            "power": setting.get("power"),
            "target_celsius": _get(setting, "temperature", "celsius"),
            "current_celsius": _get(state, "sensorDataPoints", "insideTemperature", "celsius"),
            "humidity_percent": _get(state, "sensorDataPoints", "humidity", "percentage"),
            "heating_power_percent": _get(state, "activityDataPoints", "heatingPower", "percentage"),
            "mode": "manual override" if overlay else "schedule",
            "open_window": bool(state.get("openWindow") or state.get("openWindowDetected")),
            "online": _get(state, "link", "state") != "OFFLINE",
        }
        if overlay:
            summary["override_ends"] = {
                "MANUAL": "when you resume the schedule",
                "NEXT_TIME_BLOCK": "at the next schedule change",
                "TIMER": "when the timer runs out",
            }.get(termination.get("type") or termination.get("typeSkillBasedApp"), "unknown")
            if termination.get("projectedExpiry"):
                summary["override_expires_at"] = termination["projectedExpiry"]
        nxt = state.get("nextScheduleChange")
        if nxt:
            summary["next_schedule_change"] = {
                "at": nxt.get("start"),
                "power": _get(nxt, "setting", "power"),
                "target_celsius": _get(nxt, "setting", "temperature", "celsius"),
            }
        return summary

    def get_zone_state(self, zone: str | int | None = None) -> dict:
        states, age, stale = self._all_states()
        zones = [self.resolve_zone(zone)] if zone is not None else self._zones()
        result = []
        for z in zones:
            state = states.get(str(z.get("id")))
            if state is None:
                continue
            result.append(self.summarize_state(z, state))
        return {"zones": result, **self._meta(age, stale)}

    # ------------------------------------------------------------------ home + weather

    def get_home_state(self) -> dict:
        data, age, stale = self._cached_read(
            "home_state", self.settings.state_cache_seconds, self.client.get_home_state
        )
        return {
            "presence": data.get("presence"),
            "presence_locked": data.get("presenceLocked"),
            **self._meta(age, stale),
        }

    def get_weather(self) -> dict:
        data, age, stale = self._cached_read(
            "weather", self.settings.weather_cache_seconds, self.client.get_weather
        )
        return {
            "outside_celsius": _get(data, "outsideTemperature", "celsius"),
            "solar_intensity_percent": _get(data, "solarIntensity", "percentage"),
            "conditions": _get(data, "weatherState", "value"),
            **self._meta(age, stale),
        }

    def api_usage(self) -> dict:
        return {
            **self.tracker.snapshot().as_dict(),
            "reserve_kept_for_changes": self.settings.reserve_calls,
            "cache_seconds": {
                "zone_states": self.settings.state_cache_seconds,
                "weather": self.settings.weather_cache_seconds,
                "zones": self.settings.zones_cache_seconds,
            },
            "note": "tado allows 100 calls/day without Auto-Assist, 20,000 with it.",
        }

    # ------------------------------------------------------------------ controls

    def _validate_temp(self, temperature: float) -> float:
        lo, hi = self.settings.min_temp, self.settings.max_temp
        if not (lo <= temperature <= hi):
            raise TadoError(
                f"{temperature}°C is outside the allowed range {lo}–{hi}°C "
                "(change TADO_MIN_TEMP / TADO_MAX_TEMP to adjust)."
            )
        return round(temperature * 10) / 10

    def _termination(self, mode: OverlayMode | None, duration_minutes: int | None) -> tuple[str, int | None]:
        if duration_minutes is not None:
            if mode not in (None, "timer"):
                raise TadoError("duration_minutes only works with mode 'timer'.")
            if not (1 <= duration_minutes <= self.settings.max_duration_minutes):
                raise TadoError(
                    f"duration_minutes must be between 1 and {self.settings.max_duration_minutes}."
                )
            return "TIMER", duration_minutes * 60
        mode = mode or "next_schedule"
        if mode == "timer":
            raise TadoError("mode 'timer' needs duration_minutes.")
        if mode not in _OVERLAY_TERMINATION:
            raise TadoError("mode must be one of: next_schedule, timer, manual.")
        return _OVERLAY_TERMINATION[mode], None

    def _after_write(self) -> None:
        self.cache.invalidate("zone_states", "home_state")

    def set_temperature(
        self,
        zone: str | int,
        temperature: float,
        duration_minutes: int | None = None,
        mode: OverlayMode | None = None,
    ) -> dict:
        z = self.resolve_zone(zone)
        if z.get("type") != "HEATING":
            raise TadoError(f"{z.get('name')} is a {z.get('type')} zone; only heating zones take a temperature.")
        temp = self._validate_temp(float(temperature))
        termination, seconds = self._termination(mode, duration_minutes)
        self._check_quota(1, is_write=True)
        self.client.set_zone_overlay(z["id"], termination, set_temp=temp, duration=seconds,
                                     device_type="HEATING", power="ON")
        self._after_write()
        return {
            "ok": True,
            "zone": z.get("name"),
            "target_celsius": temp,
            "until": self._describe_termination(termination, seconds),
        }

    def turn_off_zone(
        self,
        zone: str | int,
        duration_minutes: int | None = None,
        mode: OverlayMode | None = None,
    ) -> dict:
        z = self.resolve_zone(zone)
        termination, seconds = self._termination(mode, duration_minutes)
        self._check_quota(1, is_write=True)
        self.client.set_zone_overlay(z["id"], termination, set_temp=None, duration=seconds,
                                     device_type=z.get("type") or "HEATING", power="OFF")
        self._after_write()
        return {"ok": True, "zone": z.get("name"), "power": "OFF",
                "until": self._describe_termination(termination, seconds)}

    def resume_schedule(self, zone: str | int) -> dict:
        z = self.resolve_zone(zone)
        self._check_quota(1, is_write=True)
        self.client.reset_zone_overlay(z["id"])
        self._after_write()
        return {"ok": True, "zone": z.get("name"), "mode": "schedule"}

    def set_presence(self, presence: Literal["home", "away", "auto"], confirm: bool = False) -> dict:
        presence = presence.lower()  # type: ignore[assignment]
        if presence not in ("home", "away", "auto"):
            raise TadoError("presence must be home, away or auto.")
        if not confirm:
            return {
                "ok": False,
                "needs_confirmation": True,
                "preview": f"Set the whole house to {presence.upper()}"
                + (" (geofencing decides)" if presence == "auto" else "")
                + ". Ask the user to confirm, then call again with confirm=true.",
            }
        self._check_quota(1, is_write=True)
        if presence == "home":
            self.client.set_home()
        elif presence == "away":
            self.client.set_away()
        else:
            try:
                self.client.set_auto()
            except Exception as exc:  # PyTado raises if Auto-Assist isn't available
                raise TadoError(f"Auto (geofencing) mode isn't available for this home: {exc}") from exc
        self._after_write()
        return {"ok": True, "presence": presence}

    def boost_all(
        self,
        duration_minutes: int = 30,
        temperature: float | None = None,
        confirm: bool = False,
    ) -> dict:
        temp = self._validate_temp(float(temperature if temperature is not None else self.settings.max_temp))
        _, seconds = self._termination("timer", duration_minutes)
        heating = [z for z in self._zones() if z.get("type") == "HEATING"]
        if not heating:
            raise TadoError("No heating zones found.")
        names = ", ".join(str(z.get("name")) for z in heating)
        if not confirm:
            return {
                "ok": False,
                "needs_confirmation": True,
                "preview": f"Heat all {len(heating)} heating zones ({names}) to {temp}°C for "
                f"{duration_minutes} minutes. This uses {len(heating)} API calls. Ask the user "
                "to confirm, then call again with confirm=true.",
            }
        self._check_quota(len(heating), is_write=True)
        done, failed = [], []
        for z in heating:
            try:
                self.client.set_zone_overlay(z["id"], "TIMER", set_temp=temp, duration=seconds,
                                             device_type="HEATING", power="ON")
                done.append(z.get("name"))
            except Exception as exc:
                failed.append({"zone": z.get("name"), "error": str(exc)})
        self._after_write()
        return {"ok": not failed, "boosted": done, "failed": failed,
                "target_celsius": temp, "minutes": duration_minutes}

    def resume_all_schedules(self, confirm: bool = False) -> dict:
        zones = self._zones()
        if not confirm:
            return {
                "ok": False,
                "needs_confirmation": True,
                "preview": f"Cancel manual overrides in all {len(zones)} zones and go back to the "
                f"schedule. This uses {len(zones)} API calls. Ask the user to confirm, then "
                "call again with confirm=true.",
            }
        self._check_quota(len(zones), is_write=True)
        done, failed = [], []
        for z in zones:
            try:
                self.client.reset_zone_overlay(z["id"])
                done.append(z.get("name"))
            except Exception as exc:
                failed.append({"zone": z.get("name"), "error": str(exc)})
        self._after_write()
        return {"ok": not failed, "resumed": done, "failed": failed}

    @staticmethod
    def _describe_termination(termination: str, seconds: int | None) -> str:
        if termination == "TIMER" and seconds:
            return f"for {seconds // 60} minutes"
        if termination == "NEXT_TIME_BLOCK":
            return "until the next schedule change"
        return "until you resume the schedule"
