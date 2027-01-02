"""
Verbatim Desktop App — Lightweight Windows WebView / --app Launcher
Opens the deployed Verbatim web workspace inside a dedicated chromeless desktop window
with an isolated per-user browser profile (%LOCALAPPDATA%/Verbatim/WebProfile) so
Web SpeechRecognition, live mic recording, and Univo Firebase SSO work natively while
keeping all API secrets safely on the Verbatim Cloud server.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import webbrowser
from urllib.parse import urlparse


DEFAULT_VERBATIM_URL = "https://verbatimaiunivo.vercel.app"


def _desktop_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "desktop"
    return Path(__file__).resolve().parent


def _app_data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "Verbatim"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Verbatim"
    return Path.home() / ".local" / "share" / "verbatim"


def _resolve_target_url(argv: list[str]) -> str:
    env_url = (os.environ.get("VERBATIM_WEB_URL") or "").strip().rstrip("/")
    cfg_url = ""
    cfg_path = _desktop_dir() / "desktop_config.json"
    if cfg_path.exists():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            cfg_url = str(cfg.get("web_url") or "").strip().rstrip("/")
        except Exception:
            cfg_url = ""

    base_url = env_url or cfg_url or DEFAULT_VERBATIM_URL

    # Optional custom URI protocol handoff: verbatim://session/<id> or verbatim://auth#univo_sso=...
    for arg in argv[1:]:
        if arg.lower().startswith("verbatim://"):
            parsed = urlparse(arg)
            path = (parsed.netloc + parsed.path).strip("/")
            frag = f"#{parsed.fragment}" if parsed.fragment else ""
            if path and path != "open":
                return f"{base_url}/{path}{frag}"
            return f"{base_url}{frag}"
    return base_url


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


def main() -> None:
    url = _resolve_target_url(sys.argv)
    profile_dir = _app_data_dir() / "WebProfile"
    profile_dir.mkdir(parents=True, exist_ok=True)

    exe = _find_app_browser()
    if exe:
        subprocess.Popen(
            [
                exe,
                f"--app={url}",
                f"--user-data-dir={profile_dir}",
                "--class=VerbatimArena",
                "--window-size=1320,860",
            ]
        )
        return

    webbrowser.open(url)


if __name__ == "__main__":
    main()
