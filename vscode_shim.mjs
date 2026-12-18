/**
 * vscode_shim.mjs — Standalone Linux Desktop shim for AntiGem's VS Code host API.
 *
 * Maps VS Code extension host primitives (storage, workspace, dialogs, clipboard,
 * notifications, terminal, diff/file open, and 0.1s Mini Browser sign-in) onto
 * native antiX Linux capabilities without needing VSCodium/Electron.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const EXCLUDE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".venv", "__pycache__", "target", ".cache",
]);

function execCmd(cmd, args, { input = null, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      finish({ code: -1, stdout: "", stderr: String(e) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -1, stdout, stderr: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ code: -1, stdout, stderr: String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code: code ?? 0, stdout, stderr });
    });
    if (input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function commandExists(name) {
  const r = spawnSync("which", [name], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

export class EventEmitter {
  constructor() {
    this._listeners = new Set();
    this.event = (listener) => {
      this._listeners.add(listener);
      return { dispose: () => this._listeners.delete(listener) };
    };
  }
  fire(data) {
    for (const fn of [...this._listeners]) {
      try { fn(data); } catch {}
    }
  }
  dispose() {
    this._listeners.clear();
  }
}

export class Uri {
  constructor(parts) {
    this.scheme = parts.scheme || "file";
    this.authority = parts.authority || "";
    this.path = parts.path || "";
    this.query = parts.query || "";
    this.fragment = parts.fragment || "";
  }
  get fsPath() {
    return this.path;
  }
  toString(skipEncoding = false) {
    if (this.scheme === "http" || this.scheme === "https") {
      const q = this.query ? `?${this.query}` : "";
      const f = this.fragment ? `#${this.fragment}` : "";
      const auth = this.authority ? `//${this.authority}` : "//";
      return `${this.scheme}:${auth}${this.path}${q}${f}`;
    }
    const p = skipEncoding ? this.path : encodeURI(this.path);
    const q = this.query ? `?${this.query}` : "";
    const f = this.fragment ? `#${this.fragment}` : "";
    return `${this.scheme}://${this.authority}${p}${q}${f}`;
  }
  static file(p) {
    return new Uri({ scheme: "file", path: path.resolve(String(p)) });
  }
  static from(parts) {
    return new Uri(parts || {});
  }
  static joinPath(base, ...segments) {
    const joined = path.posix.join(base.path || "/", ...segments.map(String));
    return new Uri({ ...base, path: joined });
  }
  static parse(raw) {
    const str = String(raw || "");
    try {
      const u = new URL(str);
      return new Uri({
        scheme: u.protocol.replace(/:$/, ""),
        authority: u.host,
        path: u.protocol === "file:" ? decodeURIComponent(u.pathname) : u.pathname,
        query: u.search.replace(/^\?/, ""),
        fragment: u.hash.replace(/^#/, ""),
      });
    } catch {
      return Uri.file(str);
    }
  }
}

export class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

export class Range {
  constructor(a, b, c, d) {
    if (typeof a === "number") {
      this.start = new Position(a, b || 0);
      this.end = new Position(c ?? a, d || 0);
    } else {
      this.start = a;
      this.end = b;
    }
  }
}

export class TabInputText {
  constructor(uri) {
    this.uri = uri;
  }
}

export class JsonMemento {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this._data = {};
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") this._data = parsed;
    } catch {}
  }
  get(key, defaultValue) {
    return Object.prototype.hasOwnProperty.call(this._data, key) ? this._data[key] : defaultValue;
  }
  update(key, value) {
    if (value === undefined) delete this._data[key];
    else this._data[key] = value;
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._data, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {}
    return Promise.resolve();
  }
  keys() {
    return Object.keys(this._data);
  }
}

/** Minimal RFC 6455 WebSocket connection over raw Node HTTP upgrade socket. */
export class SimpleWsClient {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this.onMessage = () => {};
    this.onClose = () => {};
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._cleanup());
    socket.on("error", () => this._cleanup());
  }
  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch {}
    this.onClose();
  }
  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        payloadLen = Number(this._buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + payloadLen) return;
      let payload = this._buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      this._buf = this._buf.subarray(offset + maskLen + payloadLen);
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        const text = payload.toString("utf8");
        try {
          this.onMessage(JSON.parse(text));
        } catch {}
      }
    }
  }
  _sendFrame(opcode, buf) {
    if (this.closed) return;
    const len = buf.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, buf]));
    } catch {
      this._cleanup();
    }
  }
  send(obj) {
    this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }
  close() {
    if (this.closed) return;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch {}
    this._cleanup();
  }
}

export function acceptWebSocket(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const client = new SimpleWsClient(socket);
  if (head && head.length) client._onData(head);
  return client;
}

async function walkWorkspaceFiles(rootDir, queryPattern, maxResults = 80) {
  const results = [];
  // Convert glob like **/*foo* or **/* into simple tokens
  const cleanTokens = String(queryPattern || "")
    .replace(/\*\*/g, "")
    .replace(/[*?{}[\]/\\]/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  async function visit(dir) {
    if (results.length >= maxResults) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxResults) return;
      if (EXCLUDE_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await visit(full);
      } else if (ent.isFile()) {
        const rel = path.relative(rootDir, full).toLowerCase();
        if (!cleanTokens.length || cleanTokens.every((t) => rel.includes(t))) {
          results.push(Uri.file(full));
        }
      }
    }
  }
  await visit(rootDir);
  return results;
}

export function createVscodeShim({
  extensionPath,
  dataDir,
  workspaceDir,
  uiPort,
  onRegisterSidebarProvider,
  onOpenPanel,
  onOpenMiniBrowser,
  onLog,
}) {
  const hasZenity = Boolean(commandExists("zenity"));
  const hasXclip = Boolean(commandExists("xclip"));
  const hasXsel = Boolean(commandExists("xsel"));
  const hasTerm = Boolean(commandExists("x-terminal-emulator"));
  const diffProviders = new Map();
  const registeredCommands = new Map();
  let currentWorkspaceDir = path.resolve(workspaceDir || os.homedir());

  const makeWorkspaceFolder = (dir) => ({
    name: path.basename(dir) || dir,
    uri: Uri.file(dir),
    index: 0,
  });

  const vscodeApi = {
    ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    Uri,
    Position,
    Range,
    TabInputText,
    env: {
      remoteName: undefined,
      uriScheme: "antigem",
      asExternalUri: async (uri) => uri,
      openExternal: async (uri) => {
        const url = typeof uri === "string" ? uri : uri.toString(true);
        onLog?.(`[desktop] openExternal -> ${url}`);
        return Boolean(await onOpenMiniBrowser(url));
      },
      clipboard: {
        writeText: async (text) => {
          const s = String(text ?? "");
          if (hasXclip) {
            await execCmd("xclip", ["-selection", "clipboard"], { input: s, timeoutMs: 3000 });
          } else if (hasXsel) {
            await execCmd("xsel", ["--clipboard", "--input"], { input: s, timeoutMs: 3000 });
          }
        },
      },
    },
    workspace: {
      get workspaceFolders() {
        return [makeWorkspaceFolder(currentWorkspaceDir)];
      },
      getWorkspaceFolder(uri) {
        const p = uri?.fsPath || "";
        if (p.startsWith(currentWorkspaceDir)) return makeWorkspaceFolder(currentWorkspaceDir);
        return undefined;
      },
      asRelativePath(uriOrStr) {
        const p = typeof uriOrStr === "string" ? uriOrStr : uriOrStr?.fsPath || "";
        if (p.startsWith(currentWorkspaceDir)) {
          return path.relative(currentWorkspaceDir, p) || path.basename(p);
        }
        return p;
      },
      async findFiles(include, _exclude, maxResults = 80) {
        return walkWorkspaceFiles(currentWorkspaceDir, include, maxResults || 80);
      },
      getConfiguration() {
        return {
          get: (k, defVal) => {
            if (k === "bridgePort" && process.env.ANTIGEM_BRIDGE_PORT) return Number(process.env.ANTIGEM_BRIDGE_PORT);
            if (k === "hubPort" && process.env.ANTIGEM_HUB_PORT) return Number(process.env.ANTIGEM_HUB_PORT);
            if (k === "mcpPort" && process.env.ANTIGEM_MCP_PORT) return Number(process.env.ANTIGEM_MCP_PORT);
            return defVal;
          },
        };
      },
      registerTextDocumentContentProvider(scheme, provider) {
        diffProviders.set(scheme, provider);
        return { dispose: () => diffProviders.delete(scheme) };
      },
      async openTextDocument(opts) {
        const content = String(opts?.content ?? "");
        const ext = opts?.language === "diff" ? ".diff" : ".txt";
        const tmpFile = path.join(os.tmpdir(), `antigem-doc-${Date.now()}${ext}`);
        await fsp.writeFile(tmpFile, content, "utf8");
        return { uri: Uri.file(tmpFile), fileName: tmpFile, getText: () => content };
      },
      fs: {
        async copy(src, dst, opts) {
          await fsp.mkdir(path.dirname(dst.fsPath), { recursive: true });
          await fsp.copyFile(src.fsPath, dst.fsPath, opts?.overwrite ? 0 : fs.constants.COPYFILE_EXCL);
        },
        async writeFile(dst, bytes) {
          await fsp.mkdir(path.dirname(dst.fsPath), { recursive: true });
          await fsp.writeFile(dst.fsPath, bytes);
        },
      },
    },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      tabGroups: { all: [] },
      state: { focused: true },
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      onDidChangeTextEditorSelection: () => ({ dispose() {} }),
      onDidChangeVisibleTextEditors: () => ({ dispose() {} }),
      onDidChangeWindowState: () => ({ dispose() {} }),
      registerUriHandler: () => ({ dispose() {} }),
      createOutputChannel(name) {
        return {
          name,
          appendLine: (line) => onLog?.(`[${name}] ${line}`),
          show: () => {},
          dispose: () => {},
        };
      },
      createTerminal({ name, cwd } = {}) {
        const workDir = cwd || currentWorkspaceDir;
        let exited;
        return {
          name: name || "AntiGem",
          get exitStatus() { return exited; },
          show() {},
          sendText(command) {
            const cmdStr = String(command || "").trim();
            if (!cmdStr) return;
            if (hasTerm) {
              const p = spawn("x-terminal-emulator", ["-e", "bash", "-lc", `cd ${JSON.stringify(workDir)} && ${cmdStr}; exec bash`], {
                detached: true,
                stdio: "ignore",
              });
              p.unref();
            }
          },
          dispose() { exited = { code: 0 }; },
        };
      },
      createWebviewPanel(viewType, title, _col, _opts) {
        return onOpenPanel(viewType, title);
      },
      registerWebviewViewProvider(viewId, provider, options) {
        return onRegisterSidebarProvider(viewId, provider, options);
      },
      async showTextDocument(docOrUri) {
        const p = docOrUri?.uri?.fsPath || docOrUri?.fsPath || String(docOrUri || "");
        if (p) {
          const ch = spawn("xdg-open", [p], { detached: true, stdio: "ignore" });
          ch.unref();
        }
      },
      async showOpenDialog(opts = {}) {
        if (!hasZenity) return undefined;
        const args = ["--file-selection", `--title=${opts.title || (opts.canSelectFolders ? "Select Folder" : "Select File")}`];
        if (opts.canSelectFolders) args.push("--directory");
        if (opts.canSelectMany) args.push("--multiple", "--separator=\n");
        const startDir = opts.defaultUri?.fsPath || currentWorkspaceDir;
        if (startDir && fs.existsSync(startDir)) args.push(`--filename=${startDir}/`);
        const res = await execCmd("zenity", args, { timeoutMs: 120000 });
        if (res.code !== 0 || !res.stdout.trim()) return undefined;
        const picked = res.stdout.trim().split("\n").filter(Boolean).map((p) => Uri.file(p));
        if (opts.canSelectFolders && picked[0]) currentWorkspaceDir = picked[0].fsPath;
        return picked;
      },
      async showSaveDialog(opts = {}) {
        if (!hasZenity) {
          const defPath = opts.defaultUri?.fsPath;
          return defPath ? Uri.file(defPath) : undefined;
        }
        const args = ["--file-selection", "--save", "--confirm-overwrite", "--title=Save File"];
        if (opts.defaultUri?.fsPath) args.push(`--filename=${opts.defaultUri.fsPath}`);
        const res = await execCmd("zenity", args, { timeoutMs: 120000 });
        if (res.code !== 0 || !res.stdout.trim()) return undefined;
        return Uri.file(res.stdout.trim().split("\n")[0]);
      },
      async showInputBox(opts = {}) {
        if (!hasZenity) return opts.value ?? "";
        const args = ["--entry", `--title=AntiGem`, `--text=${opts.prompt || "Enter value"}`];
        if (opts.value) args.push(`--entry-text=${opts.value}`);
        const res = await execCmd("zenity", args, { timeoutMs: 120000 });
        if (res.code !== 0) return undefined;
        return res.stdout.replace(/\r?\n$/, "");
      },
      async showWarningMessage(msg, optsOrBtn, ...buttons) {
        const opts = typeof optsOrBtn === "object" && optsOrBtn !== null ? optsOrBtn : {};
        const btns = typeof optsOrBtn === "string" ? [optsOrBtn, ...buttons] : buttons;
        if (!hasZenity || !btns.length) return btns[0];
        if (btns.length === 1) {
          const res = await execCmd("zenity", ["--question", `--title=AntiGem`, `--text=${msg}`, `--ok-label=${btns[0]}`, "--cancel-label=Cancel"], { timeoutMs: 120000 });
          return res.code === 0 ? btns[0] : undefined;
        }
        const res = await execCmd("zenity", ["--question", `--title=AntiGem`, `--text=${msg}`, `--ok-label=${btns[0]}`, `--cancel-label=${btns[1]}`], { timeoutMs: 120000 });
        return res.code === 0 ? btns[0] : btns[1];
      },
      async showInformationMessage(msg, optsOrBtn, ...buttons) {
        const btns = typeof optsOrBtn === "string" ? [optsOrBtn, ...buttons] : buttons;
        if (hasZenity && btns.length >= 1) {
          const args = ["--question", `--title=AntiGem`, `--text=${msg}`];
          if (btns[0]) args.push(`--ok-label=${btns[0]}`);
          if (btns[1]) args.push(`--cancel-label=${btns[1]}`);
          const res = await execCmd("zenity", args, { timeoutMs: 120000 });
          return res.code === 0 ? btns[0] : (btns[1] || undefined);
        }
        onLog?.(`[info] ${msg}`);
        return undefined;
      },
      async showErrorMessage(msg, ...buttons) {
        onLog?.(`[error] ${msg}`);
        if (hasZenity && buttons.length) {
          const res = await execCmd("zenity", ["--question", `--title=AntiGem Error`, `--text=${msg}`, `--ok-label=${buttons[0]}`], { timeoutMs: 120000 });
          return res.code === 0 ? buttons[0] : undefined;
        }
        return undefined;
      },
      async withProgress(_opts, task) {
        return task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
      },
    },
    commands: {
      registerCommand(id, handler) {
        registeredCommands.set(id, handler);
        return { dispose: () => registeredCommands.delete(id) };
      },
      async executeCommand(id, ...args) {
        if (id === "vscode.diff") {
          const [leftUri, rightUri, title] = args;
          const resolveText = (u) => {
            if (!u) return "";
            if (u.scheme === "file") {
              try { return fs.readFileSync(u.fsPath, "utf8"); } catch { return ""; }
            }
            const prov = diffProviders.get(u.scheme);
            return prov ? prov.provideTextDocumentContent(u) : "";
          };
          const tmpL = path.join(os.tmpdir(), `antigem-diff-l-${Date.now()}.txt`);
          const tmpR = path.join(os.tmpdir(), `antigem-diff-r-${Date.now()}.txt`);
          const tmpPatch = path.join(os.tmpdir(), `antigem-diff-${Date.now()}.diff`);
          await fsp.writeFile(tmpL, String(resolveText(leftUri)), "utf8");
          await fsp.writeFile(tmpR, String(resolveText(rightUri)), "utf8");
          const d = await execCmd("diff", ["-u", "--label", `${title || "before"}`, tmpL, "--label", "checkpoint", tmpR]);
          await fsp.writeFile(tmpPatch, d.stdout || "(No differences)", "utf8");
          try { fs.unlinkSync(tmpL); fs.unlinkSync(tmpR); } catch {}
          const ch = spawn("xdg-open", [tmpPatch], { detached: true, stdio: "ignore" });
          ch.unref();
          return;
        }
        if (id === "vscode.open" || id === "revealInExplorer") {
          const target = args[0]?.fsPath;
          if (target) {
            const ch = spawn("xdg-open", [target], { detached: true, stdio: "ignore" });
            ch.unref();
          }
          return;
        }
        const fn = registeredCommands.get(id);
        if (fn) return fn(...args);
      },
    },
  };

  const context = {
    extensionPath,
    extensionUri: Uri.file(extensionPath),
    extension: { id: "santoshkurmi.antigem-vscode-extension" },
    globalStorageUri: Uri.file(path.join(dataDir, "storage")),
    globalState: new JsonMemento(path.join(dataDir, "state.json")),
    subscriptions: [],
  };

  return { vscodeApi, context, uiPort };
}
