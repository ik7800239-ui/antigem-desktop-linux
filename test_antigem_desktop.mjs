/**
 * test_antigem_desktop.mjs — Integration & unit tests for AntiGem Linux Desktop App.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { JsonMemento, Range, Uri } from "./vscode_shim.mjs";
import { MAX_CHAT_WINDOW, sanitizeWebviewMessage, sanitizeWebviewText, startAntiGemDesktop } from "./antigem_desktop.mjs";

function connectTestWs(port, query = "") {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: `/ws${query}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    req.on("upgrade", (_res, socket, head) => {
      let buf = head || Buffer.alloc(0);
      const messages = [];
      const waiters = [];
      const parse = () => {
        while (buf.length >= 2) {
          const b1 = buf[1];
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          const parsed = JSON.parse(payload.toString("utf8"));
          messages.push(parsed);
          while (waiters.length) {
            const w = waiters.shift();
            w(parsed);
          }
        }
      };
      socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        parse();
      });
      const send = (obj) => {
        const data = Buffer.from(JSON.stringify(obj), "utf8");
        const mask = crypto.randomBytes(4);
        let headBuf;
        if (data.length < 126) {
          headBuf = Buffer.from([0x81, 0x80 | data.length]);
        } else {
          headBuf = Buffer.alloc(4);
          headBuf[0] = 0x81;
          headBuf[1] = 0x80 | 126;
          headBuf.writeUInt16BE(data.length, 2);
        }
        const masked = Buffer.allocUnsafe(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
        socket.write(Buffer.concat([headBuf, mask, masked]));
      };
      const nextMessage = (predicate, timeoutMs = 4000) => new Promise((res, rej) => {
        for (const m of messages) {
          if (predicate(m)) { res(m); return; }
        }
        const timer = setTimeout(() => rej(new Error("Timed out waiting for WS message")), timeoutMs);
        const check = (m) => {
          if (predicate(m)) {
            clearTimeout(timer);
            res(m);
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
      parse();
      resolve({ socket, send, nextMessage, messages });
    });
    req.on("error", reject);
    req.end();
  });
}

async function run() {
  // 1. Test Uri & Range & JsonMemento primitives
  const u1 = Uri.file("/tmp/demo/file.txt");
  assert.equal(u1.scheme, "file");
  assert.equal(u1.fsPath, "/tmp/demo/file.txt");
  const u2 = Uri.joinPath(u1, "..", "other.ts");
  assert.equal(u2.fsPath, "/tmp/demo/other.ts");
  const r = new Range(1, 0, 5, 10);
  assert.equal(r.start.line, 1);
  assert.equal(r.end.character, 10);

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "antigem-desktop-test-"));
  const mem = new JsonMemento(path.join(tmpData, "state.json"));
  await mem.update("k1", { ok: true });
  const mem2 = new JsonMemento(path.join(tmpData, "state.json"));
  assert.deepEqual(mem2.get("k1"), { ok: true });

  // 1b. Test huge-chat spam / tag-flood sanitization & tail windowing (reproduces 050fee38 crash vector)
  const spamInline = `Header OK\n${"</SYSTEM_MESSAGE>".repeat(63752)}\nFooter OK`;
  const cleanInline = sanitizeWebviewText(spamInline);
  assert.ok(cleanInline.includes("Header OK") && cleanInline.includes("Footer OK"), "Sanitizer keeps real content");
  assert.ok(cleanInline.includes("collapsed 63751 repeated SYSTEM_MESSAGE"), "Sanitizer reports collapsed inline tags");
  assert.ok(cleanInline.length < 2048, `Inline tag flood must collapse tightly (got ${cleanInline.length})`);

  const spamLines = `Top\n${"</SYSTEM_MESSAGE>\n".repeat(63752)}Bottom`;
  const cleanLines = sanitizeWebviewText(spamLines);
  assert.ok(cleanLines.includes("Top") && cleanLines.includes("Bottom"));
  assert.ok(cleanLines.includes("collapsed 63751 repeated SYSTEM_MESSAGE"), "Newline tag flood must collapse tightly");
  assert.ok(cleanLines.length < 2048, `Tag line flood must collapse tightly (got ${cleanLines.length})`);

  const dupLines = `Start\n${"ERROR: quota 429 retry exhausted\n".repeat(500)}End`;
  const cleanDupLines = sanitizeWebviewText(dupLines);
  assert.ok(cleanDupLines.includes("Start") && cleanDupLines.includes("End"));
  assert.ok(cleanDupLines.includes("collapsed 498 repeated lines"), "Repeated identical lines collapsed");
  assert.ok(cleanDupLines.length < 2048, `Repeated lines must collapse tightly (got ${cleanDupLines.length})`);

  const hugeOrder = Array.from({ length: 500 }, (_, i) => `m_${i}`);
  const hugeUpserts = hugeOrder.map((id, i) => ({
    id,
    conversationId: "050fee38-test",
    role: i % 2 === 0 ? "USER" : "ASSISTANT",
    content: i === 498 ? spamInline : (i === 455 ? "H".repeat(25000) : `Msg ${i}`),
    thoughtText: (i === 498 || i === 455) ? "T".repeat(80000) : null,
    rawContent: (i === 498 || i === 455) ? "R".repeat(70000) : null,
    toolCalls: (i === 498 || i === 455) ? [{ id: "tc1", output: "O".repeat(90000), command: "C".repeat(25000) }] : [],
    attachments: [],
    createdAt: i,
  }));
  const rawPatchMsg = {
    type: "chat",
    conversationId: "050fee38-test",
    patch: { reset: true, order: hugeOrder, upserts: hugeUpserts, error: "E".repeat(25000) },
  };
  const safePatchMsg = sanitizeWebviewMessage(rawPatchMsg);
  assert.notEqual(safePatchMsg, rawPatchMsg);
  assert.equal(rawPatchMsg.patch.order.length, 500, "Original input must not be mutated");
  assert.equal(rawPatchMsg.patch.upserts[498].content.length, spamInline.length, "Original upsert text untouched");
  assert.equal(safePatchMsg.patch.order.length, MAX_CHAT_WINDOW, "Order windowed to newest MAX_CHAT_WINDOW messages");
  assert.equal(safePatchMsg.patch.upserts.length, MAX_CHAT_WINDOW, "Ancient DOM messages trimmed during full load");
  const oldKept = safePatchMsg.patch.upserts.find((u) => u.id === "m_455");
  assert.ok(oldKept && oldKept.content.length <= 6400, "Historical messages use tighter content cap");
  assert.equal(oldKept.thoughtText, null, "Historical thoughtText dropped to keep DOM light");
  assert.equal(oldKept.rawContent, null, "Historical rawContent dropped");
  assert.ok(oldKept.toolCalls[0].output.length <= 1400, "Historical tool output tightly capped");
  const lastSanitized = safePatchMsg.patch.upserts.at(-2);
  assert.equal(lastSanitized.id, "m_498");
  assert.ok(lastSanitized.content.length < 2048);
  assert.ok(lastSanitized.thoughtText.length <= 24400);
  assert.ok(lastSanitized.rawContent.length <= 24400);
  assert.ok(lastSanitized.toolCalls[0].output.length <= 40400);
  assert.ok(safePatchMsg.patch.error.length <= 16400);
  const noOrderBulk = {
    type: "chat",
    conversationId: "050fee38-noorder",
    patch: { upserts: hugeUpserts },
  };
  const safeNoOrder = sanitizeWebviewMessage(noOrderBulk);
  assert.equal(safeNoOrder.patch.upserts.length, MAX_CHAT_WINDOW, "Unordered bulk upserts also windowed");
  assert.equal(safeNoOrder.patch.upserts[0].id, `m_${500 - MAX_CHAT_WINDOW}`);

  // 2. Start full standalone AntiGem desktop host with real extension + webview (isolated ports)
  process.env.ANTIGEM_NATIVE_GTK = "0";
  process.env.ANTIGEM_COOP_PORT = "0";
  process.env.ANTIGEM_BRIDGE_PORT = "21244";
  process.env.ANTIGEM_HUB_PORT = "21245";
  process.env.ANTIGEM_MCP_PORT = "21246";
  await mem.update("preview.port", 21247);
  const app = await startAntiGemDesktop({
    workspaceDir: os.homedir(),
    dataDir: tmpData,
    port: 0,
    logStream: fs.createWriteStream(path.join(tmpData, "test.log")),
  });

  try {
    assert.ok(app.port > 0, "HTTP UI port must be bound");

    // Verify index.html contains original AntiGem title + injected acquireVsCodeApi + vscode-dark + mini browser hook
    const htmlRes = await fetch(app.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("<title>AntiGem</title>"), "Original AntiGem UI preserved");
    assert.ok(html.includes("acquireVsCodeApi"), "acquireVsCodeApi shim injected");
    assert.ok(html.includes("antigem_signin_mini"), "0.1s Sign-In Mini Browser hook injected");
    assert.ok(html.includes("vscode-dark"), "Dark theme styling injected");
    assert.ok(html.includes("animation-iteration-count: 1 !important"), "Low-CPU animation shield injected");

    // Verify compiled SolidJS assets resolve cleanly
    const jsRes = await fetch(`${app.url}index.js`);
    assert.equal(jsRes.status, 200);

    // 3. Connect WS client & verify real extension host sends init + handles 0.1s Mini Browser dispatch
    const ws = await connectTestWs(app.port);
    ws.send({ type: "ready" });
    const initMsg = await ws.nextMessage((m) => m && m.type === "init");
    assert.ok(initMsg, "Real AppHost sent init payload");

    const t0 = performance.now();
    const miniPromise = app.openMiniBrowser("https://example.com/oauth");
    const miniFrame = await ws.nextMessage((m) => m && m.__desktopAction === "openMiniBrowser");
    ws.send({ __desktopReply: "miniBrowser", reqId: miniFrame.reqId, ok: true });
    const opened = await miniPromise;
    const elapsedMs = performance.now() - t0;

    assert.equal(opened, true);
    assert.equal(miniFrame.url, "https://example.com/oauth");
    assert.ok(elapsedMs < 100, `Mini browser trigger must stay under 100ms (got ${elapsedMs.toFixed(1)}ms)`);

    // 4. Verify 3D Agents Orb + Co-Op Hub (/orb, unlimited sub-agents, redacted APIs, discuss->approve gate)
    const orbRes = await fetch(app.orbUrl);
    assert.equal(orbRes.status, 200);
    const orbHtml = await orbRes.text();
    assert.ok(
      orbHtml.includes("3D ORB CORE") &&
      orbHtml.includes("project3D") &&
      orbHtml.includes("orbCanvas") &&
      orbHtml.includes("previewBanner") &&
      orbHtml.includes("__setOrbPaused") &&
      orbHtml.includes("visibilitychange"),
      "Interactive 3D Orb UI + Preview bar + CPU throttling markers served cleanly"
    );

    const launcherPy = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "antigem_launcher.py"), "utf8");
    for (const marker of [
      "_find_icon_path",
      "DOCUMENT_VIEWER",
      "_ensure_orb_view",
      "_ensure_preview_view",
      "_ensure_mini_browser",
      "_free_inactive_ram",
      "_try_acquire_lock",
      "_spawn_backend_proc",
      "_load_gi",
      "web-process-terminated",
      "--max-old-space-size",
      "set_enable_smooth_scrolling",
      "set_enable_page_cache",
      "ANTIGEM_START_MODE",
    ]) {
      assert.ok(launcherPy.includes(marker), `Launcher must include RAM/speed/crash safeguard: ${marker}`);
    }

    // Verify smart OAuth Mini-Browser vs Build Preview Browser routing + /workspace-preview asset server
    assert.equal(app.isAuthOrSignInUrl("https://accounts.google.com/o/oauth2/v2/auth?test=1"), true);
    assert.equal(app.isPreviewableUrl("https://accounts.google.com/o/oauth2/v2/auth?test=1"), false);
    assert.equal(app.isPreviewableUrl("http://127.0.0.1:5173/game/"), true);
    assert.equal(app.isPreviewableUrl("http://localhost:1247/p/demo/index.html"), true);

    const previewProjDir = path.join(tmpData, "sample-build");
    fs.mkdirSync(previewProjDir, { recursive: true });
    const builtHtmlPath = path.join(previewProjDir, "index.html");
    fs.writeFileSync(builtHtmlPath, "<html><script src='app.js'></script><body>GAME_OK</body></html>");
    fs.writeFileSync(path.join(previewProjDir, "app.js"), "console.log('PREVIEW_JS_OK');");

    const previewSetRes = await fetch(`${app.url}api/coop/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `Built project at ${builtHtmlPath}`, title: "Sample Build" }),
    });
    assert.equal(previewSetRes.status, 200);
    const previewSetJson = await previewSetRes.json();
    assert.ok(previewSetJson.preview.url.includes("/workspace-preview"), "Preview API extracts workspace .html build URL");

    const prevFetchRes = await fetch(previewSetJson.preview.url);
    assert.equal(prevFetchRes.status, 200);
    assert.ok((await prevFetchRes.text()).includes("GAME_OK"), "Built HTML served via preview HTTP route");
    const relJsUrl = new URL("app.js", prevFetchRes.url).toString();
    const relJsRes = await fetch(relJsUrl);
    assert.equal(relJsRes.status, 200);
    assert.ok((await relJsRes.text()).includes("PREVIEW_JS_OK"), "Sibling relative asset resolves cleanly in Preview Browser");

    const secretBlockRes = await fetch(`${app.url}workspace-preview?file=${encodeURIComponent(path.join(os.homedir(), ".ssh", "id_rsa"))}`);
    assert.equal(secretBlockRes.status, 403, "Sensitive dotfiles rejected by preview server");

    const stRes = await fetch(`${app.url}api/coop/state`);
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.ok, true);
    const serialized = JSON.stringify(stJson);
    assert.ok(!serialized.includes("AIza") && !serialized.includes("nvapi-") && !serialized.includes("sk-or-"), "API keys must never leak in Co-Op state");
    const agentIds = new Set(stJson.state.agents.map((a) => a.id));
    for (const reqRole of ["jarvis", "antigravity", "antigem_coder", "jarvis_coder", "researcher", "worker"]) {
      assert.ok(agentIds.has(reqRole), `Core agent ${reqRole} present`);
    }

    // Add multiple unlimited custom sub-agents
    const add1 = await fetch(`${app.url}api/coop/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Game Tester", role: "qa", apiId: "openai_compat@openrouter", instructions: "Verify game loops" }),
    });
    assert.equal(add1.status, 200);
    const add1Json = await add1.json();
    assert.equal(add1Json.agent.role, "qa");
    assert.equal(add1Json.agent.apiId, "openai_compat@openrouter");

    // Discuss-First workflow: must pause at awaiting_approval BEFORE running
    const discRes = await fetch(`${app.url}api/coop/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "Build a 2D arcade Pong game", source: "test" }),
    });
    assert.equal(discRes.status, 200);
    const discJson = await discRes.json();
    assert.equal(discJson.state.orb.mode, "awaiting_approval");
    assert.equal(discJson.state.orb.pendingApproval, true);
    assert.ok(discJson.state.orb.planSteps.length >= 4, "All enabled sub-agents contributed to discussion plan");

    // Approve starts work cleanly
    const appRes = await fetch(`${app.url}api/coop/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvedBy: "test-user" }),
    });
    assert.equal(appRes.status, 200);

    // Delete custom sub-agent cleanly
    const delRes = await fetch(`${app.url}api/coop/agents/${encodeURIComponent(add1Json.agent.id)}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    // JARVIS-Powers bridge (/api/jarvis/power) works offline via jarvis_powers_mcp fallback
    const pwrRes = await fetch(`${app.url}api/jarvis/power`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ power: "get_permissions", params: {} }),
    });
    assert.equal(pwrRes.status, 200);
    const pwrJson = await pwrRes.json();
    assert.equal(pwrJson.ok, true, "JARVIS-Powers CLI fallback succeeds with spaces in workspace path");

    console.log(`ALL_TESTS_OK ui_port=${app.port} mini_browser_dispatch_ms=${elapsedMs.toFixed(2)}`);
    ws.socket.destroy();
  } finally {
    app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }

  // 4. Verify CLI startup (catches spaces-in-path import.meta.url bugs)
  const cliTmp = fs.mkdtempSync(path.join(os.tmpdir(), "antigem-cli-test-"));
  try {
    const cliPort = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "antigem_desktop.mjs"), os.homedir()], {
        env: {
          ...process.env,
          ANTIGEM_DESKTOP_DATA: cliTmp,
          ANTIGEM_UI_PORT: "0",
          ANTIGEM_COOP_PORT: "0",
          ANTIGEM_BRIDGE_PORT: "22244",
          ANTIGEM_HUB_PORT: "22245",
          ANTIGEM_MCP_PORT: "22246",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`CLI timed out. stdout=${out} stderr=${err}`));
      }, 8000);
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
        const m = /READY_PORT=(\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          child.once("exit", () => resolve(Number(m[1])));
          child.kill("SIGTERM");
        }
      });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("exit", (code) => {
        if (!/READY_PORT=\d+/.test(out)) {
          clearTimeout(timer);
          reject(new Error(`CLI exited early (${code}): stdout=${out} stderr=${err}`));
        }
      });
    });
    assert.ok(cliPort > 0, "CLI mode must bind a UI port and print READY_PORT");
    console.log(`CLI_STARTUP_OK port=${cliPort}`);
  } finally {
    fs.rmSync(cliTmp, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
