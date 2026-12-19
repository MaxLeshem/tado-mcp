"""Sign-in to tado via the OAuth device-code flow, and the stored refresh token.

tado stopped accepting username/password logins in 2025. Instead you open a
link once, approve the device, and we keep the refresh token in a local file
(readable only by you). tado rotates the refresh token on use; PyTado writes the
new one back to the same file each time.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import Callable

from PyTado.http import DeviceActivationStatus
from PyTado.interface import Tado

from .ratelimit import QuotaTracker, QuotaTrackingSession


class NotLoggedInError(RuntimeError):
    pass


class UnsupportedHomeError(RuntimeError):
    pass


def ensure_private_file(path: Path) -> None:
    """Create the token file (and folder) with owner-only permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, stat.S_IRWXU)
    except OSError:
        pass  # e.g. Windows, or a shared parent we don't own
    if not path.exists():
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
    try:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


def has_token(path: Path) -> bool:
    try:
        return path.exists() and "refresh_token" in path.read_text(encoding="utf-8")
    except OSError:
        return False


def _check_supported(tado: Tado) -> None:
    http = getattr(tado, "_http", None)
    if http is not None and getattr(http, "is_x_line", False):
        raise UnsupportedHomeError(
            "This home is a tado X system. tado-mcp currently supports V3/V3+ only."
        )


def connect(token_file: Path, tracker: QuotaTracker) -> Tado:
    """Open an authenticated client from the saved refresh token (no prompts)."""
    if not has_token(token_file):
        raise NotLoggedInError(
            "Not signed in to tado yet. Run `tado-mcp login` in a terminal once, "
            "then restart Claude."
        )
    ensure_private_file(token_file)
    tado = Tado(token_file_path=str(token_file), http_session=QuotaTrackingSession(tracker))
    if tado.device_activation_status() != DeviceActivationStatus.COMPLETED:
        raise NotLoggedInError(
            "The saved tado sign-in was rejected or has expired. "
            "Run `tado-mcp login` again, then restart Claude."
        )
    _check_supported(tado)
    return tado


def login(
    token_file: Path,
    tracker: QuotaTracker,
    show: Callable[[str], None] = print,
) -> Tado:
    """Interactive device-code login. Blocks until the user approves in a browser."""
    token_file.parent.mkdir(parents=True, exist_ok=True)
    # Start fresh so we don't silently reuse an old token. PyTado creates the
    # file when it saves the new token, so make sure it is created owner-only.
    token_file.unlink(missing_ok=True)
    old_umask = os.umask(0o077)
    try:
        tado = Tado(token_file_path=str(token_file), http_session=QuotaTrackingSession(tracker))
        return _finish_login(tado, token_file, show)
    finally:
        os.umask(old_umask)


def _finish_login(tado: Tado, token_file: Path, show: Callable[[str], None]) -> Tado:
    status = tado.device_activation_status()
    if status == DeviceActivationStatus.PENDING:
        url = tado.device_verification_url()
        show("To connect tado-mcp to your tado account, open this link and approve it:")
        show("")
        show(f"    {url}")
        show("")
        show("Waiting for approval (the link expires after a few minutes)...")
        tado.device_activation()
    if tado.device_activation_status() != DeviceActivationStatus.COMPLETED:
        raise NotLoggedInError("tado sign-in did not complete.")
    ensure_private_file(token_file)
    _check_supported(tado)
    return tado


class BackgroundLogin:
    """Run the device-code login in a thread, for the web setup page on a host.

    States: starting -> waiting (url available) -> done | failed.
    """

    def __init__(self, token_file: Path, tracker: QuotaTracker,
                 on_done: Callable[[], None] | None = None) -> None:
        import threading

        self.token_file = token_file
        self.tracker = tracker
        self.on_done = on_done
        self.state = "starting"
        self.url: str | None = None
        self.error: str | None = None
        self.zones: list[str] = []
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self, wait_for_url: float = 15.0) -> "BackgroundLogin":
        self._thread.start()
        self._ready.wait(wait_for_url)
        return self

    def _show(self, line: str) -> None:
        line = line.strip()
        if line.startswith("https://"):
            self.url = line
            self.state = "waiting"
            self._ready.set()

    def _run(self) -> None:
        try:
            tado = login(self.token_file, self.tracker, show=self._show)
            self.zones = [str(z.get("name")) for z in tado.get_zones()]
            self.state = "done"
            if self.on_done:
                self.on_done()
        except Exception as exc:  # shown on the setup page
            self.error = str(exc)
            self.state = "failed"
        finally:
            self._ready.set()
