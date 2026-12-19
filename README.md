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

| | **A. Hosted, free (phone, web, any device)** | **B. Local (one computer)** |
| --- | --- | --- |
| Works in | Claude on iPhone/Android, claude.ai, Claude Desktop: anywhere you're signed in | Claude Desktop or Claude Code on the PC where it's installed |
| Runs on | Cloudflare Workers, free plan, always on | Your computer |
| Cost | Free, no card needed | Free |
| You need | A free Cloudflare account | uv on that computer |

Both need a tado account with your V3/V3+ bridge and thermostats/TRVs set up in the tado
app. No API key: sign-in uses tado's public client ID for the device-code flow
([tado's docs](https://help.tado.com/en/articles/8565472-how-do-i-authenticate-to-access-the-rest-api)).
You can use both at once; each one signs in to tado separately.

---

## A. Hosted on Cloudflare (free): use it from your phone and every device

The `cloudflare/` folder is a version of the server for
[Cloudflare Workers](https://developers.cloudflare.com/workers/). It runs on Cloudflare's
free plan, which allows 100,000 requests a day (this uses a few hundred), and stores
everything in one Durable Object, which the free plan includes. You add it to your
Claude account once as a **custom connector**, and it then shows up on every device where
you're signed in to Claude.

**How it's protected:** Claude connects with OAuth. The first time you connect, a page on
your server asks for **your server password**; without it nobody gets a token, and every
request without a valid token is refused. Only Claude's own sign-in addresses can register,
and wrong passwords are rate-limited (one address is blocked for 10 minutes after 10 misses,
and the whole server pauses password checks after 50 misses in an hour). The tado sign-in is stored inside your Worker, never
in GitHub.

### 1. Deploy (all in the browser, no Git needed)

1. Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up)
   (email only, no card).
2. Go to **Workers & Pages → Create → Import a repository** and choose **GitHub**. Let
   Cloudflare see the `tado-mcp` repo, then pick it.
3. On the setup screen:
   - **Project name:** `tado-mcp` (keep it the same as in `cloudflare/wrangler.jsonc`)
   - **Advanced settings → Root directory / Path:** `cloudflare`
   - **Build command:** leave empty. **Deploy command:** `npx wrangler deploy` (the default)
4. Click **Deploy** and wait for it to finish. If Cloudflare asks you to choose a
   `workers.dev` subdomain, pick any name.
5. Open the new Worker → **Settings → Variables and Secrets → Add**:
   - **Type:** Secret, **Name:** `TADO_MCP_PASSWORD`, **Value:** a long password you make
     up (at least 12 characters; save it in your password manager). Click **Deploy**.

Your server's address is shown on the Worker's page, like
`https://tado-mcp.<your-subdomain>.workers.dev`. Every change merged into `main` redeploys
it automatically.

### 2. Link your tado account

Open `https://<your-address>/setup`, enter your server password and press **Start**. Click
the `login.tado.com` link it shows, sign in to tado and approve, then go back to the setup
tab. It checks every few seconds and lists your rooms when it's done.

> tado replaces its refresh token every time it's used and cancels the old one, so a
> token can't simply be pasted in as a fixed secret: it would stop working within the
> first day. The Worker keeps the current one in its own storage instead.

### 3. Add it to Claude

1. In Claude (web or desktop): **Settings → Connectors** (or **Customize → Connectors**) →
   **Add custom connector**.
2. Name: `Tado`. URL: `https://<your-address>/mcp`.
3. If asked how Claude should identify itself, choose **Register automatically**.
4. Click **Add**, then **Connect**. A page from your server asks for your server
   password → **Allow**.

That's it: open Claude on your phone and ask "What's the temperature at home?". (The Free
Claude plan allows one custom connector.)

To cut off every connected Claude app, use **Disconnect all Claude connections** on the
`/setup` page, then reconnect from Claude. Changing the `TADO_MCP_PASSWORD` secret alone does
**not** cut off apps that are already connected: it only changes what new connections need.
If your password may have leaked, change the secret first, then press Disconnect all with
the new password, then reconnect Claude.

Temperature limits and the longest timer are set in `cloudflare/wrangler.jsonc` under
`vars` (`TADO_MIN_TEMP`, `TADO_MAX_TEMP`, `TADO_MAX_DURATION_MINUTES`).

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

These apply to the local Python server. Set them as environment variables (in Claude
Desktop, add an `"env": { ... }` block next to `"command"`). The hosted version's settings
are in `cloudflare/wrangler.jsonc`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TADO_DATA_DIR` | `~/.config/tado-mcp` | Folder for the tado token |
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
- **Hosted: "Couldn't reach the MCP server" in Claude**: open `https://<your-address>/health`.
  It should show `"password_set": true` and `"tado_linked": true`. If not, do the secret or
  `/setup` step. Check the URL in Claude ends in `/mcp`.
- **Hosted: tools say "No tado account is linked" or "sign-in expired"**: open `/setup` and
  link tado again.
- **Hosted: the Cloudflare build fails**: check the root directory is `cloudflare` and the
  project name is `tado-mcp`.

## Development

```bash
uv sync --extra dev   # or: pip install -e ".[dev]"
uv run pytest
```

Tests use a fake tado client and a fake HTTP backend, so they need no account or network.

Python code layout (`src/tado_mcp`): `auth.py` (device-code login, token file),
`service.py` (caching, limits, confirmation), `server.py` (MCP tools), `remote.py` (HTTP
mode with OAuth password consent and `/setup`, for self-hosting on any machine:
`TADO_MCP_PASSWORD=... TADO_MCP_PUBLIC_URL=https://... tado-mcp http`), `ratelimit.py`, `cli.py`.

Cloudflare version (`cloudflare/`, TypeScript): `src/index.ts` (Worker + Durable Object),
`app.ts` (routes), `oauth.ts` (authorization server), `tado.ts` (tado client and token
rotation), `service.ts` (same logic as the Python `service.py`), `mcp.ts` (tools).

```bash
cd cloudflare && npm install && npm test   # tests use a fake tado, no network
npx wrangler dev                            # local run; put TADO_MCP_PASSWORD in .dev.vars
```

The tools exist in both versions; keep them in step when changing one.

## Later: model predictive control

The longer-term goal is an MPC for the house. That needs history: room temperature,
setpoint, heating power and outside weather over time per zone. PyTado's `get_historic`
(daily report per zone) is the natural source, though it costs one call per zone per day.
