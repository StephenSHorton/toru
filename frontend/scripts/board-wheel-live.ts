// board-wheel-live checks the board's wheel inside a real page: board-perf.html
// (the whiteboard window on a board in memory) in a WebView2 or Edge that
// serves the DevTools protocol, driven with synthetic wheel events only, so it
// never moves the real mouse or takes focus. It reads the board's camera from
// the world element every animation frame, and checks what
// wheel-zoom-check.ts checks on its own clock: the plain wheel zooms toward the
// cursor and glides, a fast spin builds up without overshooting, small steps
// zoom smoothly, Ctrl and the wheel zoom, and Shift and the wheel pan sideways.
// With whiteboard#60 and #61: the wheel during a middle drag and with Space
// held zooms and the drag goes on panning, and the dot grid follows a glide
// frame by frame with its dots never under 12 px apart.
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

// ── With whiteboard#60's pans and #61's dot grid ──────────────────────
const mouse = (type: string, x: number, y: number, button: "left" | "middle" | "none", buttons: number) =>
  send("Input.dispatchMouseEvent", { type, x, y, button, buttons, clickCount: type === "mouseMoved" ? 0 : 1, pointerType: "mouse" });
const key = (type: "keyDown" | "keyUp", autoRepeat = false) =>
  send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32, text: type === "keyDown" ? " " : undefined, autoRepeat });
{
  // The wheel during a middle drag.
  await mouse("mouseMoved", at.x, at.y, "none", 0);
  await mouse("mousePressed", at.x, at.y, "middle", 4);
  await mouse("mouseMoved", at.x + 10, at.y + 5, "middle", 4);
  const r = await record(async () => {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x + 10, y: at.y + 5, deltaX: 0, deltaY: -100, buttons: 4, pointerType: "mouse" });
  });
  ok("the wheel during a middle drag zooms in a notch", Math.abs(r.end.zoom / r.start.zoom - Math.exp(0.2)) < 1e-3, r.end.zoom / r.start.zoom);
  const before = await evaluate<Cam>(`window.__wheel.cam()`);
  await mouse("mouseMoved", at.x + 35, at.y - 10, "middle", 4);
  await sleep(50);
  const after = await evaluate<Cam>(`window.__wheel.cam()`);
  ok("the middle drag goes on panning by the move after the wheel", Math.abs(after.x - before.x - 25) < 0.5 && Math.abs(after.y - before.y + 15) < 0.5, [before, after]);
  ok("and doesn't snap the zoom back to where the drag began", after.zoom === before.zoom, [before.zoom, after.zoom]);
  await mouse("mouseReleased", at.x + 35, at.y - 10, "middle", 0);
  await sleep(100);
  await record(() => wheel(100));
}
{
  // Space held: the wheel zooms, and a Space drag during a glide pans.
  await mouse("mouseMoved", at.x, at.y, "none", 0);
  await mouse("mousePressed", at.x, at.y, "left", 1);
  await mouse("mouseReleased", at.x, at.y, "left", 0);
  await key("keyDown");
  await sleep(50);
  const shown = await evaluate<boolean>(`(() => { const h = document.querySelector('[data-slot="board-hand"]'); return !!h && !h.hidden; })()`);
  ok("(set-up) holding Space shows the hand", shown);
  const r = await record(async () => {
    await wheel(-100);
    await sleep(25);
    await mouse("mousePressed", at.x, at.y, "left", 1);
    await mouse("mouseMoved", at.x - 40, at.y + 10, "left", 1);
    await mouse("mouseReleased", at.x - 40, at.y + 10, "left", 0);
    await key("keyDown", true);
  });
  ok("with Space held, the wheel zooms a notch even with a Space drag in its glide", Math.abs(r.end.zoom / r.start.zoom - Math.exp(0.2)) < 1e-3, r.end.zoom / r.start.zoom);
  // The drag moved the board by 40 left and 10 down on top of the zoom at the cursor.
  const p = under(r.start);
  const want = { x: at.x - 40 - p.x * r.end.zoom, y: at.y + 10 - p.y * r.end.zoom };
  ok("the Space drag panned by the drag", Math.hypot(r.end.x - want.x, r.end.y - want.y) < 30, [r.end, want]);
  await key("keyUp");
  await sleep(50);
  await record(() => wheel(100));
}
{
  // The dot grid through a glide out to 10% and back, every frame.
  await evaluate(`(() => {
    const board = document.querySelector('[data-slot="board"]');
    window.__dots = [];
    const tick = () => { if (window.__dotsOn) window.__dots.push({ zoom: window.__wheel.cam().zoom, size: board.style.backgroundSize }); requestAnimationFrame(tick); };
    window.__dotsOn = true; requestAnimationFrame(tick);
  })()`);
  for (let i = 0; i < 16; i++) {
    await wheel(100);
    await sleep(40);
  }
  await sleep(400);
  for (let i = 0; i < 16; i++) {
    await wheel(-100);
    await sleep(40);
  }
  await sleep(400);
  const dots = await evaluate<{ zoom: number; size: string }[]>(`(window.__dotsOn = false, window.__dots)`);
  // #61's grid (board.ts dotLevel): the finest dots shown are 24 × 2ⁿ board
  // units apart and never under 12 px on screen; while they fade in, the tile is twice their spacing.
  const level = (zoom: number) => {
    let fine = 24 * zoom;
    while (fine < 12) fine *= 2;
    const t = Math.min(1, Math.max(0, (fine - 12) / 12));
    return { fine, fade: t * t * (3 - 2 * t) };
  };
  const tile = (zoom: number) => {
    const { fine, fade } = level(zoom);
    return fade >= 1 ? fine : fine * 2;
  };
  const wrong = dots.filter((d) => Math.abs(parseFloat(d.size) - tile(d.zoom)) > 0.01);
  ok("every frame's dot grid is the one for that frame's zoom", dots.length > 100 && wrong.length === 0, { frames: dots.length, wrong: wrong.slice(0, 3) });
  ok("the glide reached 10% and came back", Math.min(...dots.map((d) => d.zoom)) <= 0.1001, Math.min(...dots.map((d) => d.zoom)));
  ok("the dots shown are never under 12 px apart", dots.every((d) => level(d.zoom).fine >= 12 - 1e-9));
  let steepest = 0;
  for (let i = 1; i < dots.length; i++) {
    const dz = Math.abs(Math.log(dots[i].zoom / dots[i - 1].zoom));
    const a = level(dots[i - 1].zoom), c = level(dots[i].zoom);
    for (let n = 0; n <= 5; n++) {
      const units = 24 * 2 ** n;
      const s = (l: { fine: number; fade: number }, z: number) => (units >= (l.fine / z) * 2 - 1e-6 ? 1 : Math.abs(units - l.fine / z) < 1e-6 ? l.fade : 0);
      const ds = Math.abs(s(c, dots[i].zoom) - s(a, dots[i - 1].zoom));
      if (ds > 1e-9 && dz > 0) steepest = Math.max(steepest, ds / dz);
    }
  }
  ok("no dot pops through the glide (strength never changes faster than its fade)", steepest <= 2.5, steepest);
  const steps = dots.map((d, i) => (i ? Math.abs(Math.log(d.zoom / dots[i - 1].zoom)) : 0));
  console.log(`  dot grid: ${dots.length} frames from ${Math.min(...dots.map((d) => d.zoom)).toFixed(3)} to ${Math.max(...dots.map((d) => d.zoom)).toFixed(3)}, largest zoom step a frame ${(Math.max(...steps) * 100).toFixed(1)}%`);
}

console.log(`board-wheel-live: ${pass} passed, ${fail} failed`);
ws.close();
process.exit(fail ? 1 : 0);
