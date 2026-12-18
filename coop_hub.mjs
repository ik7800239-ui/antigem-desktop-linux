/**
 * coop_hub.mjs — Bidirectional Jarvis <-> AntiGem Co-Op Hub & Multi-Agent Orb Engine.
 *
 * Features:
 *   - Shared registry of core 2D agents (Jarvis, Antigravity, Researcher, Coder, Worker)
 *     plus unlimited user-created custom sub-agents persisted in coop_state.json.
 *   - Live API introspection per agent (reads configured provider/model labels safely;
 *     never exposes raw secret API keys).
 *   - Mutual access between AntiGem-Desktop (port 1248) and Jarvis (port 1249).
 *   - "Discuss First, Execute Only on User Approval" workflow state machine:
 *       idle -> discussing -> awaiting_approval -> working -> done
 *   - Live Orb <-> Agent detail packet stream over WebSocket (/coop-ws) for 2D UI.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { acceptWebSocket } from "./vscode_shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ORB_HTML_PATH = path.join(__dirname, "orb_ui.html");
const DEFAULT_JARVIS_DIR = "/home/israil/NEXT  GENEARATION/Mark-LVII-main/Mark-LVII-main";
const JARVIS_PEER_URL = process.env.JARVIS_PEER_URL || "http://127.0.0.1:1249";
const COOP_PORT = Number(process.env.ANTIGEM_COOP_PORT || 1248);

function resolveJarvisRoot() {
  const envRoot = process.env.JARVIS_ROOT;
  if (envRoot && fs.existsSync(path.join(envRoot, "main.py"))) return envRoot;
  if (fs.existsSync(path.join(DEFAULT_JARVIS_DIR, "main.py"))) return DEFAULT_JARVIS_DIR;
  return "";
}

/**
 * Inspect configured APIs safely from Jarvis config/api_keys.json + CLIs.
 * NEVER returns raw api_key strings — only safe boolean configured & display labels.
 */
export function inspectConfiguredApis(cliStatusSnapshot = null) {
  const jarvisRoot = resolveJarvisRoot();
  const apis = [];
  let cfg = {};
  if (jarvisRoot) {
    try {
      const raw = fs.readFileSync(path.join(jarvisRoot, "config", "api_keys.json"), "utf8");
      cfg = JSON.parse(raw) || {};
    } catch {}
  }

  const providers = (cfg && typeof cfg.providers === "object" && cfg.providers) || {};
  const creds = (providers && typeof providers.creds === "object" && providers.creds) || {};

  const addCompat = (id, label, fallbackBase, fallbackModel) => {
    const c = (creds[id] && typeof creds[id] === "object") ? creds[id] : {};
    const hasKey = Boolean((c.api_key && String(c.api_key).trim()) || (id === "openai_compat@gemini" && cfg.gemini_api_key));
    apis.push({
      id,
      label,
      model: String(c.model || fallbackModel),
      baseUrl: String(c.base_url || fallbackBase),
      configured: hasKey,
      kind: "llm",
    });
  };

  addCompat("openai_compat@nvidia", "NVIDIA NIM", "https://integrate.api.nvidia.com/v1", "minimaxai/minimax-m3.1-flash");
  addCompat("openai_compat@openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "deepseek/deepseek-v4-flash");
  addCompat("openai_compat@gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-flash-lite-latest");

  for (const [cid, cval] of Object.entries(creds)) {
    if (["openai_compat@nvidia", "openai_compat@openrouter", "openai_compat@gemini"].includes(cid)) continue;
    if (!cval || typeof cval !== "object") continue;
    apis.push({
      id: cid,
      label: cid.replace(/^openai_compat@/, "").toUpperCase(),
      model: String(cval.model || "custom"),
      baseUrl: String(cval.base_url || "local"),
      configured: Boolean(cval.api_key || String(cval.base_url || "").includes("127.0.0.1") || String(cval.base_url || "").includes("localhost")),
      kind: "llm",
    });
  }

  const hasGeminiLive = Boolean(cfg.gemini_api_key && String(cfg.gemini_api_key).trim().length > 10);
  apis.push({
    id: "gemini_live",
    label: "Gemini Live Voice",
    model: "gemini-3.1-flash-live-preview",
    baseUrl: "generativelanguage.googleapis.com",
    configured: hasGeminiLive,
    kind: "voice+llm",
  });

  const clis = cliStatusSnapshot || {};
  const probeWhich = (cmd) => {
    if (clis[cmd.toUpperCase()]) return clis[cmd.toUpperCase()];
    try {
      const r = spawnSync("which", [cmd], { encoding: "utf8" });
      const found = r.status === 0 && Boolean(r.stdout.trim());
      return { installed: found, path: r.stdout.trim(), version: "" };
    } catch {
      return { installed: false, path: "", version: "" };
    }
  };

  const agy = clis.AGY || probeWhich("agy");
  const claude = clis.CLAUDE || probeWhich("claude");
  const codex = clis.CODEX || probeWhich("codex");
  const opencode = clis.OPENCODE || probeWhich("opencode");

  apis.push({
    id: "antigem_agy",
    label: "AntiGem Bridge / AGY",
    model: agy.version ? `agy ${agy.version}` : "Antigravity IDE CLI",
    baseUrl: "http://127.0.0.1:1244",
    configured: Boolean(agy.installed),
    kind: "agent-cli",
  });
  apis.push({
    id: "claude_cli",
    label: "Claude Code CLI",
    model: claude.version || "claude",
    baseUrl: "local-cli",
    configured: Boolean(claude.installed),
    kind: "agent-cli",
  });
  apis.push({
    id: "codex_cli",
    label: "Codex CLI",
    model: codex.version || "codex",
    baseUrl: "local-cli",
    configured: Boolean(codex.installed),
    kind: "agent-cli",
  });
  apis.push({
    id: "opencode_cli",
    label: "OpenCode CLI",
    model: opencode.version || "opencode",
    baseUrl: "local-cli",
    configured: Boolean(opencode.installed),
    kind: "agent-cli",
  });

  return { apis, jarvisRoot };
}

function defaultAgents(apis) {
  const pick = (id, fbLabel, fbModel) => {
    const found = apis.find((a) => a.id === id);
    return found ? { apiId: found.id, apiLabel: found.label, model: found.model, apiReady: found.configured } : {
      apiId: id, apiLabel: fbLabel, model: fbModel, apiReady: false,
    };
  };
  const live = pick("gemini_live", "Gemini Live Voice", "gemini-3.1-flash-live-preview");
  const agy = pick("antigem_agy", "AntiGem Bridge / AGY", "Antigravity CLI");
  const nv = pick("openai_compat@nvidia", "NVIDIA NIM", "minimaxai/minimax-m3.1-flash");
  const oro = pick("openai_compat@openrouter", "OpenRouter", "deepseek/deepseek-v4-flash");
  const gem = pick("openai_compat@gemini", "Google Gemini", "gemini-flash-lite-latest");

  const activeFallback = (nv.apiReady ? nv : (oro.apiReady ? oro : gem));

  return [
    {
      id: "jarvis",
      name: "Jarvis",
      role: "coordinator",
      builtin: true,
      enabled: true,
      color: "#38bdf8",
      status: "idle",
      detail: "Ready to coordinate & discuss commands",
      progress: 0,
      apiId: live.apiReady ? live.apiId : activeFallback.apiId,
      apiLabel: live.apiReady ? `${live.apiLabel} + Failover` : activeFallback.apiLabel,
      model: live.apiReady ? live.model : activeFallback.model,
      apiReady: live.apiReady || activeFallback.apiReady,
      instructions: "Coordinate user commands, consult AntiGem & sub-agents first, never start execution before user approval.",
      lastOutput: "",
    },
    {
      id: "antigravity",
      name: "Antigravity",
      role: "antigravity",
      builtin: true,
      enabled: true,
      color: "#a855f7",
      status: "idle",
      detail: "Connected via AntiGem Host (1244/1248)",
      progress: 0,
      apiId: agy.apiId,
      apiLabel: agy.apiLabel,
      model: agy.model,
      apiReady: agy.apiReady,
      instructions: "Architecture, workspace edits, multi-file debugging & AntiGem IDE operations.",
      lastOutput: "",
    },
    {
      id: "antigem_coder",
      name: "AntiGem Coder",
      role: "coder",
      builtin: true,
      enabled: true,
      color: "#22d3ee",
      status: "idle",
      detail: "AntiGem Workspace, UI, Web & Game Coder",
      progress: 0,
      apiId: agy.apiReady ? agy.apiId : (oro.apiReady ? oro.apiId : activeFallback.apiId),
      apiLabel: agy.apiReady ? `${agy.apiLabel} (Web/Games)` : (oro.apiReady ? oro.apiLabel : activeFallback.apiLabel),
      model: agy.apiReady ? agy.model : (oro.apiReady ? oro.model : activeFallback.model),
      apiReady: agy.apiReady || oro.apiReady || activeFallback.apiReady,
      instructions: "Build websites, apps, 2D/3D games, Ad-ready layouts & AntiGem workspace projects with Live Preview.",
      lastOutput: "",
    },
    {
      id: "jarvis_coder",
      name: "Jarvis Coder",
      role: "coder",
      builtin: true,
      enabled: true,
      color: "#10b981",
      status: "idle",
      detail: "JARVIS Native Python, OS Tools & Backend Coder",
      progress: 0,
      apiId: oro.apiReady ? oro.apiId : (nv.apiReady ? nv.apiId : activeFallback.apiId),
      apiLabel: oro.apiReady ? `${oro.apiLabel} (Jarvis)` : (nv.apiReady ? nv.apiLabel : activeFallback.apiLabel),
      model: oro.apiReady ? oro.model : (nv.apiReady ? nv.model : activeFallback.model),
      apiReady: oro.apiReady || nv.apiReady || activeFallback.apiReady,
      instructions: "Write JARVIS plugins, Python automation, game logic, backend APIs & verified system scripts.",
      lastOutput: "",
    },
    {
      id: "researcher",
      name: "Researcher",
      role: "researcher",
      builtin: true,
      enabled: true,
      color: "#f59e0b",
      status: "idle",
      detail: "Standing by for codebase & web research",
      progress: 0,
      apiId: oro.apiReady ? oro.apiId : gem.apiId,
      apiLabel: oro.apiReady ? oro.apiLabel : gem.apiLabel,
      model: oro.apiReady ? oro.model : gem.model,
      apiReady: oro.apiReady || gem.apiReady,
      instructions: "Gather facts, inspect files/APIs, verify assumptions before coding starts.",
      lastOutput: "",
    },
    {
      id: "worker",
      name: "Worker",
      role: "worker",
      builtin: true,
      enabled: true,
      color: "#ec4899",
      status: "idle",
      detail: "Standing by for automation & OS tasks",
      progress: 0,
      apiId: gem.apiReady ? gem.apiId : activeFallback.apiId,
      apiLabel: gem.apiReady ? gem.apiLabel : activeFallback.apiLabel,
      model: gem.apiReady ? gem.model : activeFallback.model,
      apiReady: gem.apiReady || activeFallback.apiReady,
      instructions: "Execute background checks, builds, shortcuts & system actions cleanly.",
      lastOutput: "",
    },
  ];
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ac.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } catch (e) {
    return { ok: false, status: 0, error: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

export function createCoopHub({
  dataDir = path.join(os.homedir(), ".local", "share", "antigem-desktop"),
  workspaceDir = os.homedir(),
  onLog = () => {},
  getCliStatus = null,
  onPreview = null,
  getUiPort = () => COOP_PORT || 1248,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const statePath = path.join(dataDir, "coop_state.json");
  const wsClients = new Set();
  const orbHtmlCache = { text: null };

  const initApis = inspectConfiguredApis();
  let state = {
    version: 1,
    orb: {
      mode: "idle", // idle | discussing | awaiting_approval | working | done | error
      headline: "Jarvis ↔ AntiGem Co-Op Ready",
      activeCommand: "",
      pendingApproval: false,
      discussBeforeStart: true,
      planSteps: [],
      updatedAt: Date.now(),
    },
    preview: {
      url: "",
      title: "",
      autoOpenBrowser: false,
      updatedAt: 0,
    },
    apis: initApis.apis,
    agents: defaultAgents(initApis.apis),
    discussions: [],
    flows: [],
    peer: {
      jarvisOnline: false,
      jarvisUrl: JARVIS_PEER_URL,
      antigemOnline: true,
      coopPort: COOP_PORT,
      lastChecked: 0,
    },
  };

  // Restore saved agents (preserving custom sub-agents & API selections) cleanly
  try {
    if (fs.existsSync(statePath)) {
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (saved && Array.isArray(saved.agents) && saved.agents.length) {
        const apiById = new Map(initApis.apis.map((a) => [a.id, a]));
        const defaultsById = new Map(state.agents.map((a) => [a.id, a]));
        const merged = [];
        for (const a of saved.agents) {
          if (!a || !a.id) continue;
          if (a.id === "coder") continue; // Migrate single legacy Coder into separate AntiGem Coder & Jarvis Coder
          const apiInfo = apiById.get(a.apiId);
          merged.push({
            ...(defaultsById.get(a.id) || {}),
            ...a,
            status: "idle",
            progress: 0,
            detail: a.builtin ? (defaultsById.get(a.id)?.detail || "Ready") : "Custom Sub-Agent Ready",
            apiReady: apiInfo ? apiInfo.configured : Boolean(a.apiReady),
            apiLabel: apiInfo ? apiInfo.label : (a.apiLabel || a.apiId || "Custom API"),
            model: a.model || (apiInfo ? apiInfo.model : ""),
          });
        }
        for (const def of state.agents) {
          if (!merged.some((m) => m.id === def.id)) merged.push(def);
        }
        state.agents = merged;
      }
      if (saved?.orb?.discussBeforeStart !== undefined) {
        state.orb.discussBeforeStart = Boolean(saved.orb.discussBeforeStart);
      }
      if (saved?.preview && typeof saved.preview === "object") {
        state.preview = {
          url: String(saved.preview.url || ""),
          title: String(saved.preview.title || ""),
          autoOpenBrowser: Boolean(saved.preview.autoOpenBrowser),
          updatedAt: Number(saved.preview.updatedAt || 0),
        };
      }
      if (Array.isArray(saved?.discussions)) {
        state.discussions = saved.discussions.slice(-60);
      }
    }
  } catch (e) {
    onLog(`[coop] state restore warning: ${e}`);
  }

  const persistState = () => {
    try {
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        version: state.version,
        orb: state.orb,
        preview: state.preview,
        agents: state.agents,
        discussions: state.discussions.slice(-60),
      }, null, 2), "utf8");
      fs.renameSync(tmp, statePath);
    } catch {}
  };

  const pruneFlows = () => {
    const cutoff = Date.now() - 8000;
    state.flows = state.flows.filter((f) => f.ts >= cutoff).slice(-40);
  };

  const broadcast = () => {
    pruneFlows();
    const payload = { type: "coop_state", state: getPublicState() };
    for (const ws of [...wsClients]) {
      if (ws.closed) {
        wsClients.delete(ws);
        continue;
      }
      ws.send(payload);
    }
  };

  const emitFlow = (from, to, label, kind = "detail") => {
    state.flows.push({
      id: `fl_${crypto.randomBytes(4).toString("hex")}`,
      from,
      to,
      label: String(label || "").slice(0, 80),
      kind,
      ts: Date.now(),
    });
    pruneFlows();
    broadcast();
  };

  const addDiscussion = (speaker, role, text, kind = "note", meta = {}) => {
    state.discussions.push({
      id: `d_${crypto.randomBytes(4).toString("hex")}`,
      speaker,
      role,
      text: String(text || ""),
      kind,
      meta,
      ts: Date.now(),
    });
    if (state.discussions.length > 80) state.discussions = state.discussions.slice(-80);
    persistState();
    broadcast();
  };

  const setAgentState = (agentId, patch) => {
    const idx = state.agents.findIndex((a) => a.id === agentId);
    if (idx < 0) return null;
    state.agents[idx] = { ...state.agents[idx], ...patch };
    persistState();
    broadcast();
    return state.agents[idx];
  };

  const refreshApis = async () => {
    let cliSnap = null;
    if (typeof getCliStatus === "function") {
      try { cliSnap = await Promise.resolve(getCliStatus()); } catch {}
    }
    const { apis } = inspectConfiguredApis(cliSnap);
    state.apis = apis;
    const apiMap = new Map(apis.map((a) => [a.id, a]));
    state.agents = state.agents.map((ag) => {
      const api = apiMap.get(ag.apiId);
      if (!api) return ag;
      return {
        ...ag,
        apiReady: api.configured,
        apiLabel: api.label,
        model: ag.model || api.model,
      };
    });
    const peerRes = await fetchJsonWithTimeout(`${JARVIS_PEER_URL}/api/jarvis/health`, {}, 1200);
    state.peer.jarvisOnline = Boolean(peerRes.ok && peerRes.json?.ok);
    state.peer.lastChecked = Date.now();
    broadcast();
    return getPublicState();
  };

  function getPublicState() {
    pruneFlows();
    return {
      orb: state.orb,
      preview: state.preview,
      apis: state.apis,
      agents: state.agents,
      discussions: state.discussions,
      flows: state.flows,
      peer: state.peer,
      workspaceDir,
    };
  }

  function extractPreviewUrl(text) {
    const raw = String(text || "");
    if (!raw.trim()) return "";
    // 1. Prefer local HTTP preview servers (AntiGem 1247, Vite 5173, React/Next 3000, etc.)
    const httpMatches = raw.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+[^\s"'<>)\]]*/gi) || [];
    for (const m of httpMatches) {
      try {
        const u = new URL(m.replace(/[.,;!?]+$/, ""));
        const port = u.port || "80";
        if (["1244", "1245", "1246", "1248", "1249"].includes(port) && !u.pathname.includes("/workspace-preview")) {
          continue;
        }
        return u.toString();
      } catch {}
    }
    // 2. Detect file:// URLs pointing to HTML
    const fileMatch = raw.match(/file:\/\/[^\s"'<>)\]]+\.html?/i);
    if (fileMatch) {
      try {
        const fp = decodeURIComponent(new URL(fileMatch[0]).pathname);
        if (fs.existsSync(fp)) {
          const uiPort = Number(getUiPort?.() || COOP_PORT || 1248);
          return `http://127.0.0.1:${uiPort}/workspace-preview?file=${encodeURIComponent(fp)}`;
        }
      } catch {}
    }
    // 3. Detect quoted or unquoted filesystem .html path mentioned in output
    const htmlMatches = [
      ...Array.from(raw.matchAll(/["']([^"'\n]+\.html?)["']/gi), (m) => m[1]),
      ...(raw.match(/(?:\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\.html?\b/gi) || []),
    ];
    for (const candidate of htmlMatches) {
      const clean = candidate.trim();
      const abs = path.isAbsolute(clean) ? clean : path.resolve(workspaceDir, clean);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const uiPort = Number(getUiPort?.() || COOP_PORT || 1248);
        return `http://127.0.0.1:${uiPort}/workspace-preview?file=${encodeURIComponent(abs)}`;
      }
    }
    return "";
  }

  function setPreview(patch = {}, { trigger = true } = {}) {
    const prevUrl = state.preview.url;
    const nextUrl = patch.url !== undefined ? String(patch.url || "").trim() : prevUrl;
    const nextTitle = patch.title !== undefined ? String(patch.title || "").trim() : state.preview.title;
    const nextAuto = patch.autoOpenBrowser !== undefined ? Boolean(patch.autoOpenBrowser) : state.preview.autoOpenBrowser;

    state.preview = {
      url: nextUrl,
      title: nextTitle || (nextUrl ? "Live Build Preview" : ""),
      autoOpenBrowser: nextAuto,
      updatedAt: nextUrl ? Date.now() : state.preview.updatedAt,
    };
    if (nextUrl) {
      emitFlow("coder", "orb", `Preview: ${state.preview.title}`, "preview");
      if (nextUrl !== prevUrl) {
        addDiscussion("Preview Browser", "antigravity", `Live Preview Ready: ${nextUrl}`, "preview", { previewUrl: nextUrl });
      }
    }
    persistState();
    broadcast();
    if (trigger && nextUrl && typeof onPreview === "function") {
      try {
        onPreview({
          url: nextUrl,
          title: state.preview.title,
          autoOpenBrowser: nextAuto,
          openExternal: Boolean(patch.openExternal || nextAuto),
        });
      } catch {}
    }
    return getPublicState();
  }

  function addAgent(payload = {}) {
    const name = String(payload.name || "").trim();
    if (!name) throw new Error("Agent name is required");
    const role = String(payload.role || "worker").trim().toLowerCase() || "worker";
    const apiId = String(payload.apiId || "openai_compat@nvidia").trim();
    const apiMeta = state.apis.find((a) => a.id === apiId);
    const idBase = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "agent";
    let id = idBase;
    let n = 2;
    while (state.agents.some((a) => a.id === id)) {
      id = `${idBase}_${n++}`;
    }
    const palette = {
      worker: "#ec4899",
      researcher: "#f59e0b",
      coder: "#10b981",
      antigravity: "#a855f7",
      coordinator: "#38bdf8",
      qa: "#06b6d4",
      custom: "#6366f1",
    };
    const agent = {
      id,
      name,
      role,
      builtin: false,
      enabled: payload.enabled !== false,
      color: String(payload.color || palette[role] || palette.custom),
      status: "idle",
      detail: `Sub-Agent ready (${apiMeta ? apiMeta.label : apiId})`,
      progress: 0,
      apiId,
      apiLabel: String(payload.apiLabel || apiMeta?.label || apiId),
      model: String(payload.model || apiMeta?.model || ""),
      apiReady: apiMeta ? apiMeta.configured : true,
      instructions: String(payload.instructions || `Act as specialized ${role} sub-agent.`),
      lastOutput: "",
    };
    state.agents.push(agent);
    emitFlow("orb", agent.id, `Registered + API: ${agent.apiLabel}`, "api");
    addDiscussion("Orb System", "coordinator", `Added sub-agent "${agent.name}" [${agent.role}] using ${agent.apiLabel} (${agent.model || "default"})`, "system");
    persistState();
    broadcast();
    return agent;
  }

  function updateAgent(id, patch = {}) {
    const idx = state.agents.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const prev = state.agents[idx];
    const nextApiId = patch.apiId !== undefined ? String(patch.apiId) : prev.apiId;
    const apiMeta = state.apis.find((a) => a.id === nextApiId);
    const updated = {
      ...prev,
      ...(patch.name !== undefined ? { name: String(patch.name).trim() || prev.name } : {}),
      ...(patch.role !== undefined ? { role: String(patch.role).trim().toLowerCase() || prev.role } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.color !== undefined ? { color: String(patch.color) } : {}),
      ...(patch.instructions !== undefined ? { instructions: String(patch.instructions) } : {}),
      apiId: nextApiId,
      apiLabel: patch.apiLabel || apiMeta?.label || prev.apiLabel,
      model: patch.model !== undefined ? String(patch.model) : (patch.apiId !== undefined && apiMeta ? apiMeta.model : prev.model),
      apiReady: apiMeta ? apiMeta.configured : prev.apiReady,
    };
    state.agents[idx] = updated;
    emitFlow("orb", id, `API updated: ${updated.apiLabel}`, "api");
    persistState();
    broadcast();
    return updated;
  }

  function removeAgent(id) {
    const target = state.agents.find((a) => a.id === id);
    if (!target || target.builtin) return false;
    state.agents = state.agents.filter((a) => a.id !== id);
    addDiscussion("Orb System", "coordinator", `Removed custom sub-agent "${target.name}"`, "system");
    persistState();
    broadcast();
    return true;
  }

  async function submitCommand({ command, source = "user", autoStart = false } = {}) {
    const cmd = String(command || "").trim();
    if (!cmd) throw new Error("Command cannot be empty");

    state.orb.mode = "discussing";
    state.orb.activeCommand = cmd;
    state.orb.pendingApproval = false;
    state.orb.headline = "Discussing with Jarvis, AntiGem & Sub-Agents…";
    state.orb.updatedAt = Date.now();
    state.orb.planSteps = [];
    addDiscussion(`User (${source})`, "user", cmd, "command");

    const enabledAgents = state.agents.filter((a) => a.enabled);
    for (const ag of enabledAgents) {
      setAgentState(ag.id, { status: "discussing", progress: 25, detail: "Reviewing command…" });
      emitFlow("orb", ag.id, `Brief -> ${ag.name}`, "discuss");
    }

    // 1. Ask Jarvis Peer (if live) for Jarvis perspective + tool readiness
    let jarvisOpinion = "";
    const jRes = await fetchJsonWithTimeout(`${JARVIS_PEER_URL}/api/jarvis/discuss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: cmd, workspaceDir, agents: enabledAgents }),
    }, 8000);

    if (jRes.ok && jRes.json?.ok) {
      state.peer.jarvisOnline = true;
      jarvisOpinion = String(jRes.json.opinion || "");
      const jAgent = state.agents.find((a) => a.id === "jarvis");
      emitFlow("jarvis", "orb", "Jarvis plan ready", "plan");
      setAgentState("jarvis", { status: "awaiting_approval", progress: 50, detail: "Plan submitted — waiting approval" });
      addDiscussion("Jarvis", "coordinator", jarvisOpinion || "Jarvis analyzed tools & workspace readiness.", "discuss", {
        api: jAgent?.apiLabel, model: jAgent?.model,
      });
    } else {
      state.peer.jarvisOnline = false;
      const fallbackPlan = `Jarvis offline standby: can route through AntiGem + configured APIs once started.`;
      addDiscussion("Jarvis (Local)", "coordinator", fallbackPlan, "discuss");
      setAgentState("jarvis", { status: "awaiting_approval", progress: 40, detail: "Standby — waiting Start" });
    }

    // 2. Gather AntiGem + Sub-Agent roles & API readiness in read-only planning pass
    const steps = [];
    for (const ag of enabledAgents) {
      if (ag.id === "jarvis") continue;
      let roleSummary = "";
      if (ag.role === "antigravity") {
        roleSummary = `AntiGem ready via ${ag.apiLabel} (${ag.model || "AGY"}) on ${path.basename(workspaceDir)}. Will verify workspace files & build safely after approval.`;
      } else if (ag.role === "researcher") {
        roleSummary = `Researcher queued via ${ag.apiLabel} (${ag.model || "auto"}): gather requirements, APIs & edge cases before edits.`;
      } else if (ag.id === "antigem_coder") {
        roleSummary = `AntiGem Coder queued via ${ag.apiLabel} (${ag.model || "auto"}): UI, web/app/game build, ad-ready pages & Live Preview.`;
      } else if (ag.id === "jarvis_coder") {
        roleSummary = `Jarvis Coder queued via ${ag.apiLabel} (${ag.model || "auto"}): JARVIS Python modules, automation, APIs & test verification.`;
      } else if (ag.role === "coder") {
        roleSummary = `${ag.name} queued via ${ag.apiLabel} (${ag.model || "auto"}): draft clean modules & verify.`;
      } else if (ag.role === "worker") {
        roleSummary = `Worker queued via ${ag.apiLabel} (${ag.model || "auto"}): run checks, package & wire desktop actions.`;
      } else {
        roleSummary = `${ag.name} (${ag.role}) ready via ${ag.apiLabel} (${ag.model || "auto"}): ${ag.instructions.slice(0, 90)}`;
      }
      steps.push({
        id: `step_${steps.length + 1}`,
        agentId: ag.id,
        agentName: ag.name,
        apiLabel: ag.apiLabel,
        model: ag.model,
        summary: roleSummary,
        status: "planned",
      });
      emitFlow(ag.id, "orb", `${ag.name} plan ready`, "plan");
      setAgentState(ag.id, { status: "awaiting_approval", progress: 50, detail: `Planned (${ag.apiLabel}) — paused for Start` });
      addDiscussion(ag.name, ag.role, roleSummary, "plan", { api: ag.apiLabel, model: ag.model });
    }

    state.orb.planSteps = steps;
    state.orb.mode = "awaiting_approval";
    state.orb.pendingApproval = true;
    state.orb.headline = "Discussed! Waiting for your START command…";
    state.orb.updatedAt = Date.now();
    persistState();
    broadcast();

    if (autoStart || !state.orb.discussBeforeStart) {
      return approveCommand({ approvedBy: "auto" });
    }
    return getPublicState();
  }

  async function approveCommand({ approvedBy = "user" } = {}) {
    if (!state.orb.activeCommand) {
      throw new Error("No discussed command waiting to start.");
    }
    const cmd = state.orb.activeCommand;
    state.orb.mode = "working";
    state.orb.pendingApproval = false;
    state.orb.headline = `Executing (${approvedBy}): ${cmd.slice(0, 60)}`;
    state.orb.updatedAt = Date.now();
    addDiscussion(`User`, "user", `APPROVED & STARTED (${approvedBy}): "${cmd}"`, "approve");
    emitFlow("orb", "jarvis", "START APPROVED", "work");
    broadcast();

    const runAsync = async () => {
      try {
        for (const step of state.orb.planSteps) {
          step.status = "working";
          setAgentState(step.agentId, { status: "working", progress: 65, detail: `Running via ${step.apiLabel}…` });
          emitFlow("orb", step.agentId, `Dispatching task`, "work");
        }

        // Delegate unified execution to Jarvis Peer if online
        if (state.peer.jarvisOnline) {
          emitFlow("orb", "jarvis", "Executing coordinated workflow", "work");
          setAgentState("jarvis", { status: "working", progress: 75, detail: "Coordinating execution…" });
          const exRes = await fetchJsonWithTimeout(`${JARVIS_PEER_URL}/api/jarvis/execute`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              command: cmd,
              workspaceDir,
              agents: state.agents.filter((a) => a.enabled),
              planSteps: state.orb.planSteps,
            }),
          }, 180000);

          if (exRes.ok && exRes.json?.ok) {
            const reply = String(exRes.json.result || "Completed via Jarvis + Sub-Agents.");
            addDiscussion("Jarvis Execution", "coordinator", reply, "result");
            setAgentState("jarvis", { status: "done", progress: 100, detail: "Execution complete", lastOutput: reply });
            emitFlow("jarvis", "orb", "Execution finished", "result");
            const previewUrl = String(exRes.json.previewUrl || "").trim() || extractPreviewUrl(reply);
            if (previewUrl) {
              setPreview({ url: previewUrl, title: state.orb.activeCommand.slice(0, 48) || "Build Preview" });
            }
          } else {
            const msg = String(exRes.json?.error || exRes.error || "Jarvis execute returned non-200");
            addDiscussion("Jarvis Execution", "coordinator", `Notice: ${msg}`, "error");
            setAgentState("jarvis", { status: "idle", progress: 0, detail: msg.slice(0, 80) });
          }
        } else {
          addDiscussion("AntiGem Host", "antigravity", `Command "${cmd}" started inside AntiGem Workspace (${workspaceDir}). Open a chat or connect Jarvis Peer for voice orchestration.`, "result");
        }

        for (const step of state.orb.planSteps) {
          step.status = "done";
          setAgentState(step.agentId, {
            status: "done",
            progress: 100,
            detail: `Done (${step.apiLabel})`,
            lastOutput: step.summary,
          });
          emitFlow(step.agentId, "orb", `${step.agentName} completed`, "result");
        }

        state.orb.mode = "done";
        state.orb.headline = "Execution complete! Ready for next command.";
        state.orb.updatedAt = Date.now();
        persistState();
        broadcast();
      } catch (err) {
        state.orb.mode = "error";
        state.orb.headline = `Error: ${err?.message || err}`;
        persistState();
        broadcast();
      }
    };

    void runAsync();
    return getPublicState();
  }

  function rejectCommand({ reason = "Paused by user" } = {}) {
    state.orb.mode = "idle";
    state.orb.pendingApproval = false;
    state.orb.headline = `Paused: ${reason}`;
    state.orb.updatedAt = Date.now();
    for (const ag of state.agents) {
      setAgentState(ag.id, { status: "idle", progress: 0, detail: "Waiting for next command" });
    }
    addDiscussion("User", "user", `CANCELLED / HOLD: ${reason}`, "system");
    persistState();
    broadcast();
    return getPublicState();
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw.trim()) return {};
    return JSON.parse(raw);
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  async function handleHttp(req, res) {
    const parsed = new URL(req.url || "/", `http://127.0.0.1:${COOP_PORT}`);
    const p = parsed.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      });
      res.end();
      return true;
    }

    if (p === "/orb" || p === "/orb/") {
      if (!orbHtmlCache.text || process.env.ANTIGEM_DEV_RELOAD === "1") {
        orbHtmlCache.text = await fsp.readFile(ORB_HTML_PATH, "utf8");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(orbHtmlCache.text);
      return true;
    }

    if (p === "/api/coop/state" && req.method === "GET") {
      await refreshApis();
      sendJson(res, 200, { ok: true, state: getPublicState() });
      return true;
    }

    if (p === "/api/coop/event" && req.method === "POST") {
      const body = await readBody(req);
      if (body.from || body.to) emitFlow(body.from || "orb", body.to || "orb", body.label || body.detail || "", body.kind || "detail");
      if (body.agentId && body.patch) setAgentState(body.agentId, body.patch);
      if (body.discussion?.text) addDiscussion(body.discussion.speaker || "Agent", body.discussion.role || "worker", body.discussion.text, body.discussion.kind || "note");
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (p === "/api/coop/command" && req.method === "POST") {
      const body = await readBody(req);
      const next = await submitCommand(body);
      sendJson(res, 200, { ok: true, state: next });
      return true;
    }

    if (p === "/api/coop/approve" && req.method === "POST") {
      const body = await readBody(req);
      const next = await approveCommand(body);
      sendJson(res, 200, { ok: true, state: next });
      return true;
    }

    if (p === "/api/coop/reject" && req.method === "POST") {
      const body = await readBody(req);
      const next = rejectCommand(body);
      sendJson(res, 200, { ok: true, state: next });
      return true;
    }

    if (p === "/api/coop/preview" && req.method === "GET") {
      sendJson(res, 200, { ok: true, preview: state.preview, state: getPublicState() });
      return true;
    }

    if (p === "/api/coop/preview" && req.method === "POST") {
      const body = await readBody(req);
      let url = String(body.url || "").trim();
      if (!url && body.text) url = extractPreviewUrl(body.text);
      const next = setPreview(
        {
          ...(url ? { url } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.autoOpenBrowser !== undefined ? { autoOpenBrowser: body.autoOpenBrowser } : {}),
          ...(body.openExternal !== undefined ? { openExternal: body.openExternal } : {}),
        },
        { trigger: body.trigger !== false && Boolean(url || body.openExternal) }
      );
      sendJson(res, 200, { ok: true, preview: next.preview, state: next });
      return true;
    }

    if (p === "/api/coop/settings" && req.method === "POST") {
      const body = await readBody(req);
      if (body.discussBeforeStart !== undefined) {
        state.orb.discussBeforeStart = Boolean(body.discussBeforeStart);
      }
      if (body.autoOpenBrowser !== undefined) {
        state.preview.autoOpenBrowser = Boolean(body.autoOpenBrowser);
      }
      persistState();
      broadcast();
      sendJson(res, 200, { ok: true, state: getPublicState() });
      return true;
    }

    if (p === "/api/coop/agents" && req.method === "POST") {
      const body = await readBody(req);
      const agent = addAgent(body);
      sendJson(res, 200, { ok: true, agent, state: getPublicState() });
      return true;
    }

    if (p.startsWith("/api/coop/agents/")) {
      const agentId = decodeURIComponent(p.slice("/api/coop/agents/".length));
      if (req.method === "PATCH") {
        const body = await readBody(req);
        const updated = updateAgent(agentId, body);
        if (!updated) {
          sendJson(res, 404, { ok: false, error: "Agent not found" });
          return true;
        }
        sendJson(res, 200, { ok: true, agent: updated, state: getPublicState() });
        return true;
      }
      if (req.method === "DELETE") {
        const removed = removeAgent(agentId);
        if (!removed) {
          sendJson(res, 400, { ok: false, error: "Built-in core agents cannot be deleted (disable them instead) or agent not found." });
          return true;
        }
        sendJson(res, 200, { ok: true, state: getPublicState() });
        return true;
      }
    }

    async function invokeJarvisPower(power, params = {}, approved = false) {
      const peer = await fetchJsonWithTimeout(
        `${JARVIS_PEER_URL}/api/jarvis/power`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ power, params, approved: Boolean(approved) }),
        },
        12000,
      );
      if (peer.ok && peer.json) {
        return { status: peer.status || 200, data: peer.json };
      }
      const mcpPy = path.resolve(__dirname, "..", "Mark-LVII-main", "Mark-LVII-main", "core", "jarvis_powers_mcp.py");
      const cliArgs = [mcpPy, power, JSON.stringify(params || {})];
      if (approved) cliArgs.push("--approve");
      const cliRes = await new Promise((resolve) => {
        execFile("python3", cliArgs, { timeout: 25000 }, (_err, stdout, stderr) => {
          try {
            resolve(JSON.parse(stdout || "{}"));
          } catch {
            resolve({ ok: false, error: (stderr || stdout || "jarvis_powers fallback failed").trim() });
          }
        });
      });
      return { status: cliRes.ok ? 200 : (cliRes.needs_permission ? 403 : 400), data: cliRes };
    }

    if (p === "/api/jarvis/power" && req.method === "POST") {
      const body = await readBody(req);
      const power = String(body.power || body.name || "").trim();
      const params = body.params || body.arguments || {};
      const approved = Boolean(body.approved);
      if (!power) {
        sendJson(res, 400, { ok: false, error: "power is required" });
        return true;
      }
      const out = await invokeJarvisPower(power, params, approved);
      sendJson(res, out.status, out.data);
      return true;
    }

    // Minimal Streamable JSON-RPC MCP endpoint so Jarvis / external tools can call Co-Op & AntiGem cleanly
    if (p === "/mcp" && req.method === "POST") {
      const rpc = await readBody(req);
      const id = rpc.id ?? null;
      const method = rpc.method;
      if (method === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: "2024-11-05", serverInfo: { name: "antigem-jarvis-coop", version: "1.0.0" }, capabilities: { tools: {} } },
        });
        return true;
      }
      if (method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              { name: "coop_discuss", description: "Propose a command for Jarvis + AntiGem + Sub-Agents to discuss before user starts work.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
              { name: "coop_approve", description: "Start execution of the discussed pending command.", inputSchema: { type: "object", properties: {} } },
              { name: "coop_add_subagent", description: "Add a custom 2D sub-agent with API binding.", inputSchema: { type: "object", properties: { name: { type: "string" }, role: { type: "string" }, apiId: { type: "string" }, model: { type: "string" }, instructions: { type: "string" } }, required: ["name"] } },
              { name: "coop_state", description: "Inspect all 2D agents, attached APIs, and Orb discussion state.", inputSchema: { type: "object", properties: {} } },
              { name: "jarvis_power", description: "Invoke JARVIS hands/screen/browser/voice/deploy tools with two-tier permissions.", inputSchema: { type: "object", properties: { power: { type: "string" }, params: { type: "object" }, approved: { type: "boolean" } }, required: ["power"] } },
            ],
          },
        });
        return true;
      }
      if (method === "tools/call") {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        let out;
        if (name === "coop_discuss") out = await submitCommand({ command: args.command, source: "mcp" });
        else if (name === "coop_approve") out = await approveCommand({ approvedBy: "mcp" });
        else if (name === "coop_add_subagent") out = addAgent(args);
        else if (name === "jarvis_power") {
          const outRes = await invokeJarvisPower(args.power, args.params || {}, Boolean(args.approved));
          out = outRes.data;
        }
        else out = await refreshApis();
        sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
        return true;
      }
    }

    return false;
  }

  function handleUpgrade(req, socket, head) {
    const parsed = new URL(req.url || "/", `http://127.0.0.1:${COOP_PORT}`);
    if (parsed.pathname !== "/coop-ws") return false;
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return true;
    wsClients.add(ws);
    ws.onClose = () => wsClients.delete(ws);
    ws.send({ type: "coop_state", state: getPublicState() });
    return true;
  }

  // Dedicated fixed port server (1248) so Jarvis always reaches AntiGem-Desktop at known URL
  let dedicatedServer = null;
  const startDedicatedServer = () => new Promise((resolve) => {
    if (COOP_PORT <= 0) {
      resolve(0);
      return;
    }
    const srv = http.createServer(async (req, res) => {
      try {
        const handled = await handleHttp(req, res);
        if (!handled) {
          res.writeHead(404).end("Not found");
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e) });
      }
    });
    srv.on("upgrade", (req, socket, head) => {
      if (!handleUpgrade(req, socket, head)) socket.destroy();
    });
    srv.once("error", (err) => {
      onLog(`[coop] port ${COOP_PORT} busy (${err.code || err}); Co-Op routes remain mounted on primary UI port.`);
      resolve(0);
    });
    srv.listen(COOP_PORT, "127.0.0.1", () => {
      dedicatedServer = srv;
      const actualPort = srv.address().port;
      state.peer.coopPort = actualPort;
      onLog(`[coop] Jarvis <-> AntiGem Co-Op Hub listening on http://127.0.0.1:${actualPort}`);
      resolve(actualPort);
    });
  });

  const stop = () => {
    for (const ws of [...wsClients]) ws.close();
    wsClients.clear();
    try { dedicatedServer?.close(); } catch {}
    try { dedicatedServer?.closeAllConnections?.(); } catch {}
    dedicatedServer = null;
  };

  return {
    handleHttp,
    handleUpgrade,
    startDedicatedServer,
    refreshApis,
    submitCommand,
    approveCommand,
    rejectCommand,
    addAgent,
    updateAgent,
    removeAgent,
    setPreview,
    extractPreviewUrl,
    getState: getPublicState,
    stop,
  };
}
