#!/usr/bin/env python3
"""antigem_launcher.py — Native GTK3 + WebKit2 Linux Desktop App for AntiGem.

Hosts AntiGem's exact UI and extension backend inside a standalone native Linux
desktop window (no browser tabs/chrome) with an instant (< 0.1s) pre-warmed
Sign-In Mini Browser and persistent session cookies.
"""
from __future__ import annotations

import fcntl
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
from pathlib import Path

os.environ.setdefault("WEBKIT_DISABLE_COMPOSITING_MODE", "1")

Gdk = None
GLib = None
Gtk = None
WebKit2 = None


def _load_gi() -> None:
    global Gdk, GLib, Gtk, WebKit2
    if Gtk is not None:
        return
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import Gdk as _Gdk, GLib as _GLib, Gtk as _Gtk, WebKit2 as _WebKit2

    Gdk = _Gdk
    GLib = _GLib
    Gtk = _Gtk
    WebKit2 = _WebKit2


APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("ANTIGEM_DESKTOP_DATA") or (Path.home() / ".local" / "share" / "antigem-desktop"))
SOCK_PATH = DATA_DIR / "app.sock"
LOCK_PATH = DATA_DIR / "app.lock"


def _find_icon_path() -> Path | None:
    env_ext = os.environ.get("ANTIGEM_EXT_DIR")
    if env_ext:
        p = Path(env_ext) / "media" / "icon.png"
        if p.is_file():
            return p
    for base in (Path.home() / ".vscode-oss" / "extensions", Path.home() / ".vscode" / "extensions"):
        if not base.is_dir():
            continue
        for ext in sorted(base.glob("santoshkurmi.antigem-vscode-extension-*"), reverse=True):
            p = ext / "media" / "icon.png"
            if p.is_file():
                return p
    return None


ICON_PATH = _find_icon_path()

DESKTOP_CHROME_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _find_node() -> str:
    hit = shutil.which("node")
    if hit:
        return hit
    candidates: list[Path] = [
        *sorted(Path.home().glob(".config/nvm/versions/node/*/bin/node"), reverse=True),
        *sorted(Path.home().glob(".nvm/versions/node/*/bin/node"), reverse=True),
        Path("/usr/local/bin/node"),
        Path("/usr/bin/node"),
    ]
    for c in candidates:
        if c.is_file() and os.access(c, os.X_OK):
            return str(c)
    raise RuntimeError("Node.js runtime not found.")


def _notify_error(msg: str) -> None:
    zenity = shutil.which("zenity") or ("/usr/bin/zenity" if os.path.isfile("/usr/bin/zenity") else None)
    if zenity:
        try:
            subprocess.Popen([zenity, "--error", "--title=AntiGem Launch Error", f"--text={msg}"])
        except Exception:
            pass


def _try_focus_running() -> bool:
    if not SOCK_PATH.exists():
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(0.6)
            s.connect(str(SOCK_PATH))
            s.sendall(b"FOCUS\n")
        return True
    except OSError:
        try:
            SOCK_PATH.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _apply_dark_css() -> None:
    css = b"""
    window, .antigem-root, .antigem-mini-bar {
        background-color: #111217;
        color: #e4e6eb;
    }
    .antigem-mini-bar {
        background-color: #181920;
        border-bottom: 1px solid #2a2d3a;
        padding: 4px 6px;
    }
    .antigem-mini-bar button {
        background: #232530;
        color: #d8dce6;
        border: 1px solid #323646;
        border-radius: 5px;
        padding: 2px 8px;
        min-height: 24px;
    }
    .antigem-mini-bar button:hover {
        background: #2e3242;
    }
    .antigem-mini-bar button.antigem-tab-active {
        background: #172844;
        color: #f8fafc;
        border-color: #38bdf8;
    }
    .antigem-mini-bar checkbutton {
        color: #cbd5e1;
        font-size: 12px;
    }
    .antigem-mini-bar entry {
        background: #111217;
        color: #aeb6c7;
        border: 1px solid #2b2f3d;
        border-radius: 5px;
        padding: 2px 8px;
        min-height: 24px;
        font-size: 12px;
    }
    """
    provider = Gtk.CssProvider()
    provider.load_from_data(css)
    screen = Gdk.Screen.get_default()
    if screen is not None:
        Gtk.StyleContext.add_provider_for_screen(
            screen, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )


def _splash_html(status: str = "Starting AntiGem…") -> str:
    safe_status = status.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{{margin:0;height:100%;background:#111217;color:#c9d1dc;font-family:system-ui,sans-serif;
display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}}
.spin{{width:34px;height:34px;border:3px solid rgba(159,216,255,.22);border-top-color:#9fd8ff;
border-radius:50%}}
.txt{{font-size:13px;opacity:.82}}
</style></head><body><div class="spin"></div><div class="txt">{safe_status}</div></body></html>"""


def _preview_idle_html() -> str:
    return """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:radial-gradient(circle at 50% 25%,#131c31 0%,#0b0e16 70%);color:#cbd5e1;
font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
.card{max-width:440px;background:rgba(15,23,42,.82);border:1px solid rgba(56,189,248,.24);border-radius:16px;
padding:22px 24px;text-align:center;box-shadow:0 18px 50px rgba(0,0,0,.45)}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;background:rgba(56,189,248,.14);
border:1px solid rgba(56,189,248,.32);color:#7dd3fc;font-size:11px;font-weight:700;letter-spacing:.05em;margin-bottom:10px}
h2{margin:4px 0 8px;font-size:17px;color:#f8fafc}
p{margin:0 0 10px;font-size:12.5px;line-height:1.55;color:#94a3b8}
code{background:#1e293b;color:#7dd3fc;padding:2px 6px;border-radius:6px;font-size:11.5px}
</style></head><body>
<div class="card">
  <div class="badge">LIVE PREVIEW BROWSER</div>
  <h2>Ready for Your Builds &amp; Games</h2>
  <p>Jab aap AntiGem ya Jarvis se kuch banwayenge (Web App, Game, 3D Scene, Dashboard), uska live preview automatically yahin khulega.</p>
  <p>Upar URL bar me koi bhi <code>localhost</code> / <code>.html</code> link daal sakte hain ya <code>↗ Browser</code> se Chrome me khol sakte hain.</p>
</div>
</body></html>"""


def _try_acquire_lock() -> int | None:
    """Acquire non-blocking single-instance flock so rapid double-clicks cannot spawn duplicates."""
    fd = os.open(str(LOCK_PATH), os.O_CREAT | os.O_RDWR, 0o600)
    os.set_inheritable(fd, False)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        return fd
    except OSError:
        os.close(fd)
        return None


def _default_node_max_mb() -> str:
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                if kb <= 2_700_000:
                    return "384"
                break
    except Exception:
        pass
    return "512"


def _spawn_backend_proc(workspace: str, log_file: io.TextIOWrapper) -> subprocess.Popen[str]:
    node = _find_node()
    env = os.environ.copy()
    env["ANTIGEM_NATIVE_GTK"] = "1"
    env["ANTIGEM_DESKTOP_DATA"] = str(DATA_DIR)
    default_mb = _default_node_max_mb()
    raw_max_mb = os.environ.get("ANTIGEM_NODE_MAX_MB", default_mb).strip()
    node_max_mb = raw_max_mb if raw_max_mb.isdigit() and int(raw_max_mb) >= 128 else default_mb

    msg = f"[{time.strftime('%H:%M:%S')}] Starting native desktop backend: node={node} max_old_space_mb={node_max_mb} workspace={workspace}\n"
    try:
        log_file.write(msg)
        log_file.flush()
    except Exception:
        pass
    return subprocess.Popen(
        [node, f"--max-old-space-size={node_max_mb}", str(APP_DIR / "antigem_desktop.mjs"), workspace],
        cwd=str(APP_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=log_file,
        text=True,
        bufsize=1,
    )


class AntiGemDesktopApp:
    def __init__(
        self,
        workspace: str,
        *,
        embed: bool = False,
        initial_mode: str = "split",
        pre_proc: subprocess.Popen[str] | None = None,
        log_file: io.TextIOWrapper | None = None,
    ) -> None:
        _load_gi()
        self.workspace = workspace
        self.embed = bool(embed)
        self._initial_mode = initial_mode if initial_mode in ("chat", "orb", "preview", "split") else "split"
        self.log_path = DATA_DIR / "desktop.log"
        self.log_file = log_file if log_file is not None else self.log_path.open("a", encoding="utf-8")
        self.host_proc: subprocess.Popen[str] | None = pre_proc
        self.ui_port = 0
        self._closing = False
        self._child_windows: list[Gtk.Window] = []

        GLib.set_prgname("AntiGem")
        GLib.set_application_name("AntiGem")
        _apply_dark_css()

        # Persistent WebKit2 context + SQLite cookies so Sign-In persists cleanly
        webkit_data = DATA_DIR / "webkit-data"
        webkit_cache = DATA_DIR / "webkit-cache"
        webkit_data.mkdir(parents=True, exist_ok=True)
        webkit_cache.mkdir(parents=True, exist_ok=True)

        data_mgr = WebKit2.WebsiteDataManager(
            base_data_directory=str(webkit_data),
            base_cache_directory=str(webkit_cache),
        )
        try:
            if hasattr(WebKit2, "MemoryPressureSettings") and hasattr(data_mgr, "set_memory_pressure_settings"):
                mps = WebKit2.MemoryPressureSettings()
                mps.set_memory_limit(448 if _default_node_max_mb() == "384" else 640)
                mps.set_poll_interval(15.0)
                mps.set_kill_threshold(0.0)
                mps.set_strict_threshold(0.88)
                mps.set_conservative_threshold(0.68)
                data_mgr.set_memory_pressure_settings(mps)
        except Exception:
            pass
        self.web_ctx = WebKit2.WebContext.new_with_website_data_manager(data_mgr)
        if hasattr(self.web_ctx, "set_cache_model"):
            self.web_ctx.set_cache_model(WebKit2.CacheModel.DOCUMENT_VIEWER)
        self.web_ctx.get_cookie_manager().set_persistent_storage(
            str(DATA_DIR / "webkit-cookies.sqlite"),
            WebKit2.CookiePersistentStorage.SQLITE,
        )

        # Main Window (standalone Window OR embeddable X11 Gtk.Plug inside JARVIS)
        if self.embed:
            self.win = Gtk.Plug.new(0)
            self.win.set_size_request(520, 400)
        else:
            self.win = Gtk.Window(title="AntiGem")
            self.win.set_wmclass("AntiGem", "AntiGem")
            self.win.set_default_size(1280, 820)
            self.win.set_position(Gtk.WindowPosition.CENTER)
            if ICON_PATH and ICON_PATH.is_file():
                try:
                    self.win.set_icon_from_file(str(ICON_PATH))
                except Exception as exc:
                    self.log(f"Icon load warning: {exc}")
        self.win.get_style_context().add_class("antigem-root")

        self._last_preview_url = ""
        self._last_crash_reload: dict[str, float] = {}

        self.main_view = self._make_webview(user_agent=None, role="main")
        self.main_view.connect("decide-policy", self._on_main_decide_policy)
        self.main_view.connect("create", self._on_main_create)
        self.main_view.connect("notify::title", self._on_main_title_changed)
        self.main_view.load_html(_splash_html(), "http://127.0.0.1/")

        # Lazy WebView holders for Orb and Preview so unused panes consume ~0 RAM/CPU
        self.orb_view: WebKit2.WebView | None = None
        self._orb_loaded_port = 0
        self._orb_container = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)

        self.preview_view: WebKit2.WebView | None = None
        self.preview_box = self._build_preview_browser_pane()

        # Top native mode strip: keeps AntiGem Chat 100% unmodified while giving
        # 1-click switching between Chat, 3D Agents Orb, Preview Browser, and 3D Split.
        root_vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        mode_bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        mode_bar.get_style_context().add_class("antigem-mini-bar")

        self._btn_tab_chat = Gtk.Button(label="💬 AntiGem Chat")
        self._btn_tab_orb = Gtk.Button(label="⚛ 3D Agents Orb")
        self._btn_tab_preview = Gtk.Button(label="🌐 Preview Browser")
        self._btn_tab_split = Gtk.Button(label="🧊 3D Split View")
        self._btn_free_ram = Gtk.Button(label="🧹 Free RAM")
        self._btn_free_ram.set_tooltip_text("Switch to lightweight Chat-only mode and unload Orb/Preview WebViews to free RAM/CPU")
        self._btn_tab_chat.connect("clicked", lambda *_: self._set_view_mode("chat"))
        self._btn_tab_orb.connect("clicked", lambda *_: self._set_view_mode("orb"))
        self._btn_tab_preview.connect("clicked", lambda *_: self._set_view_mode("preview"))
        self._btn_tab_split.connect("clicked", lambda *_: self._set_view_mode("split"))
        self._btn_free_ram.connect("clicked", lambda *_: self._free_inactive_ram())

        mode_bar.pack_start(self._btn_tab_chat, False, False, 0)
        mode_bar.pack_start(self._btn_tab_orb, False, False, 0)
        mode_bar.pack_start(self._btn_tab_preview, False, False, 0)
        mode_bar.pack_start(self._btn_tab_split, False, False, 0)
        mode_bar.pack_end(self._btn_free_ram, False, False, 0)

        self._right_paned = Gtk.Paned(orientation=Gtk.Orientation.VERTICAL)
        self._right_paned.pack1(self._orb_container, True, False)
        self._right_paned.pack2(self.preview_box, True, False)

        self._view_paned = Gtk.Paned(orientation=Gtk.Orientation.HORIZONTAL)
        self._view_paned.pack1(self.main_view, True, False)
        self._view_paned.pack2(self._right_paned, True, False)

        root_vbox.pack_start(mode_bar, False, False, 0)
        root_vbox.pack_start(self._view_paned, True, True, 0)
        self.win.add(root_vbox)
        self.win.connect("destroy", self._on_destroy)
        self._view_mode = self._initial_mode

        # Lazy Sign-In Mini Browser (created on first use to save ~85MB RAM & 1.5s startup)
        self.mini_win: Gtk.Window | None = None
        self.mini_url_entry: Gtk.Entry | None = None
        self.mini_view: WebKit2.WebView | None = None
        if os.environ.get("ANTIGEM_PREWARM_MINI") == "1":
            GLib.timeout_add(6000, lambda: (not self._closing and self._ensure_mini_browser(), False)[-1])

    def _build_preview_idle_widget(self) -> Gtk.Box:
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        outer.set_halign(Gtk.Align.CENTER)
        outer.set_valign(Gtk.Align.CENTER)
        outer.set_margin_start(20)
        outer.set_margin_end(20)

        badge = Gtk.Label(label="LIVE PREVIEW BROWSER (STANDBY · 0 MB)")
        badge.set_markup("<span size='small' weight='bold' foreground='#7dd3fc'>LIVE PREVIEW BROWSER · LOW-RAM STANDBY</span>")
        title = Gtk.Label()
        title.set_markup("<span size='large' weight='bold' foreground='#f8fafc'>Ready for Your Builds &amp; Games</span>")
        desc = Gtk.Label(
            label=(
                "Jab aap AntiGem ya Jarvis se koi app/game banwayenge, preview yahan automatically load hoga.\n"
                "Upar URL bar me koi localhost/.html link daalein ya neeche click karein."
            )
        )
        desc.set_justify(Gtk.Justification.CENTER)
        desc.set_line_wrap(True)
        btn_load = Gtk.Button(label="🌐 Activate Preview WebView")
        btn_load.connect("clicked", lambda *_: self._activate_blank_preview())

        outer.pack_start(badge, False, False, 0)
        outer.pack_start(title, False, False, 2)
        outer.pack_start(desc, False, False, 2)
        outer.pack_start(btn_load, False, False, 6)
        return outer

    def _ensure_orb_view(self) -> WebKit2.WebView:
        if self.orb_view is None:
            wv = self._make_webview(user_agent=None, role="orb")
            wv.connect("decide-policy", self._on_main_decide_policy)
            wv.connect("create", self._on_main_create)
            self._orb_container.pack_start(wv, True, True, 0)
            wv.show()
            self.orb_view = wv
            if self.ui_port:
                wv.load_uri(f"http://127.0.0.1:{self.ui_port}/orb")
                self._orb_loaded_port = self.ui_port
            else:
                wv.load_html(_splash_html("Loading Jarvis ↔ AntiGem 3D Orb…"), "http://127.0.0.1/")
        elif self.ui_port and self._orb_loaded_port != self.ui_port:
            self.orb_view.load_uri(f"http://127.0.0.1:{self.ui_port}/orb")
            self._orb_loaded_port = self.ui_port
        return self.orb_view

    def _unload_orb_view(self) -> None:
        wv = self.orb_view
        if wv is None:
            return
        self.orb_view = None
        self._orb_loaded_port = 0
        try:
            wv.stop_loading()
        except Exception:
            pass
        try:
            self._orb_container.remove(wv)
            wv.destroy()
        except Exception:
            pass

    def _set_orb_paused(self, paused: bool) -> None:
        if self.orb_view is None:
            return
        try:
            js = f"window.__setOrbPaused && window.__setOrbPaused({'true' if paused else 'false'});"
            self.orb_view.evaluate_javascript(js, -1, None, None, None, None, None)
        except Exception:
            try:
                self.orb_view.run_javascript(f"window.__setOrbPaused && window.__setOrbPaused({'true' if paused else 'false'});", None, None, None)
            except Exception:
                pass

    def _ensure_preview_view(self) -> WebKit2.WebView:
        if self.preview_view is None:
            pv = self._make_webview(user_agent=DESKTOP_CHROME_UA, role="preview")
            pv.connect("notify::uri", self._on_preview_uri_changed)
            pv.connect("create", self._on_preview_create)
            self._preview_stack.add_named(pv, "web")
            pv.show()
            self.preview_view = pv
        self._preview_stack.set_visible_child_name("web")
        return self.preview_view

    def _unload_preview_view(self) -> None:
        self._preview_stack.set_visible_child_name("idle")
        pv = self.preview_view
        if pv is None:
            return
        self.preview_view = None
        try:
            pv.stop_loading()
        except Exception:
            pass
        try:
            self._preview_stack.remove(pv)
            pv.destroy()
        except Exception:
            pass

    def _activate_blank_preview(self) -> None:
        pv = self._ensure_preview_view()
        if self._last_preview_url:
            pv.load_uri(self._last_preview_url)
        else:
            pv.load_html(_preview_idle_html(), "http://127.0.0.1/")

    def _free_inactive_ram(self) -> None:
        self._unload_preview_view()
        self._set_view_mode("chat")
        self._unload_orb_view()
        if hasattr(self.web_ctx, "clear_cache"):
            try:
                self.web_ctx.clear_cache()
            except Exception:
                pass
        self._btn_free_ram.set_label("✓ RAM Freed")
        GLib.timeout_add(1800, lambda: (self._btn_free_ram.set_label("🧹 Free RAM"), False)[-1])

    def _build_preview_browser_pane(self) -> Gtk.Box:
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=5)
        bar.get_style_context().add_class("antigem-mini-bar")

        btn_back = Gtk.Button(label="◀")
        btn_fwd = Gtk.Button(label="▶")
        btn_reload = Gtk.Button(label="↻")
        self.preview_url_entry = Gtk.Entry()
        self.preview_url_entry.set_placeholder_text("Preview URL (localhost / 127.0.0.1 / .html)…")
        self.preview_url_entry.set_hexpand(True)

        btn_ext = Gtk.Button(label="↗ Mini Browser")
        btn_ext.set_tooltip_text("Pop current preview into AntiGem Mini Browser window (no system Chrome)")
        btn_unload = Gtk.Button(label="✕ Unload")
        btn_unload.set_tooltip_text("Unload Preview WebView to reclaim RAM")
        self._preview_auto_browser = Gtk.CheckButton(label="Auto Mini")
        self._preview_auto_browser.set_tooltip_text("Also open every finished build preview inside the Mini Browser window")

        self._preview_stack = Gtk.Stack()
        self._preview_idle_card = self._build_preview_idle_widget()
        self._preview_stack.add_named(self._preview_idle_card, "idle")
        self._preview_stack.set_visible_child_name("idle")

        btn_back.connect("clicked", lambda *_: self.preview_view.go_back() if (self.preview_view and self.preview_view.can_go_back()) else None)
        btn_fwd.connect("clicked", lambda *_: self.preview_view.go_forward() if (self.preview_view and self.preview_view.can_go_forward()) else None)
        btn_reload.connect("clicked", lambda *_: self.preview_view.reload() if self.preview_view else self._activate_blank_preview())
        self.preview_url_entry.connect("activate", self._on_preview_url_activate)
        btn_ext.connect("clicked", lambda *_: self._open_current_preview_external())
        btn_unload.connect("clicked", lambda *_: self._unload_preview_view())

        bar.pack_start(btn_back, False, False, 0)
        bar.pack_start(btn_fwd, False, False, 0)
        bar.pack_start(btn_reload, False, False, 0)
        bar.pack_start(self.preview_url_entry, True, True, 0)
        bar.pack_start(self._preview_auto_browser, False, False, 0)
        bar.pack_start(btn_ext, False, False, 0)
        bar.pack_start(btn_unload, False, False, 0)

        box.pack_start(bar, False, False, 0)
        box.pack_start(self._preview_stack, True, True, 0)
        return box

    def _on_preview_uri_changed(self, wv: WebKit2.WebView, _param) -> None:
        uri = wv.get_uri() or ""
        if uri and uri not in ("about:blank", "http://127.0.0.1/"):
            self._last_preview_url = uri
            self.preview_url_entry.set_text(uri)

    def _on_preview_create(self, _wv: WebKit2.WebView, nav_action) -> WebKit2.WebView | None:
        uri = nav_action.get_request().get_uri() or ""
        if uri:
            if self._is_auth_uri(uri):
                self.open_mini_browser(uri)
            else:
                self._ensure_preview_view().load_uri(uri)
        return None

    def _on_preview_url_activate(self, entry: Gtk.Entry) -> None:
        raw = (entry.get_text() or "").strip()
        if not raw:
            return
        if raw.startswith("/") and self.ui_port:
            url = f"http://127.0.0.1:{self.ui_port}/workspace-preview?file={urllib.parse.quote(raw)}"
        elif "://" not in raw:
            url = f"http://{raw}"
        else:
            url = raw
        self._last_preview_url = url
        self._ensure_preview_view().load_uri(url)

    def _launch_system_browser(self, url: str) -> None:
        """Strictly disabled: route previews to built-in Mini Browser instead of Chrome/system browser."""
        if not url or url in ("about:blank", "http://127.0.0.1/"):
            return
        self.open_mini_browser(url)

    def _open_current_preview_external(self) -> None:
        pv_uri = self.preview_view.get_uri() if self.preview_view else ""
        uri = (self.preview_url_entry.get_text() or "").strip() or self._last_preview_url or (pv_uri or "")
        if uri and uri not in ("about:blank", "http://127.0.0.1/"):
            self.open_mini_browser(uri)

    def _set_view_mode(self, mode: str) -> None:
        self._view_mode = mode
        tabs = {
            "chat": self._btn_tab_chat,
            "orb": self._btn_tab_orb,
            "preview": self._btn_tab_preview,
            "split": self._btn_tab_split,
        }
        for k, btn in tabs.items():
            ctx = btn.get_style_context()
            if k == mode:
                ctx.add_class("antigem-tab-active")
            else:
                ctx.remove_class("antigem-tab-active")

        if mode == "chat":
            self.main_view.show()
            self._right_paned.hide()
            self._set_orb_paused(True)
        elif mode == "orb":
            self._ensure_orb_view()
            self.main_view.hide()
            self._right_paned.show()
            self._orb_container.show_all()
            self.preview_box.hide()
            self._set_orb_paused(False)
        elif mode == "preview":
            self.main_view.hide()
            self._right_paned.show()
            self._orb_container.hide()
            self.preview_box.show_all()
            self._set_orb_paused(True)
            if self._last_preview_url and self.preview_view is None:
                self._ensure_preview_view().load_uri(self._last_preview_url)
        else:
            self._ensure_orb_view()
            self.main_view.show()
            self._right_paned.show()
            self._orb_container.show_all()
            self.preview_box.show_all()
            self._set_orb_paused(False)
            alloc_w = self.win.get_allocated_width()
            alloc_h = self.win.get_allocated_height()
            w = alloc_w if alloc_w >= 480 else 1280
            h = alloc_h if alloc_h >= 420 else 820
            self._view_paned.set_position(int(w * 0.43))
            self._right_paned.set_position(int(h * 0.46))

    def open_preview_browser(self, url: str, title: str = "", open_external: bool = False) -> None:
        if self._closing or not url:
            return
        self.log(f"Opening preview browser ({title or 'build'}): {url}")
        self._last_preview_url = url
        self.preview_url_entry.set_text(url)
        self._ensure_preview_view().load_uri(url)
        if self._view_mode in ("chat", "orb"):
            self._set_view_mode("split")
        if open_external or self._preview_auto_browser.get_active():
            self._launch_system_browser(url)

    def log(self, msg: str) -> None:
        try:
            self.log_file.write(f"[{time.strftime('%H:%M:%S')}] {msg}\n")
            self.log_file.flush()
        except Exception:
            pass

    def _make_settings(self, user_agent: str | None) -> WebKit2.Settings:
        st = WebKit2.Settings()
        st.set_enable_javascript(True)
        st.set_javascript_can_open_windows_automatically(True)
        st.set_enable_html5_local_storage(True)
        st.set_enable_html5_database(True)
        st.set_enable_developer_extras(os.environ.get("ANTIGEM_DEVTOOLS") == "1")
        if hasattr(st, "set_enable_offline_web_application_cache"):
            st.set_enable_offline_web_application_cache(False)
        if hasattr(st, "set_enable_smooth_scrolling"):
            st.set_enable_smooth_scrolling(False)
        if hasattr(st, "set_enable_page_cache"):
            st.set_enable_page_cache(False)
        if os.environ.get("ANTIGEM_HW_ACCEL") != "1" and hasattr(st, "set_hardware_acceleration_policy"):
            st.set_hardware_acceleration_policy(WebKit2.HardwareAccelerationPolicy.NEVER)
        if user_agent:
            st.set_user_agent(user_agent)
        return st

    def _on_web_process_terminated(self, wv: WebKit2.WebView, reason, role: str) -> None:
        reason_name = getattr(reason, "value_nick", None) or str(reason)
        self.log(f"WebKit process terminated ({role}): {reason_name}")
        if self._closing:
            return
        if role == "preview":
            self._unload_preview_view()
            return
        now = time.monotonic()
        last = self._last_crash_reload.get(role, 0.0)
        self._last_crash_reload[role] = now
        if role == "main" and self.ui_port and (now - last) > 15.0:
            self.log("Auto-reloading main AntiGem UI after WebProcess termination")
            GLib.timeout_add(350, lambda: (not self._closing and wv.load_uri(f"http://127.0.0.1:{self.ui_port}/"), False)[-1])
            return
        target_url = f"http://127.0.0.1:{self.ui_port}/" if self.ui_port else ""
        btn_html = (
            f'<a href="{target_url}" style="margin-top:10px;padding:7px 14px;border-radius:7px;'
            'background:#172844;color:#7dd3fc;border:1px solid #38bdf8;text-decoration:none;font-size:12px">↻ Reload UI</a>'
            if target_url
            else ""
        )
        wv.load_html(
            f"""<!doctype html><html><body style="margin:0;height:100vh;background:#111217;color:#e2e8f0;
            font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:24px;text-align:center">
            <div style="font-size:15px;font-weight:700;color:#fca5a5">WebKit Renderer Stopped ({role})</div>
            <div style="font-size:12px;color:#94a3b8;max-width:420px">Reason: {reason_name}. Close extra panes with 🧹 Free RAM if memory is tight.</div>
            {btn_html}</body></html>""",
            "http://127.0.0.1/",
        )

    def _make_webview(self, user_agent: str | None, *, role: str = "view") -> WebKit2.WebView:
        wv = WebKit2.WebView.new_with_context(self.web_ctx)
        wv.set_settings(self._make_settings(user_agent))
        rgba = Gdk.RGBA(0.067, 0.071, 0.090, 1.0)
        wv.set_background_color(rgba)
        wv.connect("web-process-terminated", self._on_web_process_terminated, role)
        return wv

    def _ensure_mini_browser(self) -> None:
        if self.mini_win is None:
            self._build_prewarmed_mini_browser()

    def _build_prewarmed_mini_browser(self) -> None:
        self.mini_win = Gtk.Window(title="Sign In — AntiGem")
        self.mini_win.set_wmclass("AntiGemSignIn", "AntiGem")
        self.mini_win.set_default_size(540, 720)
        if self.embed:
            self.mini_win.set_position(Gtk.WindowPosition.CENTER)
        else:
            self.mini_win.set_position(Gtk.WindowPosition.CENTER_ON_PARENT)
            self.mini_win.set_transient_for(self.win)
        if ICON_PATH and ICON_PATH.is_file():
            self.mini_win.set_icon_from_file(str(ICON_PATH))

        vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        bar.get_style_context().add_class("antigem-mini-bar")

        btn_back = Gtk.Button(label="◀")
        btn_fwd = Gtk.Button(label="▶")
        btn_reload = Gtk.Button(label="↻")
        self.mini_url_entry = Gtk.Entry()
        self.mini_url_entry.set_editable(False)
        btn_ext = Gtk.Button(label="⬜ Preview")

        bar.pack_start(btn_back, False, False, 0)
        bar.pack_start(btn_fwd, False, False, 0)
        bar.pack_start(btn_reload, False, False, 0)
        bar.pack_start(self.mini_url_entry, True, True, 0)
        bar.pack_start(btn_ext, False, False, 0)

        self.mini_view = self._make_webview(user_agent=DESKTOP_CHROME_UA, role="mini")
        btn_back.connect("clicked", lambda *_: self.mini_view.go_back())
        btn_fwd.connect("clicked", lambda *_: self.mini_view.go_forward())
        btn_reload.connect("clicked", lambda *_: self.mini_view.reload())
        btn_ext.connect("clicked", self._on_mini_open_external)

        self.mini_view.connect("notify::uri", self._on_mini_uri_changed)
        self.mini_view.connect("notify::title", self._on_mini_title_changed)
        self.mini_view.connect("create", self._on_mini_popup_create)
        self.mini_view.connect("close", lambda *_: self._hide_mini_browser())

        vbox.pack_start(bar, False, False, 0)
        vbox.pack_start(self.mini_view, True, True, 0)
        self.mini_win.add(vbox)
        self.mini_win.connect("delete-event", lambda *_: (self._hide_mini_browser(), True)[1])

        # Realize cleanly once created (load deferred unless prewarm requested)
        self.mini_win.realize()

    def _hide_mini_browser(self) -> None:
        if self.mini_view is None or self.mini_win is None:
            return
        self.mini_view.stop_loading()
        self.mini_view.load_uri("about:blank")
        self.mini_win.hide()

    def _on_mini_open_external(self, *_args) -> None:
        if self.mini_view is None or self.mini_url_entry is None:
            return
        uri = self.mini_view.get_uri() or self.mini_url_entry.get_text()
        if uri and uri != "about:blank":
            self.open_preview_browser(uri, "Mini Preview")
            self._hide_mini_browser()

    def _on_mini_uri_changed(self, wv: WebKit2.WebView, _param) -> None:
        if self.mini_url_entry is None:
            return
        uri = wv.get_uri() or ""
        if uri and uri != "about:blank":
            self.mini_url_entry.set_text(uri)

    def _on_mini_title_changed(self, wv: WebKit2.WebView, _param) -> None:
        if self.mini_win is None:
            return
        title = (wv.get_title() or "").strip()
        self.mini_win.set_title(f"{title} — Sign In" if title else "Sign In — AntiGem")

    def _on_mini_popup_create(self, _wv: WebKit2.WebView, _nav_action) -> WebKit2.WebView:
        # Preserve window.opener for OAuth/2FA popups inside Mini Browser
        popup_win = Gtk.Window(title="Sign In — AntiGem")
        popup_win.set_default_size(500, 660)
        popup_win.set_transient_for(self.mini_win)
        if ICON_PATH and ICON_PATH.is_file():
            popup_win.set_icon_from_file(str(ICON_PATH))
        popup_view = WebKit2.WebView.new_with_related_view(self.mini_view)
        popup_view.set_settings(self._make_settings(user_agent=DESKTOP_CHROME_UA))
        popup_view.connect("close", lambda *_: popup_win.destroy())
        popup_win.connect("destroy", lambda *_: None)
        popup_win.add(popup_view)
        popup_win.show_all()
        return popup_view

    def open_mini_browser(self, url: str) -> None:
        if self._closing or not url:
            return
        self._ensure_mini_browser()
        assert self.mini_win is not None and self.mini_view is not None and self.mini_url_entry is not None
        self.log(f"Opening mini browser: {url}")
        self.mini_url_entry.set_text(url)
        self.mini_view.load_uri(url)
        self.mini_win.show_all()
        self.mini_win.present()

    def open_panel_window(self, url: str) -> None:
        if self._closing or not url:
            return
        pwin = Gtk.Window(title="AntiGem Chat")
        pwin.set_wmclass("AntiGem", "AntiGem")
        pwin.set_default_size(960, 720)
        if ICON_PATH and ICON_PATH.is_file():
            pwin.set_icon_from_file(str(ICON_PATH))
        pview = self._make_webview(user_agent=None, role="panel")
        pview.connect("decide-policy", self._on_main_decide_policy)
        pview.connect("create", self._on_main_create)
        pview.connect("notify::title", lambda w, _p: pwin.set_title(w.get_title() or "AntiGem"))
        pview.load_uri(url)
        pwin.add(pview)
        self._child_windows.append(pwin)
        pwin.connect("destroy", lambda *_: self._child_windows.remove(pwin) if pwin in self._child_windows else None)
        pwin.show_all()
        pwin.present()

    def _on_main_title_changed(self, wv: WebKit2.WebView, _param) -> None:
        title = (wv.get_title() or "").strip()
        if title:
            self.win.set_title(title)

    def _is_auth_uri(self, uri: str) -> bool:
        low = uri.lower()
        return any(
            tok in low
            for tok in (
                "accounts.google.com",
                "accounts.youtube.com",
                "/oauth",
                "oauth2",
                "/signin",
                "/login",
                "auth/callback",
            )
        )

    def _is_preview_uri(self, uri: str) -> bool:
        if not uri or self._is_auth_uri(uri):
            return False
        if "/workspace-preview" in uri:
            return True
        if uri.startswith(("http://127.0.0.1:", "http://localhost:")):
            if self.ui_port and uri.startswith((f"http://127.0.0.1:{self.ui_port}/", f"http://localhost:{self.ui_port}/")):
                return "/workspace-preview" in uri
            if any(uri.startswith(f"http://{h}:{p}") for h in ("127.0.0.1", "localhost") for p in ("1244", "1245", "1246", "1248", "1249")):
                return False
            return True
        return uri.startswith("file://")

    def _is_internal_uri(self, uri: str) -> bool:
        if uri.startswith(("about:", "data:", "blob:")):
            return True
        if self.ui_port and uri.startswith((f"http://127.0.0.1:{self.ui_port}", f"http://localhost:{self.ui_port}")):
            return "/workspace-preview" not in uri
        if uri.startswith(("http://127.0.0.1:1248", "http://127.0.0.1:1249")):
            return True
        return False

    def _on_main_decide_policy(self, _wv: WebKit2.WebView, decision, decision_type) -> bool:
        if decision_type in (
            WebKit2.PolicyDecisionType.NAVIGATION_ACTION,
            WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION,
        ):
            nav = decision.get_navigation_action()
            uri = nav.get_request().get_uri() or ""
            is_subframe = hasattr(decision, "get_frame_name") and (decision.get_frame_name() is not None)
            is_link_click = nav.get_navigation_type() == WebKit2.NavigationType.LINK_CLICKED
            if uri and not self._is_internal_uri(uri):
                if decision_type == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION or (is_link_click and not is_subframe):
                    decision.ignore()
                    if self._is_preview_uri(uri):
                        self.open_preview_browser(uri, "Live Preview")
                    else:
                        self.open_mini_browser(uri)
                    return True
        return False

    def _on_main_create(self, _wv: WebKit2.WebView, nav_action) -> WebKit2.WebView | None:
        uri = nav_action.get_request().get_uri() or ""
        if uri:
            if self._is_preview_uri(uri):
                self.open_preview_browser(uri, "Live Preview")
            else:
                self.open_mini_browser(uri)
        return None

    def _start_socket_listener(self) -> None:
        try:
            SOCK_PATH.unlink(missing_ok=True)
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(SOCK_PATH))
            srv.listen(4)
        except OSError as e:
            self.log(f"Socket bind skipped: {e}")
            return

        def serve() -> None:
            while not self._closing:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    break
                with conn:
                    GLib.idle_add(lambda: (self.win.deiconify(), self.win.present(), False)[-1])

        threading.Thread(target=serve, daemon=True).start()

    def _load_orb_if_needed(self) -> None:
        if self.orb_view is not None and self.ui_port and self._orb_loaded_port != self.ui_port:
            self.orb_view.load_uri(f"http://127.0.0.1:{self.ui_port}/orb")
            self._orb_loaded_port = self.ui_port

    def _start_backend(self) -> None:
        if self.host_proc is None:
            self.host_proc = _spawn_backend_proc(self.workspace, self.log_file)

        def reader() -> None:
            assert self.host_proc and self.host_proc.stdout
            for raw in self.host_proc.stdout:
                line = raw.strip()
                if not line:
                    continue
                if line.startswith("READY_PORT="):
                    self.ui_port = int(line.split("=", 1)[1])
                    self.log(f"Backend ready on port {self.ui_port}")
                    print(f"ANTIGEM_UI_PORT:{self.ui_port}", flush=True)
                    GLib.idle_add(self.main_view.load_uri, f"http://127.0.0.1:{self.ui_port}/")
                    GLib.idle_add(self._load_orb_if_needed)
                elif line.startswith("DESKTOP_EVENT:"):
                    try:
                        ev = json.loads(line[len("DESKTOP_EVENT:"):])
                        etype = ev.get("type")
                        if etype == "openMiniBrowser":
                            GLib.idle_add(self.open_mini_browser, ev.get("url", ""))
                        elif etype == "openPreview":
                            GLib.idle_add(
                                self.open_preview_browser,
                                ev.get("url", ""),
                                ev.get("title", ""),
                                bool(ev.get("openExternal", False)),
                            )
                        elif etype == "openPanel":
                            GLib.idle_add(self.open_panel_window, ev.get("url", ""))
                    except Exception as exc:
                        self.log(f"DESKTOP_EVENT parse error: {exc}")
                else:
                    self.log(f"host stdout: {line}")

            rc = self.host_proc.wait()
            if not self._closing:
                msg = f"AntiGem backend stopped unexpectedly (exit code {rc}). Check {self.log_path}"
                self.log(f"ERROR: {msg}")
                GLib.idle_add(self.main_view.load_html, _splash_html(msg), "http://127.0.0.1/")

        threading.Thread(target=reader, daemon=True).start()

    def _on_destroy(self, *_args) -> None:
        self.shutdown()
        Gtk.main_quit()

    def shutdown(self) -> None:
        if self._closing:
            return
        self._closing = True
        if not self.embed:
            try:
                SOCK_PATH.unlink(missing_ok=True)
            except OSError:
                pass
        if self.host_proc and self.host_proc.poll() is None:
            self.host_proc.terminate()
            try:
                self.host_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.host_proc.kill()
        try:
            self.log_file.close()
        except Exception:
            pass

    def _watch_parent_stdin(self) -> None:
        def _wait_eof() -> None:
            try:
                while sys.stdin.read(1):
                    pass
            except Exception:
                pass
            if not self._closing:
                GLib.idle_add(self.win.destroy)

        threading.Thread(target=_wait_eof, daemon=True, name="antigem-embed-eof").start()

    def run(self) -> int:
        if not self.embed:
            self._start_socket_listener()
        else:
            self._watch_parent_stdin()
        self._start_backend()
        self.win.show_all()
        self._set_view_mode(self._initial_mode)
        if self.embed:
            self.win.realize()
            print(f"XID:{self.win.get_id()}", flush=True)
        else:
            self.win.present()
        Gtk.main()
        return 0


def main() -> int:
    import argparse

    ap = argparse.ArgumentParser(description="AntiGem Native Desktop Launcher")
    ap.add_argument("workspace", nargs="?", default=str(Path.home()))
    ap.add_argument("--embed", action="store_true", help="Run inside an embeddable X11 Gtk.Plug and print XID:<id>")
    ap.add_argument("--mode", default="", help="Initial view mode: chat | orb | preview | split")
    args = ap.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    lock_fd: int | None = None
    if not args.embed:
        if _try_focus_running():
            return 0
        lock_fd = _try_acquire_lock()
        if lock_fd is None:
            # Another AntiGem instance is still booting; wait briefly for its socket and focus it.
            deadline = time.monotonic() + 12.0
            while time.monotonic() < deadline:
                if _try_focus_running():
                    return 0
                lock_fd = _try_acquire_lock()
                if lock_fd is not None:
                    break
                time.sleep(0.12)
            if lock_fd is None:
                _try_focus_running()
                return 0

    workspace = args.workspace or str(Path.home())
    init_mode = args.mode or ("chat" if args.embed else (os.environ.get("ANTIGEM_START_MODE") or "chat"))
    app: AntiGemDesktopApp | None = None
    log_file = (DATA_DIR / "desktop.log").open("a", encoding="utf-8")
    pre_proc: subprocess.Popen[str] | None = None

    try:
        # Overlap Node + Bridge boot with Python GTK/WebKit2 initialization (~2.5s faster).
        pre_proc = _spawn_backend_proc(workspace, log_file)
        _load_gi()

        def _handle_sig(_sig, _frame) -> None:
            if app and GLib is not None:
                GLib.idle_add(app.win.destroy)

        signal.signal(signal.SIGTERM, _handle_sig)
        signal.signal(signal.SIGINT, _handle_sig)

        app = AntiGemDesktopApp(
            workspace,
            embed=bool(args.embed),
            initial_mode=init_mode,
            pre_proc=pre_proc,
            log_file=log_file,
        )
        return app.run()
    except Exception as exc:
        if pre_proc is not None and pre_proc.poll() is None and (app is None or app.host_proc is not pre_proc):
            try:
                pre_proc.terminate()
            except Exception:
                pass
        try:
            log_file.write(f"[{time.strftime('%H:%M:%S')}] FATAL: {exc}\n{traceback.format_exc()}\n")
            log_file.flush()
        except Exception:
            pass
        if not args.embed:
            _notify_error(str(exc))
        return 1
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                os.close(lock_fd)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
