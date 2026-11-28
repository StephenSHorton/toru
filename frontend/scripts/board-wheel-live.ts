// board-wheel-live checks the board's wheel inside a real page: board-perf.html
// (the whiteboard window on a board in memory) in a WebView2 or Edge that
// serves the DevTools protocol, driven with synthetic wheel events only, so it
// never moves the real mouse or takes focus. It reads the board's camera from
// the world element every animation frame, and checks what
// wheel-zoom-check.ts checks on its own clock: the plain wheel zooms toward the
// cursor and glides, a fast spin builds up without overshooting, small steps
// zoom smoothly, Ctrl and the wheel zoom, and Shift and the wheel pan sideways.
//
//   bun scripts/board-wheel-live.ts --cdp 9339 [--url http://127.0.0.1:47830] [--board <file.toruboard>]
//
// board-perf.ts says how to start a WebView2 that serves the protocol.
import { readFileSync } from "node:fs";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const cdpPort = arg("cdp", "9339");
const base = arg("url", "http://127.0.0.1:47830")!.replace(/\/$/, "");
const boardFile = arg("board");

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
}

type Target = { type: string; webSocketDebuggerUrl: string };
const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()) as Target[];
const page = targets.find((t) => t.type === "page");
if (!page) throw new Error(`no page on CDP port ${cdpPort}`);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 1;
const waiting = new Map<number, (v: any) => void>();
const loads: (() => void)[] = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.id && waiting.has(msg.id)) {
    waiting.get(msg.id)!(msg);
    waiting.delete(msg.id);
  } else if (msg.method === "Page.loadEventFired") loads.splice(0).forEach((f) => f());
};
const send = (method: string, params: object = {}) =>
  new Promise<any>((res, rej) => {
    const id = nextId++;
    waiting.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async <T = any>(expression: string): Promise<T> => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

await send("Page.enable");
await send("Runtime.enable");
if (boardFile) {
  const doc = JSON.parse(readFileSync(boardFile, "utf8"));
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__perfBoard = ${JSON.stringify(doc)};` });
}
const loaded = new Promise<void>((r) => loads.push(r));
await send("Page.navigate", { url: `${base}/board-perf.html` });
await loaded;
for (let i = 0; i < 50 && !(await evaluate<boolean>(`!!document.querySelector('[data-slot="board-block"]')`)); i++) await sleep(100);
await sleep(1500);

// In the page: the camera every frame (the world's origin on screen and its
// scale), and what each wheel event looked like when it reached the board.
await evaluate(`(() => {
  const board = document.querySelector('[data-slot="board"]');
  const world = document.querySelector('[data-slot="board-world"]');
  const cam = () => {
    const r = world.getBoundingClientRect();
    return { x: r.left, y: r.top, zoom: new DOMMatrix(getComputedStyle(world).transform).a };
  };
  window.__wheel = { frames: [], events: [], cam, on: false };
  board.addEventListener('wheel', (e) => window.__wheel.events.push({ dx: e.deltaX, dy: e.deltaY, mode: e.deltaMode, ctrl: e.ctrlKey, shift: e.shiftKey, x: e.clientX, y: e.clientY }), { capture: true, passive: true });
  const tick = () => { if (window.__wheel.on) window.__wheel.frames.push(cam()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
})()`);

type Cam = { x: number; y: number; zoom: number };
// An empty spot off the board's centre, so a zoom at the centre would show.
const at = await evaluate<{ x: number; y: number }>(`(() => {
  const board = document.querySelector('[data-slot="board"]');
  const r = board.getBoundingClientRect();
  for (let y = r.top + 120; y < r.bottom - 120; y += 9)
    for (let x = r.left + r.width * 0.65; x < r.right - 120; x += 11) {
      const el = document.elementFromPoint(x, y);
      if (el === board || el?.hasAttribute('data-board-empty')) return { x: Math.round(x), y: Math.round(y) };
    }
  return { x: Math.round(r.left + r.width * 0.7), y: Math.round(r.top + r.height * 0.3) };
})()`);
await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, buttons: 0, pointerType: "mouse" });

// Records the camera every frame while `act` sends wheel events, until 400 ms after.
async function record(act: () => Promise<void>) {
  await evaluate(`(window.__wheel.frames = [], window.__wheel.events = [], window.__wheel.on = true)`);
  const start = await evaluate<Cam>(`window.__wheel.cam()`);
  await act();
  await sleep(400);
  const { frames, events } = await evaluate<{ frames: Cam[]; events: any[] }>(`(window.__wheel.on = false, { frames: window.__wheel.frames, events: window.__wheel.events })`);
  return { start, frames, events, end: frames.at(-1) ?? start };
}
const wheel = (deltaY: number, modifiers = 0, deltaX = 0) =>
  send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX, deltaY, modifiers, pointerType: "mouse" });
const under = (c: Cam) => ({ x: (at.x - c.x) / c.zoom, y: (at.y - c.y) / c.zoom });
// How far, in screen pixels, the board point first under the cursor strays from it.
const drift = (start: Cam, frames: Cam[]) => {
  const p = under(start);
  return Math.max(...frames.map((f) => Math.hypot(p.x * f.zoom + f.x - at.x, p.y * f.zoom + f.y - at.y)));
};
const changing = (frames: Cam[]) => frames.filter((f, i) => i > 0 && f.zoom !== frames[i - 1].zoom).length;
const monotone = (frames: Cam[], up: boolean) => frames.every((f, i) => i === 0 || (up ? f.zoom >= frames[i - 1].zoom : f.zoom <= frames[i - 1].zoom));

console.log(`cursor at ${at.x}, ${at.y}`);
{
  const r = await record(() => wheel(-100));
  const ratio = r.end.zoom / r.start.zoom;
  ok("plain wheel up zooms in a notch (1.22×)", Math.abs(ratio - Math.exp(0.2)) < 1e-3, ratio);
  ok("it glides over several frames", changing(r.frames) >= 8, changing(r.frames));
  ok("each frame further in, never back", monotone(r.frames, true));
  ok("the point under the cursor stays under it (within 0.5 px)", drift(r.start, r.frames) < 0.5, drift(r.start, r.frames));
  ok("the page saw a plain wheel", r.events.length === 1 && !r.events[0].ctrl && !r.events[0].shift, r.events);
}
{
  const r = await record(() => wheel(100));
  ok("plain wheel down zooms out a notch", Math.abs(r.start.zoom / r.end.zoom - Math.exp(0.2)) < 1e-3, r.end.zoom / r.start.zoom);
  ok("zooming out keeps the point under the cursor", drift(r.start, r.frames) < 0.5, drift(r.start, r.frames));
}
{
  const r = await record(async () => {
    for (let i = 0; i < 6; i++) {
      await wheel(-100);
      await sleep(12);
    }
  });
  const ratio = r.end.zoom / r.start.zoom;
  const expect = Math.min(Math.exp(1.2), 4 / r.start.zoom);
  ok("a fast spin of six notches builds up", Math.abs(ratio - expect) < 1e-3, [ratio, expect]);
  ok("the spin never overshoots or goes back", monotone(r.frames, true) && Math.max(...r.frames.map((f) => f.zoom)) <= r.end.zoom + 1e-9);
  ok("the spin keeps the point under the cursor", drift(r.start, r.frames) < 0.5, drift(r.start, r.frames));
  // And back out, for the next checks.
  await record(async () => {
    for (let i = 0; i < 6; i++) {
      await wheel(100);
      await sleep(12);
    }
  });
}
{
  const r = await record(async () => {
    for (let i = 0; i < 20; i++) {
      await wheel(-5);
      await sleep(8);
    }
  });
  const ratio = r.end.zoom / r.start.zoom;
  ok("a high-resolution wheel's 5 px steps add up to a notch", Math.abs(ratio - Math.exp(0.2)) < 1e-3, ratio);
  const steps = r.frames.map((f, i) => (i ? Math.log(f.zoom / r.frames[i - 1].zoom) : 0));
  ok("small steps move a little each frame", Math.max(...steps) < 0.03, Math.max(...steps));
  ok("small steps keep the point under the cursor", drift(r.start, r.frames) < 0.5, drift(r.start, r.frames));
  await record(() => wheel(100));
}
{
  const r = await record(() => wheel(-100, 2));
  ok("Ctrl and the wheel zoom in", Math.abs(r.end.zoom / r.start.zoom - Math.exp(0.2)) < 1e-3, r.end.zoom / r.start.zoom);
  ok("the page saw Ctrl", r.events[0]?.ctrl === true, r.events);
  ok("Ctrl and the wheel keep the point under the cursor", drift(r.start, r.frames) < 0.5, drift(r.start, r.frames));
  const p = await record(async () => {
    for (let i = 0; i < 10; i++) {
      await wheel(3, 2);
      await sleep(8);
    }
  });
  ok("small Ctrl steps (a touchpad pinch) zoom out by e^-0.3", Math.abs(p.end.zoom / p.start.zoom - Math.exp(-0.3)) < 1e-3, p.end.zoom / p.start.zoom);
}
{
  const r = await record(() => wheel(100, 8));
  ok("Shift and the wheel pan sideways", Math.abs(r.end.x - r.start.x + 100) < 0.5 && r.end.y === r.start.y && r.end.zoom === r.start.zoom, [r.start, r.end]);
  ok("and don't zoom", r.frames.every((f) => f.zoom === r.start.zoom));
  console.log(`  the page saw Shift and the wheel as: ${JSON.stringify(r.events[0])}`);
  const s = await record(() => wheel(0, 0, 60));
  ok("a sideways wheel pans sideways", Math.abs(s.end.x - s.start.x + 60) < 0.5 && s.end.zoom === s.start.zoom, [s.start, s.end]);
}

console.log(`board-wheel-live: ${pass} passed, ${fail} failed`);
ws.close();
process.exit(fail ? 1 : 0);
