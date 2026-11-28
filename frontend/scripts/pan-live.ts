// pan-live: the whiteboard window's panning (whiteboard#60) in a real
// browser, with the browser's own default actions (focus, autoscroll, a key
// typing into a text field) that happy-dom doesn't run. It serves
// board-perf.html (the whiteboard window on the sample board, in memory) with
// Vite, opens it in headless Edge or Chrome, and drives it through the
// DevTools protocol's Input events: nothing shows on screen, the real mouse
// and keyboard aren't touched, and focus never leaves the window you're in.
//
//   bun scripts/pan-live.ts [--port 47801] [--json out.json]
//
// It checks:
// 1. A middle drag on a block, a line and empty space pans by the drag, from
//    where it was pressed: no jump to the block, no selection, no autoscroll.
// 2. Holding Space shows the hand cursor over the board (with the pen on,
//    too), a left drag pans and draws nothing, key repeat changes nothing,
//    and letting go puts back the pen and the selection.
// 3. Space typed into a sticky's text is a space.
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const root = path.resolve(import.meta.dir, "..");
const port = Number(arg("port", "47801"));
const jsonOut = arg("json");

let pass = 0;
let fail = 0;
const results: { name: string; ok: boolean; detail?: unknown }[] = [];
function ok(name: string, cond: boolean, detail?: unknown) {
  results.push({ name, ok: cond, detail });
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${!cond && detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
}

const browser = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((p) => fs.existsSync(p));
if (!browser) throw new Error("no Chrome or Edge found");

const server = await createServer({
  configFile: false,
  root,
  logLevel: "silent",
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  plugins: [react(), tailwindcss()],
  server: { host: "127.0.0.1", port, strictPort: true, fs: { allow: [path.resolve(root, "..")] } },
});
await server.listen();

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "toru-pan-live-"));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(browser, ["--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--mute-audio", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
  for (let i = 0; i < 100 && !targets.some((t) => t.type === "page"); i++) {
    await sleep(100);
    targets = await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json()).catch(() => []);
  }
  const ws = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let nextId = 1;
  const waiting = new Map<number, (m: any) => void>();
  const events: ((method: string, params: any) => void)[] = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)!(m);
      waiting.delete(m.id);
    } else if (m.method) for (const f of events) f(m.method, m.params);
  };
  const send = (method: string, params: object = {}) =>
    new Promise<any>((r, j) => {
      const id = nextId++;
      waiting.set(id, (m) => (m.error ? j(new Error(`${method}: ${m.error.message}`)) : r(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  // Headless pages aren't focused unless told; a focused page is what a person has.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const loaded = new Promise<void>((r) => events.push((m) => m === "Page.loadEventFired" && r()));
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/board-perf.html` });
  await loaded;
  for (let i = 0; i < 100 && !(await evaluate<boolean>(`!!document.querySelector('[data-slot="board-block"]')`)); i++) await sleep(100);
  await sleep(1500);

  type Point = { x: number; y: number };
  // The board's pan, from its world's transform, and what else to read.
  const read = () =>
    evaluate<{ x: number; y: number; zoom: number; selected: string[]; active: string; scroll: number[]; ink: number; tool: string | null }>(`(() => {
      const board = document.querySelector('[data-slot="board"]');
      const world = document.querySelector('[data-slot="board-world"]');
      const m = new DOMMatrix(getComputedStyle(world).transform);
      const a = document.activeElement;
      return {
        x: m.e, y: m.f, zoom: m.a,
        selected: [...document.querySelectorAll('[data-slot="board-block"][data-selected]')].map((b) => b.dataset.block),
        active: a ? (a.dataset?.block ? 'block ' + a.dataset.block : a.tagName.toLowerCase() + (a.dataset?.slot ? '[' + a.dataset.slot + ']' : '')) : '',
        scroll: [board.scrollLeft, board.scrollTop, document.scrollingElement.scrollLeft, document.scrollingElement.scrollTop],
        ink: document.querySelectorAll('[data-slot="board-block"][data-ink]').length,
        tool: document.querySelector('[data-part="drawing-tools"] [aria-pressed="true"], [data-part="drawing-tools"] [data-state="on"]')?.dataset.tool ?? null,
      };
    })()`);
  // Spots to press: a block's body (not its text or controls) fully on
  // screen, a point on a line away from blocks, and empty space.
  const spots = () =>
    evaluate<{ block: Point & { id: string }; line: Point | null; empty: Point; sticky: (Point & { id: string }) | null }>(`(() => {
      const board = document.querySelector('[data-slot="board"]');
      const r = board.getBoundingClientRect();
      const inner = (x, y) => x > r.left + 90 && x < r.right - 380 && y > r.top + 90 && y < r.bottom - 90;
      let block = null, empty = null, line = null, sticky = null;
      for (let y = r.top + 90; y < r.bottom - 90 && !(block && empty); y += 9)
        for (let x = r.left + 90; x < r.right - 380 && !(block && empty); x += 11) {
          const el = document.elementFromPoint(x, y);
          if (!el) continue;
          if (!empty && (el === board || el.dataset.slot === 'board-world' || el.hasAttribute('data-board-empty'))) empty = { x, y };
          const b = el.closest('[data-slot="board-block"]');
          if (!block && b && !b.dataset.ink && b.dataset.type !== 'frame' && !el.closest('input, textarea, button, [contenteditable], [role=checkbox]')) block = { x, y, id: b.dataset.block };
        }
      for (const hit of document.querySelectorAll('[data-slot="board-line-hit"]')) {
        const len = hit.getTotalLength?.();
        if (!len) continue;
        for (const t of [0.5, 0.4, 0.6, 0.3, 0.7]) {
          const p = hit.getPointAtLength(len * t);
          const s = new DOMPoint(p.x, p.y).matrixTransform(hit.getScreenCTM());
          if (inner(s.x, s.y) && document.elementFromPoint(s.x, s.y) === hit) { line = { x: s.x, y: s.y }; break; }
        }
        if (line) break;
      }
      for (const t of document.querySelectorAll('[data-slot="board-block"][data-type="sticky"] textarea')) {
        const b = t.getBoundingClientRect();
        const x = b.left + b.width / 2, y = b.top + Math.min(20, b.height / 2);
        if (b.width > 20 && b.height > 20 && inner(x, y) && document.elementFromPoint(x, y)?.closest('[data-slot="board-block"]') === t.closest('[data-slot="board-block"]')) { sticky = { x, y, id: t.closest('[data-slot="board-block"]').dataset.block }; break; }
      }
      return { block, line, empty, sticky };
    })()`);
  const cursorAt = (p: Point) => evaluate<string>(`getComputedStyle(document.elementFromPoint(${p.x}, ${p.y})).cursor`);

  const button = { 0: "left", 1: "middle" } as const;
  const mask = { 0: 1, 1: 4 } as const;
  const mouse = (type: string, p: Point, b: 0 | 1 | null, extra: object = {}) =>
    send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: b === null ? "none" : button[b], buttons: b === null ? 0 : mask[b], clickCount: type === "mouseMoved" ? 0 : 1, pointerType: "mouse", ...extra });
  /** A press at `p`, dragged by (dx, dy) in steps, and let go. */
  async function drag(p: Point, b: 0 | 1, dx: number, dy: number) {
    await mouse("mouseMoved", p, null);
    await mouse("mousePressed", p, b);
    await sleep(60);
    for (let i = 1; i <= 8; i++) {
      await mouse("mouseMoved", { x: p.x + (dx * i) / 8, y: p.y + (dy * i) / 8 }, b);
      await sleep(16);
    }
    const mid = await read();
    await mouse("mouseReleased", { x: p.x + dx, y: p.y + dy }, b);
    await sleep(120);
    return mid;
  }
  const space = (type: "keyDown" | "keyUp", autoRepeat = false) =>
    send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", keyCode: 32, windowsVirtualKeyCode: 32, autoRepeat, ...(type === "keyDown" ? { text: " " } : {}) });
  const clearSelection = async () => {
    await evaluate(`document.activeElement?.blur?.()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(80);
  };

  const s = await spots();
  if (!s.block || !s.empty) throw new Error(`nothing to press on: ${JSON.stringify(s)}`);
  console.log(`spots: block ${s.block.id} at ${Math.round(s.block.x)},${Math.round(s.block.y)}; line ${s.line ? "found" : "none on screen"}; sticky ${s.sticky?.id ?? "none"}`);

  // ── 1. Middle drag ──
  for (const [name, at] of [
    ["a block", s.block],
    ["a line", s.line],
    ["empty space", s.empty],
  ] as const) {
    if (!at) {
      ok(`middle drag on ${name}`, false, "no such spot on screen");
      continue;
    }
    await clearSelection();
    const before = await read();
    const mid = await drag(at, 1, 60, 35);
    const after = await read();
    const dx = after.x - before.x, dy = after.y - before.y;
    ok(`1. middle drag on ${name} pans by the drag (60, 35)`, Math.abs(dx - 60) < 1 && Math.abs(dy - 35) < 1, { dx, dy });
    ok(`1. middle press on ${name} doesn't jump first (half-way it has moved under the drag only)`, Math.abs(mid.x - before.x - 60) < 1 && Math.abs(mid.y - before.y - 35) < 1, { mid: [mid.x - before.x, mid.y - before.y] });
    ok(`1. middle press on ${name} selects nothing`, after.selected.length === 0, after.selected);
    ok(`1. middle press on ${name} focuses nothing on the board`, !after.active.startsWith("block"), after.active);
    ok(`1. middle press on ${name} starts no autoscroll`, after.scroll.every((v) => v === 0), after.scroll);
    ok(`1. middle press on ${name} keeps the zoom`, after.zoom === before.zoom, [before.zoom, after.zoom]);
  }

  // A block half off the board's bottom edge: a press that focuses it pans
  // the camera to show it whole (the jump Stephen saw).
  {
    await clearSelection();
    const sp = await spots();
    const edge = await evaluate<{ left: number; width: number; top: number; height: number; boardBottom: number; id: string } | null>(`(() => {
      const board = document.querySelector('[data-slot="board"]').getBoundingClientRect();
      const b = document.querySelector('[data-slot="board-block"][data-block="${sp.block.id}"]').getBoundingClientRect();
      return { left: b.left, width: b.width, top: b.top, height: b.height, boardBottom: board.bottom, id: "${sp.block.id}" };
    })()`);
    // Pan with a left drag on empty space until the block's middle is on the board's bottom edge.
    const shift = edge!.boardBottom - (edge!.top + edge!.height / 2);
    await drag(sp.empty, 0, 0, shift);
    const at = { x: sp.block.x, y: edge!.boardBottom - Math.min(20, edge!.height / 4) };
    const hit = await evaluate<string | null>(`document.elementFromPoint(${at.x}, ${at.y})?.closest('[data-slot="board-block"]')?.dataset.block ?? null`);
    ok("1. (set-up) a block lies half off the board's bottom edge", hit === edge!.id, { hit, want: edge!.id });
    const before = await read();
    const mid = await drag(at, 1, 40, -20);
    const after = await read();
    ok("1. middle press on a block half off the edge doesn't jump to show it", Math.abs(mid.x - before.x - 40) < 1 && Math.abs(mid.y - before.y + 20) < 1, { mid: [mid.x - before.x, mid.y - before.y] });
    ok("1. ...it pans by the drag only", Math.abs(after.x - before.x - 40) < 1 && Math.abs(after.y - before.y + 20) < 1, { dx: after.x - before.x, dy: after.y - before.y });
    ok("1. ...and selects nothing", after.selected.length === 0, after.selected);
    // 1 fits the board again.
    await clearSelection();
    await evaluate(`document.querySelector('[data-slot="board"]').focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "1", code: "Digit1", windowsVirtualKeyCode: 49, text: "1" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", windowsVirtualKeyCode: 49 });
    await sleep(300);
  }

  // ── 2. Holding Space ──
  // Select a block (a click), then hold Space with key repeat and drag.
  {
    await clearSelection();
    const sp = await spots();
    await mouse("mouseMoved", sp.block, null);
    await mouse("mousePressed", sp.block, 0);
    await mouse("mouseReleased", sp.block, 0);
    await sleep(150);
    const had = await read();
    ok("2. (set-up) a click selects the block", had.selected.join() === sp.block.id, had.selected);
    const cursorBefore = await cursorAt(sp.empty);
    await space("keyDown");
    await sleep(50);
    const cursorHeld = await cursorAt(sp.block);
    ok("2. holding Space shows the hand cursor, over a block too", cursorHeld === "grab", { before: cursorBefore, held: cursorHeld });
    // Windows repeats a held key about 30 times a second; the selection is
    // read after each one, so a flicker shows.
    const seen = new Set<string>();
    for (let i = 0; i < 15; i++) {
      await space("keyDown", true);
      await sleep(33);
      seen.add((await read()).selected.join());
    }
    ok("2. Space key repeat doesn't flicker or change the selection", seen.size === 1 && seen.has(sp.block.id), [...seen]);
    const before = await read();
    // Press on the block itself: it pans, the block doesn't move.
    const mid = await drag(sp.block, 0, -50, 40);
    const held = await cursorAt(sp.block);
    const after = await read();
    ok("2. a left drag with Space held pans", Math.abs(after.x - before.x + 50) < 1 && Math.abs(after.y - before.y - 40) < 1, { dx: after.x - before.x, dy: after.y - before.y });
    ok("2. ...and keeps the selection", after.selected.join() === sp.block.id, after.selected);
    void mid;
    await space("keyUp");
    await sleep(80);
    const released = await read();
    ok("2. letting go of Space puts back the selection", released.selected.join() === sp.block.id, released.selected);
    const cursorAfter = await cursorAt(sp.block);
    ok("2. letting go of Space takes the hand cursor away", cursorAfter !== "grab" || cursorBefore === "grab", { held, after: cursorAfter });
  }

  // With the pen on: Space-drag pans and draws nothing; letting go keeps the pen.
  {
    await clearSelection();
    await evaluate(`document.querySelector('[data-slot="board"]').focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "p", code: "KeyP", windowsVirtualKeyCode: 80, text: "p" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "p", code: "KeyP", windowsVirtualKeyCode: 80 });
    await sleep(100);
    const pen = await read();
    ok("2. (set-up) P picks the pen", pen.tool === "pen", pen.tool);
    const sp = await spots();
    await space("keyDown");
    await sleep(50);
    ok("2. with the pen on, holding Space shows the hand cursor", (await cursorAt(sp.empty)) === "grab");
    const before = await read();
    await drag(sp.empty, 0, 45, -30);
    await space("keyUp");
    await sleep(80);
    const after = await read();
    ok("2. with the pen on, a Space drag pans", Math.abs(after.x - before.x - 45) < 1 && Math.abs(after.y - before.y + 30) < 1, { dx: after.x - before.x, dy: after.y - before.y });
    ok("2. ...and draws no stroke", after.ink === before.ink, [before.ink, after.ink]);
    ok("2. letting go of Space puts back the pen", after.tool === "pen", after.tool);
    ok("2. ...with the pen's own cursor", (await cursorAt(sp.empty)) !== "grab");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  }

  // The pen picked with a click on the drawing bar, and a stroke drawn:
  // focus is left on the bar's button, and Space must still be the hand.
  {
    await clearSelection();
    const sp = await spots();
    const penAt = await evaluate<Point>(`(() => { const r = document.querySelector('[data-part="drawing-tools"] [data-tool="pen"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await mouse("mouseMoved", penAt, null);
    await mouse("mousePressed", penAt, 0);
    await mouse("mouseReleased", penAt, 0);
    await sleep(100);
    const picked = await read();
    ok("2. (set-up) a click on the bar's pen picks the pen", picked.tool === "pen", picked.tool);
    await drag(sp.empty, 0, 30, 30);
    const drawn = await read();
    ok("2. (set-up) the pen draws a stroke", drawn.ink === picked.ink + 1, [picked.ink, drawn.ink]);
    const focus = drawn.active;
    await space("keyDown");
    await sleep(50);
    const grab = await cursorAt(sp.empty);
    ok("2. after picking the pen in the bar and drawing, holding Space shows the hand", grab === "grab", { grab, focusWas: focus });
    const before = await read();
    await drag(sp.empty, 0, -35, 25);
    await space("keyUp");
    await sleep(80);
    const after = await read();
    ok("2. ...a Space drag pans and draws nothing", Math.abs(after.x - before.x + 35) < 1 && Math.abs(after.y - before.y - 25) < 1 && after.ink === before.ink, { dx: after.x - before.x, dy: after.y - before.y, ink: [before.ink, after.ink] });
    ok("2. ...and the pen is still on", after.tool === "pen", after.tool);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(80);
  }

  // ── 3. Space types in a sticky ──
  {
    await clearSelection();
    // 1 fits the board again, after the pans above.
    await evaluate(`document.querySelector('[data-slot="board"]').focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "1", code: "Digit1", windowsVirtualKeyCode: 49, text: "1" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", windowsVirtualKeyCode: 49 });
    await sleep(300);
    const sp = await spots();
    if (!sp.sticky) ok("3. a sticky on screen", false, "none");
    else {
      await mouse("mouseMoved", sp.sticky, null);
      await mouse("mousePressed", sp.sticky, 0, { clickCount: 1 });
      await mouse("mouseReleased", sp.sticky, 0, { clickCount: 1 });
      await mouse("mousePressed", sp.sticky, 0, { clickCount: 2 });
      await mouse("mouseReleased", sp.sticky, 0, { clickCount: 2 });
      await sleep(150);
      const was = await evaluate<string>(`document.activeElement.tagName === 'TEXTAREA' ? document.activeElement.value : null`);
      ok("3. (set-up) a double-click edits the sticky's text", was !== null, was);
      await evaluate(`(() => { const t = document.activeElement; t.setSelectionRange(t.value.length, t.value.length); })()`);
      const before = await read();
      for (const k of ["a", " ", "b", " ", " "]) {
        const code = k === " " ? "Space" : `Key${k.toUpperCase()}`;
        const vk = k === " " ? 32 : k.toUpperCase().charCodeAt(0);
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk, text: k });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
      }
      await sleep(100);
      const now = await evaluate<string>(`document.activeElement.tagName === 'TEXTAREA' ? document.activeElement.value : null`);
      ok("3. Space in a sticky's text types a space", now === `${was}a b  `, { was, now });
      const after = await read();
      ok("3. ...without panning", after.x === before.x && after.y === before.y);
      ok("3. ...and the hand cursor doesn't show", (await cursorAt(sp.sticky)) !== "grab");
    }
  }
  ws.close();
} finally {
  proc.kill();
  await server.close();
  await sleep(300);
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {}
}

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, results }, null, 2));
console.log(`pan-live: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
