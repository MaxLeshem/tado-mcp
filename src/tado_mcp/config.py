"""Settings, read from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

# Tado's own limits for heating setpoints, in °C.
TADO_HEATING_MIN = 5.0
TADO_HEATING_MAX = 25.0


def default_data_dir() -> Path:
    """Where tokens live. On a host, point TADO_DATA_DIR at a persistent volume."""
    explicit = os.environ.get("TADO_DATA_DIR")
    if explicit:
        return Path(explicit).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")
    return Path(base) / "tado-mcp"


def _default_token_file() -> Path:
    return default_data_dir() / "refresh_token.json"


def _float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a number, got {raw!r}") from exc


def _int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a whole number, got {raw!r}") from exc


@dataclass(frozen=True)
class Settings:
    token_file: Path
    min_temp: float = TADO_HEATING_MIN
    max_temp: float = 24.0
    max_duration_minutes: int = 12 * 60
    state_cache_seconds: int = 300
    weather_cache_seconds: int = 900
    zones_cache_seconds: int = 24 * 3600
    reserve_calls: int = 5

    @classmethod
    def from_env(cls) -> "Settings":
        token_file = os.environ.get("TADO_TOKEN_FILE")
        settings = cls(
            token_file=Path(token_file).expanduser() if token_file else _default_token_file(),
            min_temp=_float_env("TADO_MIN_TEMP", TADO_HEATING_MIN),
            max_temp=_float_env("TADO_MAX_TEMP", 24.0),
            max_duration_minutes=_int_env("TADO_MAX_DURATION_MINUTES", 12 * 60),
            state_cache_seconds=_int_env("TADO_STATE_CACHE_SECONDS", 300),
            weather_cache_seconds=_int_env("TADO_WEATHER_CACHE_SECONDS", 900),
            zones_cache_seconds=_int_env("TADO_ZONES_CACHE_SECONDS", 24 * 3600),
            reserve_calls=_int_env("TADO_RESERVE_CALLS", 5),
        )
        settings.validate()
        return settings

    def validate(self) -> None:
        if not (TADO_HEATING_MIN <= self.min_temp <= self.max_temp <= TADO_HEATING_MAX):
            raise ValueError(
                f"Temperature limits must satisfy {TADO_HEATING_MIN} <= TADO_MIN_TEMP <= "
                f"TADO_MAX_TEMP <= {TADO_HEATING_MAX} (got {self.min_temp}..{self.max_temp})"
            )
        if self.max_duration_minutes < 1:
            raise ValueError("TADO_MAX_DURATION_MINUTES must be at least 1")
