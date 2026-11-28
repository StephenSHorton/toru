// wheel-together-check: the wheel's smooth zoom (whiteboard#62) together with
// the pans of whiteboard#60 (a middle drag, Space and a left drag, a left
// drag on empty space) and the dot grid of whiteboard#61, on the mounted
// board in happy-dom, with synthetic events and the page's own animation
// frames.
//
// - A drag pan during a glide pans by the drag, and the glide still ends
//   where the wheel sent it.
// - The wheel during a drag pan zooms, and the drag goes on panning by each
//   move (it used to snap the zoom back to where the drag began).
// - With Space held, the wheel over the hand still zooms.
// - Through a glide the dot grid follows the zoom frame by frame: never
//   under 12 px apart, and no dot's strength jumps between frames.
//
//   bun scripts/wheel-together-check.ts
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://127.0.0.1/" });

const { mount } = await import("@ui-sdk/core/testing");
const { board, dotLevel, dotMinGap, dotGrid, dotBackground } = await import("../src/whiteboard/board");

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  }
}

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;

const b = mount(
  board,
  {
    defaultBlocks: {
      a: { label: "Sticky", x: 100, y: 100, width: 160, height: 80 },
      c: { label: "Card", x: 500, y: 100, width: 160, height: 80 },
    },
    defaultLines: [{ id: "l1", from: "a:right", to: "c:left" }],
  },
  `<root aria-label="Wheel board">
    <world>
      <svg><line value="l1"></line><line-hit value="l1"></line-hit><wire></wire></svg>
      <block value="a">Sticky${["top", "right", "bottom", "left"].map((s) => `<port value="a:${s}"></port>`).join("")}</block>
      <block value="c">Card${["top", "right", "bottom", "left"].map((s) => `<port value="c:${s}"></port>`).join("")}</block>
    </world>
    <lasso></lasso>
    <hand></hand>
    <zoom-out>-</zoom-out><zoom></zoom><zoom-in>+</zoom-in><fit>Fit</fit>
    <instructions>i</instructions>
  </root>`,
);
b.root.getBoundingClientRect = () => rect(0, 0, 1000, 600);
await b.settle();
const reset = async () => {
  b.api.wheelZoom.stop();
  await b.api.viewport.setViewport({ x: 0, y: 0, zoom: 1 });
  await b.settle();
};
await reset();
const hand = b.part("hand")!;
const blockA = b.part("block", "a")!;

// happy-dom's WheelEvent drops its point and modifier keys, so they're set on the event.
const wheel = (target: EventTarget, deltaY: number, x: number, y: number) => {
  const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
  for (const [k, v] of Object.entries({ clientX: x, clientY: y, ctrlKey: false, shiftKey: false })) Object.defineProperty(e, k, { value: v });
  target.dispatchEvent(e);
};
const glided = async () => {
  for (let i = 0; i < 300 && b.api.wheelZoom.target() !== null; i++) await new Promise((r) => setTimeout(r, 5));
  await b.settle();
};
const frames = (ms: number) => new Promise((r) => setTimeout(r, ms));
const close = (a: number, c: number) => Math.abs(a - c) < 1e-9;

let id = 100;
type Drag = { move(dx: number, dy: number): void; up(): void };
/** A press on `el` at (x, y) with a button, as the browser sends it; moves and the release go to the board. */
function press(el: Element, button: 0 | 1, x: number, y: number): Drag {
  const pointerId = ++id;
  const buttons = button === 1 ? 4 : 1;
  const init = { pointerId, pointerType: "mouse", bubbles: true, cancelable: true, composed: true };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...init, button, buttons, clientX: x, clientY: y }));
  el.dispatchEvent(new MouseEvent("mousedown", { button, buttons, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  let at = { x, y };
  return {
    move(dx, dy) {
      at = { x: at.x + dx, y: at.y + dy };
      b.root.dispatchEvent(new PointerEvent("pointermove", { ...init, button: -1, buttons, clientX: at.x, clientY: at.y }));
    },
    up() {
      b.root.dispatchEvent(new PointerEvent("pointerup", { ...init, button, buttons: 0, clientX: at.x, clientY: at.y }));
    },
  };
}
const key = (type: "keydown" | "keyup", target: EventTarget, repeat = false) =>
  target.dispatchEvent(new KeyboardEvent(type, { key: " ", code: "Space", repeat, bubbles: true, cancelable: true }));

// ── 1. A drag pan during a glide ──────────────────────────────────────
for (const [name, start] of [
  ["a middle drag", () => press(b.root, 1, 800, 400)],
  ["a middle drag on a block", () => press(blockA, 1, 150, 140)],
  ["a left drag on empty space", () => press(b.root, 0, 800, 400)],
] as const) {
  await reset();
  wheel(b.root, -100, 700, 300);
  await frames(25);
  const mid = { ...b.state.viewport };
  ok(`(set-up) ${name}: the glide is under way`, b.api.wheelZoom.target() !== null && mid.zoom > 1 && mid.zoom < Math.exp(0.2), mid);
  const drag = start();
  drag.move(30, 20);
  const moved = { ...b.state.viewport };
  ok(`${name} during a glide pans by the drag`, close(moved.x, mid.x + 30) && close(moved.y, mid.y + 20), { mid, moved });
  ok(`${name} keeps the zoom the glide reached`, moved.zoom === mid.zoom, { mid, moved });
  drag.up();
  await glided();
  ok(`after ${name}, the glide still ends a notch in (1.22×)`, close(b.state.viewport.zoom, Math.exp(0.2)), b.state.viewport);
}

// ── 2. The wheel during a drag pan ────────────────────────────────────
for (const [name, start] of [
  ["a middle drag", () => press(b.root, 1, 800, 400)],
  ["a left drag on empty space", () => press(b.root, 0, 800, 400)],
] as const) {
  await reset();
  const drag = start();
  drag.move(10, 5);
  wheel(b.root, -100, 810, 405);
  await glided();
  const zoomed = { ...b.state.viewport };
  ok(`the wheel during ${name} zooms (1.22×)`, close(zoomed.zoom, Math.exp(0.2)), zoomed);
  drag.move(25, -15);
  ok(`${name} goes on panning by the move after the wheel`, close(b.state.viewport.x, zoomed.x + 25) && close(b.state.viewport.y, zoomed.y - 15), { zoomed, now: b.state.viewport });
  ok(`${name} doesn't snap the zoom back to where it began`, b.state.viewport.zoom === zoomed.zoom, b.state.viewport);
  drag.up();
  await b.settle();
  ok(`${name} ends with the board's grabbing cursor gone`, !b.state.panning);
}

// ── 3. Space held: the wheel zooms, and a Space drag during a glide pans ──
{
  await reset();
  blockA.focus();
  key("keydown", blockA);
  await b.settle();
  ok("(set-up) holding Space shows the hand", b.state.hand && !hand.hidden);
  for (let i = 0; i < 5; i++) key("keydown", blockA, true);
  wheel(hand, -100, 700, 300);
  await frames(25);
  const mid = { ...b.state.viewport };
  ok("with Space held, the wheel over the hand zooms", b.api.wheelZoom.target() !== null && mid.zoom > 1, mid);
  const drag = press(hand, 0, 600, 300);
  drag.move(-40, 10);
  ok("a Space drag during a glide pans by the drag", close(b.state.viewport.x, mid.x - 40) && close(b.state.viewport.y, mid.y + 10), b.state.viewport);
  drag.up();
  await glided();
  ok("...and the glide still ends a notch in", close(b.state.viewport.zoom, Math.exp(0.2)), b.state.viewport);
  key("keyup", blockA);
  await b.settle();
  ok("letting go of Space hides the hand", !b.state.hand);
}

// ── 4. The dot grid through a glide ───────────────────────────────────
{
  await reset();
  // Record the board's dots and zoom every few ms while the wheel zooms out
  // from 100% to 10% (through every level hand-over: 50%, 25%, 12.5%) and back.
  const seen: { zoom: number; size: string; image: string; at: string }[] = [];
  const timer = setInterval(() => {
    const s = b.root.style;
    const last = seen.at(-1);
    if (!last || last.zoom !== b.state.viewport.zoom) seen.push({ zoom: b.state.viewport.zoom, size: s.backgroundSize, image: s.backgroundImage, at: s.backgroundPosition });
  }, 1);
  for (let i = 0; i < 14; i++) {
    wheel(b.root, 100, 500, 300);
    await frames(40);
  }
  await glided();
  ok("(set-up) zoomed out to 10%", b.state.viewport.zoom === 0.1, b.state.viewport);
  for (let i = 0; i < 14; i++) {
    wheel(b.root, -100, 500, 300);
    await frames(40);
  }
  await glided();
  clearInterval(timer);
  ok("(set-up) the glide was seen frame by frame", seen.length > 60, seen.length);

  // What each frame shows is the dot grid for that frame's zoom.
  const px = (v: string) => Number(v.split(" ")[0].replace("px", ""));
  const matches = seen.filter((f) => {
    const want = dotBackground({ x: 0, y: 0, zoom: f.zoom });
    return f.size === want["background-size"];
  }).length;
  ok("every frame's dots are the grid for that frame's zoom", matches === seen.length, { matches, of: seen.length });
  const tightest = Math.min(...seen.map((f) => dotLevel(f.zoom).fine));
  ok("the dots shown are never under 12 px apart through the glide", tightest >= dotMinGap - 1e-9, tightest);
  ok("the tile stays the size the level gives", seen.every((f) => px(f.size) >= dotMinGap - 1e-9));

  // How strongly the dots every 24 × 2ⁿ board units show, 0 to 1: in full
  // for the coarse grid and coarser, `fade` for the fine dots, 0 finer.
  const strength = (zoom: number, units: number) => {
    const { fine, fade } = dotLevel(zoom);
    const fineUnits = fine / zoom;
    if (units >= fineUnits * 2 - 1e-6) return 1;
    if (Math.abs(units - fineUnits) < 1e-6) return fade;
    return 0;
  };
  // A pop is a dot's strength changing much faster than the zoom: the fade
  // (a smoothstep over a doubling of the spacing) changes at most 1.5 / ln 2
  // ≈ 2.2 per unit of the zoom's logarithm, so anything past 2.5 is a jump.
  let steepest = 0;
  for (let i = 1; i < seen.length; i++) {
    const dz = Math.abs(Math.log(seen[i].zoom / seen[i - 1].zoom));
    for (let n = 0; n <= 5; n++) {
      const units = dotGrid * 2 ** n;
      const ds = Math.abs(strength(seen[i].zoom, units) - strength(seen[i - 1].zoom, units));
      if (ds > 1e-9) steepest = Math.max(steepest, ds / dz);
    }
  }
  ok("no dot pops: each dot's strength changes with the zoom, never faster than its fade", steepest <= 2.5, steepest);
  const handOvers = seen.filter((f, i) => i > 0 && Math.log2(dotLevel(f.zoom).fine / dotLevel(seen[i - 1].zoom).fine) * (f.zoom < seen[i - 1].zoom ? 1 : -1) > 0.5).length;
  ok("the glide passes the level hand-overs (100%, 50%, 25%, 12.5%) both ways", handOvers >= 6, handOvers);
}

b.unmount();

console.log(`wheel-together-check: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
