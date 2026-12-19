"""Remote (HTTP) mode: OAuth with password consent, then MCP calls with the token."""

import base64
import hashlib
import json
import re
import secrets
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from starlette.testclient import TestClient

from tado_mcp.config import Settings
from tado_mcp.remote import PasswordGate, RemoteApp, redirect_allowed
from tado_mcp.service import TadoService

from test_service import FakeTado

BASE = "https://tado.example.com"
PASSWORD = "correct horse battery"
CALLBACK = "https://claude.ai/api/mcp/auth_callback"
MCP_HEADERS = {"Accept": "application/json, text/event-stream",
               "Content-Type": "application/json",
               "MCP-Protocol-Version": "2025-11-25"}


def make_app(tmp_path: Path, fake=None):
    settings = Settings(token_file=tmp_path / "refresh_token.json")
    fake = fake or FakeTado()
    service = TadoService(settings, lambda: fake)
    remote = RemoteApp(settings, PASSWORD, BASE, service=service)
    return remote, remote.build(), fake


def pkce():
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def register(client, redirect=CALLBACK):
    return client.post("/register", json={
        "client_name": "Claude", "redirect_uris": [redirect],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"], "token_endpoint_auth_method": "none",
    })


def start_authorize(client, client_id, challenge):
    r = client.get("/authorize", params={
        "response_type": "code", "client_id": client_id, "redirect_uri": CALLBACK,
        "code_challenge": challenge, "code_challenge_method": "S256", "state": "xyz",
        "resource": f"{BASE}/mcp",
    }, follow_redirects=False)
    assert r.status_code in (302, 303, 307), r.text
    consent = r.headers["location"]
    assert consent.startswith(f"{BASE}/consent?request=")
    return parse_qs(urlparse(consent).query)["request"][0]


def full_login(client):
    reg = register(client)
    assert reg.status_code == 201, reg.text
    client_id = reg.json()["client_id"]
    verifier, challenge = pkce()
    request_id = start_authorize(client, client_id, challenge)
    page = client.get("/consent", params={"request": request_id})
    assert "claude.ai" in page.text and "Allow access" in page.text
    r = client.post("/consent", data={"request": request_id, "password": PASSWORD,
                                      "action": "allow"}, follow_redirects=False)
    assert r.status_code == 303
    back = urlparse(r.headers["location"])
    assert f"{back.scheme}://{back.netloc}{back.path}" == CALLBACK
    q = parse_qs(back.query)
    assert q["state"] == ["xyz"]
    tok = client.post("/token", data={
        "grant_type": "authorization_code", "code": q["code"][0], "redirect_uri": CALLBACK,
        "client_id": client_id, "code_verifier": verifier, "resource": f"{BASE}/mcp",
    })
    assert tok.status_code == 200, tok.text
    return client_id, tok.json()


def mcp_call(client, token, method, params=None, session=None, id_=1):
    headers = {**MCP_HEADERS, "Authorization": f"Bearer {token}"}
    if session:
        headers["Mcp-Session-Id"] = session
    body = {"jsonrpc": "2.0", "id": id_, "method": method, "params": params or {}}
    return client.post("/mcp", headers=headers, json=body)


def parse_mcp(response):
    text = response.text
    if response.headers.get("content-type", "").startswith("text/event-stream"):
        datas = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
        return json.loads(datas[-1])
    return response.json()


def initialize(client, token):
    r = mcp_call(client, token, "initialize", {
        "protocolVersion": "2025-11-25", "capabilities": {},
        "clientInfo": {"name": "test", "version": "1"},
    })
    assert r.status_code == 200, r.text
    session = r.headers.get("mcp-session-id")
    headers = {**MCP_HEADERS, "Authorization": f"Bearer {token}"}
    if session:
        headers["Mcp-Session-Id"] = session
    client.post("/mcp", headers=headers,
                json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    return session


def test_mcp_requires_token(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        r = client.post("/mcp", headers=MCP_HEADERS, json={"jsonrpc": "2.0", "id": 1,
                                                           "method": "tools/list"})
        assert r.status_code == 401
        assert "resource_metadata" in r.headers.get("www-authenticate", "")
        r = mcp_call(client, "not-a-token", "tools/list")
        assert r.status_code == 401


def test_discovery_metadata(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        prm = client.get("/.well-known/oauth-protected-resource/mcp").json()
        assert prm["resource"] == f"{BASE}/mcp"
        assert prm["authorization_servers"][0].rstrip("/") == BASE
        asm = client.get("/.well-known/oauth-authorization-server").json()
        assert asm["registration_endpoint"] == f"{BASE}/register"
        assert "S256" in asm["code_challenge_methods_supported"]


def test_full_oauth_flow_then_tools(tmp_path):
    _, app, fake = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        client_id, tokens = full_login(client)
        session = initialize(client, tokens["access_token"])
        r = mcp_call(client, tokens["access_token"], "tools/call",
                     {"name": "set_temperature",
                      "arguments": {"zone": "living", "temperature": 21, "duration_minutes": 30}},
                     session=session, id_=2)
        result = parse_mcp(r)["result"]
        assert not result.get("isError"), result
        assert fake.calls[-1][0] == "set_zone_overlay"

        # Refresh rotates: new tokens work, old refresh token is rejected.
        new = client.post("/token", data={"grant_type": "refresh_token",
                                           "refresh_token": tokens["refresh_token"],
                                           "client_id": client_id})
        assert new.status_code == 200, new.text
        again = client.post("/token", data={"grant_type": "refresh_token",
                                             "refresh_token": tokens["refresh_token"],
                                             "client_id": client_id})
        assert again.status_code == 400
        assert again.json()["error"] == "invalid_grant"


def test_tokens_survive_restart(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        _, tokens = full_login(client)
    stored = (tmp_path / "oauth_clients.json").read_text()
    assert tokens["access_token"] not in stored  # stored hashed
    assert ((tmp_path / "oauth_clients.json").stat().st_mode & 0o777) == 0o600
    _, app2, _ = make_app(tmp_path)
    with TestClient(app2, base_url=BASE) as client:
        initialize(client, tokens["access_token"])


def test_wrong_password_and_deny(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        client_id = register(client).json()["client_id"]
        _, challenge = pkce()
        request_id = start_authorize(client, client_id, challenge)
        r = client.post("/consent", data={"request": request_id, "password": "nope",
                                          "action": "allow"}, follow_redirects=False)
        assert r.status_code == 200 and "Wrong password" in r.text
        r = client.post("/consent", data={"request": request_id, "action": "deny"},
                        follow_redirects=False)
        assert "error=access_denied" in r.headers["location"]
        # The request is used up.
        r = client.get("/consent", params={"request": request_id})
        assert r.status_code == 400


def test_foreign_redirect_rejected(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        r = register(client, redirect="https://evil.example/cb")
        assert r.status_code == 400
        assert register(client, redirect="http://localhost:3118/callback").status_code == 201


def test_redirect_allowed():
    assert redirect_allowed(CALLBACK)
    assert redirect_allowed("http://127.0.0.1:5555/callback")
    assert not redirect_allowed("https://localhost.evil.com/cb")
    assert not redirect_allowed("http://evil.com/cb")


def test_password_gate_locks_after_failures():
    t = [0.0]
    gate = PasswordGate("x" * 12, max_failures=3, window=60, clock=lambda: t[0])
    for _ in range(3):
        assert not gate.check("wrong")
    assert not gate.check("x" * 12)  # locked even with the right password
    t[0] = 61
    assert gate.check("x" * 12)


def test_short_password_refused(tmp_path):
    with pytest.raises(ValueError, match="at least"):
        RemoteApp(Settings(token_file=tmp_path / "t.json"), "short", BASE,
                  service=TadoService(Settings(token_file=tmp_path / "t.json"), FakeTado))


def test_setup_page_requires_password(tmp_path):
    _, app, _ = make_app(tmp_path)
    with TestClient(app, base_url=BASE) as client:
        assert "Server password" in client.get("/setup").text
        r = client.post("/setup", data={"password": "wrong"}, follow_redirects=False)
        assert r.status_code == 200 and "Wrong password" in r.text
        assert client.get("/health").json() == {"ok": True, "tado_linked": False}
