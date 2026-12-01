// agent-presence-live: an agent at a shared board, seen live like a person
// (whiteboard#69). Stephen's agent changes the board through Stephen's Toru's
// agent commands; Blake's Toru's window is checked.
//
//   bun scripts/agent-presence-live.ts [--toru] [--port 47805] [--json out.json] [--keep]
//
// The rigs are presence-live.ts's: by default two Torus (Go's shared board
// demo server, board_share_demo_test.go) each with its window in headless
// Edge or Chrome, where frames paint, so the glide and the typing pace are
// checked frame by frame. Stephen's agent runs there through the demo
// server's /agent, as an MCP session would (client and session).
//
// `--toru` runs it on two real Toru copies (build/bin/toru.exe started twice
// as test copies: TORU_PROFILE, TORU_TEST_QUIET=1, hidden windows,
// --mute-audio), and Stephen's agent is real MCP: `toru.exe mcp` over stdio,
// two sessions with clientInfo.name "claude-code" and a third named "Blake".
// Nothing touches the real mouse or keyboard, and nothing takes focus.
//
// It checks, in Blake's window:
// 1. Each agent has its own presence, labelled "Claude · Stephen's", in an
//    agent's look (data-agent, the AI badge, a dashed outline), and one named
//    as a person shows as "Agent".
// 2. Its cursor goes to the change (and glides there, in the browser run); a
//    block it puts is hidden until then; its text types in, shorter first,
//    at a readable pace and capped; a block it moves slides from where it
//    was; the board ends exactly as the change has it.
// 3. The tool call returns before the window has finished showing it; and
//    unticking "Show agents' cursors" shows changes as they land.
// 4. Two sessions are two cursors, in two colours.
// 5. An agent that has done nothing for a few seconds fades out.
// 6. What an agent says (board.say, whiteboard#816) shows on its cursor in
//    Blake's window (and Stephen's), marked as the agent's, where it last
//    worked; fades after a few seconds; and is never on the board. With
//    "Show agents' cursors" unticked it isn't shown either. On an empty
//    board it shows in the window's corner, clear of the bars.
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const root = path.resolve(import.meta.dir, "..");
const repo = path.resolve(root, "..");
const port = Number(arg("port", "47805"));
const jsonOut = arg("json");
const keep = process.argv.includes("--keep");

let pass = 0;
let fail = 0;
const results: { name: string; ok: boolean; detail?: unknown }[] = [];
function ok(name: string, cond: boolean, detail?: unknown) {
  results.push({ name, ok: cond, detail });
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── a page over the DevTools protocol ───────────────────────────────────

type Page = {
  name: string;
  evaluate: <T = unknown>(expression: string) => Promise<T>;
  send: <T = any>(method: string, params?: object) => Promise<T>;
  close: () => Promise<void>;
};

async function connect(wsUrl: string, name: string, runtime = true): Promise<Page> {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let nextId = 1;
  const waiting = new Map<number, (m: any) => void>();
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)!(m);
      waiting.delete(m.id);
    }
  };
  const send = (method: string, params: object = {}) =>
    new Promise<any>((r, j) => {
      const id = nextId++;
      waiting.set(id, (m) => (m.error ? j(new Error(`${method}: ${m.error.message}`)) : r(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  if (runtime) await send("Runtime.enable");
  return {
    name,
    send,
    evaluate: async <T,>(expression: string) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value as T;
    },
    close: async () => {
      // Goes away as a closed window does: pagehide, then nothing.
      await send("Page.enable").catch(() => {});
      await send("Page.navigate", { url: "about:blank" }).catch(() => {});
    },
  };
}

async function until<T>(what: string, f: () => Promise<T>, good: (v: T) => boolean, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  let v = await f();
  while (!good(v) && Date.now() < end) {
    await sleep(60);
    v = await f();
  }
  if (!good(v)) console.log(`  (waited ${ms} ms for ${what}; last: ${JSON.stringify(v)})`);
  return v;
}

// ── in-page helpers, as one script each page gets ───────────────────────

const helpers = String.raw`
window.__p = {
  board: () => document.querySelector('[data-slot="board"]'),
  block: (id) => document.querySelector('[data-slot="board-block"][data-block="' + id + '"]'),
  center: (id) => { const r = __p.block(id).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
  // A pointer move over the board, as the browser sends one.
  move: (x, y) => {
    const el = document.elementFromPoint(x, y) || __p.board();
    for (const type of ['pointermove', 'mousemove']) el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { clientX: x, clientY: y, bubbles: true, composed: true, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  },
  // The pointer leaving the window.
  leave: () => {
    __p.board().dispatchEvent(new PointerEvent('pointerleave', { bubbles: false, pointerId: 1, pointerType: 'mouse' }));
    document.documentElement.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
  },
  // A click on a block's body (its edge, away from its text).
  click: (id) => {
    const blk = __p.block(id);
    const r = blk.getBoundingClientRect();
    let x = 0, y = 0, el = null;
    // A spot on the block's own body: not its text, a control, a port or a handle.
    for (let yy = r.top + 4; yy < r.bottom - 4 && !el; yy += 5)
      for (let xx = r.left + 4; xx < r.right - 4 && !el; xx += 5) {
        const e = document.elementFromPoint(xx, yy);
        if (e && blk.contains(e) && !e.closest('input, textarea, button, [contenteditable], [role=radio], [role=radiogroup], [data-slot="board-port"], [data-slot="board-handle"]')) { el = e; x = xx; y = yy; }
      }
    if (!el) throw new Error('no spot to press on ' + id);
    const o = { clientX: x, clientY: y, bubbles: true, composed: true, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...o, buttons: 0 }));
  },
  field: (id) => __p.block(id).querySelector('textarea'),
  // Types text at the end of a block's text, one key at a time, as input events.
  type: async (id, text, gap = 40) => {
    const el = __p.field(id);
    if (document.activeElement !== el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    for (const ch of text) {
      const at = el.selectionStart ?? el.value.length;
      set.call(el, el.value.slice(0, at) + ch + el.value.slice(el.selectionEnd ?? at));
      el.setSelectionRange(at + ch.length, at + ch.length);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((r) => setTimeout(r, gap));
    }
  },
  caretToEnd: (id) => { const el = __p.field(id); el.focus(); el.setSelectionRange(el.value.length, el.value.length); document.dispatchEvent(new Event('selectionchange')); },
  blur: () => { document.activeElement?.blur?.(); },
  // What this window shows of the other person.
  peer: (name) => {
    const el = [...document.querySelectorAll('[data-slot="presence-peer"]')].find((e) => e.dataset.name === name);
    if (!el) return null;
    const c = el.querySelector('[data-slot="presence-cursor"]');
    const box = __p.board().getBoundingClientRect();
    const cr = c?.getBoundingClientRect();
    const caret = el.querySelector('[data-slot="presence-caret"]');
    const kr = caret?.getBoundingClientRect();
    return {
      color: el.style.getPropertyValue('--peer'),
      cursor: c ? { x: +c.dataset.x, y: +c.dataset.y, screenX: cr.left, screenY: cr.top, opacity: +getComputedStyle(c).opacity, name: c.querySelector('[data-slot="presence-name"]')?.textContent, fill: c.querySelector('path')?.getAttribute('fill') } : null,
      outlines: [...el.querySelectorAll('[data-slot="presence-outline"]')].map((o) => { const r = o.getBoundingClientRect(); return { of: o.dataset.of, tag: o.textContent, left: r.left, top: r.top, width: r.width, height: r.height, border: getComputedStyle(o).borderTopColor }; }),
      caret: caret && caret.style.display !== 'none' ? { block: caret.dataset.block, at: +caret.dataset.caret, left: kr.left, top: kr.top, height: kr.height, color: getComputedStyle(caret).backgroundColor, tag: caret.textContent } : null,
    };
  },
  rect: (id) => { const r = __p.block(id).getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; },
  text: (id) => __p.field(id)?.value,
  selected: () => [...document.querySelectorAll('[data-slot="board-block"][data-selected]')].map((b) => b.dataset.block),
  // Samples the other person's cursor on screen for a while, one sample a frame.
  track: (name, ms) => new Promise((done) => {
    const out = [];
    const end = performance.now() + ms;
    const step = () => {
      const p = __p.peer(name);
      if (p?.cursor) out.push([Math.round(p.cursor.screenX), Math.round(p.cursor.screenY)]);
      if (performance.now() < end) requestAnimationFrame(step); else done(out);
    };
    requestAnimationFrame(step);
    setTimeout(() => done(out), ms + 1000);
  }),
};
true`;

// ── the two Torus ───────────────────────────────────────────────────────

const procs: ChildProcess[] = [];
const cleanups: (() => void)[] = [];
let stopVite: (() => Promise<void>) | null = null;
let profile = "";

type Agent = (session: string, tool: string, args: object, client?: string) => Promise<{ ms: number; result: any }>;
type Rig = { a: Page; b: Page; reopenA: () => Promise<Page>; frames: boolean; agent: Agent; board: string };

async function toruRig(): Promise<Rig> {
  const { spawnSync } = await import("node:child_process");
  const exe = arg("exe", path.join(repo, "build", "bin", "toru.exe"))!;
  if (!fs.existsSync(exe)) throw new Error(`no ${exe}: build Toru first (go build -o build/bin/toru.exe .)`);
  type Copy = { name: string; env: NodeJS.ProcessEnv; http: string; dir: string; pid?: number };
  const copies: Copy[] = [];
  const start = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `toru-presence-${name.toLowerCase()}-`));
    const roaming = path.join(dir, "Roaming");
    fs.mkdirSync(path.join(roaming, "toru"), { recursive: true });
    fs.mkdirSync(path.join(dir, "Local"), { recursive: true });
    // Its name in the room.
    fs.writeFileSync(path.join(roaming, "toru", "stream.json"), JSON.stringify({ name }));
    const debugPort = 9300 + Math.floor(Math.random() * 600);
    const env = {
      ...process.env,
      TORU_PROFILE: `presence-${name.toLowerCase()}-${process.pid}`,
      TORU_TEST_QUIET: "1",
      TORU_BROWSER_ARGS: `--mute-audio --remote-debugging-port=${debugPort}`,
      APPDATA: roaming,
      LOCALAPPDATA: path.join(dir, "Local"),
    };
    const p = spawn(exe, [], { env, stdio: "ignore", detached: false });
    procs.push(p);
    const c: Copy = { name, env, http: `http://127.0.0.1:${debugPort}`, dir, pid: p.pid };
    copies.push(c);
    return c;
  };
  cleanups.push(() => {
    for (const c of copies) {
      if (c.pid) spawnSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { stdio: "ignore" });
    }
  });
  const ctl = (c: Copy, cmd: string, input: object = {}) => {
    const r = spawnSync(exe, ["ctl", cmd, "--json", JSON.stringify(input)], { env: c.env, encoding: "utf8", timeout: 60_000 });
    if (r.status !== 0) throw new Error(`${c.name}: ctl ${cmd}: ${(r.stderr || r.stdout || "").trim()}`);
    return JSON.parse(r.stdout || "null");
  };
  const stephen = start("Stephen");
  const blake = start("Blake");
  for (const c of copies) {
    for (let i = 0; ; i++) {
      try {
        ctl(c, "app.status");
        break;
      } catch (err) {
        if (i > 120) throw err;
        await sleep(500);
      }
    }
  }
  // A board window's page, by the board it shows.
  const page = async (c: Copy, id: string, name: string) => {
    let ws = "";
    for (let i = 0; i < 200 && !ws; i++) {
      const list = (await fetch(`${c.http}/json/list`).then((r) => r.json()).catch(() => [])) as { url: string; type: string; webSocketDebuggerUrl: string }[];
      ws = list.find((t) => t.type === "page" && t.url.includes(`id=${encodeURIComponent(id)}`))?.webSocketDebuggerUrl ?? "";
      if (!ws) await sleep(250);
    }
    if (!ws) throw new Error(`${c.name}: no board window for ${id}`);
    const pg = await connect(ws, name);
    await until(`${name}'s board`, () => pg.evaluate<boolean>(`!!document.querySelector('[data-slot="board"]')`), (v) => v, 30000);
    await pg.evaluate(helpers);
    return pg;
  };
  const shareUi = async (pg: Page, wanted: string) => {
    await pg.evaluate(`document.querySelector('[data-share]').click()`);
    await until(`the share popover in ${pg.name}`, () => pg.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(wanted)})`), (v) => v, 10000);
  };

  // Stephen's Toru: a board with a sticky, shared in a new room.
  const made = ctl(stephen, "board.create", { name: "Presence check", open: true });
  const id = made.id as string;
  ctl(stephen, "board.add", { id, blocks: [{ id: "goal", type: "sticky", x: 80, y: 80, w: 220, h: 170, props: { text: "Goal: build this board together", color: "yellow" } }] });
  let a = await page(stephen, id, "Stephen's Toru");
  await until("the sticky", () => a.evaluate<boolean>(`!!__p.block('goal')`), (v) => v, 10000);
  await shareUi(a, '[data-share-action="new-room"]');
  await a.evaluate(`document.querySelector('[data-share-action="new-room"]').click()`);
  await until("the room", () => a.evaluate<boolean>(`!!document.querySelector('[data-share-action="share"]')`), (v) => v, 20000);
  const code = await a.evaluate<string>(`document.querySelector('[data-slot="share-room"] .font-mono').textContent`);
  await a.evaluate(`document.querySelector('[data-share-action="share"]').click()`);
  await until("sharing", () => a.evaluate<boolean>(`!!document.querySelector('[data-share-action="unshare"]')`), (v) => v, 10000);
  await a.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  console.log(`  Stephen's Toru shares ${id} in room ${code}`);

  // Blake's Toru joins the room from a board window of its own, then the board.
  const scratch = ctl(blake, "board.create", { name: "Blake's own", open: true }).id as string;
  const s = await page(blake, scratch, "Blake's own board");
  await shareUi(s, 'input[aria-label="Room code"]');
  await s.evaluate(`(() => {
    const el = document.querySelector('input[aria-label="Room code"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(code)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  await s.evaluate(`document.querySelector('[data-share-action="join-room"]').click()`);
  let local = "";
  for (let i = 0; i < 120 && !local; i++) {
    const st = ctl(blake, "board.shared");
    if ((st.offered ?? []).some((o: { board: string }) => o.board === id)) local = ctl(blake, "board.join", { board: id }).board;
    else await sleep(500);
  }
  if (!local) throw new Error("Blake's Toru never saw the shared board");
  ctl(blake, "board.open", { id: local });
  const b = await page(blake, local, "Blake's Toru");
  await until("Blake's copy", () => b.evaluate<boolean>(`!!__p.block('goal')`), (v) => v, 20000);
  // Closing a board window closes the real window, through Wails' runtime (Window.Close).
  const closeWindow = (pg: Page) => {
    pg.close = async () => {
      // The page goes with its window, so the call may never answer.
      await Promise.race([
        pg.evaluate(`fetch('/wails/runtime', { method: 'POST', headers: { 'x-wails-client-id': 'presence-live', 'Content-Type': 'application/json' }, body: JSON.stringify({ object: 6, method: 2 }) }).then(() => 'closing', (e) => String(e))`).catch(() => {}),
        sleep(1500),
      ]);
    };
  };
  closeWindow(a);
  closeWindow(b);
  console.log(`  Blake's Toru follows it as ${local}`);
  // Stephen's agents: real MCP sessions, `toru.exe mcp` over stdio.
  const sessions = new Map<string, (tool: string, args: object) => Promise<any>>();
  const mcp = async (client: string) => {
    const p = spawn(exe, ["mcp"], { env: stephen.env, stdio: ["pipe", "pipe", "ignore"] });
    procs.push(p);
    let buf = "";
    let next = 1;
    const NL = String.fromCharCode(10);
    const waiting = new Map<number, (m: any) => void>();
    p.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf(NL); i >= 0; i = buf.indexOf(NL)) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.id && waiting.has(m.id)) {
          waiting.get(m.id)!(m);
          waiting.delete(m.id);
        }
      }
    });
    const rpc = (method: string, params: object) =>
      new Promise<any>((r, j) => {
        const id = next++;
        waiting.set(id, (m) => (m.error ? j(new Error(`${method}: ${m.error.message}`)) : r(m.result)));
        p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + NL);
      });
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client, version: "1" } });
    p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + NL);
    await rpc("tools/list", {});
    return async (tool: string, args: object) => {
      const r = await rpc("tools/call", { name: tool, arguments: args });
      if (r.isError) throw new Error(`${tool}: ${r.content?.[0]?.text}`);
      return JSON.parse(r.content?.[0]?.text ?? "null");
    };
  };
  const agent: Agent = async (session, tool, args, client = "claude-code") => {
    let call = sessions.get(session);
    if (!call) sessions.set(session, (call = await mcp(client)));
    const t0 = performance.now();
    const result = await call(tool, { id, ...args });
    return { ms: performance.now() - t0, result };
  };
  return {
    agent,
    board: id,
    a,
    b,
    frames: false,
    reopenA: async () => {
      // Stephen opens the board again: a new window.
      ctl(stephen, "board.open", { id });
      a = await page(stephen, id, "Stephen's Toru");
      closeWindow(a);
      await until("the sticky again", () => a.evaluate<boolean>(`!!__p.block('goal')`), (v) => v, 20000);
      return a;
    },
  };
}

async function demoRig(): Promise<Rig> {
  const goPort = 47_900 + Math.floor(Math.random() * 90);
  const go = spawn("go", ["test", "-run", "^TestBoardShareDemo$", "-count=1", "-timeout", "0", "."], {
    cwd: repo,
    env: {
      ...process.env,
      TORU_BOARD_SHARE_DEMO_PORT: String(goPort),
      TORU_BOARD_SHARE_DEMO_ROOM: "local",
      TORU_BOARD_SHARE_DEMO_AGENTS: "0",
      TORU_BOARD_DEMO_PARENT: String(process.pid),
    },
    // Not this script's own output: a child holding it open would hold up whatever reads it.
    stdio: ["ignore", fs.openSync(path.join(os.tmpdir(), "toru-presence-live-go.log"), "w"), fs.openSync(path.join(os.tmpdir(), "toru-presence-live-go.log"), "a")],
  });
  procs.push(go);
  for (let i = 0; i < 900; i++) {
    if (go.exitCode !== null) throw new Error("Go's demo server stopped");
    try {
      const res = await fetch(`http://127.0.0.1:${goPort}/__board/live-b/load`, { method: "POST", body: '{"board":"brd-demo"}' });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  const target = `http://127.0.0.1:${goPort}`;
  const server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    plugins: [react(), tailwindcss()],
    server: { host: "127.0.0.1", port, strictPort: true, fs: { allow: [repo] }, proxy: { "/__board/live/": target, "/__board/live-b/": target } },
  });
  await server.listen();
  stopVite = () => server.close();

  const browser = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => fs.existsSync(p));
  if (!browser) throw new Error("no Chrome or Edge found");
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "toru-presence-live-"));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  procs.push(spawn(browser, ["--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--mute-audio", "--window-size=1400,900", "about:blank"], { stdio: "ignore" }));
  const http = `http://127.0.0.1:${debugPort}`;
  for (let i = 0; i < 100; i++) {
    const t = await fetch(`${http}/json/version`).then((r) => r.ok).catch(() => false);
    if (t) break;
    await sleep(100);
  }
  // Each Toru's window in a browser window of its own: a tab behind another
  // doesn't paint, and its frames (the cursor's glide) wouldn't run.
  const version = await fetch(`${http}/json/version`).then((r) => r.json());
  const browserPage = await connect(version.webSocketDebuggerUrl, "browser", false);
  const open = async (url: string, name: string) => {
    const { targetId } = await browserPage.send<{ targetId: string }>("Target.createTarget", { url, newWindow: true, background: false });
    let ws = "";
    for (let i = 0; i < 50 && !ws; i++) {
      const list = (await fetch(`${http}/json/list`).then((r) => r.json())) as { id: string; webSocketDebuggerUrl: string }[];
      ws = list.find((t) => t.id === targetId)?.webSocketDebuggerUrl ?? "";
      if (!ws) await sleep(100);
    }
    const page = await connect(ws, name);
    // Closing: the page goes away as a closed window does (pagehide), then the
    // window closes, freeing its connections (a browser keeps six per site).
    const leave = page.close;
    page.close = async () => {
      await leave();
      await sleep(400);
      await browserPage.send("Target.closeTarget", { targetId }).catch(() => {});
    };
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await until(`${name}'s board`, () => page.evaluate<boolean>(`!!document.querySelector('[data-slot="board-block"][data-block="goal"]')`), (v) => v, 20000);
    await page.evaluate(helpers);
    return page;
  };
  const base = `http://127.0.0.1:${port}/?view=whiteboard&id=brd-demo&link=http`;
  const a = await open(base, "Stephen's Toru");
  const b = await open(`${base}&base=/__board/live-b`, "Blake's Toru");
  const agent: Agent = async (session, tool, args, client = "claude-code") => {
    const t0 = performance.now();
    const res = await fetch(`${target}/__board/live/agent`, { method: "POST", body: JSON.stringify({ client, session, name: tool, input: { id: "brd-demo", ...args } }) });
    if (!res.ok) throw new Error(`${tool}: ${await res.text()}`);
    const result = await res.json();
    return { ms: performance.now() - t0, result };
  };
  return { a, b, frames: true, agent, board: "brd-demo", reopenA: () => open(base, "Stephen's Toru") };
}

// ── in-page: what Blake's window shows of agents ───────────────────────

const agentHelpers = String.raw`
window.__a = {
  peers: () => [...document.querySelectorAll('[data-slot="presence-peer"][data-agent]')].map((el) => {
    const c = el.querySelector('[data-slot="presence-cursor"]');
    return {
      peer: el.dataset.peer, name: el.dataset.name, label: el.dataset.label, color: el.style.getPropertyValue('--peer'),
      opacity: +(el.style.opacity || 1),
      badge: el.querySelector('[data-slot="agent-badge"]')?.textContent,
      tag: el.querySelector('[data-slot="presence-name"]')?.textContent,
      cursor: c ? { x: +c.dataset.x, y: +c.dataset.y, shownX: +(c.dataset.shownX ?? NaN), shownY: +(c.dataset.shownY ?? NaN) } : null,
      outlines: [...el.querySelectorAll('[data-slot="presence-outline"]')].map((o) => ({ of: o.dataset.of, tag: o.textContent, style: getComputedStyle(o).borderTopStyle })),
      say: (() => {
        const s = el.querySelector('[data-agent-say]');
        if (!s) return null;
        const line = s.querySelector('[data-slot="chat-line"]');
        const r = s.getBoundingClientRect();
        return { text: line?.textContent, fading: s.hasAttribute('data-fading'), onCursor: !!s.closest('[data-slot="presence-cursor"]'), ring: line ? getComputedStyle(line).outlineStyle : null, width: r.width, opacity: +getComputedStyle(s).opacity };
      })(),
    };
  }),
  // The say in the window's corner (an empty board), and whether it's clear of the board's bars and panels.
  corner: () => {
    const c = document.querySelector('[data-slot="agent-say-corner"]');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    const hits = [...document.querySelectorAll('[data-slot="drawing-bar"], [data-slot="block-gallery"], [data-slot="props-panel"]')].filter((el) => { const o = el.getBoundingClientRect(); return o.width && o.height && r.left < o.right && o.left < r.right && r.top < o.bottom && o.top < r.bottom; }).map((el) => el.dataset.slot);
    const peer = c.closest('[data-slot="presence-peer"]');
    return { text: c.querySelector('[data-slot="chat-line"]')?.textContent, tag: c.querySelector('[data-slot="presence-name"]')?.textContent, badge: c.querySelector('[data-slot="agent-badge"]')?.textContent, label: peer?.dataset.label, inWindow: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.width > 40, hits, opacity: +(peer?.style.opacity || 1) };
  },
  // Whether any block on the board shows this text.
  onBoard: (text) => [...document.querySelectorAll('[data-slot="board-block"]')].some((b) => b.textContent.includes(text) || [...b.querySelectorAll('textarea')].some((t) => t.value.includes(text))),
  people: () => [...document.querySelectorAll('[data-slot="presence-peer"]:not([data-agent])')].map((el) => el.dataset.name),
  // Watches one block from now: each time the board changes, every 10 ms and every frame.
  watch: (id) => {
    const out = [];
    const t0 = performance.now();
    const sample = () => {
      const b = document.querySelector('[data-slot="board-block"][data-block="' + id + '"]');
      const f = b?.querySelector('textarea');
      const peer = __a.peers().find((p) => p.outlines.some((o) => o.of === id));
      out.push({ t: Math.round(performance.now() - t0), has: !!b, opacity: b ? +getComputedStyle(b).opacity : null, translate: b ? getComputedStyle(b).translate : null, text: f ? f.value : null, shownX: peer?.cursor?.shownX, caret: !!document.querySelector('[data-slot="agent-carets"] [data-agent-typing="' + id + '"]') });
    };
    const mo = new MutationObserver(sample);
    mo.observe(document.querySelector('[data-slot="board"]'), { subtree: true, childList: true, attributes: true, characterData: true });
    const iv = setInterval(sample, 10);
    let raf = 0;
    const frame = () => { sample(); raf = requestAnimationFrame(frame); };
    raf = requestAnimationFrame(frame);
    window.__aw = { out, stop: () => { mo.disconnect(); clearInterval(iv); cancelAnimationFrame(raf); return out; } };
    return true;
  },
  stop: () => window.__aw.stop(),
};
true`;

const textOf = (pg: Page, id: string) => pg.evaluate<string | null>(`document.querySelector('[data-slot="board-block"][data-block="${id}"] textarea')?.value ?? null`);
type AgentView = {
  peer: string;
  name: string;
  label: string;
  color: string;
  opacity: number;
  badge?: string;
  tag?: string;
  cursor: { x: number; y: number; shownX: number; shownY: number } | null;
  outlines: { of: string; tag: string; style: string }[];
  say: { text?: string; fading: boolean; onCursor: boolean; ring: string | null; width: number; opacity: number } | null;
};
type Sample = { t: number; has: boolean; opacity: number | null; translate: string | null; text: string | null; shownX?: number; caret: boolean };

async function main() {
  const rig = process.argv.includes("--toru") ? await toruRig() : await demoRig();
  const { a, b, frames, agent } = rig;
  await b.evaluate(agentHelpers);
  await a.evaluate(agentHelpers);
  await sleep(800);
  const peers = () => b.evaluate<AgentView[]>(`__a.peers()`);

  // 1–2. A new sticky: the cursor goes there, the block waits for it, its text types in.
  const words = "Claude put this sticky here, letter by letter";
  await b.evaluate(`__a.watch('ag1')`);
  const add = await agent("s1", "board.add", { blocks: [{ id: "ag1", type: "sticky", x: 700, y: 80, w: 240, h: 170, props: { text: words, color: "pink" } }] });
  const landed = await until("the agent's sticky to finish showing in Blake's window", () => textOf(b, "ag1"), (t) => t === words, 8000);
  await sleep(300);
  const samples = (await b.evaluate<Sample[]>(`__a.stop()`)).filter((s) => s.has);
  const first = samples[0];
  const shownAt = samples.find((s) => (s.opacity ?? 0) > 0.99 && s.text !== null);
  const partial = samples.filter((s) => s.text !== null && (s.opacity ?? 0) > 0 && s.text.length > 0 && s.text.length < words.length && words.startsWith(s.text));
  const done = samples.find((s) => s.text === words && (s.opacity ?? 0) > 0.99);
  const v1 = await until("the agent's presence", peers, (l) => l.some((p) => p.outlines.some((o) => o.of === "ag1")), 4000);
  const ag = v1.find((p) => p.outlines.some((o) => o.of === "ag1"));
  ok("Blake's window shows Stephen's agent as a presence of its own, labelled with its name and whose it is", ag?.label === "Claude · Stephen's" && ag.tag?.includes("Claude · Stephen's") === true, ag);
  ok("in an agent's look, not a person's: an AI badge and a dashed outline", ag?.badge === "AI" && ag.outlines.every((o) => o.style === "dashed"), ag);
  ok("its cursor goes to the change (the sticky's middle)", ag?.cursor?.x === 820 && ag.cursor.y === 165, ag?.cursor);
  ok("its outline is on the sticky it put, with its label", !!ag?.outlines.find((o) => o.of === "ag1" && o.tag === "Claude · Stephen's"));
  ok("the sticky is hidden when it lands, until the cursor is there", !!first && first.opacity === 0, first);
  ok("then shows, about 300 ms on", !!shownAt && shownAt.t - first.t >= 200 && shownAt.t - first.t <= 900, { first: first?.t, shown: shownAt?.t });
  ok("its text types in, shorter first, letter by letter", partial.length >= (frames ? 5 : 1), { partials: partial.length, some: partial.slice(0, 4).map((s) => s.text) });
  ok("with the agent's caret by its letters", samples.some((s) => s.caret));
  const typingMs = done && first ? done.t - first.t : -1;
  ok("at a readable pace, capped so a long text doesn't hold the board (all in under 2.2 s)", typingMs >= 600 && typingMs <= 2200, { typingMs, letters: words.length });
  ok("the board ends exactly as the change has it", landed === words);
  ok("the tool call returned as soon as the change was saved, well before the window finished showing it", add.ms < 300 && add.ms < typingMs, { callMs: Math.round(add.ms), showMs: typingMs });
  if (frames) {
    const xs = samples.map((s) => s.shownX).filter((x): x is number => Number.isFinite(x));
    const between = new Set(xs.filter((x) => x > 760 && x < 819).map((x) => Math.round(x))).size;
    ok("its cursor glides there (places between, ending on the spot)", between >= 3 && xs[xs.length - 1] === 820, { between, last: xs[xs.length - 1] });
  }
  const mine = await until("Stephen's window", () => a.evaluate<AgentView[]>(`__a.peers()`), (l) => l.some((p) => p.label === "Claude · yours"), 3000);
  ok("Stephen's own window shows his agent too, as his", mine.some((p) => p.label === "Claude · yours"), mine.map((p) => p.label));

  // A move: the block waits where it was, then slides over.
  await b.evaluate(`__a.watch('ag1')`);
  await agent("s1", "board.move", { moves: [{ id: "ag1", x: 760, y: 320 }] });
  await sleep(900);
  const moved = (await b.evaluate<Sample[]>(`__a.stop()`)).filter((s) => s.has);
  const shifted = moved.filter((s) => s.translate && s.translate !== "none" && !/^0px( 0px)?$/.test(s.translate));
  const last = moved[moved.length - 1]?.translate ?? "";
  ok("a block the agent moves is drawn where it was, then slides to where it is", shifted.length >= 1 && (last === "none" || /^0px( 0px)?$/.test(last)), { shifted: shifted.length, first: shifted[0]?.translate, last });
  const ag1b = await until("the cursor at the move", peers, (l) => l.some((p) => p.cursor?.x === 880), 3000);
  ok("and its cursor goes there", ag1b.some((p) => p.cursor?.x === 880 && p.cursor.y === 405), ag1b.map((p) => p.cursor));

  // 4. A second session: its own cursor and colour; an agent named as a person is "Agent".
  await agent("s2", "board.add", { blocks: [{ id: "ag2", type: "sticky", x: 1050, y: 80, w: 200, h: 150, props: { text: "Second Claude", color: "green" } }] });
  await agent("s3", "board.add", { blocks: [{ id: "ag3", type: "sticky", x: 1050, y: 300, w: 200, h: 150, props: { text: "Who am I", color: "blue" } }] }, "Blake");
  const many = await until("three agents", peers, (l) => l.length >= 3, 5000);
  const claudes = many.filter((p) => p.label === "Claude · Stephen's");
  ok("two sessions of one agent each get their own cursor, in their own colour", claudes.length === 2 && claudes[0].peer !== claudes[1].peer && claudes[0].color !== claudes[1].color, many.map((p) => [p.peer, p.label, p.color]));
  const poser = many.find((p) => p.outlines.some((o) => o.of === "ag3"));
  ok("an agent named as a person shows as Agent, never as that person", poser?.label === "Agent · Stephen's" && poser.name === "Agent", poser);
  const people = await b.evaluate<string[]>(`__a.people()`);
  ok("Blake's window never shows an agent as a person", !people.some((n) => n === "Blake" || n === "Claude" || n === "Agent"), people);
  const t2 = await until("ag2", () => textOf(b, "ag2"), (t) => t === "Second Claude", 3000);
  const t3 = await until("ag3", () => textOf(b, "ag3"), (t) => t === "Who am I", 3000);
  ok("every agent change ends on the board as it was sent", t2 === "Second Claude" && t3 === "Who am I", [t2, t3]);

  // A link: the cursor goes between its ends, which show the outline; a drawing: to where it starts.
  await agent("s2", "board.connect", { links: [{ from: "ag2", to: "ag3" }] });
  const linked = await until("the link's outline", peers, (l) => l.some((p) => p.cursor?.x === 1150 && p.cursor.y === 265), 4000);
  const s2 = linked.find((p) => p.cursor?.x === 1150 && p.cursor.y === 265);
  ok("connecting, its cursor goes between the two ends and outlines both", !!s2 && s2.label === "Claude · Stephen's" && ["ag2", "ag3"].every((id) => s2.outlines.some((o) => o.of === id)), s2);
  await agent("s2", "board.draw", { strokes: [{ points: [[1300, 100], [1360, 160], [1420, 100]] }] });
  const drew = await until("the drawing", peers, (l) => l.some((p) => p.cursor?.x === 1300 && p.cursor.y === 100), 4000);
  ok("drawing, its cursor goes to where the stroke starts", drew.some((p) => p.cursor?.x === 1300 && p.cursor.y === 100), drew.map((p) => p.cursor));

  // 5. Resting: the agents fade.
  const faded = await until("the agents to fade", peers, (l) => l.length > 0 && l.every((p) => p.opacity < 0.05), 9000);
  ok("an agent that has done nothing for a few seconds fades out", faded.length > 0 && faded.every((p) => p.opacity < 0.05), faded.map((p) => p.opacity));

  // 6. Saying something (board.say, whiteboard#816).
  const line = "Grouping these by theme next";
  const revOf = async () => (await agent("s1", "board.read", {})).result.board.rev as number;
  const revBefore = await revOf();
  const say = await agent("s1", "board.say", { text: line });
  ok("board.say answers at once with what it said", say.ms < 300 && say.result?.said === line, { ms: Math.round(say.ms), result: say.result });
  const heard = await until("the say in Blake's window", peers, (l) => l.some((p) => p.say?.text === line), 4000);
  const sayAt = Date.now();
  const sp = heard.find((p) => p.say?.text === line);
  ok("Blake's window shows what Stephen's agent said, on its cursor", !!sp?.say?.onCursor && sp.say.width > 40 && sp.opacity > 0.95, sp);
  ok("marked as the agent's: its AI badge, its tag reading whose agent it is, a dashed ring", sp?.badge === "AI" && sp.label === "Claude · Stephen's" && sp.tag?.includes("Claude · Stephen's") === true && sp.say?.ring === "dashed", sp && { badge: sp.badge, label: sp.label, ring: sp.say?.ring });
  ok("where that agent last worked on the board (the sticky it moved)", sp?.cursor?.x === 880 && sp.cursor.y === 405, sp?.cursor);
  const mineSaid = await until("Stephen's window", () => a.evaluate<AgentView[]>(`__a.peers()`), (l) => l.some((p) => p.say?.text === line), 3000);
  ok("Stephen's own window shows it too, as his agent's", mineSaid.some((p) => p.say?.text === line && p.label === "Claude · yours"), mineSaid.map((p) => [p.label, p.say?.text]));
  const fading = await until("the say to fade", peers, (l) => l.some((p) => p.say?.text === line && p.say.fading), 9000);
  const fadeMs = Date.now() - sayAt;
  ok("it shows for a few seconds, then fades", fading.some((p) => p.say?.fading) && fadeMs >= 3500 && fadeMs <= 7500, { fadeMs });
  const gone = await until("the say to go", peers, (l) => !l.some((p) => p.say), 3000);
  ok("and is gone", !gone.some((p) => p.say), gone.map((p) => p.say));
  const rested = await until("the agent to rest", peers, (l) => l.length > 0 && l.every((p) => p.opacity < 0.05), 6000);
  ok("then the agent rests as after any act", rested.every((p) => p.opacity < 0.05), rested.map((p) => p.opacity));
  const revAfter = await revOf();
  ok("it was never a change: the board's rev is as it was", revAfter === revBefore, { revBefore, revAfter });
  ok("and it's on no block in Blake's board", !(await b.evaluate<boolean>(`__a.onBoard(${JSON.stringify(line)})`)));
  const long = await agent("s1", "board.say", { text: "x".repeat(53) }).then(() => "passed", (e) => String(e));
  ok("a line over 52 characters is refused", /52/.test(long), long);

  // 3. Show agents' cursors, unticked: changes show as they land.
  await b.evaluate(`document.querySelector('[data-show-agents]').click()`);
  await sleep(300);
  const none = await peers();
  ok("unticking Show agents' cursors takes the agents away", none.length === 0, none.length);
  await agent("s1", "board.say", { text: "Not shown with agents off" });
  await sleep(800);
  const quiet = await b.evaluate<boolean>(`!document.querySelector('[data-agent-say]')`);
  ok("with it unticked, what an agent says isn't shown in that window either", quiet);
  await b.evaluate(`__a.watch('ag4')`);
  await agent("s1", "board.add", { blocks: [{ id: "ag4", type: "sticky", x: 700, y: 560, w: 200, h: 150, props: { text: "Shown as it lands", color: "yellow" } }] });
  await until("ag4", () => textOf(b, "ag4"), (t) => t === "Shown as it lands", 4000);
  await sleep(200);
  const off = (await b.evaluate<Sample[]>(`__a.stop()`)).filter((s) => s.has);
  ok("with it off, an agent's change shows whole as it lands, with no cursor", off.length > 0 && off[0].opacity === 1 && off[0].text === "Shown as it lands" && (await peers()).length === 0, off[0]);
  await b.evaluate(`document.querySelector('[data-show-agents]').click()`);
  await sleep(200);
  await agent("s1", "board.update", { blocks: [{ id: "ag4", props: { text: "Shown as it lands, and back on" } }] });
  const back = await until("the agent back", peers, (l) => l.length > 0, 3000);
  ok("ticking it again brings agents back", back.length > 0);

  // 6. An empty board: a new session says something with nowhere on it to be.
  const doc = (await agent("s1", "board.read", {})).result.board;
  const all = [...(doc.blocks ?? []), ...(doc.frames ?? []), ...(doc.links ?? []), ...(doc.ink ?? [])].map((x: { id: string }) => x.id);
  if (all.length) await agent("s1", "board.delete", { items: all, confirm: true });
  const left = (await agent("s1", "board.read", {})).result.board;
  ok("(the board is empty now)", !(left.blocks ?? []).length && !(left.frames ?? []).length, { blocks: left.blocks?.length, frames: left.frames?.length });
  await agent("s5", "board.say", { text: "Starting a fresh board" });
  type Corner = { text?: string; tag?: string; badge?: string; label?: string; inWindow: boolean; hits: string[]; opacity: number } | null;
  const corner = await until("the say in the corner", () => b.evaluate<Corner>(`__a.corner()`), (c) => c?.text === "Starting a fresh board", 4000);
  ok("on an empty board, what an agent says shows in the window's corner, marked as the agent's", corner?.text === "Starting a fresh board" && corner.badge === "AI" && corner.label === "Claude · Stephen's" && corner.tag?.includes("Claude · Stephen's") === true && corner.opacity > 0.95, corner);
  ok("inside the window and clear of the drawing bar and the panels", !!corner?.inWindow && corner.hits.length === 0, corner && { inWindow: corner.inWindow, hits: corner.hits });
  const cornerGone = await until("the corner say to go", () => b.evaluate<Corner>(`__a.corner()`), (c) => c === null, 9000);
  ok("and fades away there too", cornerGone === null);
}

// A run that hangs fails instead of holding things up.
const overall = setTimeout(() => {
  ok("the run finished within 4 minutes", false);
  console.log(`\nagent-presence-live: ${pass} passed, ${fail} failed`);
  for (const f of cleanups) f();
  for (const p of procs) p.kill();
  process.exit(1);
}, 240_000);
try {
  await main();
  clearTimeout(overall);
} catch (err) {
  ok("the run finished", false, String(err));
} finally {
  console.log(`\nagent-presence-live: ${pass} passed, ${fail} failed`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, results }, null, 2));
  if (!keep) {
    for (const f of cleanups) f();
    for (const p of procs) p.kill();
    await stopVite?.();
    await sleep(500);
    try {
      if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10 });
    } catch {
      /* the browser still holds a file: the temp folder keeps it */
    }
    process.exit(fail ? 1 : 0);
  }
}
