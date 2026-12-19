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

## Two ways to run it

| | **A. Hosted (phone, web, any device)** | **B. Local (one computer)** |
| --- | --- | --- |
| Works in | Claude on iPhone/Android, claude.ai, Claude Desktop, anywhere you're signed in | Claude Desktop or Claude Code on the PC where it's installed |
| Runs on | A small cloud host (Railway, about $5/month) | Your computer |
| You need | A Railway account | Python/uv on that computer |

Both need a tado account with your V3/V3+ bridge and thermostats/TRVs set up in the tado
app. No API key: sign-in uses tado's public client ID for the device-code flow
([tado's docs](https://help.tado.com/en/articles/8565472-how-do-i-authenticate-to-access-the-rest-api)).
You can use both at once; each one signs in to tado separately.

---

## A. Hosted: use it from your phone and every device

The server runs on [Railway](https://railway.com) and is added to your Claude account as a
**custom connector**, which then shows up on every device where you're signed in to Claude.

**How it's protected:** Claude connects with OAuth. The first time you connect, a page
on your server asks for **your server password**; without it nobody can get a token, and
every request without a valid token is refused. Only Claude's own sign-in addresses are
accepted, and wrong passwords are rate-limited.

### 1. Deploy to Railway (no Git needed)

1. Go to [railway.com](https://railway.com) and sign in **with GitHub** (the account that
   owns this repo). New accounts get a $5 trial credit; after that the Hobby plan is
   $5/month, which covers this small server.
2. Click **New Project → Deploy from GitHub repo** and pick `tado-mcp`. Railway builds it
   from the `Dockerfile`. (The first deploy fails or restarts until step 3 is done; that's expected.)
3. Open the service → **Variables** → add:
   - `TADO_MCP_PASSWORD` = a long password you make up (at least 12 characters; save it
     in your password manager). This is what protects your heating.
4. Open **Settings → Networking → Generate Domain** (accept the port Railway suggests). You get an
   address like `https://tado-mcp-production.up.railway.app`.
5. Add a **volume**: right-click the service on the project canvas (or press
   <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>K</kbd> and type "volume") → **Add Volume**, mount path
   **`/data`**. This keeps the tado sign-in and Claude's connection across restarts.
6. Wait for the deploy to turn green (redeploy from the **Deployments** tab if needed).

### 2. Link your tado account

Open `https://<your-domain>/setup` in a browser, enter your server password, and press
**Start**. Click the `login.tado.com` link it shows, sign in to tado and approve. The setup
page updates by itself and lists your rooms when it's done.

> Why not paste a tado token into a Railway variable? tado replaces the refresh token
> every time it's used and cancels the old one, so a fixed variable stops working after
> the first refresh. The server keeps the current token on the `/data` volume instead.

### 3. Add it to Claude

1. In Claude (web or desktop): **Settings → Connectors** (or **Customize → Connectors**) →
   **Add custom connector**.
2. Name: `Tado`. URL: `https://<your-domain>/mcp`.
3. If asked how Claude should identify itself, choose **Register automatically**.
4. Click **Add**, then **Connect**. A page from your server asks for your server
   password → **Allow**.

That's it: open Claude on your phone and ask "What's the temperature at home?". (The Free
plan allows one custom connector.)

To disconnect everything, change `TADO_MCP_PASSWORD` and delete
`/data/oauth_clients.json`, or just remove the connector in Claude.

---

## B. Local: Claude Desktop or Claude Code on one computer

You need [uv](https://docs.astral.sh/uv/getting-started/installation/) (it provides `uvx`).
The commands below download this repo as a zip, so **Git is not required**.

### 1. Sign in once

```bash
uvx --from https://github.com/maxleshem/tado-mcp/archive/refs/heads/main.zip tado-mcp login
```

(With Git installed you can use `--from git+https://github.com/maxleshem/tado-mcp` instead.)

It prints a `login.tado.com` link. Open it, sign in to tado and approve. The terminal then
lists your zones and saves a refresh token to:

- macOS / Linux: `~/.config/tado-mcp/refresh_token.json`
- Windows: `C:\Users\<you>\.config\tado-mcp\refresh_token.json`

The file is created readable by you only and lives **outside the repository**. Never
commit or share it: it gives full control of your heating. (`.gitignore` also blocks
token files in case you point `TADO_TOKEN_FILE` inside the repo.)

Check it works:

```bash
uvx --from https://github.com/maxleshem/tado-mcp/archive/refs/heads/main.zip tado-mcp status
```

### 2. Connect it to Claude

**Claude Desktop:** open **Settings → Developer → Edit Config** (or edit
`claude_desktop_config.json` directly: `%APPDATA%\Claude\` on Windows,
`~/Library/Application Support/Claude/` on macOS) and add:

```json
{
  "mcpServers": {
    "tado": {
      "command": "uvx",
      "args": ["--from", "https://github.com/maxleshem/tado-mcp/archive/refs/heads/main.zip", "tado-mcp"]
    }
  }
}
```

Restart Claude Desktop. If it can't find `uvx`, use its full path (`where uvx` on Windows,
`which uvx` on macOS/Linux).

**Claude Code:**

```bash
claude mcp add tado -- uvx --from https://github.com/maxleshem/tado-mcp/archive/refs/heads/main.zip tado-mcp
```

To pick up a newer version later, run `uvx --refresh --from ... tado-mcp status` once (or
`uv cache clean`), since uvx caches the download.

---

## Try it

- "What's the temperature in every room?"
- "Set the living room to 21 for 2 hours."
- "Turn the bathroom off until the next schedule change."
- "Put the bedroom back on its schedule."
- "We're leaving for the weekend, set the house to away."
- "How many tado API calls do I have left today?"

## Settings

Set these as environment variables (on Railway under **Variables**; in Claude Desktop, add
an `"env": { ... }` block next to `"command"`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `TADO_MCP_PASSWORD` | (required for hosted mode) | Password asked when Claude connects and on `/setup` |
| `TADO_MCP_PUBLIC_URL` | Railway domain, if set | Public `https://` address of the hosted server |
| `TADO_DATA_DIR` | `~/.config/tado-mcp` (`/data` in Docker) | Folder for the tado token and Claude's connections |
| `TADO_TOKEN_FILE` | `<data dir>/refresh_token.json` | Where the tado refresh token is kept |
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
- **Using Claude Desktop and Claude Code at the same time (local mode)**: tado rotates the refresh token
  on each refresh, so two running servers sharing one token file can log each other out.
  Give each its own `TADO_TOKEN_FILE` and run `login` for each.
- **Login hangs**: the link expires after about 5 minutes; run `login` (or `/setup`) again.
- **Hosted: "Couldn't reach the MCP server" in Claude**: open `https://<your-domain>/health`.
  It should show `"ok": true`. If `tado_linked` is `false`, do the `/setup` step. Check the
  URL in Claude ends in `/mcp`.
- **Hosted: tools say "Not signed in"** after a redeploy: the volume isn't mounted at
  `/data`. Add it, then run `/setup` again.

## Development

```bash
uv sync --extra dev   # or: pip install -e ".[dev]"
uv run pytest
```

Tests use a fake tado client and a fake HTTP backend, so they need no account or network.

Code layout: `auth.py` (device-code login, token file), `service.py` (caching, limits,
confirmation), `server.py` (MCP tools), `remote.py` (hosted mode: HTTP, OAuth with password
consent, `/setup`), `ratelimit.py` (quota tracking), `cli.py`.

Run the hosted mode locally with
`TADO_MCP_PASSWORD=... TADO_MCP_PUBLIC_URL=http://localhost:8000 tado-mcp http`.

## Later: model predictive control

The longer-term goal is an MPC for the house. That needs history: room temperature,
setpoint, heating power and outside weather over time per zone. PyTado's `get_historic`
(daily report per zone) is the natural source, though it costs one call per zone per day.
