"""End-to-end auth tests against a fake tado HTTP backend (no network)."""

import json

import pytest
import requests

import PyTado.http
from tado_mcp.auth import connect, login
from tado_mcp.ratelimit import QuotaTracker


def _response(status: int, body: dict | None, headers: dict | None = None) -> requests.Response:
    r = requests.Response()
    r.status_code = status
    r._content = json.dumps(body).encode() if body is not None else b""
    r.headers.update(headers or {})
    r.reason = "OK" if status == 200 else "Error"
    return r


class FakeBackend:
    def __init__(self):
        self.polls = 0
        self.token_counter = 0
        self.remaining = 100

    def _tokens(self):
        self.token_counter += 1
        return _response(200, {"access_token": f"a{self.token_counter}",
                               "refresh_token": f"r{self.token_counter}",
                               "expires_in": 600})

    def request(self, method, url, params=None, **kwargs):
        params = params or {}
        if url.endswith("/oauth2/device_authorize"):
            return _response(200, {"device_code": "dc", "user_code": "ABC123",
                                   "verification_uri": "https://login.tado.com/oauth2/device",
                                   "expires_in": 300, "interval": 0})
        if url.endswith("/oauth2/token"):
            grant = params.get("grant_type")
            if grant == "urn:ietf:params:oauth:grant-type:device_code":
                self.polls += 1
                if self.polls < 2:
                    return _response(400, {"error": "authorization_pending"})
                return self._tokens()
            if grant == "refresh_token":
                if params.get("refresh_token") != f"r{self.token_counter}":
                    return _response(401, {"error": "invalid_grant"})
                return self._tokens()
        raise AssertionError(f"unexpected {method} {url}")

    def send(self, prepped, **kwargs):
        self.remaining -= 1
        headers = {"ratelimit": f'"perday";r={self.remaining}'}
        url = prepped.url
        if url.endswith("/api/v2/me"):
            return _response(200, {"homes": [{"id": 42, "name": "Home"}]}, headers)
        if url.endswith("/homes/42/"):
            return _response(200, {"id": 42, "name": "Home"}, headers)
        if url.endswith("/homes/42/zones"):
            return _response(200, [{"id": 1, "name": "Living Room", "type": "HEATING"}], headers)
        raise AssertionError(f"unexpected {prepped.method} {url}")


@pytest.fixture
def backend(monkeypatch):
    fake = FakeBackend()
    monkeypatch.setattr(requests.Session, "request",
                        lambda self, method, url, **kw: fake.request(method, url, **kw))

    def send(self, prepped, **kw):
        response = fake.send(prepped, **kw)
        # Let QuotaTrackingSession.send's header recording run on top.
        return response

    monkeypatch.setattr(requests.Session, "send", send)
    monkeypatch.setattr(PyTado.http.time, "sleep", lambda s: None)
    return fake


def test_login_then_connect(tmp_path, backend):
    token_file = tmp_path / "cfg" / "refresh_token.json"
    shown = []
    tracker = QuotaTracker()
    tado = login(token_file, tracker, show=shown.append)

    assert any("user_code=ABC123" in line for line in shown)
    assert json.loads(token_file.read_text())["refresh_token"] == "r1"
    assert (token_file.stat().st_mode & 0o777) == 0o600
    assert tado.get_zones()[0]["name"] == "Living Room"
    assert tracker.snapshot().remaining == backend.remaining

    # A fresh process reconnects from the saved token without prompting, and
    # the rotated refresh token is written back.
    tado2 = connect(token_file, QuotaTracker())
    assert tado2.get_zones()[0]["id"] == 1
    assert json.loads(token_file.read_text())["refresh_token"] == "r2"


def test_background_login_for_setup_page(tmp_path, backend):
    from tado_mcp.auth import BackgroundLogin

    done = []
    job = BackgroundLogin(tmp_path / "refresh_token.json", QuotaTracker(),
                          on_done=lambda: done.append(True)).start()
    job._thread.join(5)
    assert job.url and "user_code=ABC123" in job.url
    assert job.state == "done", job.error
    assert job.zones == ["Living Room"]
    assert done == [True]
