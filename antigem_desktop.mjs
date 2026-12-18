/**
 * antigem_desktop.mjs — Standalone Linux Desktop host for Santosh Kurmi's AntiGem.
 *
 * Hosts AntiGem's unmodified extension backend (Go bridge + AppHost + AGY/Claude/
 * Codex/OpenCode/MCP/Notes/PreviewServer) and compiled SolidJS UI directly in a
 * standalone Chromium App window with a 0.1-second pre-warmed Sign-In Mini Browser.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { EventEmitter, acceptWebSocket, createVscodeShim } from "./vscode_shim.mjs";
import { createCoopHub } from "./coop_hub.mjs";

const REPEATED_CLOSE_TAG_RE = /(?:<\/?SYSTEM_MESSAGE>\s*){8,}/g;
const rawMaxChatMsgs = Number(process.env.ANTIGEM_MAX_CHAT_MESSAGES || 48);
export const MAX_CHAT_WINDOW = Number.isFinite(rawMaxChatMsgs) && rawMaxChatMsgs >= 16 ? Math.floor(rawMaxChatMsgs) : 48;
const RECENT_FULL_MESSAGES = 8;

/**
 * Collapse huge repetitive lines/tag floods and overly massive text blobs before
 * crossing the WebSocket to WebKitWebProcess, keeping AntiGem UI fast and OOM-safe.
 */
export function sanitizeWebviewText(
  text,
  {
    maxChars = 120000,
    maxRepeatLines = 16,
    keepRepeatLines = 2,
    maxLineChars = 16000,
  } = {},
) {
  if (typeof text !== "string" || text.length <= 1024) return text;

  let result = text;
  if (result.length > 256 && result.includes("SYSTEM_MESSAGE>")) {
    result = result.replace(REPEATED_CLOSE_TAG_RE, (block) => {
      const hits = (block.match(/<\/?SYSTEM_MESSAGE>/g) || []).length;
      return `</SYSTEM_MESSAGE>\n[... AntiGem Desktop collapsed ${hits - 1} repeated SYSTEM_MESSAGE tags ...]\n`;
    });
  }

  if (result.includes("\n")) {
    const lines = result.split("\n");
    const out = [];
    let prevKey = null;
    let runCount = 0;
    let collapsedAny = false;

    const flushRepeat = () => {
      if (runCount > maxRepeatLines) {
        const omitted = runCount - keepRepeatLines;
        const sample = prevKey ? prevKey.slice(0, 72) : "(empty line)";
        out.push(`[... AntiGem Desktop collapsed ${omitted} repeated lines matching: ${sample} ...]`);
        collapsedAny = true;
      }
    };

    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i];
      if (line.length > maxLineChars) {
        const head = Math.floor(maxLineChars * 0.6);
        const tail = Math.floor(maxLineChars * 0.25);
        line = `${line.slice(0, head)}\n[... AntiGem Desktop trimmed long line (${line.length} chars) ...]\n${line.slice(-tail)}`;
        collapsedAny = true;
      }
      const key = line.trim();
      if (key === prevKey) {
        runCount += 1;
        if (runCount <= keepRepeatLines) {
          out.push(line);
        }
      } else {
        flushRepeat();
        prevKey = key;
        runCount = 1;
        out.push(line);
      }
    }
    flushRepeat();
    if (collapsedAny) {
      result = out.join("\n");
    }
  } else if (result.length > maxLineChars) {
    const head = Math.floor(maxLineChars * 0.6);
    const tail = Math.floor(maxLineChars * 0.25);
    result = `${result.slice(0, head)}\n[... AntiGem Desktop trimmed long line (${result.length} chars) ...]\n${result.slice(-tail)}`;
  }

  if (result.length > maxChars) {
    const headChars = Math.floor(maxChars * 0.62);
    const tailChars = Math.floor(maxChars * 0.28);
    const trimmed = result.length - headChars - tailChars;
    result = `${result.slice(0, headChars)}\n\n[... AntiGem Desktop truncated ${trimmed} chars (original ${text.length} chars) to prevent UI freeze ...]\n\n${result.slice(-tailChars)}`;
  }
  return result;
}

const CHAT_TEXT_LIMITS = {
  content: 80000,
  thoughtText: 24000,
  rawContent: 24000,
  sentContent: 24000,
  contextSummary: 12000,
};

const OLD_HISTORY_TEXT_LIMITS = {
  content: 6000,
};

const PATCH_META_LIMITS = {
  error: 16000,
  notice: 16000,
  workingLabel: 4000,
  readOnly: 4000,
};

/**
 * Return a non-mutating copy of host->webview messages with oversized/repetitive
 * chat fields safely collapsed and overly long histories windowed so huge chats
 * cannot freeze or OOM the WebKit renderer.
 */
export function sanitizeWebviewMessage(msg, { maxMessages = MAX_CHAT_WINDOW } = {}) {
  if (!msg || typeof msg !== "object") return msg;

  if (msg.type === "toast" && typeof msg.message === "string") {
    const cleaned = sanitizeWebviewText(msg.message, { maxChars: 4000 });
    return cleaned !== msg.message ? { ...msg, message: cleaned } : msg;
  }

  if (msg.type !== "chat" || !msg.patch || typeof msg.patch !== "object") {
    return msg;
  }

  const patch = msg.patch;
  let patchChanged = false;
  let nextPatch = null;
  const ensurePatch = () => {
    if (!nextPatch) nextPatch = { ...patch };
    return nextPatch;
  };

  let keptIds = null;
  if (Array.isArray(patch.order) && maxMessages > 0 && patch.order.length > maxMessages) {
    const keptOrder = patch.order.slice(-maxMessages);
    keptIds = new Set(keptOrder);
    ensurePatch().order = keptOrder;
    patchChanged = true;
  }

  for (const [field, maxChars] of Object.entries(PATCH_META_LIMITS)) {
    if (typeof patch[field] === "string") {
      const cleaned = sanitizeWebviewText(patch[field], { maxChars });
      if (cleaned !== patch[field]) {
        ensurePatch()[field] = cleaned;
        patchChanged = true;
      }
    }
  }

  if (Array.isArray(patch.upserts) && patch.upserts.length > 0) {
    let sourceUpserts = keptIds
      ? patch.upserts.filter((item) => !item?.id || keptIds.has(item.id))
      : patch.upserts;
    if (!keptIds && maxMessages > 0 && sourceUpserts.length > maxMessages) {
      sourceUpserts = sourceUpserts.slice(-maxMessages);
    }
    let anyUpsertChanged = sourceUpserts.length !== patch.upserts.length;
    const bulkHistoryLoad = sourceUpserts.length > RECENT_FULL_MESSAGES + 4;
    const recentStartIdx = Math.max(0, sourceUpserts.length - RECENT_FULL_MESSAGES);
    const nextUpserts = sourceUpserts.map((item, idx) => {
      if (!item || typeof item !== "object") return item;
      const compactOld = bulkHistoryLoad && idx < recentStartIdx;
      let itemChanged = false;
      let nextItem = null;
      const ensureItem = () => {
        if (!nextItem) nextItem = { ...item };
        return nextItem;
      };

      const fieldLimits = compactOld ? OLD_HISTORY_TEXT_LIMITS : CHAT_TEXT_LIMITS;
      for (const [field, maxChars] of Object.entries(fieldLimits)) {
        if (typeof item[field] === "string") {
          const cleaned = sanitizeWebviewText(item[field], { maxChars });
          if (cleaned !== item[field]) {
            ensureItem()[field] = cleaned;
            itemChanged = true;
          }
        }
      }
      if (compactOld) {
        for (const dropField of ["thoughtText", "rawContent", "sentContent", "contextSummary"]) {
          if (item[dropField] != null) {
            ensureItem()[dropField] = null;
            itemChanged = true;
          }
        }
      }

      if (Array.isArray(item.toolCalls) && item.toolCalls.length > 0) {
        let tcListChanged = false;
        const tcLimits = compactOld
          ? [["output", 1000], ["detail", 600], ["command", 600], ["title", 200]]
          : [["output", 40000], ["detail", 12000], ["command", 12000], ["title", 4000]];
        const nextToolCalls = item.toolCalls.map((tc) => {
          if (!tc || typeof tc !== "object") return tc;
          let tcChanged = false;
          let nextTc = null;
          const ensureTc = () => {
            if (!nextTc) nextTc = { ...tc };
            return nextTc;
          };
          for (const [f, limit] of tcLimits) {
            if (typeof tc[f] === "string") {
              const cleaned = sanitizeWebviewText(tc[f], { maxChars: limit });
              if (cleaned !== tc[f]) {
                ensureTc()[f] = cleaned;
                tcChanged = true;
              }
            }
          }
          if (tcChanged) {
            tcListChanged = true;
            return nextTc;
          }
          return tc;
        });
        if (tcListChanged) {
          ensureItem().toolCalls = nextToolCalls;
          itemChanged = true;
        }
      }

      if (Array.isArray(item.jarvisEvents) && item.jarvisEvents.length > 0) {
        const evLimit = compactOld ? 1000 : 16000;
        let evListChanged = false;
        const nextEvents = item.jarvisEvents.map((ev) => {
          if (!ev || typeof ev !== "object" || typeof ev.text !== "string") return ev;
          const cleaned = sanitizeWebviewText(ev.text, { maxChars: evLimit });
          if (cleaned !== ev.text) {
            evListChanged = true;
            return { ...ev, text: cleaned };
          }
          return ev;
        });
        if (evListChanged) {
          ensureItem().jarvisEvents = nextEvents;
          itemChanged = true;
        }
      }

      if (Array.isArray(item.attachments) && item.attachments.length > 0) {
        const attLimit = compactOld ? 600 : 48000;
        let attListChanged = false;
        const nextAtts = item.attachments.map((att) => {
          if (!att || typeof att !== "object" || typeof att.selectionText !== "string") return att;
          const cleaned = sanitizeWebviewText(att.selectionText, { maxChars: attLimit });
          if (cleaned !== att.selectionText) {
            attListChanged = true;
            return { ...att, selectionText: cleaned };
          }
          return att;
        });
        if (attListChanged) {
          ensureItem().attachments = nextAtts;
          itemChanged = true;
        }
      }

      if (itemChanged) {
        anyUpsertChanged = true;
        return nextItem;
      }
      return item;
    });

    if (anyUpsertChanged) {
      ensurePatch().upserts = nextUpserts;
      patchChanged = true;
    }
  }

  return patchChanged ? { ...msg, patch: nextPatch } : msg;
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

function findAntiGemExtDir() {
  const envDir = process.env.ANTIGEM_EXT_DIR;
  if (envDir && fs.existsSync(path.join(envDir, "dist", "extension.js"))) {
    return path.resolve(envDir);
  }
  const bases = [
    path.join(os.homedir(), ".vscode-oss", "extensions"),
    path.join(os.homedir(), ".vscode", "extensions"),
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    const dirs = fs.readdirSync(base)
      .filter((d) => d.startsWith("santoshkurmi.antigem-vscode-extension-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      const full = path.join(base, d);
      if (fs.existsSync(path.join(full, "dist", "extension.js"))) {
        return full;
      }
    }
  }
  throw new Error("Could not find santoshkurmi.antigem-vscode-extension in ~/.vscode-oss/extensions or ~/.vscode/extensions");
}

function findBrowserBin() {
  for (const bin of ["google-chrome-stable", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

const DEFAULT_THEME_CSS = `
:root {
  --vscode-font-family: system-ui, "Ubuntu", "Droid Sans", sans-serif;
  --vscode-font-weight: normal;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: "Droid Sans Mono", ui-monospace, monospace;
  --vscode-editor-font-size: 14px;
  --monaco-monospace-font: "Ubuntu Mono", "Liberation Mono", "DejaVu Sans Mono", monospace;
  --text-link-decoration: none;
  --vscode-editor-foreground: #cccccc;
  --vscode-editor-background: #1f1f1f;
  --vscode-sideBar-background: #181818;
  --vscode-textPreformat-foreground: #d0d0d0;
  --vscode-textPreformat-background: #3c3c3c;
  --vscode-textLink-foreground: #4daafc;
  --vscode-textLink-activeForeground: #4daafc;
  --vscode-textBlockQuote-background: #2b2b2b;
  --vscode-textBlockQuote-border: #616161;
  --vscode-keybindingLabel-background: rgba(128, 128, 128, 0.17);
  --vscode-keybindingLabel-foreground: #cccccc;
  --vscode-keybindingLabel-border: rgba(51, 51, 51, 0.6);
  --vscode-keybindingLabel-bottomBorder: rgba(68, 68, 68, 0.6);
  --vscode-widget-shadow: rgba(0, 0, 0, 0.36);
  --vscode-scrollbarSlider-background: rgba(121, 121, 121, 0.4);
  --vscode-scrollbarSlider-hoverBackground: rgba(100, 100, 100, 0.7);
  --vscode-scrollbarSlider-activeBackground: rgba(191, 191, 191, 0.4);
  --vscode-focusBorder: #0078d4;
}
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: #111217;
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family);
}
`;

const REDUCE_MOTION_CSS = process.env.ANTIGEM_ALLOW_ANIMATIONS === "1"
  ? ""
  : `
*, *::before, *::after {
  animation-duration: 0.001ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.001ms !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
`;

function buildInjectedBridgeScript(panelId) {
  const safePanel = panelId ? JSON.stringify(panelId) : "null";
  return `<style id="antigem-desktop-theme">${DEFAULT_THEME_CSS}${REDUCE_MOTION_CSS}</style>
<script>
(() => {
  const applyBodyClass = () => {
    if (!document.body) return;
    document.body.classList.add('vscode-dark');
    document.body.dataset.vscodeThemeKind = 'vscode-dark';
  };
  if (document.body) applyBodyClass();
  else document.addEventListener('DOMContentLoaded', applyBodyClass);

  const panelId = ${safePanel};
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = wsProto + '//' + location.host + '/ws' + (panelId ? ('?panel=' + encodeURIComponent(panelId)) : '');
  const stateKey = 'antigem-desktop-view-state:' + (panelId || 'main');
  let ws = null;
  let queue = [];
  let miniWin = null;

  const openMiniBrowserPopup = (url) => {
    try {
      const w = Math.min(620, Math.max(460, Math.round(screen.availWidth * 0.45)));
      const h = Math.min(820, Math.max(600, Math.round(screen.availHeight * 0.82)));
      const left = Math.max(0, Math.round((screen.availWidth - w) / 2));
      const top = Math.max(0, Math.round((screen.availHeight - h) / 2));
      const features = 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top + ',menubar=no,toolbar=yes,location=yes,resizable=yes,scrollbars=yes';
      if (miniWin && !miniWin.closed) {
        try {
          miniWin.location.href = url;
          miniWin.focus();
          return true;
        } catch {}
      }
      miniWin = window.open(url, 'antigem_signin_mini', features);
      if (miniWin) {
        miniWin.focus();
        return true;
      }
    } catch {}
    return false;
  };

  const connect = () => {
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      const pending = queue;
      queue = [];
      for (const msg of pending) ws.send(JSON.stringify(msg));
    };
    ws.onmessage = (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (data && data.__desktopAction === 'openMiniBrowser') {
        const ok = openMiniBrowserPopup(data.url);
        try { ws.send(JSON.stringify({ __desktopReply: 'miniBrowser', reqId: data.reqId, ok })); } catch {}
        return;
      }
      if (data && data.__desktopAction === 'setTitle' && data.title) {
        document.title = data.title + ' — AntiGem';
        return;
      }
      window.postMessage(data, location.origin);
    };
    ws.onclose = () => {
      setTimeout(connect, 600);
    };
  };
  connect();

  globalThis.acquireVsCodeApi = () => ({
    postMessage(msg) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      else queue.push(msg);
    },
    getState() {
      try { return JSON.parse(localStorage.getItem(stateKey) ?? 'null'); } catch { return undefined; }
    },
    setState(st) {
      try { localStorage.setItem(stateKey, JSON.stringify(st)); } catch {}
    }
  });
})();
</script>`;
}

export async function startAntiGemDesktop({
  workspaceDir = process.argv[2] || os.homedir(),
  dataDir = process.env.ANTIGEM_DESKTOP_DATA || path.join(os.homedir(), ".local", "share", "antigem-desktop"),
  port = Number(process.env.ANTIGEM_UI_PORT || 0),
  logStream = process.stderr,
} = {}) {
  const extDir = findAntiGemExtDir();
  const webviewDir = path.join(extDir, "dist", "webview");
  const chromeProfile = path.join(dataDir, "chrome-profile");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(chromeProfile, { recursive: true });

  const log = (line) => {
    try { logStream.write(`${line}\n`); } catch {}
  };

  let uiPort = port;
  let sidebarProvider = null;
  let activeClients = new Set();
  let panelCounter = 0;
  const panels = new Map();
  const pendingMiniReplies = new Map();
  let miniReqSeq = 0;
  const browserBin = findBrowserBin();

  const openMiniBrowserFallback = (url) => {
    // Strictly never launch Chrome or system browser — route through built-in GTK WebKit2 Mini Browser if GUI display exists.
    if (process.env.DISPLAY && fs.existsSync("/home/israil/NEXT  GENEARATION/Mark-LVII-main/Mark-LVII-main/gui/mini_browser.py")) {
      const p = spawn("python3", [
        "/home/israil/NEXT  GENEARATION/Mark-LVII-main/Mark-LVII-main/gui/mini_browser.py",
        "--url", url,
        "--title", "AntiGem Mini Browser",
      ], { detached: true, stdio: "ignore" });
      p.unref();
      return true;
    }
    log(`[desktop] External browser disabled; built-in Mini Browser URL ready: ${url}`);
    return true;
  };

  const isAuthOrSignInUrl = (url) => {
    const raw = String(url || "").toLowerCase();
    return (
      raw.includes("accounts.google.com") ||
      raw.includes("accounts.youtube.com") ||
      raw.includes("/oauth") ||
      raw.includes("oauth2") ||
      raw.includes("/signin") ||
      raw.includes("/login") ||
      raw.includes("auth/callback")
    );
  };

  const isPreviewableUrl = (url) => {
    const raw = String(url || "").trim();
    if (!raw || isAuthOrSignInUrl(raw)) return false;
    if (raw.startsWith("file://")) return true;
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
      if (!isLocal) return false;
      const p = u.port || "";
      if (["1244", "1245", "1246", "1248", "1249"].includes(p) && !u.pathname.includes("/workspace-preview")) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const toPreviewPathUrl = (absPath) => {
    const segs = path.resolve(absPath).split(path.sep).filter(Boolean).map(encodeURIComponent).join("/");
    return `http://127.0.0.1:${uiPort}/workspace-preview/${segs}`;
  };

  const safePreviewRoots = [
    path.resolve(workspaceDir),
    path.resolve(os.homedir()),
    path.resolve(os.tmpdir()),
  ];

  const isSafePreviewPath = (absPath) => {
    const norm = path.resolve(absPath);
    const inRoot = safePreviewRoots.some((root) => norm === root || norm.startsWith(root + path.sep));
    if (!inRoot) return false;
    const parts = norm.split(path.sep);
    if (parts.some((seg) => [".ssh", ".gnupg", ".aws", ".kube"].includes(seg))) return false;
    const base = path.basename(norm).toLowerCase();
    if (base === "api_keys.json" || base === ".env") return false;
    return true;
  };

  const openMiniBrowser = async (url) => {
    if (process.env.ANTIGEM_NATIVE_GTK === "1") {
      process.stdout.write(`DESKTOP_EVENT:${JSON.stringify({ type: "openMiniBrowser", url })}\n`);
      return true;
    }
    const primary = [...activeClients].find((c) => !c.closed);
    if (!primary) return openMiniBrowserFallback(url);
    const reqId = ++miniReqSeq;
    const openedViaPopup = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMiniReplies.delete(reqId);
        resolve(false);
      }, 90);
      pendingMiniReplies.set(reqId, (ok) => {
        clearTimeout(timer);
        pendingMiniReplies.delete(reqId);
        resolve(Boolean(ok));
      });
      primary.send({ __desktopAction: "openMiniBrowser", url, reqId });
    });
    if (openedViaPopup) return true;
    return openMiniBrowserFallback(url);
  };

  const emitPreviewEvent = async ({ url, title = "Live Build Preview", openExternal = false } = {}) => {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) return false;
    if (process.env.ANTIGEM_NATIVE_GTK === "1") {
      process.stdout.write(`DESKTOP_EVENT:${JSON.stringify({ type: "openPreview", url: cleanUrl, title, openExternal })}\n`);
      return true;
    }
    if (openExternal) return openMiniBrowserFallback(cleanUrl);
    return true;
  };

  const createWebviewObject = (wsHolder) => {
    const recvEmitter = new EventEmitter();
    const earlyMessages = [];
    const onDidReceiveMessage = (listener) => {
      const sub = recvEmitter.event(listener);
      if (earlyMessages.length) {
        const queued = earlyMessages.splice(0, earlyMessages.length);
        queueMicrotask(() => {
          for (const msg of queued) {
            try { listener(msg); } catch {}
          }
        });
      }
      return sub;
    };
    return {
      options: {},
      _html: "",
      get html() { return this._html; },
      set html(v) { this._html = v; },
      get cspSource() { return `http://127.0.0.1:${uiPort}`; },
      asWebviewUri(uri) {
        const rel = path.relative(extDir, uri.fsPath).split(path.sep).map(encodeURIComponent).join("/");
        return { toString: () => `http://127.0.0.1:${uiPort}/ext/${rel}` };
      },
      postMessage(msg) {
        if (wsHolder.clients.size === 0) return Promise.resolve(true);
        const safeMsg = sanitizeWebviewMessage(msg);
        for (const ws of wsHolder.clients) {
          if (!ws.closed) ws.send(safeMsg);
        }
        return Promise.resolve(true);
      },
      onDidReceiveMessage,
      _emitMessage: (m) => {
        if (recvEmitter._listeners.size === 0) earlyMessages.push(m);
        else recvEmitter.fire(m);
      },
      _disposeRecv: () => {
        earlyMessages.length = 0;
        recvEmitter.dispose();
      },
    };
  };

  const openPanelInWindow = async (panelId) => {
    const url = `http://127.0.0.1:${uiPort}/?panel=${encodeURIComponent(panelId)}`;
    if (process.env.ANTIGEM_NATIVE_GTK === "1") {
      process.stdout.write(`DESKTOP_EVENT:${JSON.stringify({ type: "openPanel", url, panelId })}\n`);
      return true;
    }
    return openMiniBrowser(url);
  };

  const { vscodeApi, context } = createVscodeShim({
    extensionPath: extDir,
    dataDir,
    workspaceDir,
    get uiPort() { return uiPort; },
    onRegisterSidebarProvider: (_viewId, provider) => {
      sidebarProvider = provider;
      return { dispose: () => { sidebarProvider = null; } };
    },
    onOpenPanel: (_viewType, title) => {
      const id = `panel_${++panelCounter}`;
      const wsHolder = { clients: new Set() };
      const webview = createWebviewObject(wsHolder);
      const visEmitter = new EventEmitter();
      const disposeEmitter = new EventEmitter();
      let panelTitle = title || "AntiGem Chat";
      const panel = {
        get title() { return panelTitle; },
        set title(t) {
          panelTitle = t;
          for (const ws of wsHolder.clients) {
            if (!ws.closed) ws.send({ __desktopAction: "setTitle", title: t });
          }
        },
        iconPath: undefined,
        visible: true,
        webview,
        onDidChangeViewState: visEmitter.event,
        onDidDispose: disposeEmitter.event,
        reveal() { void openPanelInWindow(id); },
        dispose() {
          panels.delete(id);
          disposeEmitter.fire();
          disposeEmitter.dispose();
          visEmitter.dispose();
          webview._disposeRecv();
        },
      };
      panels.set(id, { panel, wsHolder });
      setImmediate(() => { void openPanelInWindow(id); });
      return panel;
    },
    onOpenMiniBrowser: async (url) => {
      if (isPreviewableUrl(url)) {
        let previewUrl = String(url).trim();
        if (previewUrl.startsWith("file://")) {
          try {
            const fp = decodeURIComponent(new URL(previewUrl).pathname);
            if (isSafePreviewPath(fp)) previewUrl = toPreviewPathUrl(fp);
          } catch {}
        }
        coopHub.setPreview({ url: previewUrl, title: "Live Build Preview" }, { trigger: true });
        return true;
      }
      return openMiniBrowser(url);
    },
    onLog: log,
  });

  // Load unmodified dist/extension.js with our vscode shim injected
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeApi;
    return origLoad.call(this, request, parent, isMain);
  };
  const requireFromHere = createRequire(import.meta.url);
  let extModule;
  try {
    extModule = requireFromHere(path.join(extDir, "dist", "extension.js"));
  } finally {
    Module._load = origLoad;
  }

  // Start Jarvis <-> AntiGem Co-Op Hub + 3D Agents Orb backend
  const coopHub = createCoopHub({
    dataDir,
    workspaceDir,
    onLog: log,
    getUiPort: () => uiPort,
    onPreview: (info) => { void emitPreviewEvent(info); },
  });

  // Cache rewritten index.html per panelId to avoid re-reading disk HTML on reloads
  let rawIndexHtmlPromise = null;
  const panelHtmlCache = new Map();
  const getPreparedIndexHtml = async (panelId) => {
    const key = panelId || "__main__";
    if (panelHtmlCache.has(key)) return panelHtmlCache.get(key);
    if (!rawIndexHtmlPromise) {
      rawIndexHtmlPromise = fsp.readFile(path.join(webviewDir, "index.html"), "utf8").then((raw) =>
        raw.replace(/\s+crossorigin(="[^"]*")?/g, "")
      );
    }
    const baseHtml = await rawIndexHtmlPromise;
    const html = baseHtml.replace(/<head>/i, `<head>${buildInjectedBridgeScript(panelId)}`);
    panelHtmlCache.set(key, html);
    return html;
  };

  // Start HTTP + WebSocket server serving dist/webview + /ext assets + /orb + /api/coop
  const server = http.createServer(async (req, res) => {
    try {
      const handledCoop = await coopHub.handleHttp(req, res);
      if (handledCoop) return;

      const parsed = new URL(req.url || "/", `http://127.0.0.1:${uiPort}`);
      const reqPath = decodeURIComponent(parsed.pathname);

      if (reqPath === "/" || reqPath === "/index.html") {
        const panelId = parsed.searchParams.get("panel");
        const html = await getPreparedIndexHtml(panelId);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (reqPath === "/workspace-preview") {
        const fileParam = parsed.searchParams.get("file");
        if (!fileParam) {
          res.writeHead(400).end("Missing file parameter");
          return true;
        }
        const abs = path.resolve(fileParam);
        if (!isSafePreviewPath(abs)) {
          res.writeHead(403).end("Forbidden");
          return true;
        }
        const segs = abs.split(path.sep).filter(Boolean).map(encodeURIComponent).join("/");
        res.writeHead(302, { Location: `/workspace-preview/${segs}`, "Cache-Control": "no-store" });
        res.end();
        return true;
      }

      if (reqPath.startsWith("/workspace-preview/")) {
        const rawRel = parsed.pathname.slice("/workspace-preview/".length);
        const absParts = rawRel.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
        let abs = path.resolve(path.sep + absParts.join(path.sep));
        if (!isSafePreviewPath(abs)) {
          res.writeHead(403).end("Forbidden");
          return true;
        }
        let st = await fsp.stat(abs).catch(() => null);
        if (st && st.isDirectory()) {
          abs = path.join(abs, "index.html");
          st = await fsp.stat(abs).catch(() => null);
        }
        if (!st || !st.isFile()) {
          res.writeHead(404).end("Preview file not found");
          return true;
        }
        const mime = MIME_TYPES[path.extname(abs).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime, "Content-Length": st.size, "Cache-Control": "no-store" });
        fs.createReadStream(abs).pipe(res);
        return true;
      }

      if (reqPath.startsWith("/ext/")) {
        const rel = reqPath.slice("/ext/".length);
        const abs = path.resolve(extDir, rel);
        if (abs !== extDir && !abs.startsWith(extDir + path.sep)) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        const st = await fsp.stat(abs).catch(() => null);
        if (!st || !st.isFile()) {
          res.writeHead(404).end("Not found");
          return;
        }
        const mime = MIME_TYPES[path.extname(abs).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime, "Content-Length": st.size, "Cache-Control": "no-store" });
        fs.createReadStream(abs).pipe(res);
        return;
      }

      const relAsset = reqPath.replace(/^\/+/, "");
      const absAsset = path.resolve(webviewDir, relAsset);
      if (absAsset !== webviewDir && !absAsset.startsWith(webviewDir + path.sep)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const st = await fsp.stat(absAsset).catch(() => null);
      if (!st || !st.isFile()) {
        res.writeHead(404).end("Not found");
        return;
      }
      const mime = MIME_TYPES[path.extname(absAsset).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Content-Length": st.size, "Cache-Control": "no-store" });
      fs.createReadStream(absAsset).pipe(res);
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });

  server.on("upgrade", (req, socket, head) => {
    if (coopHub.handleUpgrade(req, socket, head)) return;
    const parsed = new URL(req.url || "/", `http://127.0.0.1:${uiPort}`);
    if (parsed.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    activeClients.add(ws);

    const panelId = parsed.searchParams.get("panel");
    if (panelId && panels.has(panelId)) {
      const entry = panels.get(panelId);
      entry.wsHolder.clients.add(ws);
      ws.onMessage = (msg) => {
        if (msg && msg.__desktopReply === "miniBrowser") {
          pendingMiniReplies.get(msg.reqId)?.(msg.ok);
          return;
        }
        entry.panel.webview._emitMessage(msg);
      };
      ws.onClose = () => {
        activeClients.delete(ws);
        entry.wsHolder.clients.delete(ws);
        if (entry.wsHolder.clients.size === 0) entry.panel.dispose();
      };
      return;
    }

    if (!sidebarProvider) {
      ws.close();
      activeClients.delete(ws);
      return;
    }

    const wsHolder = { clients: new Set([ws]) };
    const webview = createWebviewObject(wsHolder);
    const visEmitter = new EventEmitter();
    const disposeEmitter = new EventEmitter();
    const viewObj = {
      visible: true,
      badge: undefined,
      webview,
      show: () => {},
      onDidChangeVisibility: visEmitter.event,
      onDidDispose: disposeEmitter.event,
    };

    ws.onMessage = (msg) => {
      if (msg && msg.__desktopReply === "miniBrowser") {
        pendingMiniReplies.get(msg.reqId)?.(msg.ok);
        return;
      }
      webview._emitMessage(msg);
    };
    ws.onClose = () => {
      activeClients.delete(ws);
      wsHolder.clients.delete(ws);
      disposeEmitter.fire();
      disposeEmitter.dispose();
      visEmitter.dispose();
      webview._disposeRecv();
    };

    void Promise.resolve(sidebarProvider.resolveWebviewView(viewObj)).catch((e) => {
      log(`[desktop] resolveWebviewView error: ${e?.stack || e}`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      uiPort = server.address().port;
      resolve();
    });
  });

  extModule.activate(context);
  const coopPort = await coopHub.startDedicatedServer();

  const stop = () => {
    for (const ws of [...activeClients]) ws.close();
    for (const sub of context.subscriptions) {
      try { sub?.dispose?.(); } catch {}
    }
    try { coopHub.stop(); } catch {}
    try { extModule.deactivate?.(); } catch {}
    try { server.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
  };

  return {
    port: uiPort,
    coopPort,
    url: `http://127.0.0.1:${uiPort}/`,
    orbUrl: `http://127.0.0.1:${uiPort}/orb`,
    coopHub,
    extDir,
    chromeProfile,
    browserBin,
    openMiniBrowser,
    emitPreviewEvent,
    isAuthOrSignInUrl,
    isPreviewableUrl,
    stop,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startAntiGemDesktop().then((app) => {
    process.stdout.write(`READY_PORT=${app.port}\n`);
    const shutdown = () => {
      app.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
