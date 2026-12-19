"""Remote mode: serve the tools over streamable HTTP so claude.ai, the Claude
mobile apps and Claude Desktop can all use them as a custom connector.

Security model (single user):
- Claude connects with OAuth 2.1 (dynamic client registration + PKCE), which the
  MCP SDK implements. This module is the authorization server's storage and the
  consent step: approving a connection requires the owner password
  (TADO_MCP_PASSWORD). Without a valid access token, /mcp answers 401.
- Only Claude's redirect URIs (claude.ai callback, loopback for Claude Code) can
  register, so a stolen consent link can't send a code anywhere else.
- Issued tokens and registered clients are kept in a private JSON file in the
  data directory, so a restart doesn't disconnect Claude.
- The tado account itself is linked once from the /setup page (also password
  protected). Its rotating refresh token is stored in the data directory, which
  must be a persistent volume on a host.
"""

from __future__ import annotations

import hashlib
import hmac
import html
import json
import logging
import os
import secrets
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from mcp.server.auth.provider import (
    AccessToken,
    AuthorizationCode,
    AuthorizationParams,
    AuthorizeError,
    RefreshToken,
    RegistrationError,
    TokenError,
    construct_redirect_uri,
)
from mcp.server.auth.settings import AuthSettings, ClientRegistrationOptions, RevocationOptions
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from .auth import BackgroundLogin, has_token
from .config import Settings
from .ratelimit import QuotaTracker
from .server import build_server, make_service
from .service import TadoService

log = logging.getLogger(__name__)

ACCESS_TOKEN_SECONDS = 3600
REFRESH_TOKEN_SECONDS = 90 * 24 * 3600
AUTH_CODE_SECONDS = 300
PENDING_SECONDS = 600
MIN_PASSWORD_LENGTH = 12
CLAUDE_CALLBACKS = {
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
}


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def redirect_allowed(uri: str, extra: set[str] | frozenset[str] = frozenset()) -> bool:
    if uri in CLAUDE_CALLBACKS or uri in extra:
        return True
    parsed = urlparse(uri)
    # Claude Code uses a loopback redirect on a random port (RFC 8252).
    return parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1")


class PasswordGate:
    """Constant-time password check with a simple global brute-force brake."""

    def __init__(self, password: str, max_failures: int = 10, window: float = 600.0,
                 clock=time.monotonic) -> None:
        self._password = password.encode()
        self._max = max_failures
        self._window = window
        self._clock = clock
        self._failures: list[float] = []
        self._lock = threading.Lock()

    def locked(self) -> bool:
        now = self._clock()
        with self._lock:
            self._failures = [t for t in self._failures if now - t < self._window]
            return len(self._failures) >= self._max

    def check(self, attempt: str) -> bool:
        if self.locked():
            return False
        ok = hmac.compare_digest(attempt.encode(), self._password)
        if not ok:
            with self._lock:
                self._failures.append(self._clock())
        return ok


class JsonStore:
    """Owner-only JSON file for OAuth clients and tokens (token values stored hashed)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self.data: dict[str, dict[str, Any]] = {"clients": {}, "access": {}, "refresh": {}}
        if path.exists():
            try:
                loaded = json.loads(path.read_text(encoding="utf-8"))
                for key in self.data:
                    self.data[key] = loaded.get(key, {})
            except (OSError, ValueError):
                log.warning("Could not read %s; starting with no connected clients", path)

    def save(self) -> None:
        with self._lock:
            self._purge()
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(self.data, f)
            os.replace(tmp, self.path)

    def _purge(self) -> None:
        now = time.time()
        for kind in ("access", "refresh"):
            self.data[kind] = {
                k: v for k, v in self.data[kind].items()
                if v.get("expires_at") is None or v["expires_at"] > now
            }


class OwnerOAuthProvider:
    """OAuthAuthorizationServerProvider for a single owner, approved by password."""

    def __init__(self, store: JsonStore, base_url: str,
                 extra_redirects: frozenset[str] = frozenset()) -> None:
        self.store = store
        self.base_url = base_url.rstrip("/")
        self.extra_redirects = extra_redirects
        self.pending: dict[str, tuple[float, str, AuthorizationParams]] = {}
        self.codes: dict[str, AuthorizationCode] = {}

    # --- clients
    async def get_client(self, client_id: str) -> OAuthClientInformationFull | None:
        raw = self.store.data["clients"].get(client_id)
        return OAuthClientInformationFull.model_validate(raw) if raw else None

    async def register_client(self, client_info: OAuthClientInformationFull) -> None:
        for uri in client_info.redirect_uris or []:
            if not redirect_allowed(str(uri), self.extra_redirects):
                raise RegistrationError(
                    error="invalid_redirect_uri",
                    error_description=f"Redirect URI not allowed for this server: {uri}",
                )
        self.store.data["clients"][client_info.client_id] = client_info.model_dump(mode="json")
        self.store.save()

    # --- authorization: send the browser to our password page
    async def authorize(self, client: OAuthClientInformationFull, params: AuthorizationParams) -> str:
        now = time.monotonic()
        self.pending = {k: v for k, v in self.pending.items() if now - v[0] < PENDING_SECONDS}
        request_id = secrets.token_urlsafe(24)
        self.pending[request_id] = (now, client.client_id, params)
        return f"{self.base_url}/consent?request={request_id}"

    def complete(self, request_id: str) -> str | None:
        """After the password is accepted: mint a code and return the redirect URL."""
        item = self.pending.pop(request_id, None)
        if item is None or time.monotonic() - item[0] > PENDING_SECONDS:
            return None
        _, client_id, params = item
        code = secrets.token_urlsafe(32)
        self.codes[code] = AuthorizationCode(
            code=code,
            scopes=params.scopes or [],
            expires_at=time.time() + AUTH_CODE_SECONDS,
            client_id=client_id,
            code_challenge=params.code_challenge,
            redirect_uri=params.redirect_uri,
            redirect_uri_provided_explicitly=params.redirect_uri_provided_explicitly,
            resource=params.resource,
            subject="owner",
        )
        return construct_redirect_uri(str(params.redirect_uri), code=code, state=params.state)

    def deny(self, request_id: str) -> str | None:
        item = self.pending.pop(request_id, None)
        if item is None:
            return None
        params = item[2]
        return construct_redirect_uri(str(params.redirect_uri), error="access_denied",
                                      state=params.state)

    def describe(self, request_id: str) -> tuple[str, str] | None:
        item = self.pending.get(request_id)
        if item is None:
            return None
        client = self.store.data["clients"].get(item[1], {})
        return (client.get("client_name") or "An app",
                urlparse(str(item[2].redirect_uri)).hostname or "")

    # --- codes and tokens
    async def load_authorization_code(self, client, authorization_code: str) -> AuthorizationCode | None:
        code = self.codes.get(authorization_code)
        if code is None or code.client_id != client.client_id or code.expires_at < time.time():
            return None
        return code

    def _issue(self, client_id: str, scopes: list[str], resource: str | None) -> OAuthToken:
        access, refresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        now = int(time.time())
        record = {"client_id": client_id, "scopes": scopes, "resource": resource}
        self.store.data["access"][_hash(access)] = {**record, "expires_at": now + ACCESS_TOKEN_SECONDS}
        self.store.data["refresh"][_hash(refresh)] = {**record, "expires_at": now + REFRESH_TOKEN_SECONDS}
        self.store.save()
        return OAuthToken(access_token=access, token_type="Bearer", expires_in=ACCESS_TOKEN_SECONDS,
                          refresh_token=refresh, scope=" ".join(scopes) or None)

    async def exchange_authorization_code(self, client, authorization_code: AuthorizationCode) -> OAuthToken:
        if self.codes.pop(authorization_code.code, None) is None:
            raise TokenError(error="invalid_grant", error_description="Code already used")
        return self._issue(client.client_id, authorization_code.scopes, authorization_code.resource)

    async def load_refresh_token(self, client, refresh_token: str) -> RefreshToken | None:
        rec = self.store.data["refresh"].get(_hash(refresh_token))
        if rec is None or rec["client_id"] != client.client_id or rec["expires_at"] < time.time():
            return None
        return RefreshToken(token=refresh_token, client_id=rec["client_id"], scopes=rec["scopes"],
                            expires_at=rec["expires_at"], resource=rec.get("resource"), subject="owner")

    async def exchange_refresh_token(self, client, refresh_token: RefreshToken, scopes: list[str]) -> OAuthToken:
        if self.store.data["refresh"].pop(_hash(refresh_token.token), None) is None:
            raise TokenError(error="invalid_grant", error_description="Refresh token already used")
        return self._issue(client.client_id, scopes or refresh_token.scopes, refresh_token.resource)

    async def load_access_token(self, token: str) -> AccessToken | None:
        rec = self.store.data["access"].get(_hash(token))
        if rec is None or rec["expires_at"] < time.time():
            return None
        return AccessToken(token=token, client_id=rec["client_id"], scopes=rec["scopes"],
                           expires_at=rec["expires_at"], resource=rec.get("resource"), subject="owner")

    async def revoke_token(self, token) -> None:
        h = _hash(token.token)
        self.store.data["access"].pop(h, None)
        self.store.data["refresh"].pop(h, None)
        self.store.save()


# ---------------------------------------------------------------------------- pages

_STYLE = """
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
 body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
 input,button{font-size:1rem;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0}
 button{cursor:pointer} .muted{color:#666;font-size:.9rem} .err{color:#b00}
 .row{display:flex;gap:.5rem} .row button{flex:1}
</style>
"""


def _page(title: str, body: str, status: int = 200, refresh: int | None = None) -> HTMLResponse:
    meta = f'<meta http-equiv="refresh" content="{refresh}">' if refresh else ""
    return HTMLResponse(
        f"<!doctype html><html><head><title>{html.escape(title)}</title>{meta}{_STYLE}</head>"
        f"<body><h2>{html.escape(title)}</h2>{body}</body></html>",
        status_code=status,
        headers={"Cache-Control": "no-store", "X-Frame-Options": "DENY",
                 "Referrer-Policy": "no-referrer"},
    )


class RemoteApp:
    def __init__(self, settings: Settings, password: str, public_url: str,
                 service: TadoService | None = None,
                 extra_redirects: frozenset[str] = frozenset()) -> None:
        if len(password) < MIN_PASSWORD_LENGTH:
            raise ValueError(f"TADO_MCP_PASSWORD must be at least {MIN_PASSWORD_LENGTH} characters.")
        self.settings = settings
        self.public_url = public_url.rstrip("/")
        self.gate = PasswordGate(password)
        self.service = service or make_service(settings)
        data_dir = settings.token_file.parent
        self.provider = OwnerOAuthProvider(JsonStore(data_dir / "oauth_clients.json"),
                                           self.public_url, extra_redirects)
        self.setups: dict[str, tuple[float, BackgroundLogin]] = {}

    def build(self):
        auth = AuthSettings(
            issuer_url=self.public_url,
            resource_server_url=f"{self.public_url}/mcp",
            validate_token_resource=False,
            client_registration_options=ClientRegistrationOptions(enabled=True),
            revocation_options=RevocationOptions(enabled=True),
        )
        mcp = build_server(self.service, auth=auth, auth_server_provider=self.provider)
        mcp.custom_route("/consent", methods=["GET", "POST"], include_in_schema=False)(self.consent)
        mcp.custom_route("/setup", methods=["GET", "POST"], include_in_schema=False)(self.setup)
        mcp.custom_route("/setup/status", methods=["GET"], include_in_schema=False)(self.setup_status)
        mcp.custom_route("/", methods=["GET"], include_in_schema=False)(self.home)
        mcp.custom_route("/health", methods=["GET"], include_in_schema=False)(self.health)
        return mcp.streamable_http_app(host="0.0.0.0")

    # --- simple pages
    async def health(self, request: Request) -> Response:
        return JSONResponse({"ok": True, "tado_linked": has_token(self.settings.token_file)})

    async def home(self, request: Request) -> Response:
        linked = has_token(self.settings.token_file)
        status = "linked ✅" if linked else 'not linked yet — <a href="/setup">link it</a>'
        return _page("tado MCP server", f"""
            <p>tado account: {status}</p>
            <p>To use it in Claude, add a custom connector with this URL:</p>
            <p><code>{html.escape(self.public_url)}/mcp</code></p>
            <p class="muted"><a href="/setup">Re-link tado account</a></p>""")

    # --- OAuth consent (password)
    async def consent(self, request: Request) -> Response:
        if request.method == "GET":
            request_id = request.query_params.get("request", "")
        else:
            form = await request.form()
            request_id = str(form.get("request", ""))
        info = self.provider.describe(request_id)
        if info is None:
            return _page("Link expired", "<p>This sign-in link has expired. Start connecting "
                         "again from Claude.</p>", status=400)
        client_name, redirect_host = info
        error = ""
        if request.method == "POST":
            if form.get("action") == "deny":
                return RedirectResponse(self.provider.deny(request_id) or "/", status_code=303)
            if self.gate.check(str(form.get("password", ""))):
                target = self.provider.complete(request_id)
                if target:
                    return RedirectResponse(target, status_code=303)
            error = ('<p class="err">Too many wrong passwords. Try again in 10 minutes.</p>'
                     if self.gate.locked() else '<p class="err">Wrong password.</p>')
        return _page("Allow access to your heating?", f"""
            <p><b>{html.escape(client_name)}</b> wants to control your tado heating.
            After you approve, you'll be sent back to <b>{html.escape(redirect_host)}</b>.</p>
            {error}
            <form method="post">
              <input type="hidden" name="request" value="{html.escape(request_id)}">
              <input type="password" name="password" placeholder="Server password"
                     autocomplete="current-password" autofocus>
              <div class="row">
                <button name="action" value="allow">Allow</button>
                <button name="action" value="deny" formnovalidate>Deny</button>
              </div>
            </form>""")

    # --- tado account linking
    async def setup(self, request: Request) -> Response:
        error = ""
        if request.method == "POST":
            form = await request.form()
            if self.gate.check(str(form.get("password", ""))):
                now = time.monotonic()
                self.setups = {k: v for k, v in self.setups.items() if now - v[0] < PENDING_SECONDS}
                job = BackgroundLogin(self.settings.token_file, QuotaTracker(),
                                      on_done=self.service.reset_client)
                import anyio

                await anyio.to_thread.run_sync(job.start)
                setup_id = secrets.token_urlsafe(24)
                self.setups[setup_id] = (now, job)
                return RedirectResponse(f"/setup/status?id={setup_id}", status_code=303)
            error = ('<p class="err">Too many wrong passwords. Try again in 10 minutes.</p>'
                     if self.gate.locked() else '<p class="err">Wrong password.</p>')
        linked = has_token(self.settings.token_file)
        note = ("<p>A tado account is already linked. Linking again replaces it.</p>"
                if linked else "")
        return _page("Link your tado account", f"""
            {note}{error}
            <form method="post">
              <input type="password" name="password" placeholder="Server password"
                     autocomplete="current-password" autofocus>
              <button>Start</button>
            </form>""")

    async def setup_status(self, request: Request) -> Response:
        item = self.setups.get(request.query_params.get("id", ""))
        if item is None:
            return _page("Link expired", '<p>Start again from <a href="/setup">setup</a>.</p>',
                         status=400)
        job = item[1]
        if job.state == "done":
            zones = ", ".join(html.escape(z) for z in job.zones)
            return _page("tado linked ✅", f"""
                <p>Found your zones: {zones}.</p>
                <p>Now add this server in Claude: <b>Settings → Connectors → Add custom
                connector</b>, with the URL</p><p><code>{html.escape(self.public_url)}/mcp</code></p>""")
        if job.state == "failed":
            return _page("Linking failed", f'<p class="err">{html.escape(job.error or "")}</p>'
                         '<p><a href="/setup">Try again</a></p>')
        if job.url:
            url = html.escape(job.url)
            return _page("Approve in tado", f"""
                <p>1. Open this link and sign in to tado, then approve:</p>
                <p><a href="{url}" target="_blank" rel="noopener">{url}</a></p>
                <p>2. Come back here. This page updates by itself.</p>""", refresh=5)
        return _page("Starting…", "<p>Contacting tado…</p>", refresh=2)


def public_url_from_env() -> str:
    url = os.environ.get("TADO_MCP_PUBLIC_URL")
    if url:
        return url.rstrip("/")
    railway = os.environ.get("RAILWAY_PUBLIC_DOMAIN")
    if railway:
        return f"https://{railway}"
    raise ValueError("Set TADO_MCP_PUBLIC_URL to the server's public https:// address.")


def run_http(settings: Settings) -> None:
    import uvicorn

    password = os.environ.get("TADO_MCP_PASSWORD", "")
    app = RemoteApp(settings, password, public_url_from_env()).build()
    port = int(os.environ.get("PORT", "8000"))
    host = os.environ.get("HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port, proxy_headers=True, forwarded_allow_ips="*")
