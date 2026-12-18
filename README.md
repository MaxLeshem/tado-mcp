# tado-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude read and control a
**tado° V3 / V3+** heating system: "What's the temperature in the bedroom?",
"Set the living room to 21° for 2 hours", "We're going away, set the house to away".

It talks to tado's cloud API (`my.tado.com`) through [PyTado](https://pypi.org/project/python-tado/),
signs in with tado's official device-code flow, and caches readings so it stays well
inside tado's daily API limit.

> tado X systems use a different API and aren't supported yet.

## Tools

| Tool | What it does | API calls |
| --- | --- | --- |
| `list_zones` | Rooms/zones with id, name and type | 1 per day (cached) |
| `get_zone_state` | Temperature, humidity, target, heating %, schedule/override, next change. One zone or all. | 1, cached 5 min |
| `get_home_state` | HOME / AWAY and whether it's locked | 1, cached 5 min |
| `get_weather` | Outside temperature, sun, conditions | 1, cached 15 min |
| `api_usage` | Calls left today (from tado's `ratelimit` header) | 0 |
| `set_temperature` | Set a heating zone; until the next schedule change (default), for N minutes, or until resumed | 1 |
| `turn_off_zone` | Turn a zone off (frost protection stays on) | 1 |
| `resume_schedule` | Drop the manual override in a zone | 1 |
| `set_presence` ⚠️ | Whole house HOME / AWAY / auto (geofencing) | 1 |
| `boost_all` ⚠️ | Heat every heating zone for a while | 1 per zone |
| `resume_all_schedules` ⚠️ | Drop overrides everywhere | 1 per zone |

⚠️ Whole-house tools need `confirm=true`. Called without it they return a preview, and
Claude is told to show it to you and ask before confirming.

**Safety limits:** setpoints must be between `TADO_MIN_TEMP` (default 5 °C) and
`TADO_MAX_TEMP` (default 24 °C), and timers are capped at `TADO_MAX_DURATION_MINUTES`
(default 12 hours). Requests outside these are refused before anything is sent to tado.

## Requirements

- A tado account with your V3/V3+ bridge and thermostats/TRVs already set up in the app.
- Python 3.11+ — easiest with [uv](https://docs.astral.sh/uv/getting-started/installation/), which also gives you `uvx`.
- No API key is needed: sign-in uses tado's public client ID for the device-code flow
  ([tado's docs](https://help.tado.com/en/articles/8565472-how-do-i-authenticate-to-access-the-rest-api)).

## 1. Sign in once

```bash
uvx --from git+https://github.com/maxleshem/tado-mcp tado-mcp login
```

It prints a `login.tado.com` link. Open it, sign in to tado and approve. The terminal then
lists your zones and saves a refresh token to:

- macOS / Linux: `~/.config/tado-mcp/refresh_token.json`
- Windows: `C:\Users\<you>\.config\tado-mcp\refresh_token.json`

The file is created readable by you only and lives **outside the repository**. Never
commit or share it: it gives full control of your heating. (`.gitignore` also blocks
token files in case you point `TADO_TOKEN_FILE` inside the repo.)

Check it works:

```bash
uvx --from git+https://github.com/maxleshem/tado-mcp tado-mcp status
```

## 2. Connect it to Claude

### Claude Desktop

Open **Settings → Developer → Edit Config** (or edit `claude_desktop_config.json` directly:
`%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/` on macOS) and add:

```json
{
  "mcpServers": {
    "tado": {
      "command": "uvx",
      "args": ["--from", "git+https://github.com/maxleshem/tado-mcp", "tado-mcp"]
    }
  }
}
```

Restart Claude Desktop. If it can't find `uvx`, use its full path (`which uvx` on
macOS/Linux, `where uvx` on Windows).

### Claude Code

```bash
claude mcp add tado -- uvx --from git+https://github.com/maxleshem/tado-mcp tado-mcp
```

### From a local clone instead

```bash
git clone https://github.com/maxleshem/tado-mcp && cd tado-mcp
uv sync            # or: python -m venv .venv && .venv/bin/pip install -e .
uv run tado-mcp login
```

Then use `/full/path/to/tado-mcp/.venv/bin/tado-mcp` (Windows:
`...\.venv\Scripts\tado-mcp.exe`) as the `command`, with no `args`.

### Try it

- "What's the temperature in every room?"
- "Set the living room to 21 for 2 hours."
- "Turn the bathroom off until the next schedule change."
- "Put the bedroom back on its schedule."
- "We're leaving for the weekend, set the house to away."
- "How many tado API calls do I have left today?"

## Settings

Set these as environment variables (in Claude Desktop, add an `"env": { ... }` block
next to `"command"`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `TADO_TOKEN_FILE` | `~/.config/tado-mcp/refresh_token.json` | Where the refresh token is kept |
| `TADO_MIN_TEMP` / `TADO_MAX_TEMP` | `5` / `24` | Allowed setpoint range, °C (tado's own range is 5–25) |
| `TADO_MAX_DURATION_MINUTES` | `720` | Longest timer allowed |
| `TADO_STATE_CACHE_SECONDS` | `300` | How long zone and home state are reused |
| `TADO_WEATHER_CACHE_SECONDS` | `900` | How long weather is reused |
| `TADO_ZONES_CACHE_SECONDS` | `86400` | How long the zone list is reused |
| `TADO_RESERVE_CALLS` | `5` | Calls kept back for changes when the quota runs low |

## tado's API limit

Since late 2025 tado allows **100 API calls a day without Auto-Assist** and 20,000 with it
([tado's note](https://help.tado.com/en/articles/12165739-limitation-for-rest-api-usage)).
This server:

- reads every zone in one call (`zoneStates`) and caches results (see settings above);
- reads the remaining quota from tado's `ratelimit` header after every call (`api_usage`);
- when fewer than `TADO_RESERVE_CALLS` remain, answers reads from older cached data
  (marked `stale`) and saves the remaining calls for changes;
- refuses calls once the quota is used up, saying when it refills.

Starting the server makes no calls; the first tool use costs 2–3 calls to look up your
home, then normal use is about one call per question or change.

## Troubleshooting

- **"Not signed in" / "sign-in was rejected or has expired"**: run `tado-mcp login` again
  and restart Claude. tado refresh tokens expire after 30 days without use.
- **Using Claude Desktop and Claude Code at the same time**: tado rotates the refresh token
  on each refresh, so two running servers sharing one token file can log each other out.
  Give each its own `TADO_TOKEN_FILE` and run `login` for each.
- **Login hangs**: the link expires after about 5 minutes; run `login` again.

## Development

```bash
uv sync --extra dev   # or: pip install -e ".[dev]"
uv run pytest
```

Tests use a fake tado client and a fake HTTP backend, so they need no account or network.

Code layout: `auth.py` (device-code login, token file), `service.py` (caching, limits,
confirmation), `server.py` (MCP tools), `ratelimit.py` (quota tracking), `cli.py`.

## Later: model predictive control

The longer-term goal is an MPC for the house. That needs history: room temperature,
setpoint, heating power and outside weather over time per zone. PyTado's `get_historic`
(daily report per zone) is the natural source, though it costs one call per zone per day.
