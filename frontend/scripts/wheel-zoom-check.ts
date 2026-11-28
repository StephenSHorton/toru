// wheel-zoom-check checks the board's wheel zoom (src/whiteboard/wheel-zoom.ts)
// frame by frame, on a 238 Hz clock of its own, with synthetic wheel events:
// a notch glides over several frames, a fast spin builds up without
// overshooting, a high-resolution wheel's small steps zoom smoothly, the zoom
// stays within its bounds, and the board point under the cursor stays under it
// every frame. board-check.ts checks the same wheel on the mounted board.
//
//   bun scripts/wheel-zoom-check.ts
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://127.0.0.1/" });

const { createWheelZoom, glideMs } = await import("../src/whiteboard/wheel-zoom");

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  }
}

const refresh = 1000 / 238;

// A viewport like UI SDK's: a surface at (0, 0), zoom kept within 0.1..4.
function rig(mode: () => "mouse" | "touchpad" = () => "mouse") {
  let view = { x: 0, y: 0, zoom: 1 };
  const clamp = (z: number) => Math.min(4, Math.max(0.1, z));
  const viewport = {
    get: () => view,
    zoomTo: (zoom: number, at?: { x: number; y: number }) => {
      const next = clamp(zoom);
      const k = next / view.zoom;
      const px = at?.x ?? 0;
      const py = at?.y ?? 0;
      view = { x: px - (px - view.x) * k, y: py - (py - view.y) * k, zoom: next };
      return true;
    },
    panBy: (dx: number, dy: number) => {
      view = { ...view, x: view.x + dx, y: view.y + dy };
      return true;
    },
    set: (v: typeof view) => (view = v),
  };
  let time = 0;
  let queued: ((t: number) => void) | null = null;
  const zoom = createWheelZoom({
    viewport: viewport as any,
    surface: () => document.body,
    minZoom: () => 0.1,
    maxZoom: () => 4,
    mode,
    frame: (cb) => ((queued = cb), 1),
    cancelFrame: () => (queued = null),
  });
  const frames: { zoom: number; x: number; y: number }[] = [];
  // Runs the clock forward, frame by frame, for ms.
  const run = (ms: number) => {
    const end = time + ms;
    while (time + refresh <= end + 1e-9) {
      time += refresh;
      const cb = queued;
      queued = null;
      if (cb) {
        cb(time);
        frames.push({ ...viewport.get() });
      }
    }
  };
  const wheel = (deltaY: number, x = 600, y = 300, keys: { ctrlKey?: boolean; shiftKey?: boolean; deltaX?: number } = {}) => {
    const e = new WheelEvent("wheel", { cancelable: true, deltaY, deltaX: keys.deltaX ?? 0 });
    for (const [k, v] of Object.entries({ clientX: x, clientY: y, ctrlKey: !!keys.ctrlKey, shiftKey: !!keys.shiftKey }))
      Object.defineProperty(e, k, { value: v });
    zoom.wheel(e);
  };
  return { viewport, zoom, run, wheel, frames, busy: () => queued !== null };
}
const under = (v: { x: number; y: number; zoom: number }, x: number, y: number) => ({ x: (x - v.x) / v.zoom, y: (y - v.y) / v.zoom });

// ── one notch glides over a few frames ────────────────────────────────
{
  const r = rig();
  r.wheel(-100);
  ok("nothing moves until the next frame", r.viewport.get().zoom === 1);
  r.run(400);
  const zooms = r.frames.map((f) => f.zoom);
  const end = Math.exp(0.2);
  ok("a notch ends 1.22× in", Math.abs(zooms.at(-1)! - end) < 1e-12, zooms.at(-1));
  ok("and then stops asking for frames", !r.busy());
  ok("each frame zooms in further, never back", zooms.every((z, i) => i === 0 || z >= zooms[i - 1]));
  ok("never past where it ends", zooms.every((z) => z <= end + 1e-12));
  const firstShare = Math.log(zooms[0]) / 0.2;
  ok("the first frame takes under a fifth of the notch", firstShare < 0.2, firstShare);
  const moving = zooms.filter((z) => Math.abs(Math.log(z) - 0.2) > 0.01).length;
  ok("it eases over a few frames (at least 8 at 238 Hz)", moving >= 8, moving);
  const done95 = zooms.findIndex((z) => Math.log(z) >= 0.19) + 1;
  ok("95% done within 150 ms", done95 * refresh <= 150, done95 * refresh);
  ok("the time constant is short", glideMs <= 60);
  const pinned = under({ x: 0, y: 0, zoom: 1 }, 600, 300);
  ok(
    "the point under the cursor stays under it every frame",
    r.frames.every((f) => {
      const p = under(f, 600, 300);
      return Math.abs(p.x - pinned.x) < 1e-9 && Math.abs(p.y - pinned.y) < 1e-9;
    }),
  );
}

// ── a fast spin builds up without overshooting ────────────────────────
{
  const r = rig();
  // Eight notches 12 ms apart, about as fast as a finger spins a wheel.
  for (let i = 0; i < 8; i++) {
    r.wheel(-100);
    r.run(12);
  }
  r.run(500);
  const zooms = r.frames.map((f) => f.zoom);
  const end = Math.min(4, Math.exp(1.6));
  ok("eight notches add up (to 4×, the most)", Math.abs(zooms.at(-1)! - end) < 1e-12, zooms.at(-1));
  ok("the spin never goes back on itself", zooms.every((z, i) => i === 0 || z >= zooms[i - 1]));
  ok("the spin never overshoots where it ends", zooms.every((z) => z <= end + 1e-12));
  const steps = zooms.map((z, i) => Math.log(z) - Math.log(i ? zooms[i - 1] : 1));
  ok("no frame jumps (each under 0.1 of the log zoom)", steps.every((s) => s < 0.1), Math.max(...steps));

  // Spinning on past the most builds up nothing: one notch out at once leaves 4×.
  for (let i = 0; i < 10; i++) r.wheel(-100);
  r.run(100);
  ok("spinning past 4× stays at 4×", r.viewport.get().zoom === 4);
  ok("and asks for no frames there", !r.busy());
  r.wheel(100);
  r.run(500);
  ok("one notch out after spinning past the most zooms out at once", Math.abs(r.viewport.get().zoom - 4 * Math.exp(-0.2)) < 1e-12, r.viewport.get());
}

// ── a high-resolution wheel's small steps ─────────────────────────────
{
  const r = rig();
  // 20 events of 5 px, one every 8 ms: a free-spinning or smooth-scrolling wheel.
  for (let i = 0; i < 20; i++) {
    r.wheel(-5);
    r.run(8);
  }
  r.run(400);
  const zooms = r.frames.map((f) => f.zoom);
  ok("small steps add up to a notch", Math.abs(zooms.at(-1)! - Math.exp(0.2)) < 1e-12, zooms.at(-1));
  const steps = zooms.map((z, i) => Math.log(z) - Math.log(i ? zooms[i - 1] : 1));
  ok("small steps zoom every frame in small moves", steps.every((s) => s >= 0 && s < 0.02), Math.max(...steps));
  ok("small steps glide without a pause", steps.slice(0, 30).every((s) => s > 0));
}

// ── zooming out, and toward a cursor that moves ───────────────────────
{
  const r = rig();
  r.wheel(100, 200, 100);
  r.run(20);
  // The cursor moves mid-glide: from then on the point under the new spot stays.
  r.wheel(100, 900, 500);
  const v = r.viewport.get();
  const pinned = under(v, 900, 500);
  const start = r.frames.length;
  r.run(400);
  ok("wheel down zooms out", Math.abs(r.viewport.get().zoom - Math.exp(-0.4)) < 1e-12, r.viewport.get());
  ok(
    "after the cursor moves, the point under it stays",
    r.frames.slice(start).every((f) => {
      const p = under(f, 900, 500);
      return Math.abs(p.x - pinned.x) < 1e-9 && Math.abs(p.y - pinned.y) < 1e-9;
    }),
  );
  for (let i = 0; i < 20; i++) {
    r.wheel(100);
    r.run(30);
  }
  r.run(1000);
  ok("zooming out stops at 10%", r.viewport.get().zoom === 0.1);
}

// ── Ctrl, a touchpad pinch, Shift and sideways wheels ─────────────────
{
  const r = rig();
  r.wheel(-100, 600, 300, { ctrlKey: true });
  r.run(400);
  ok("Ctrl+wheel notch glides to the same 1.22×", Math.abs(r.viewport.get().zoom - Math.exp(0.2)) < 1e-12, r.viewport.get());
  const z = r.viewport.get().zoom;
  for (let i = 0; i < 10; i++) {
    r.wheel(-3, 600, 300, { ctrlKey: true });
    r.run(8);
  }
  r.run(400);
  ok("a pinch's small Ctrl steps follow the fingers (scale e^0.3)", Math.abs(r.viewport.get().zoom - z * Math.exp(0.3)) < 1e-12, r.viewport.get());
  const before = { ...r.viewport.get() };
  r.wheel(100, 600, 300, { shiftKey: true });
  ok("Shift+wheel pans left by the wheel's pixels, with no zoom", r.viewport.get().x === before.x - 100 && r.viewport.get().zoom === before.zoom && !r.busy());
  r.wheel(0, 600, 300, { deltaX: 40 });
  ok("a sideways wheel pans sideways", r.viewport.get().x === before.x - 140 && r.viewport.get().y === before.y);
}

// ── Touchpad mode (whiteboard#63): two-finger scroll pans, pinch zooms ──
{
  let mode: "mouse" | "touchpad" = "touchpad";
  const r = rig(() => mode);
  const before = { ...r.viewport.get() };
  r.wheel(40, 600, 300);
  ok("touchpad: a scroll down pans the board up, at once, with no zoom", r.viewport.get().y === before.y - 40 && r.viewport.get().x === before.x && r.viewport.get().zoom === 1 && !r.busy(), r.viewport.get());
  r.wheel(-25, 600, 300, { deltaX: 12 });
  ok("touchpad: a diagonal scroll pans both ways", r.viewport.get().x === before.x - 12 && r.viewport.get().y === before.y - 15, r.viewport.get());
  r.wheel(0, 600, 300, { deltaX: -30 });
  ok("touchpad: a sideways scroll pans sideways", r.viewport.get().x === before.x + 18 && r.viewport.get().y === before.y - 15, r.viewport.get());
  r.wheel(100, 600, 300, { shiftKey: true });
  ok("touchpad: Shift+wheel still pans sideways", r.viewport.get().x === before.x - 82 && r.viewport.get().y === before.y - 15, r.viewport.get());
  for (let i = 0; i < 10; i++) {
    r.wheel(-3, 600, 300, { ctrlKey: true });
    r.run(8);
  }
  r.run(400);
  ok("touchpad: a pinch zooms, following the fingers (e^0.3)", Math.abs(r.viewport.get().zoom - Math.exp(0.3)) < 1e-12, r.viewport.get());
  // Switching back: the same plain wheel zooms again.
  mode = "mouse";
  const z = r.viewport.get().zoom;
  r.wheel(-100, 600, 300);
  r.run(400);
  ok("switched to mouse: the plain wheel zooms again", Math.abs(r.viewport.get().zoom - z * Math.exp(0.2)) < 1e-12, r.viewport.get());
}

// ── the choice is kept between sessions (wheel-mode.ts) ───────────────
{
  const { wheelMode, setWheelMode, wheelModeKey } = await import("../src/whiteboard/wheel-mode");
  // A session that saved Touchpad: the next one (this import) starts in it.
  ok("with nothing saved, the wheel starts as Mouse", localStorage.getItem(wheelModeKey) === null);
  localStorage.setItem(wheelModeKey, "touchpad");
  ok("a saved Touchpad is what the next session starts with", wheelMode() === "touchpad");
  setWheelMode("mouse");
  ok("picking Mouse saves it", localStorage.getItem(wheelModeKey) === "mouse" && wheelMode() === "mouse");
  setWheelMode("touchpad");
  ok("picking Touchpad saves it", localStorage.getItem(wheelModeKey) === "touchpad" && wheelMode() === "touchpad");
}

// ── something else changing the zoom stops the glide ──────────────────
{
  const r = rig();
  r.wheel(-300);
  r.run(20);
  r.viewport.set({ x: 5, y: 5, zoom: 2 });
  r.run(400);
  ok("Fit or a zoom key mid-glide wins", r.viewport.get().zoom === 2 && r.viewport.get().x === 5);
  r.wheel(-100);
  r.run(400);
  ok("the next notch starts from there", Math.abs(r.viewport.get().zoom - 2 * Math.exp(0.2)) < 1e-12, r.viewport.get());
}

console.log(`wheel-zoom-check: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
