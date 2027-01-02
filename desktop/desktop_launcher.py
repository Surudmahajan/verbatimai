"""
Verbatim Desktop App — Lightweight Windows WebView / --app Launcher
Opens the deployed Verbatim web workspace inside a dedicated chromeless desktop window
with an isolated per-user browser profile (%LOCALAPPDATA%/Verbatim/WebProfile) AND runs a
zero-secret localhost loopback auth bridge so clicking Sign In opens the user's default
system browser (Chrome/Brave/Edge) via Univo SSO instead of forcing a nested WebView login.
"""
import ctypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from urllib.error import URLError
from urllib.parse import parse_qs, quote, urlencode, urlparse
from urllib.request import urlopen
import webbrowser


DEFAULT_VERBATIM_URL = "https://verbatimaiunivo.vercel.app"
DEFAULT_UNIVO_URL = "https://univosystems.vercel.app"
logger = logging.getLogger("verbatim.desktop")


def _desktop_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "desktop"
    return Path(__file__).resolve().parent


def _resolve_icon_path() -> Path | None:
    candidates = [
        _desktop_dir() / "verbatim.ico",
        Path(sys.executable).resolve().parent / "_internal" / "desktop" / "verbatim.ico",
        Path(sys.executable).resolve().parent / "desktop" / "verbatim.ico",
    ]
    for p in candidates:
        if p.exists():
            return p.resolve()
    return None


def _app_data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "Verbatim"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Verbatim"
    return Path.home() / ".local" / "share" / "verbatim"


def _configure_logging(app_dir: Path) -> None:
    app_dir.mkdir(parents=True, exist_ok=True)
    log_path = app_dir / "desktop.log"
    if sys.stdout is None or sys.stderr is None:
        log_file = open(log_path, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_file
        if sys.stderr is None:
            sys.stderr = log_file
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s  %(levelname)-8s  %(name)s  %(message)s",
        handlers=[logging.FileHandler(log_path, encoding="utf-8")],
        force=True,
    )


def _load_desktop_config() -> tuple[str, str]:
    env_url = (os.environ.get("VERBATIM_WEB_URL") or "").strip().rstrip("/")
    env_univo = (os.environ.get("UNIVO_APP_URL") or "").strip().rstrip("/")
    cfg_url = ""
    cfg_univo = ""
    cfg_path = _desktop_dir() / "desktop_config.json"
    if cfg_path.exists():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            cfg_url = str(cfg.get("web_url") or "").strip().rstrip("/")
            cfg_univo = str(cfg.get("univo_url") or "").strip().rstrip("/")
        except Exception:
            pass
    return (env_url or cfg_url or DEFAULT_VERBATIM_URL), (env_univo or cfg_univo or DEFAULT_UNIVO_URL)


def _resolve_target_url(argv: list[str], base_url: str, desktop_port: int) -> str:
    for arg in argv[1:]:
        if arg.lower().startswith("verbatim://"):
            parsed = urlparse(arg)
            path = (parsed.netloc + parsed.path).strip("/")
            frag = f"#{parsed.fragment}" if parsed.fragment else ""
            if path and path != "open":
                return f"{base_url}/{path}?desktop_port={desktop_port}{frag}"
            return f"{base_url}/?desktop_port={desktop_port}{frag}"
    return f"{base_url}/?desktop_port={desktop_port}"


def _find_app_browser() -> str | None:
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        shutil.which("msedge") or "",
        shutil.which("chrome") or "",
        shutil.which("google-chrome") or "",
    ]
    for c in candidates:
        if c and Path(c).exists():
            return c
    return None


def _bridge_file() -> Path:
    return _app_data_dir() / "bridge.json"


def _check_existing_bridge() -> int | None:
    bf = _bridge_file()
    if not bf.exists():
        return None
    try:
        data = json.loads(bf.read_text(encoding="utf-8"))
        port = int(data.get("port") or 0)
        if not (1024 <= port <= 65535):
            return None
        with urlopen(f"http://127.0.0.1:{port}/health", timeout=0.35) as resp:
            if resp.status == 200:
                payload = json.loads(resp.read().decode("utf-8"))
                if payload.get("app") == "verbatim":
                    return port
    except (OSError, URLError, ValueError, json.JSONDecodeError):
        pass
    return None


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _set_windows_app_id() -> None:
    if sys.platform != "win32":
        return
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Univo.Verbatim.Desktop.1")
    except Exception:
        pass


def _find_verbatim_windows() -> list[int]:
    if sys.platform != "win32":
        return []
    hwnds: list[int] = []
    user32 = ctypes.windll.user32
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    def cb(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        cls_buf = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, cls_buf, 128)
        if not cls_buf.value.startswith("Chrome_WidgetWin"):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value or ""
        if "verbatim" in title.lower():
            hwnds.append(hwnd)
        return True

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return hwnds


def _apply_win32_icons(icon_path: Path | None) -> int:
    hwnds = _find_verbatim_windows()
    if sys.platform != "win32" or not icon_path or not icon_path.exists() or not hwnds:
        return len(hwnds)
    user32 = ctypes.windll.user32
    hicon_big = user32.LoadImageW(None, str(icon_path), 1, 48, 48, 0x0010)
    hicon_small = user32.LoadImageW(None, str(icon_path), 1, 16, 16, 0x0010)
    for hwnd in hwnds:
        if hicon_big:
            user32.SendMessageW(hwnd, 0x0080, 1, hicon_big)
        if hicon_small:
            user32.SendMessageW(hwnd, 0x0080, 0, hicon_small)
    return len(hwnds)


class _AuthBridgeState:
    def __init__(self, port: int, web_base: str, univo_base: str) -> None:
        self.port = port
        self.web_base = web_base
        self.web_origin = urlparse(web_base).scheme + "://" + urlparse(web_base).netloc
        self.univo_base = univo_base
        self.lock = threading.Lock()
        self.states: dict[str, float] = {}
        self.completed: dict[str, dict[str, object]] = {}

    def issue_state(self) -> str:
        now = time.time()
        with self.lock:
            self.states = {k: v for k, v in self.states.items() if v >= now}
            self.completed = {
                k: v for k, v in self.completed.items() if float(v.get("expires_at") or 0) >= now
            }
            if len(self.states) >= 64:
                self.states.pop(next(iter(self.states)), None)
            state = secrets.token_urlsafe(24)
            self.states[state] = now + 600.0
            return state

    def complete_state(self, state: str, id_token: str) -> bool:
        now = time.time()
        clean = (state or "").strip()
        with self.lock:
            exp = self.states.pop(clean, None)
            if exp is None or exp < now:
                return False
            self.completed[clean] = {"id_token": id_token, "expires_at": now + 180.0}
            return True

    def poll_state(self, state: str) -> str | None:
        now = time.time()
        clean = (state or "").strip()
        with self.lock:
            entry = self.completed.get(clean)
            if entry and float(entry.get("expires_at") or 0) >= now:
                self.completed.pop(clean, None)
                return str(entry.get("id_token") or "")
            if entry:
                self.completed.pop(clean, None)
            return None


def _start_loopback_bridge(web_base: str, univo_base: str) -> tuple[int, ThreadingHTTPServer]:
    port = _find_free_port()
    state_store = _AuthBridgeState(port, web_base, univo_base)
    allowed_origins = {
        state_store.web_origin,
        f"http://127.0.0.1:{port}",
        f"http://localhost:{port}",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    }

    class BridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def _write_cors_headers(self) -> None:
            origin = (self.headers.get("Origin") or "").rstrip("/")
            if origin in allowed_origins:
                self.send_header("Access-Control-Allow-Origin", origin)
            else:
                self.send_header("Access-Control-Allow-Origin", state_store.web_origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Cache-Control", "no-store")

        def _send_json(self, code: int, payload: dict) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self._write_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_html(self, code: int, html: str) -> None:
            body = html.encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._write_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/health":
                self._send_json(200, {"ok": True, "app": "verbatim"})
                return

            if parsed.path == "/auth/start":
                state = state_store.issue_state()
                callback_url = f"http://127.0.0.1:{state_store.port}/auth/callback"
                qs = urlencode({"app": "verbatim", "callback": callback_url, "state": state})
                authorize_url = f"{state_store.univo_base}/#/desktop-auth?{qs}"
                opened = False
                try:
                    opened = bool(webbrowser.open(authorize_url, new=2))
                except Exception:
                    opened = False
                self._send_json(
                    200,
                    {"state": state, "authorize_url": authorize_url, "opened_browser": opened},
                )
                return

            if parsed.path == "/auth/start-page":
                # Same-origin local waiting page (never blocked by Chromium PNA / HTTPS->HTTP fetch!)
                state = state_store.issue_state()
                callback_url = f"http://127.0.0.1:{state_store.port}/auth/callback"
                qs = urlencode({"app": "verbatim", "callback": callback_url, "state": state})
                authorize_url = f"{state_store.univo_base}/#/desktop-auth?{qs}"
                fallback_in_window = (
                    f"{state_store.univo_base}/#/sso-authorize?"
                    + urlencode({"app": "verbatim", "next": state_store.web_base})
                )
                try:
                    webbrowser.open(authorize_url, new=2)
                    logger.info("Opened system browser for Univo SSO (state=%s)", state[:8])
                except Exception as exc:
                    logger.warning("webbrowser.open failed: %s", exc)

                web_return = f"{state_store.web_base}/?desktop_port={state_store.port}"
                html = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Verbatim Arena — Connecting Univo</title>
<style>
  body {{ margin:0; font-family:system-ui,-apple-system,Segoe UI,sans-serif; background:#F4F7F2; color:#18241C; display:grid; place-items:center; min-height:100vh; padding:24px; }}
  .card {{ max-width:440px; width:100%; background:#FFFFFF; border:1px solid #C8D8CB; border-radius:20px; padding:32px 28px; box-shadow:0 12px 32px rgba(24,36,28,0.06); text-align:center; }}
  .pill {{ display:inline-block; padding:4px 12px; border-radius:999px; font-size:11px; font-weight:600; background:#EAF2EC; color:#223D30; border:1px solid #BFD3C3; margin-bottom:14px; }}
  h1 {{ font-family:Georgia,serif; font-size:24px; font-weight:600; margin:0 0 10px; color:#142219; }}
  p {{ font-size:14px; line-height:1.55; color:#4C5D52; margin:0 0 20px; }}
  .btn {{ display:inline-flex; align-items:center; justify-content:center; width:100%; padding:11px 16px; border-radius:12px; background:#223D30; color:#F4F7F2; font-size:14px; font-weight:600; text-decoration:none; border:none; cursor:pointer; box-sizing:border-box; }}
  .btn:hover {{ opacity:0.93; }}
  .links {{ margin-top:16px; display:flex; justify-content:center; gap:16px; font-size:12px; }}
  .links a {{ color:#4C5D52; }}
</style>
</head>
<body>
  <div class="card">
    <span class="pill">Univo Single Sign-On</span>
    <h1>Waiting for your browser…</h1>
    <p>We opened Univo in your default browser so you can sign in with your existing Google account. This Verbatim window will log in automatically once authorized.</p>
    <a class="btn" href={json.dumps(authorize_url)} target="_blank" rel="noopener">Re-open Browser Sign-In</a>
    <div class="links">
      <a href={json.dumps(fallback_in_window)}>Sign in inside this window</a>
      <a href={json.dumps(web_return)}>Back to Verbatim</a>
    </div>
  </div>
  <script>
    const state = {json.dumps(state)};
    const webBase = {json.dumps(state_store.web_base)};
    const port = {json.dumps(state_store.port)};
    const timer = setInterval(async () => {{
      try {{
        const res = await fetch('/auth/poll?state=' + encodeURIComponent(state), {{ cache: 'no-store' }});
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.status === 'completed' && data.id_token) {{
          clearInterval(timer);
          window.location.replace(webBase + '/?desktop_port=' + port + '#univo_sso=' + encodeURIComponent(data.id_token));
        }}
      }} catch (e) {{}}
    }}, 1100);
  </script>
</body>
</html>"""
                self._send_html(200, html)
                return

            if parsed.path == "/auth/poll":
                q = parse_qs(parsed.query)
                state = (q.get("state") or [""])[0]
                token = state_store.poll_state(state)
                if token:
                    self._send_json(200, {"status": "completed", "id_token": token})
                else:
                    self._send_json(200, {"status": "pending"})
                return

            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/auth/callback":
                self._send_json(404, {"error": "Not found"})
                return

            length = min(int(self.headers.get("Content-Length") or "0"), 32768)
            raw = self.rfile.read(length).decode("utf-8", errors="replace")
            form = parse_qs(raw)
            id_token = ((form.get("id_token") or [""])[0]).strip()
            state = ((form.get("state") or [""])[0]).strip()

            if len(id_token) < 20 or not state_store.complete_state(state, id_token):
                self._send_html(
                    403,
                    "<!doctype html><html><body style='font-family:system-ui;background:#0d0e11;color:#f5f5f5;"
                    "display:grid;place-items:center;min-height:100vh;margin:0'>"
                    "<div style='max-width:420px;padding:28px;border:1px solid #4c2329;border-radius:16px;text-align:center'>"
                    "<h2 style='margin:0 0 8px'>Authorization Expired</h2>"
                    "<p style='opacity:.8;margin:0'>Please click Continue with Univo Account inside Verbatim again.</p>"
                    "</div></body></html>",
                )
                return

            self._send_html(
                200,
                "<!doctype html><html><body style='font-family:system-ui;background:#0d0e11;color:#f5f5f5;"
                "display:grid;place-items:center;min-height:100vh;margin:0'>"
                "<div style='max-width:420px;padding:28px;border:1px solid #2b2d36;border-radius:16px;text-align:center'>"
                "<h2 style='margin:0 0 8px'>Verbatim Desktop Connected</h2>"
                "<p style='opacity:.8;margin:0'>You are signed in with Univo Firebase Identity. "
                "You can close this browser tab and return to Verbatim.</p>"
                "</div></body></html>",
            )

    server = ThreadingHTTPServer(("127.0.0.1", port), BridgeHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True, name="verbatim-auth-bridge")
    thread.start()
    logger.info("Verbatim auth bridge listening on http://127.0.0.1:%s", port)
    return port, server


def main() -> None:
    app_dir = _app_data_dir()
    _configure_logging(app_dir)
    _set_windows_app_id()
    web_base, univo_base = _load_desktop_config()
    profile_dir = app_dir / "WebProfile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    icon_path = _resolve_icon_path()

    existing_port = _check_existing_bridge()
    server: ThreadingHTTPServer | None = None
    if existing_port is not None:
        port = existing_port
        logger.info("Reusing existing Verbatim auth bridge on port %s", port)
    else:
        port, server = _start_loopback_bridge(web_base, univo_base)
        _bridge_file().write_text(json.dumps({"port": port, "pid": os.getpid()}), encoding="utf-8")

    url = _resolve_target_url(sys.argv, web_base, port)
    exe = _find_app_browser()
    if exe:
        logger.info("Launching %s --app=%s", exe, url)
        subprocess.Popen(
            [
                exe,
                f"--app={url}",
                f"--user-data-dir={profile_dir}",
                "--class=VerbatimArena",
                "--window-size=1320,860",
            ]
        )
    else:
        webbrowser.open(url)

    if server is None:
        return

    try:
        start_ts = time.monotonic()
        seen_window = False
        zero_since: float | None = None
        while True:
            count = _apply_win32_icons(icon_path)
            if count > 0:
                seen_window = True
                zero_since = None
            else:
                if zero_since is None:
                    zero_since = time.monotonic()
                elapsed = time.monotonic() - start_ts
                # Grace window handles transient title switches or slow Edge startup without premature exit.
                if (seen_window and (time.monotonic() - zero_since) > 6.0) or (not seen_window and elapsed > 90.0):
                    logger.info("Stopping Verbatim bridge (seen_window=%s, elapsed=%.1fs)", seen_window, elapsed)
                    break
            time.sleep(1.2)
    finally:
        server.shutdown()
        server.server_close()
        try:
            bf = _bridge_file()
            if bf.exists():
                cur = json.loads(bf.read_text(encoding="utf-8"))
                if int(cur.get("pid") or 0) == os.getpid():
                    bf.unlink(missing_ok=True)
        except Exception:
            pass


if __name__ == "__main__":
    main()
