// pan-check: panning the whiteboard like Figma, tldraw and Miro
// (whiteboard#60), with synthetic events in happy-dom, on board.ts.
//
// - A middle press on a block, a line, a port or empty space pans from where
//   it was pressed, with its default (focus, autoscroll) stopped, and selects,
//   moves or connects nothing.
// - Holding Space shows the hand; a left drag on it pans; key repeat and the
//   release leave the selection as it was. A tap of Space still selects the
//   focused block.
// - Space in a block's text field, or on a control, stays a space.
//
//   bun scripts/pan-check.ts
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://127.0.0.1/" });

const { mount } = await import("@ui-sdk/core/testing");
const { board } = await import("../src/whiteboard/board");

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
  `<root aria-label="Pan board">
    <world>
      <svg><line value="l1"></line><line-hit value="l1"></line-hit><wire></wire></svg>
      <block value="a">Sticky<textarea>Some notes</textarea><button role="checkbox">tick</button>${["top", "right", "bottom", "left"].map((s) => `<port value="a:${s}"></port>`).join("")}</block>
      <block value="c">Card${["top", "right", "bottom", "left"].map((s) => `<port value="c:${s}"></port>`).join("")}</block>
    </world>
    <lasso></lasso>
    <hand></hand>
    <zoom-out>-</zoom-out><zoom></zoom><zoom-in>+</zoom-in><fit>Fit</fit>
    <instructions>i</instructions>
  </root>`,
);
b.root.getBoundingClientRect = () => rect(0, 0, 1000, 600);
await b.api.viewport.setViewport({ x: 0, y: 0, zoom: 1 });
for (const [id, box] of Object.entries(b.state.blocks)) b.part("block", id)!.getBoundingClientRect = () => rect(box.x, box.y, box.width, box.height);
await b.settle();

const hand = b.part("hand")!;
const blockA = b.part("block", "a")!;
const field = blockA.querySelector("textarea")!;
const tick = blockA.querySelector("button")!;

let id = 40;
/** A mouse press at (x, y) on `el`, dragged by (dx, dy) and let go, as the browser sends it. */
async function press(el: Element, button: 0 | 1, x: number, y: number, dx: number, dy: number) {
  const pointerId = ++id;
  const buttons = button === 1 ? 4 : 1;
  const init = { pointerId, pointerType: "mouse", button, bubbles: true, cancelable: true, composed: true };
  const down = new PointerEvent("pointerdown", { ...init, buttons, clientX: x, clientY: y });
  el.dispatchEvent(down);
  // The browser's compatibility mousedown, which focuses what's under it and
  // (middle) starts autoscroll unless something prevents its default.
  const mouse = new MouseEvent("mousedown", { button, buttons, clientX: x, clientY: y, bubbles: true, cancelable: true });
  el.dispatchEvent(mouse);
  // Moves and the release go where the press was captured: the board.
  for (const t of [0.5, 1]) b.root.dispatchEvent(new PointerEvent("pointermove", { ...init, button: -1, buttons, clientX: x + dx * t, clientY: y + dy * t }));
  const panningMid = b.state.panning;
  b.root.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, clientX: x + dx, clientY: y + dy }));
  let aux: MouseEvent | null = null;
  if (button === 1) {
    aux = new MouseEvent("auxclick", { button, clientX: x + dx, clientY: y + dy, bubbles: true, cancelable: true });
    el.dispatchEvent(aux);
  }
  await b.settle();
  return { down: down.defaultPrevented, mouse: mouse.defaultPrevented, aux: aux?.defaultPrevented ?? true, panningMid };
}

/** The viewport moved by (dx, dy) since `from`. */
const movedBy = (from: { x: number; y: number }, dx: number, dy: number) => b.state.viewport.x === from.x + dx && b.state.viewport.y === from.y + dy;

// ── 1. Middle press pans, over a block, a line, a port and empty space ──
for (const [name, el, x, y] of [
  ["a block", blockA, 150, 140],
  ["a block's text field", field, 150, 160],
  ["a line", b.part("line-hit", "l1")!, 380, 140],
  ["a port", b.part("port", "a:right")!, 260, 140],
  ["empty space", b.root, 800, 400],
] as const) {
  (document.activeElement as HTMLElement | null)?.blur?.();
  const view = { ...b.state.viewport };
  const blocks = JSON.stringify(b.state.blocks);
  const lines = b.state.lines.length;
  const r = await press(el, 1, x, y, 40, 25);
  ok(`middle drag on ${name} pans by the drag`, movedBy(view, 40, 25), { view, now: b.state.viewport });
  ok(`middle press on ${name}: its default (focus, autoscroll) is stopped`, r.down && r.mouse && r.aux, r);
  ok(`middle press on ${name} shows the grabbing cursor while it pans`, r.panningMid && !b.state.panning, r);
  ok(`middle press on ${name} selects nothing`, b.state.selected.length === 0, b.state.selected);
  ok(`middle press on ${name} moves no block`, JSON.stringify(b.state.blocks) === blocks);
  ok(`middle press on ${name} starts no line`, !b.state.connecting && b.state.lines.length === lines);
  ok(`middle press on ${name} doesn't edit`, b.state.editing === null, b.state.editing);
}

// While a block's text is being edited, a middle drag pans and keeps the text editing.
{
  field.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, clientX: 150, clientY: 160 }));
  await b.settle();
  ok("(set-up) double-click edits the sticky's text", b.state.editing === "a" && document.activeElement === field, b.state.editing);
  const view = { ...b.state.viewport };
  await press(b.root, 1, 800, 400, -30, 10);
  ok("middle drag while editing pans", movedBy(view, -30, 10), b.state.viewport);
  ok("...and the text keeps editing", b.state.editing === "a", b.state.editing);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await b.settle();
}

// A middle press outside the board (a panel) is left alone.
{
  const outside = document.createElement("div");
  document.body.append(outside);
  const down = new MouseEvent("mousedown", { button: 1, buttons: 4, bubbles: true, cancelable: true });
  outside.dispatchEvent(down);
  ok("a middle press outside the board keeps its default", !down.defaultPrevented);
  outside.remove();
}

// ── 2. Holding Space is the hand ──────────────────────────────────────
const key = (type: "keydown" | "keyup", target: EventTarget, repeat = false) => {
  const e = new KeyboardEvent(type, { key: " ", code: "Space", repeat, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

{
  b.api.select(["a"]);
  blockA.focus();
  await b.settle();
  ok("(set-up) the sticky is selected and focused", b.state.selected.join() === "a" && document.activeElement === blockA, b.state.selected);
  ok("the hand is hidden until Space is held", hand.hidden && !hand.hasAttribute("data-active"));

  const down = key("keydown", blockA);
  await b.settle();
  ok("holding Space shows the hand (its grab cursor, board.css)", !hand.hidden && hand.hasAttribute("data-active") && b.state.hand, { hidden: hand.hidden });
  ok("Space's own default (scroll, press) is stopped", down.defaultPrevented);
  ok("Space down leaves the selection as it was", b.state.selected.join() === "a", b.state.selected);

  // Windows repeats a held key about 30 times a second.
  for (let i = 0; i < 20; i++) key("keydown", blockA, true);
  await b.settle();
  ok("Space key repeat doesn't change the selection", b.state.selected.join() === "a", b.state.selected);
  ok("Space key repeat keeps the hand", b.state.hand);

  const view = { ...b.state.viewport };
  const blocks = JSON.stringify(b.state.blocks);
  // The press lands on the hand, which lies over the board (and any tool).
  const r = await press(hand, 0, 200, 150, 30, 50);
  ok("a left drag with Space held pans", movedBy(view, 30, 50), { view, now: b.state.viewport });
  ok("...showing grabbing while it pans", r.panningMid && hand.hasAttribute("data-panning") === false);
  ok("...moves no block", JSON.stringify(b.state.blocks) === blocks);
  ok("...and keeps the selection", b.state.selected.join() === "a", b.state.selected);

  for (let i = 0; i < 5; i++) key("keydown", blockA, true);
  const up = key("keyup", blockA);
  await b.settle();
  ok("letting go of Space hides the hand", hand.hidden && !b.state.hand);
  ok("letting go of Space puts back the selection you had", b.state.selected.join() === "a", b.state.selected);
  ok("Space's release default is stopped too", up.defaultPrevented);
}

// Held with no drag (key repeat), then let go: nothing changes.
{
  key("keydown", blockA);
  for (let i = 0; i < 10; i++) key("keydown", blockA, true);
  key("keyup", blockA);
  await b.settle();
  ok("holding Space with no drag leaves the selection", b.state.selected.join() === "a", b.state.selected);
}

// A tap of Space on the focused block still selects it, once.
{
  b.api.select([]);
  await b.settle();
  key("keydown", blockA);
  key("keyup", blockA);
  await b.settle();
  ok("a tap of Space selects the focused block", b.state.selected.join() === "a", b.state.selected);
  key("keydown", blockA);
  key("keyup", blockA);
  await b.settle();
  ok("another tap unselects it", b.state.selected.length === 0, b.state.selected);
}

// Space with nothing focused (on the page), and on the board itself.
for (const [name, target] of [
  ["the page", document.body],
  ["the board", b.root],
] as const) {
  if (target === b.root) b.root.focus();
  else (document.activeElement as HTMLElement | null)?.blur?.();
  key("keydown", target);
  await b.settle();
  ok(`holding Space on ${name} shows the hand`, b.state.hand && !hand.hidden);
  key("keyup", target);
  await b.settle();
  ok(`letting go on ${name} hides it`, !b.state.hand && hand.hidden);
}

// A press on a tool's surface (the pen's, a shape tool's) leaves focus on
// the drawing bar's button that picked the tool; the board takes it, so
// Space held next is the hand and not that button's press.
{
  const surface = document.createElement("div");
  surface.setAttribute("data-board-empty", "");
  b.root.append(surface);
  const button = b.part("zoom-in")!;
  button.focus();
  const down = new PointerEvent("pointerdown", { pointerId: 90, pointerType: "mouse", button: 0, buttons: 1, clientX: 700, clientY: 400, bubbles: true, cancelable: true });
  down.preventDefault = () => {};
  surface.dispatchEvent(down);
  surface.dispatchEvent(new PointerEvent("pointerup", { pointerId: 90, pointerType: "mouse", button: 0, buttons: 0, clientX: 700, clientY: 400, bubbles: true }));
  await b.settle();
  ok("a press on a tool's surface moves focus from a toolbar button to the board", document.activeElement === b.root, document.activeElement?.outerHTML.slice(0, 60));
  key("keydown", b.root);
  await b.settle();
  ok("...so holding Space next is the hand", b.state.hand);
  key("keyup", b.root);
  await b.settle();
  surface.remove();
}

// The window losing focus mid-hold (Alt+Tab) drops the hand.
{
  key("keydown", b.root);
  window.dispatchEvent(new Event("blur"));
  await b.settle();
  ok("the window losing focus drops the hand", !b.state.hand && hand.hidden);
}

// ── 3. Space in a text box still types a space ────────────────────────
{
  field.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, clientX: 150, clientY: 160 }));
  await b.settle();
  ok("(set-up) editing the sticky's text", b.state.editing === "a" && document.activeElement === field);
  const sel = [...b.state.selected];
  const down = key("keydown", field);
  for (let i = 0; i < 3; i++) key("keydown", field, true);
  const up = key("keyup", field);
  await b.settle();
  ok("Space in a sticky's text isn't stopped (it types a space)", !down.defaultPrevented && !up.defaultPrevented);
  ok("...and shows no hand", !b.state.hand && hand.hidden);
  ok("...and keeps editing and the selection", b.state.editing === "a" && b.state.selected.join() === sel.join(), [b.state.editing, b.state.selected]);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await b.settle();
}

// A text box anywhere else in the window (a panel's field), and a focused
// input on the board that isn't in edit mode (an agent filled it).
{
  const input = document.createElement("input");
  input.type = "text";
  document.body.append(input);
  input.focus();
  const down = key("keydown", input);
  key("keyup", input);
  await b.settle();
  ok("Space in a text box outside the board types a space", !down.defaultPrevented && !b.state.hand);
  input.remove();
}

// A control on a block (a tick) and a button keep Space as their press.
for (const [name, el] of [
  ["a tick on a block", tick],
  ["the zoom buttons", b.part("zoom-in")!],
] as const) {
  el.focus();
  const down = key("keydown", el);
  key("keyup", el);
  await b.settle();
  ok(`Space on ${name} stays its press`, !down.defaultPrevented && !b.state.hand);
}

b.unmount();

console.log(`pan-check: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
