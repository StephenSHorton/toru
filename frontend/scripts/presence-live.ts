// presence-live: two Torus on one shared board, each seeing the other
// (whiteboard#65): cursors, selections, typing and leaving.
//
//   bun scripts/presence-live.ts [--port 47802] [--json out.json] [--keep]
//
// Two Torus, "Stephen" (who shares the board) and "Blake" (who joined it),
// each with its own board store and sharing service, in one room (Go's
// shared board demo server, board_share_demo_test.go, with the room in its
// own process). Each one's board window runs in its own page of headless
// Edge or Chrome. Everything is driven by synthetic events inside each page
// (pointer moves, a click, text typed into a field): the real mouse and
// keyboard are never touched, nothing shows on screen, focus never leaves
// the window you're in, and the browser is muted.
//
// `--toru` runs the checks on two real Toru copies instead: build/bin/toru.exe
// (or `--exe <path>`) started twice as test copies (TORU_PROFILE, their own
// APPDATA and LOCALAPPDATA, TORU_TEST_QUIET=1: no home window, no global
// hotkeys, no tray icon, board windows hidden; TORU_BROWSER_ARGS="--mute-audio
// --remote-debugging-port=..."), driven through their agent pipes (`toru.exe
// ctl`) and synthetic events in their hidden board windows. They meet in a
// fresh room on the real brokers, so it needs the internet. A hidden window
// paints no frames, so the glide and the fade, which are drawn frame by
// frame, are checked in the browser run only.
//
// It checks, each way (Stephen seen from Blake's Toru, Blake from Stephen's):
// 1. The cursor: shows with the person's name and colour where they point,
//    glides there (positions between the old and new place on the frames
//    between), hides when the pointer leaves the window, fades when still.
// 2. The selection: an outline in their colour, with their name; turned
//    with a turned block; a line they pick, highlighted along its path in
//    their colour, with their name, gone when they let go of it
//    (whiteboard#78).
// 3. Typing: the letters appear in the other's window before they're sent
//    as a change, with a caret in their colour; two people typing in one
//    sticky at once both keep every letter, and both Torus end the same.
// 4. Leaving: closing the board window takes their cursor away.
// 5. Cursor chat (whiteboard#66): / opens an empty pill on their cursor,
//    seen by the other; the letters show there as they type; Enter sends
//    the line up, faded, and starts a fresh one; the pill fades about 5 s
//    after the last key; ? opens it too and Esc closes it at once; / in a
//    sticky types itself and opens nothing; and (on real copies) no message
//    is anywhere in either Toru's files.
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
  // The board's lines, by id, and a press on one (as on its middle).
  lines: () => [...document.querySelectorAll('[data-slot="board-line-hit"]')].map((l) => l.dataset.line),
  lineRect: (id) => { const r = document.querySelector('[data-slot="board-line-hit"][data-line="' + id + '"]').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; },
  pickLine: (id) => {
    const el = document.querySelector('[data-slot="board-line-hit"][data-line="' + id + '"]');
    const at = el.getPointAtLength(el.getTotalLength() / 2).matrixTransform(el.getScreenCTM());
    const o = { clientX: at.x, clientY: at.y, bubbles: true, composed: true, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...o, buttons: 0 }));
  },
  pickedLine: () => document.querySelector('[data-slot="board-line"][data-selected]') ? true : false,
  // How far a block is turned (degrees), and its middle on screen.
  turn: (el) => { const m = new DOMMatrix(getComputedStyle(el).transform === 'none' ? undefined : getComputedStyle(el).transform); const r = parseFloat(getComputedStyle(el).rotate) || 0; return Math.round((Math.atan2(m.b, m.a) * 180 / Math.PI + r) * 10) / 10; },
  middle: (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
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
  // A key pressed where the focus is, as the browser sends it: whether the page took it (preventDefault).
  key: (key, at) => {
    const el = at || document.activeElement || document.body;
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true, shiftKey: key === '?' });
    el.dispatchEvent(e);
    return { prevented: e.defaultPrevented, on: el.tagName };
  },
  // This person's own cursor chat.
  myChat: () => {
    const c = document.querySelector('[data-slot="cursor-chat"]');
    const i = c?.querySelector('input');
    return c ? { text: i.value, focused: document.activeElement === i, fading: c.hasAttribute('data-fading'), sent: c.querySelector('[data-slot="chat-sent"]')?.textContent ?? '' } : null;
  },
  // Types into the open pill, one key at a time.
  chatType: async (text, gap = 70) => {
    const i = document.querySelector('[data-slot="cursor-chat-input"]');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const ch of text) {
      i.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true }));
      set.call(i, i.value + ch);
      i.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      await new Promise((r) => setTimeout(r, gap));
    }
  },
  chatKey: (key) => __p.key(key, document.querySelector('[data-slot="cursor-chat-input"]')),
  // What this window shows of the other person's chat, by name.
  peerChat: (name) => {
    const el = [...document.querySelectorAll('[data-slot="presence-peer"]')].find((e) => e.dataset.name === name);
    const c = el?.querySelector('[data-slot="presence-chat"]');
    if (!c) return el?.querySelector('[data-slot="presence-cursor"]') ? { open: false, name: el.querySelector('[data-slot="presence-name"]')?.textContent ?? '' } : null;
    const line = c.querySelector('[data-slot="chat-line"]').getBoundingClientRect();
    return { open: true, text: c.dataset.text, sent: c.dataset.sent, fading: c.hasAttribute('data-fading'), lineHeight: line.height, background: getComputedStyle(c.querySelector('[data-slot="chat-line"]')).backgroundColor };
  },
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
      outlines: [...el.querySelectorAll('[data-slot="presence-outline"]')].map((o) => { const r = o.getBoundingClientRect(); return { of: o.dataset.of, tag: o.textContent, left: r.left, top: r.top, width: r.width, height: r.height, border: getComputedStyle(o).borderTopColor, turn: __p.turn(o), middle: __p.middle(o), shown: o.style.display !== 'none' }; }),
      line: (() => { const l = el.querySelector('[data-slot="presence-line"]'); if (!l || l.style.display === 'none') return null; const p = l.querySelector('path'); const r = p.getBoundingClientRect(); return { of: l.dataset.of, tag: l.textContent, stroke: getComputedStyle(p).stroke, peer: getComputedStyle(l).getPropertyValue('--peer').trim(), left: r.left, top: r.top, width: r.width, height: r.height }; })(),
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

type Rig = { a: Page; b: Page; reopenA: () => Promise<Page>; frames: boolean; /** Each Toru's own files, on real copies. */ stores?: string[] };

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
  ctl(stephen, "board.add", { id, blocks: [{ id: "turned", type: "sticky", x: 100, y: 430, w: 180, h: 130, rotation: 20, props: { text: "Turned", color: "green" } }] });
  ctl(stephen, "board.connect", { id, links: [{ from: "goal", to: "turned", fromPort: "bottom", toPort: "top" }] });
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
  return {
    a,
    b,
    frames: false,
    stores: copies.map((c) => c.dir),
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
  return { a, b, frames: true, reopenA: () => open(base, "Stephen's Toru") };
}

// ── the checks ──────────────────────────────────────────────────────────

type PeerView = {
  color: string;
  cursor: { x: number; y: number; screenX: number; screenY: number; opacity: number; name: string; fill: string } | null;
  outlines: { of: string; tag: string; left: number; top: number; width: number; height: number; border: string; turn: number; middle: { x: number; y: number }; shown: boolean }[];
  line: { of: string; tag: string; stroke: string; peer: string; left: number; top: number; width: number; height: number } | null;
  caret: { block: string; at: number; left: number; top: number; height: number; color: string; tag: string } | null;
} | null;

async function cursorChecks(from: Page, to: Page, name: string, frames: boolean) {
  const peer = () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`);
  const p1 = await from.evaluate<{ x: number; y: number }>(`__p.center('goal')`);
  await from.evaluate(`__p.move(${p1.x}, ${p1.y})`);
  let v = await until(`${name}'s cursor`, peer, (v) => !!v?.cursor);
  ok(`${to.name} shows ${name}'s cursor with their name`, v?.cursor?.name === name, v?.cursor?.name);
  ok(`${name}'s cursor is in their own colour`, !!v?.color && v.cursor?.fill === "var(--peer)", v?.color);
  // Where it is: over the same block, on the other person's screen.
  v = await until(`${name}'s cursor to settle`, peer, (v) => !!v?.cursor && Math.abs(v.cursor.screenX - 0) > 0, 1000);
  await sleep(500);
  v = await peer();
  const goal = await to.evaluate<{ left: number; top: number; width: number; height: number }>(`__p.rect('goal')`);
  const cx = v!.cursor!.screenX, cy = v!.cursor!.screenY;
  ok(`${name}'s cursor shows over the block they point at`, cx > goal.left + goal.width * 0.3 && cx < goal.left + goal.width * 0.7 && cy > goal.top + goal.height * 0.3 && cy < goal.top + goal.height * 0.7, { cursor: [cx, cy], block: goal });

  // It glides: a jump of 300 px shows as a run of places between.
  if (!frames) {
    await from.evaluate(`__p.move(${p1.x + 300}, ${p1.y + 120})`);
    const x0 = v!.cursor!.x;
    const moved = await until(`${name}'s cursor to move`, peer, (w) => !!w?.cursor && w.cursor.x > x0 + 100, 4000);
    ok(`${name}'s cursor follows them`, !!moved?.cursor, moved?.cursor);
  } else {
  const track = to.evaluate<number[][]>(`__p.track(${JSON.stringify(name)}, 700)`);
  await sleep(50);
  await from.evaluate(`__p.move(${p1.x + 300}, ${p1.y + 120})`);
  const path = await track;
  const xs = path.map((p) => p[0]);
  const between = xs.filter((x) => x > cx + 15 && x < cx + 285).length;
  const steps = xs.slice(1).map((x, i) => Math.abs(x - xs[i]));
  ok(`${name}'s cursor glides to a new place (frames between the two, no jump)`, between >= 3 && Math.max(...steps) < 200, { framesBetween: between, biggestStep: Math.max(...steps), samples: xs.length });
  }

  // Leaving the window hides it; coming back shows it.
  await from.evaluate(`__p.leave()`);
  v = await until(`${name}'s cursor to hide`, peer, (v) => !!v && !v.cursor, 3000);
  ok(`${name}'s cursor hides when their pointer leaves their window`, !!v && !v.cursor, v);
  await from.evaluate(`__p.move(${p1.x}, ${p1.y})`);
  v = await until(`${name}'s cursor back`, peer, (v) => !!v?.cursor, 3000);
  ok(`${name}'s cursor shows again when their pointer comes back`, !!v?.cursor);
}

async function fadeCheck(to: Page, name: string) {
  const v = await until(`${name}'s cursor to fade`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => !!v?.cursor && v.cursor.opacity < 0.05, 14000);
  ok(`${name}'s cursor fades once it's been still for a while`, !!v?.cursor && v.cursor.opacity < 0.05, v?.cursor?.opacity);
}

async function selectionChecks(from: Page, to: Page, name: string, block: string) {
  await from.evaluate(`__p.click(${JSON.stringify(block)})`);
  const sel = await until(`${from.name}'s selection`, () => from.evaluate<string[]>(`__p.selected()`), (s) => s.includes(block), 2000);
  ok(`${from.name} selected ${block}`, sel.includes(block), sel);
  const v = await until(`${name}'s outline`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => !!v?.outlines.some((o) => o.of === block));
  const o = v?.outlines.find((o) => o.of === block);
  const r = await to.evaluate<{ left: number; top: number; width: number; height: number }>(`__p.rect(${JSON.stringify(block)})`);
  ok(`${to.name} outlines what ${name} selected, with their name`, !!o && o.tag === name && Math.abs(o.left - (r.left - 3)) < 4 && Math.abs(o.width - (r.width + 6)) < 4, { outline: o, block: r });
  ok(`the outline is in ${name}'s colour`, !!o && o.border !== "rgba(0, 0, 0, 0)", o?.border);
}

// A turned block someone selected: the outline turned with it, about the same middle.
async function turnedChecks(from: Page, to: Page, name: string, block: string) {
  await from.evaluate(`__p.click(${JSON.stringify(block)})`);
  const sel = await until(`${from.name}'s selection`, () => from.evaluate<string[]>(`__p.selected()`), (s) => s.includes(block), 2000);
  ok(`${from.name} selected the turned block ${block}`, sel.includes(block), sel);
  const v = await until(`${name}'s outline of ${block}`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => !!v?.outlines.some((o) => o.of === block && o.shown));
  const o = v?.outlines.find((o) => o.of === block);
  const b = await to.evaluate<{ turn: number; middle: { x: number; y: number } }>(`({ turn: __p.turn(__p.block(${JSON.stringify(block)})), middle: __p.middle(__p.block(${JSON.stringify(block)})) })`);
  ok(
    `${to.name} turns ${name}'s outline with the turned block (same angle, same middle), with their name`,
    !!o && o.tag === name && b.turn !== 0 && Math.abs(o.turn - b.turn) < 0.5 && Math.hypot(o.middle.x - b.middle.x, o.middle.y - b.middle.y) < 3,
    { outline: o && { turn: o.turn, middle: o.middle, tag: o.tag }, block: b },
  );
}

// A line someone picked: along its path, in their colour, with their name; gone once they pick a block.
async function lineChecks(from: Page, to: Page, name: string, block: string) {
  const [id] = await from.evaluate<string[]>(`__p.lines()`);
  ok(`the board has a line to pick`, !!id, id);
  if (!id) return;
  await from.evaluate(`__p.pickLine(${JSON.stringify(id)})`);
  const picked = await until(`${from.name}'s picked line`, () => from.evaluate<boolean>(`__p.pickedLine()`), (v) => v, 2000);
  ok(`${from.name} picked the line`, picked);
  const v = await until(`${name}'s line`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => v?.line?.of === id);
  const l = v?.line;
  const r = await to.evaluate<{ left: number; top: number; width: number; height: number }>(`__p.lineRect(${JSON.stringify(id)})`);
  ok(
    `${to.name} highlights the line ${name} picked, along its path, with their name`,
    !!l && l.tag === name && Math.abs(l.left - r.left) < 3 && Math.abs(l.top - r.top) < 3 && Math.abs(l.width - r.width) < 3 && Math.abs(l.height - r.height) < 3,
    { line: l, board: r },
  );
  const rgb = (hex: string) => `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
  ok(`the line is highlighted in ${name}'s colour`, !!l && !!l.peer && l.stroke === rgb(l.peer), l && { stroke: l.stroke, peer: l.peer });
  // Picking a block lets go of the line.
  await from.evaluate(`__p.click(${JSON.stringify(block)})`);
  const gone = await until(`${name}'s line to go`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => !!v && !v.line, 3000);
  ok(`the highlight goes once ${name} picks a block instead`, !!gone && !gone.line, gone?.line);
}

async function typingChecks(from: Page, to: Page, name: string, block: string, words: string) {
  const before = await to.evaluate<string>(`__p.text(${JSON.stringify(block)})`);
  // Type, then look at the other window while typing goes on (Go gets the change after a pause).
  const typing = from.evaluate(`__p.type(${JSON.stringify(block)}, ${JSON.stringify(words)}, 60)`);
  const shown = await until(`${name}'s letters in ${to.name}`, () => to.evaluate<string>(`__p.text(${JSON.stringify(block)})`), (t) => t !== before && t.length > before.length + 2, 3000);
  const v = await to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`);
  await typing;
  ok(`${to.name} shows ${name}'s letters as they type`, shown.startsWith(before) && words.startsWith(shown.slice(before.length)) && shown.length < before.length + words.length + 1, { shown, typed: words });
  ok(`${to.name} shows ${name}'s caret in their colour, by their letters`, !!v?.caret && v.caret.block === block && v.caret.tag === name && v.caret.height > 4, v?.caret);
  const done = await until(`the text to land in ${to.name}`, () => to.evaluate<string>(`__p.text(${JSON.stringify(block)})`), (t) => t === before + words, 4000);
  ok(`${name}'s text lands in ${to.name}`, done === before + words, done);
  await from.evaluate(`__p.blur()`);
  const tGone = Date.now();
  // Waits longer than the check allows, so a late one says how late it was.
  const gone = await until(`${name}'s caret to go`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => !v?.caret, 10000);
  const goneMs = Date.now() - tGone;
  ok(`${name}'s caret goes when they stop typing`, !gone?.caret && goneMs < 3000, { caret: gone?.caret ?? null, ms: goneMs });
}

async function bothTypeChecks(a: Page, b: Page, block: string) {
  const [start] = await until(
    "both Torus to show the same text first",
    async () => [await a.evaluate<string>(`__p.text(${JSON.stringify(block)})`), await b.evaluate<string>(`__p.text(${JSON.stringify(block)})`)],
    ([x, y]) => x === y,
    6000,
  );
  // Both at the end of the same sticky, typing at once, in bursts with pauses
  // so several changes go each way, some crossing in flight.
  const wordsA = [" s1", " s2", " s3"];
  const wordsB = [" b1", " b2", " b3"];
  await a.evaluate(`__p.caretToEnd(${JSON.stringify(block)})`);
  await b.evaluate(`__p.caretToEnd(${JSON.stringify(block)})`);
  const runA = (async () => {
    for (const w of wordsA) {
      await a.evaluate(`__p.caretToEnd(${JSON.stringify(block)}); __p.type(${JSON.stringify(block)}, ${JSON.stringify(w)}, 35)`);
      await sleep(900);
    }
  })();
  const runB = (async () => {
    await sleep(300);
    for (const w of wordsB) {
      await b.evaluate(`__p.caretToEnd(${JSON.stringify(block)}); __p.type(${JSON.stringify(block)}, ${JSON.stringify(w)}, 35)`);
      await sleep(700);
    }
  })();
  await Promise.all([runA, runB]);
  await a.evaluate(`__p.blur()`);
  await b.evaluate(`__p.blur()`);
  const read = async () => [await a.evaluate<string>(`__p.text(${JSON.stringify(block)})`), await b.evaluate<string>(`__p.text(${JSON.stringify(block)})`)];
  const [ta, tb] = await until("both Torus to agree", read, ([x, y]) => x === y && [...wordsA, ...wordsB].every((w) => x.includes(w)), 8000);
  const letters = (t: string) => [...t].sort().join("");
  ok(
    "two people typing at the same spot in one sticky at once both keep every letter, and both Torus end the same",
    ta === tb && letters(ta) === letters(start + [...wordsA, ...wordsB].join("")),
    { stephen: ta, blake: tb },
  );
}

/** One types at the start of a sticky while the other types at its end: both words whole. */
async function apartTypeChecks(a: Page, b: Page, block: string) {
  const start = await a.evaluate<string>(`__p.text(${JSON.stringify(block)})`);
  await a.evaluate(`(() => { const el = __p.field(${JSON.stringify(block)}); el.focus(); el.setSelectionRange(0, 0); })()`);
  await b.evaluate(`__p.caretToEnd(${JSON.stringify(block)})`);
  await Promise.all([
    a.evaluate(`__p.type(${JSON.stringify(block)}, "Stephen first: ", 45)`),
    b.evaluate(`__p.type(${JSON.stringify(block)}, " — Blake last", 45)`),
  ]);
  await a.evaluate(`__p.blur()`);
  await b.evaluate(`__p.blur()`);
  const want = "Stephen first: " + start + " — Blake last";
  const read = async () => [await a.evaluate<string>(`__p.text(${JSON.stringify(block)})`), await b.evaluate<string>(`__p.text(${JSON.stringify(block)})`)];
  const [ta, tb] = await until("both Torus to agree", read, ([x, y]) => x === want && y === want, 8000);
  ok("two people typing in one sticky at once, at its start and its end, both keep their words whole", ta === want && tb === want, { stephen: ta, blake: tb, want });
}

/** A text label typed with the text tool: its letters show in the other window as they're typed, with the caret. */
async function labelChecks(from: Page, to: Page, name: string) {
  await from.evaluate(`document.querySelector('[data-tool="text"]').click()`);
  await until("the text tool", () => from.evaluate<boolean>(`!!document.querySelector('[data-slot="tool-surface"]')`), (v) => v, 2000);
  // A press on empty board, right of the sticky.
  await from.evaluate(`(() => {
    const s = document.querySelector('[data-slot="tool-surface"]');
    const g = __p.rect('goal');
    const o = { clientX: g.left + g.width + 120, clientY: g.top + 40, bubbles: true, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    s.dispatchEvent(new PointerEvent('pointerdown', o));
    s.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
  })()`);
  await until("the label editor", () => from.evaluate<boolean>(`document.activeElement?.dataset?.slot === 'shape-text-editor'`), (v) => v, 2000);
  const words = "Live label";
  const typing = from.evaluate(`(async () => {
    const el = document.activeElement;
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    for (const ch of ${JSON.stringify(words)}) {
      set.call(el, el.value + ch);
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      await new Promise((r) => setTimeout(r, 60));
    }
  })()`);
  const seen = await until(
    `${name}'s label in ${to.name}`,
    () => to.evaluate<{ text: string; caret: boolean } | null>(`(() => {
      const el = [...document.querySelectorAll('[data-slot="presence-peer"]')].find((e) => e.dataset.name === ${JSON.stringify(name)});
      const l = el?.querySelector('[data-slot="presence-label"]');
      const c = el?.querySelector('[data-slot="presence-caret"]');
      return l ? { text: l.dataset.text, caret: !!c && c.style.display !== 'none' && c.getBoundingClientRect().height > 4 } : null;
    })()`),
    (v) => !!v && v.text.length >= 3 && v.text.length < words.length,
    3000,
  );
  await typing;
  ok(`${to.name} shows the label ${name} is typing, letter by letter, with their caret`, !!seen && words.startsWith(seen.text) && seen.caret, seen);
  await from.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  const landed = await until(
    `the label to land in ${to.name}`,
    () => to.evaluate<boolean>(`[...document.querySelectorAll('[data-slot="board-block"][data-ink]')].some((b) => b.textContent.includes(${JSON.stringify(words)}))`),
    (v) => v,
    4000,
  );
  ok(`${name}'s label lands on the board in ${to.name}`, landed);
  await from.evaluate(`document.querySelector('[data-tool="select"]').click()`);
}

type ChatView = { open: boolean; text?: string; sent?: string; fading?: boolean; lineHeight?: number; background?: string; name?: string } | null;
type MyChat = { text: string; focused: boolean; fading: boolean; sent: string } | null;

/** Cursor chat (whiteboard#66), from one Toru, seen from the other. */
async function chatChecks(from: Page, to: Page, name: string, words: string[]) {
  const theirs = () => to.evaluate<ChatView>(`__p.peerChat(${JSON.stringify(name)})`);
  const mine = () => from.evaluate<MyChat>(`__p.myChat()`);
  // The pointer on the board, away from the sticky, and no text box focused.
  await from.evaluate(`__p.blur()`);
  // The sticky selected, so a key that reached the board could delete it.
  await from.evaluate(`__p.click('goal')`);
  const g = await from.evaluate<{ left: number; top: number; width: number; height: number }>(`__p.rect('goal')`);
  await from.evaluate(`__p.move(${g.left + g.width + 60}, ${g.top + g.height + 40})`);
  await until(`${name}'s cursor in ${to.name}`, theirs, (v) => !!v, 4000);

  // / opens an empty pill (the board's sharing shows a moment after it opens: press again until it does).
  const opened = await until(`${from.name}'s pill to open`, async () => { if (!(await mine())) await from.evaluate(`__p.key('/')`); return mine(); }, (v) => !!v, 8000);
  const me = await mine();
  ok(`/ opens an empty pill on ${name}'s cursor, with the keys in it`, !!opened && me?.text === "" && me.focused, me);
  let v = await until(`${name}'s pill in ${to.name}`, theirs, (v) => !!v?.open, 3000);
  ok(`${to.name} sees the empty pill appear on ${name}'s cursor`, !!v?.open && v.text === "", v);

  // Letter by letter.
  const typing = from.evaluate(`__p.chatType(${JSON.stringify(words[0])}, 90)`);
  v = await until(`${name}'s letters in ${to.name}`, theirs, (v) => !!v?.open && (v.text?.length ?? 0) >= 3, 3000);
  const partway = v;
  await typing;
  v = await until(`all of ${name}'s line in ${to.name}`, theirs, (v) => v?.text === words[0], 3000);
  ok(`${to.name} shows ${name}'s message letter by letter as they type`, !!partway?.text && partway.text.length < words[0].length && words[0].startsWith(partway.text) && v?.text === words[0], { partway: partway?.text, whole: v?.text });
  ok(`${name}'s message is one line on their cursor, in their colour`, !!v?.lineHeight && v.lineHeight < 30 && v.background !== "rgba(0, 0, 0, 0)", v);
  ok(`${from.name} shows the same letters in ${name}'s own pill`, (await mine())?.text === words[0], await mine());

  // Keys in the pill are the pill's: none reaches the board's shortcuts (delete, tools, the fit key, Space's hand).
  const boardNow = `(() => ({ goal: !!__p.block('goal'), blocks: document.querySelectorAll('[data-slot="board-block"]').length, tool: document.querySelector('[data-tool][data-pressed], [data-tool][aria-pressed="true"], [data-tool][data-state="on"]')?.dataset.tool ?? '', world: document.querySelector('[data-slot="board-world"]')?.getAttribute('style') ?? '' }))()`;
  const before = await from.evaluate<object>(boardNow);
  const keys = ["Delete", "Backspace", " ", "1", "r", "v", "t", "s", "z"];
  const cancelled: string[] = [];
  for (const k of keys) if ((await from.evaluate<{ prevented: boolean }>(`__p.chatKey(${JSON.stringify(k)})`)).prevented) cancelled.push(k);
  await sleep(300);
  const after = await from.evaluate<object>(boardNow);
  ok(`keys typed in ${name}'s pill never reach the board (no delete, no tool change, no zoom), and none is cancelled`, JSON.stringify(before) === JSON.stringify(after) && (await mine()) !== null && cancelled.length === 0, { before, after, cancelled });

  // Enter: the line goes up, faded, and a fresh one starts.
  const enter = await from.evaluate<{ prevented: boolean }>(`__p.chatKey('Enter')`);
  v = await until(`${name}'s line sent in ${to.name}`, theirs, (v) => v?.sent === words[0] && v.text === "", 3000);
  const own = await mine();
  ok(`Enter sends ${name}'s line up and starts a fresh one, seen in ${to.name}`, enter.prevented && v?.sent === words[0] && v.text === "" && own?.sent === words[0] && own.text === "", { theirs: v, own });
  v = await until(`${name}'s sent line to go in ${to.name}`, theirs, (v) => !!v?.open && !v.sent, 5000);
  ok(`the line ${name} sent goes after a moment, and the pill stays`, !!v?.open && !v.sent, v);
  // A key in the same moment as Enter starts the fresh line, not the old one.
  const quick = await from.evaluate<MyChat>(`(async () => { await __p.chatType("ok", 0); __p.chatKey('Enter'); await __p.chatType("y", 0); await new Promise((r) => setTimeout(r, 50)); return __p.myChat(); })()`);
  ok(`a key right after Enter goes on the fresh line in ${name}'s pill`, quick?.text === "y" && quick.sent === "ok", quick);

  // About 5 s after the last key it fades, then closes, and the name comes back.
  await from.evaluate(`__p.chatType(${JSON.stringify(words[1])}, 60)`);
  const lastKey = Date.now();
  // Fading lasts 0.4 s; the real room keeps no order, so that one message can
  // come after the close and be dropped: the pill then goes without the fade.
  v = await until(`${name}'s pill to fade in ${to.name}`, theirs, (v) => !!v?.fading || (!!v && !v.open), 8000);
  const fadedAfter = Date.now() - lastKey;
  ok(`${name}'s pill fades about 5 s after their last key, in ${to.name}`, !!v && (!!v.fading || !v.open) && fadedAfter > 4300 && fadedAfter < 6500, { fadedAfterMs: fadedAfter, sawFading: !!v?.fading });
  v = await until(`${name}'s pill to close in ${to.name}`, theirs, (v) => !!v && !v.open, 3000);
  ok(`then it's gone and ${name}'s cursor is back to normal, with their name`, !!v && !v.open && v.name === name && (await mine()) === null, { theirs: v, own: await mine() });

  // ? opens it too, and Esc closes it at once.
  await from.evaluate(`__p.key('?')`);
  await from.evaluate(`__p.chatType("brb", 40)`);
  await until(`${name}'s pill again in ${to.name}`, theirs, (v) => v?.text === "brb", 3000);
  await from.evaluate(`__p.chatKey('Escape')`);
  const ownGone = (await mine()) === null;
  const t0 = Date.now();
  v = await until(`${name}'s pill to close at Esc in ${to.name}`, theirs, (v) => !!v && !v.open, 2000);
  ok(`? opens the pill too, and Esc closes it at once, in ${to.name} as well`, ownGone && !!v && !v.open && Date.now() - t0 < 1500, { ownGone, theirs: v, ms: Date.now() - t0 });

  // In a sticky, / and ? are the sticky's.
  await from.evaluate(`__p.caretToEnd('goal')`);
  const inSticky = await from.evaluate<{ prevented: boolean; on: string }>(`__p.key('/')`);
  const inSticky2 = await from.evaluate<{ prevented: boolean; on: string }>(`__p.key('?')`);
  await from.evaluate(`__p.type('goal', '/?', 30)`);
  const text = await from.evaluate<string>(`__p.text('goal')`);
  ok(`in a sticky, / and ? type themselves and open no pill`, inSticky.on === "TEXTAREA" && !inSticky.prevented && !inSticky2.prevented && (await mine()) === null && text.endsWith("/?"), { inSticky, inSticky2, pill: await mine(), text });
  // Back as it was.
  await from.evaluate(`(async () => { const el = __p.field('goal'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(el, el.value.slice(0, -2)); el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); })()`);
  await from.evaluate(`__p.blur()`);
  await sleep(400);
}

/** Real key events (the browser's own, sent over DevTools, not the OS): / opens, letters and a space land, Enter sends, Esc closes. */
async function trustedKeysCheck(from: Page, to: Page, name: string) {
  const theirs = () => to.evaluate<ChatView>(`__p.peerChat(${JSON.stringify(name)})`);
  const mine = () => from.evaluate<MyChat>(`__p.myChat()`);
  const key = async (key: string, code: string, vk: number, text?: string) => {
    await from.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: vk, text, unmodifiedText: text });
    await from.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
  };
  await from.evaluate(`__p.blur()`);
  const g = await from.evaluate<{ left: number; top: number; width: number; height: number }>(`__p.rect('goal')`);
  await from.evaluate(`__p.move(${g.left + g.width + 60}, ${g.top + g.height + 40})`);
  await key("/", "Slash", 191, "/");
  const opened = await until(`${name}'s pill from a real /`, mine, (v) => !!v, 3000);
  ok(`a real / key opens ${name}'s pill, empty (the / isn't typed into it)`, opened?.text === "" && opened.focused, opened);
  const words = "hi there";
  for (const ch of words) {
    if (ch === " ") await key(" ", "Space", 32, " ");
    else await key(ch, `Key${ch.toUpperCase()}`, ch.toUpperCase().charCodeAt(0), ch);
    await sleep(50);
  }
  const typed = await mine();
  const seen = await until(`${name}'s real keys in ${to.name}`, theirs, (v) => v?.text === words, 3000);
  ok(`real letters and a space land in ${name}'s pill and on their cursor in ${to.name}`, typed?.text === words && seen?.text === words, { typed, seen });
  await key("Enter", "Enter", 13, "\r");
  const sent = await until(`${name}'s real Enter in ${to.name}`, theirs, (v) => v?.sent === words && v.text === "", 3000);
  ok(`a real Enter sends ${name}'s line up and starts a fresh one`, sent?.sent === words && sent.text === "", sent);
  await key("Escape", "Escape", 27);
  const tEsc = Date.now();
  const closed = await until(`${name}'s pill to close at a real Esc`, theirs, (v) => !!v && !v.open, 10000);
  const escMs = Date.now() - tEsc;
  ok(`a real Esc closes ${name}'s pill at once`, (await mine()) === null && !!closed && !closed.open && escMs < 2000, { closed, ms: escMs });
}

/** No chat message is in the board, nor (on real copies) anywhere in either Toru's files. */
async function chatNotSaved(rig: Rig, words: string[]) {
  const shown = (await rig.a.evaluate<string>(`document.querySelector('[data-slot="board-world"]')?.textContent ?? document.body.textContent`)) + (await rig.b.evaluate<string>(`document.querySelector('[data-slot="board-world"]')?.textContent ?? document.body.textContent`));
  const onBoard = words.filter((w) => shown.includes(w));
  let inFiles: string[] = [];
  if (rig.stores) {
    const walk = (dir: string): string[] => {
      let out: string[] = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) out = out.concat(walk(f));
        else {
          try {
            if (fs.statSync(f).size > 64 << 20) continue;
            const b = fs.readFileSync(f);
            for (const w of words) if (b.includes(Buffer.from(w, "utf8")) || b.includes(Buffer.from(w, "utf16le"))) out.push(`${f}: ${w}`);
          } catch {
            /* held open by the copy: skipped */
          }
        }
      }
      return out;
    };
    for (const d of rig.stores) inFiles = inFiles.concat(walk(d));
    // A control: the same walk finds the board's own text in the board's owner's files.
    const control = "Goal: build this board together";
    const hits = (dir: string) => {
      words.push(control);
      const found = walk(dir).filter((h) => h.endsWith(control));
      words.pop();
      return found.length;
    };
    const controls = rig.stores.map(hits);
    ok("the file scan works: it finds the board's own text in Stephen's Toru's files", controls[0] > 0, { filesWithBoardText: controls });
  }
  ok(`no chat message is on the board${rig.stores ? " or anywhere in either Toru's files" : ""}`, onBoard.length === 0 && inFiles.length === 0, { onBoard, inFiles: inFiles.slice(0, 5) });
}

async function leavingCheck(from: Page, to: Page, name: string) {
  await from.close();
  // Well inside the 9 s a window waits for someone not heard from: their going is said, not timed out.
  const v = await until(`${name} to go`, () => to.evaluate<PeerView>(`__p.peer(${JSON.stringify(name)})`), (v) => v === null, 3000);
  ok(`${name} closing the board takes their cursor away in ${to.name}`, v === null, v);
}

// ── run ─────────────────────────────────────────────────────────────────

async function main() {
  const rig = process.argv.includes("--toru") ? await toruRig() : await demoRig();
  const { b, frames } = rig;
  let { a } = rig;
  await sleep(800);
  await cursorChecks(a, b, "Stephen", frames);
  await cursorChecks(b, a, "Blake", frames);
  await selectionChecks(a, b, "Stephen", "goal");
  await selectionChecks(b, a, "Blake", "goal");
  await turnedChecks(a, b, "Stephen", "turned");
  await turnedChecks(b, a, "Blake", "turned");
  await lineChecks(a, b, "Stephen", "goal");
  await lineChecks(b, a, "Blake", "goal");
  await typingChecks(a, b, "Stephen", "goal", " and live cursors");
  await typingChecks(b, a, "Blake", "goal", " (Blake typed this)");
  await bothTypeChecks(a, b, "goal");
  await apartTypeChecks(a, b, "goal");
  await labelChecks(a, b, "Stephen");
  const chatWords = ["Hello from Stephen", "zq-stephen-7", "Blake here, hi", "zq-blake-9"];
  await chatChecks(a, b, "Stephen", chatWords.slice(0, 2));
  await chatChecks(b, a, "Blake", chatWords.slice(2));
  await trustedKeysCheck(a, b, "Stephen");
  await chatNotSaved(rig, [...chatWords, "hi there"]);
  if (frames) await fadeCheck(b, "Stephen");
  await leavingCheck(a, b, "Stephen");
  a = await rig.reopenA();
  const back = await until(
    "Stephen back",
    async () => {
      const c = await a.evaluate<{ x: number; y: number }>(`__p.center('goal')`);
      await a.evaluate(`__p.move(${c.x}, ${c.y})`);
      return b.evaluate<PeerView>(`__p.peer("Stephen")`);
    },
    (v) => !!v?.cursor,
    8000,
  );
  ok("Stephen opening the board again shows his cursor again in Blake's Toru", !!back?.cursor, {
    back,
    layerInA: await a.evaluate(`!!document.querySelector('[data-slot="board-presence"]')`),
    sentByA: await a.evaluate(`JSON.stringify(window.__toruPresence?.sender.get())`),
    peersInB: await b.evaluate(`[...document.querySelectorAll('[data-slot="presence-peer"]')].map((e) => e.dataset.name)`),
  });
  await leavingCheck(b, a, "Blake");
}

// A run that hangs fails instead of holding things up.
const overall = setTimeout(() => {
  ok("the run finished within 7 minutes", false);
  console.log(`
presence-live: ${pass} passed, ${fail} failed`);
  for (const p of procs) p.kill();
  process.exit(1);
}, 420_000);
try {
  await main();
  clearTimeout(overall);
} catch (err) {
  ok("the run finished", false, String(err));
} finally {
  console.log(`\npresence-live: ${pass} passed, ${fail} failed`);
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
