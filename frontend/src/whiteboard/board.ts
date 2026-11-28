// The whiteboard's canvas, as a UI SDK primitive: blocks placed freely on a
// canvas that pans and zooms, selected by click or lasso, moved, resized and
// joined by lines, by mouse, touch and keyboard. Framework-free; Board.tsx
// renders it in React.
//
// Built from UI SDK 0.1.0-beta.18's canvas experiments,
// examples/experiments/react/canvas.tsx and board.tsx (github.com/vercel-labs/ui,
// Apache-2.0, Copyright Vercel, Inc.), copied in as Toru's own code because the
// experiments aren't published and may change between betas. Modified: one
// primitive with both, blocks that resize (createResize) on the same boxes
// createMove moves, a port on every side of a block, lines named for the
// agent bridge, zoom keys on the surface itself, and the agent actions below.
//
// Behaviors: createViewport (pan, pinch zoom, zoom keys, fit), the wheel's
// smooth zoom toward the cursor (wheel-zoom.ts),
// createSelection and createRovingFocus (click, Space, arrows), createLasso
// (Shift and drag on empty space), createMove (drag, Alt with arrows),
// createResize (handles, Ctrl with arrows) and createConnect (drag from a
// port, or C then arrows and Enter).
import {
  createChange,
  createConnect,
  createLasso,
  createMove,
  createResize,
  createRovingFocus,
  createSelection,
  createViewport,
  css,
  definePrimitive,
  live,
  selects,
  spatialMove,
  type ChangeDetails,
  type ConnectDraft,
  type ConnectReason,
  type LassoDraft,
  type MoveDraft,
  type MovePoint,
  type MoveReason,
  type ResizeDraft,
  type ResizeHandle,
  type ResizeReason,
  type Viewport,
} from "@ui-sdk/core"
import { edgePath, type EdgeSide } from "./edge-path"
import { createWheelZoom } from "./wheel-zoom"
import { wheelMode } from "./wheel-mode"
import type { InkStroke } from "./ink"
import { layout, type LayoutKind, type LayoutOptions } from "./layout"

/**
 * A block on the board: its name, and its box in canvas units. `type` and
 * `props` are its block catalog entry and that entry's props (catalog.ts);
 * the canvas carries them along, and only arrange reads them (props.tags,
 * for cluster). A frame is type "frame". A freehand stroke
 * (ink.ts) is a block with `ink`: it selects, lassos, moves and deletes like
 * any block, but has no ports and doesn't resize.
 */
type BoardBlock = {
  label: string
  x: number
  y: number
  width: number
  height: number
  type?: string
  props?: Record<string, unknown>
  ink?: InkStroke
  /** Who made it and who last changed it: "person" or "agent:<name>" (Go's board.Source). The canvas shows `createdBy` and never reads either. */
  createdBy?: string
  updatedBy?: string
  /** Degrees, clockwise: the block is drawn turned. Moves, resizes and ports still use its unturned box. */
  rotation?: number
  /** A locked block doesn't move, resize or delete; it still selects. */
  locked?: boolean
}

/** Every block, by id. Ids don't contain ":". */
type BoardBlocks = Record<string, BoardBlock>

/**
 * A line from one block's port to another's. A port is `<block>:<side>`, like
 * `idea:right`. `name` says what it joins, like "Idea → Plan", for the agent
 * bridge and screen readers; the board fills it in and keeps it current. (It
 * isn't a label a person writes on the line; that's for the block catalog.)
 */
type BoardLine = { id: string; from: string; to: string; name?: string }

type BoardBlocksChangeReason =
  | MoveReason
  | ResizeReason
  | "imperative"
  | "delete-key"
type BoardLinesChangeReason = ConnectReason | "imperative" | "delete-key"

type BoardOptions = {
  blocks?: BoardBlocks
  defaultBlocks?: BoardBlocks
  onBlocksChange?: (
    blocks: BoardBlocks,
    details: ChangeDetails<BoardBlocksChangeReason>
  ) => void
  lines?: BoardLine[]
  defaultLines?: BoardLine[]
  onLinesChange?: (
    lines: BoardLine[],
    details: ChangeDetails<BoardLinesChangeReason>
  ) => void
  selected?: string[]
  defaultSelected?: string[]
  onSelectedChange?: (selected: string[], details: ChangeDetails) => void
  /**
   * The grid dragged and resized blocks land on (while they drag, too) and
   * arrows move by, in canvas units. Defaults to 8. 1 places them freely. The
   * whiteboard window passes `dotGrid` while Snap to grid is ticked. Agents'
   * moveBlock and resizeBlock, and blocks added in code, keep their exact x/y.
   */
  grid?: number
}

type BoardState = {
  blocks: BoardBlocks
  lines: BoardLine[]
  selected: string[]
  focused: string | null
  moving: MoveDraft | null
  resizing: ResizeDraft | null
  lasso: LassoDraft | null
  viewport: Viewport
  connecting: ConnectDraft | null
  /** The block whose text is being edited (blockTextFields), or null. This window's own; never saved or sent. */
  editing: string | null
  /** Whether a press on empty space is panning the board, for its grabbing cursor. */
  panning: boolean
  /**
   * Whether Space is held over the board (whiteboard#60): the hand lies over
   * it, so a left drag pans, whatever tool is on. Letting go puts the tool
   * back, since the tool itself never changed.
   */
  hand: boolean
  grid: number
}

type BoardRootState = {
  blocks: BoardBlocks
  lines: BoardLine[]
  selected: number
}
type BoardBlockState = { selected: boolean }

const sides: EdgeSide[] = ["top", "right", "bottom", "left"]

/**
 * For parts that never read the selection, which block has focus or which
 * block is being edited (ports, handles, lines): UI SDK checks every part
 * that follows the whole store on each change, so without this a click woke
 * all 636 ports and handles on a board like Boxes Inc to find nothing changed
 * (whiteboard#51), and so did a double-click into a block's text
 * (whiteboard#53).
 */
const ignoresSelection = () => selects({ selected: [], focused: [], editing: [] })
/**
 * For a block's ports and resize handles, which read neither the board's
 * blocks nor its lines: without this every one of them woke on each change to
 * a block, so a drop or a key checked all 636 on Boxes Inc, twice (the move,
 * then Go's answer), to find nothing changed (whiteboard#54).
 */
const ignoresBoard = () => selects({ selected: [], focused: [], editing: [], blocks: [], lines: [] })
const handles: ResizeHandle[] = ["n", "ne", "e", "se", "s", "sw", "w", "nw"]
const sideNames: Record<EdgeSide, string> = {
  top: "top",
  right: "right",
  bottom: "bottom",
  left: "left",
}
const handleNames: Record<string, string> = {
  n: "top",
  ne: "top right",
  e: "right",
  se: "bottom right",
  s: "bottom",
  sw: "bottom left",
  w: "left",
  nw: "top left",
}

/**
 * Controls inside a block: pressing one uses it, and selects the block
 * without starting a move.
 */
const blockControls =
  'input, textarea, select, button, a[href], label, [contenteditable], [role="checkbox"], [role="radio"], [role="slider"], [role="textbox"], [data-slot="rating"], [data-slot="file-input-dropzone"]'

/**
 * The text fields inside a block. Unlike the other controls they don't take
 * a single press: a press on one selects and moves its block like the rest
 * of it, and a double-click (or Enter on the selected block) starts editing,
 * when they take presses, drags and the caret as usual until Escape or a
 * press outside the block. board.css stops them taking the pointer while
 * their block isn't being edited.
 */
const blockTextFields =
  'textarea, input:not([type]), input:is([type="text"], [type="search"], [type="number"], [type="email"], [type="url"], [type="tel"], [type="password"]), [contenteditable]:not([contenteditable="false"]), [role="textbox"]'

/** The text field an event's target is in, inside this block (not the block itself). */
function textFieldOf(el: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Element) || target === el || !el.contains(target)) {
    return null
  }
  const field = target.closest<HTMLElement>(blockTextFields)
  return field && field !== el && el.contains(field) ? field : null
}

/**
 * A block's first text field that can take the caret: not hidden, inert or
 * disabled, and on screen (not in a closed panel, like a table's Columns)
 * where there's layout to tell.
 */
function firstTextField(el: HTMLElement) {
  const usable = [...el.querySelectorAll<HTMLElement>(blockTextFields)].filter(
    (field) =>
      !field.closest("[hidden], [inert]") &&
      !(field as HTMLInputElement).disabled &&
      field.getAttribute("aria-disabled") !== "true"
  )
  return usable.find((field) => field.getClientRects().length > 0) ?? (hasLayout(el) ? null : usable[0] ?? null)
}

/** Whether the page lays things out (a browser), or measures everything as nothing (a test DOM). */
const hasLayout = (el: HTMLElement) => el.getClientRects().length > 0

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
}

/**
 * Focuses a text field and puts the caret where the pointer is (`at`, on
 * screen), or at the end of its text when there's no point or the browser
 * can't say where it falls.
 */
function placeCaret(field: HTMLElement, at?: { x: number; y: number }) {
  field.focus({ preventScroll: true })
  const doc = field.ownerDocument as CaretDocument
  const pos = at ? doc.caretPositionFromPoint?.(at.x, at.y) : null
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const offset =
      pos && (pos.offsetNode === field || field.contains(pos.offsetNode))
        ? Math.min(pos.offset, field.value.length)
        : field.value.length
    try {
      field.setSelectionRange(offset, offset)
    } catch {
      // Number fields don't take a selection; the caret stays where focus put it.
    }
    return
  }
  const selection = doc.getSelection()
  if (!selection) {
    return
  }
  const range = doc.createRange()
  if (pos && field.contains(pos.offsetNode)) {
    range.setStart(pos.offsetNode, pos.offset)
    range.collapse(true)
  } else {
    range.selectNodeContents(field)
    range.collapse(false)
  }
  selection.removeAllRanges()
  selection.addRange(range)
}

/** The block a port or handle key belongs to: everything before its last ":". */
const blockOf = (key: string) => key.slice(0, key.lastIndexOf(":"))
/** What follows a port or handle key's last ":", its side or handle. */
const endOf = (key: string) => key.slice(key.lastIndexOf(":") + 1)

/** Names each line by its blocks, keeping the same array when nothing changed. */
function nameLines(blocks: BoardBlocks, lines: BoardLine[]) {
  let changed = false
  const named = lines.map((line) => {
    const name = `${blocks[blockOf(line.from)]?.label ?? blockOf(line.from)} → ${blocks[blockOf(line.to)]?.label ?? blockOf(line.to)}`
    if (line.name === name) {
      return line
    }
    changed = true
    return { ...line, name }
  })
  return changed ? named : lines
}

/**
 * The spacing of the board's background dots, in canvas units, from board
 * (0, 0): board.css's 24px. Snap to grid snaps to it, so blocks land on dots.
 */
const dotGrid = 24

/** v on a grid of g; a grid of 1 or less leaves it as it is. */
const onGrid = (v: number, g: number) => (g > 1 ? Math.round(v / g) * g : v)

/**
 * How far a move's draft shows a block from where it is: the pointer's
 * offset, landed on the grid as the drop will land it (createMove rounds each
 * block's dropped position to the grid).
 */
function dragOffset(state: BoardState, key: string) {
  const box = state.blocks[key]
  if (!box || !state.moving?.keys.includes(key)) {
    return null
  }
  const { dx, dy } = state.moving
  return {
    dx: onGrid(box.x + dx, state.grid) - box.x,
    dy: onGrid(box.y + dy, state.grid) - box.y,
  }
}

/** A resize's draft box, on the grid as the drop will land it (createResize rounds all four). */
function resizeDraft(state: BoardState, key: string) {
  const box = state.resizing?.key === key ? state.resizing.box : null
  if (!box) {
    return null
  }
  const g = state.grid
  return {
    x: onGrid(box.x, g),
    y: onGrid(box.y, g),
    width: onGrid(box.width, g),
    height: onGrid(box.height, g),
  }
}

/** The box a block shows now: a resize's draft box, moved by a move's draft. */
function liveBox(state: BoardState, key: string) {
  const box = resizeDraft(state, key) ?? state.blocks[key]
  if (!box) {
    return null
  }
  const drag = dragOffset(state, key)
  return {
    x: box.x + (drag?.dx ?? 0),
    y: box.y + (drag?.dy ?? 0),
    width: box.width,
    height: box.height,
  }
}

/** Where a port sits on the canvas: the middle of its block's side. */
function portPoint(state: BoardState, port: string) {
  const box = liveBox(state, blockOf(port)) ?? { x: 0, y: 0, width: 0, height: 0 }
  const side = endOf(port) as EdgeSide
  return {
    x:
      side === "left"
        ? box.x
        : side === "right"
          ? box.x + box.width
          : box.x + box.width / 2,
    y:
      side === "top"
        ? box.y
        : side === "bottom"
          ? box.y + box.height
          : box.y + box.height / 2,
    side,
  }
}

/** A block's turn, as CSS to add to its style; nothing when it isn't turned. */
function turn(state: BoardState, key: string) {
  const r = state.blocks[key]?.rotation
  return r ? `;rotate:${r}deg` : ""
}

/** A line's path between its ports, as they are now. */
const lineD = live<BoardState, any, { value: string }>((state, { key, api }) => {
  const line = state.lines.find((l) => l.id === key)
  return line ? { d: edgePath(api.portPoint(state, line.from), api.portPoint(state, line.to)).d } : {}
})

/** The facing sides for a line from block a to block b, by where their middles are. */
function facing(a: BoardBlock, b: BoardBlock): [EdgeSide, EdgeSide] {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2)
  const dy = b.y + b.height / 2 - (a.y + a.height / 2)
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ["right", "left"] : ["left", "right"]
  }
  return dy >= 0 ? ["bottom", "top"] : ["top", "bottom"]
}

/** The box around every block, or null for an empty board. */
function contentRect(blocks: BoardBlocks) {
  const all = Object.values(blocks)
  if (!all.length) {
    return null
  }
  return {
    left: Math.min(...all.map((b) => b.x)),
    top: Math.min(...all.map((b) => b.y)),
    right: Math.max(...all.map((b) => b.x + b.width)),
    bottom: Math.max(...all.map((b) => b.y + b.height)),
  }
}

/**
 * The closest two background dots may be on screen, in pixels. Zoomed out
 * past it, the grid steps up to every 2nd dot (then every 4th, ...), as
 * tldraw, Figma and Miro do, so the dots never bunch up (whiteboard#61).
 */
const dotMinGap = 12

/**
 * Which dots the grid shows at a zoom: `fine`, the spacing on screen of the
 * finest dots shown (`dotGrid` times a power of 2, never finer than
 * `dotGrid`), and `fade`, how strongly those show, 0 to 1. Every 2nd fine
 * dot, the coarse grid, always shows in full. Fine dots fade in from
 * `dotMinGap` apart (0) to twice that (1), so one level hands over to the
 * next with no pop: with `fine` at twice `dotMinGap` every dot shows in full,
 * which is what the next level shows as its coarse grid, its own fine dots
 * at 0.
 */
function dotLevel(zoom: number) {
  let fine = dotGrid * zoom
  while (fine < dotMinGap) fine *= 2
  const t = Math.min(1, Math.max(0, (fine - dotMinGap) / dotMinGap))
  return { fine, fade: t * t * (3 - 2 * t) }
}

/**
 * One layer of dots, 1px across on screen, at a strength from 0 to 1 of the
 * theme's dot colour. The strength is rounded to 1/64 so a pan keeps the
 * same string and the image isn't made again.
 */
function dotLayer(fade: number) {
  if (fade >= 1) return "radial-gradient(circle, var(--board-dot) 1px, transparent 1.5px)"
  const percent = Math.round(fade * 64) / 0.64
  return `radial-gradient(circle, color-mix(in srgb, var(--board-dot) ${percent}%, transparent) 1px, transparent 1.5px)`
}

/**
 * The dot grid's background for a viewport, so each dot stays on the same
 * board point as the canvas pans and zooms. Each layer draws one dot in the
 * middle of each tile, so tiles start half a spacing early. With the fine
 * dots in full, one layer at the fine spacing; while they fade, the coarse
 * grid in full and three layers of the fine dots between its dots, so no dot
 * is drawn twice and every dot stays the same size and colour.
 */
function dotBackground({ x, y, zoom }: Viewport) {
  const { fine, fade } = dotLevel(zoom)
  const px = (v: number) => `${Math.round(v * 1000) / 1000}px`
  if (fade >= 1) {
    return {
      "background-image": dotLayer(1),
      "background-size": `${px(fine)} ${px(fine)}`,
      "background-position": `${px(x - fine / 2)} ${px(y - fine / 2)}`,
    }
  }
  const size = fine * 2
  const x0 = x - fine
  const y0 = y - fine
  const between = dotLayer(fade)
  return {
    "background-image": `${dotLayer(1)}, ${between}, ${between}, ${between}`,
    "background-size": `${px(size)} ${px(size)}`,
    "background-position": `${px(x0)} ${px(y0)}, ${px(x0 + fine)} ${px(y0)}, ${px(x0)} ${px(y0 + fine)}, ${px(x0 + fine)} ${px(y0 + fine)}`,
  }
}

/** The world's style from UI SDK's viewport, without its --canvas-zoom. */
function worldStyle(style: string) {
  return style
    .split(";")
    .filter((d) => !d.trim().startsWith("--canvas-zoom"))
    .join(";")
}

/** A dragged block's offset, as createMove's style gives it, on the grid. */
function moveStyle(state: BoardState, key: string) {
  const off = dragOffset(state, key)
  return off
    ? `translate:${off.dx}px ${off.dy}px;--move-x:${off.dx}px;--move-y:${off.dy}px`
    : undefined
}

/** A resized block's draft box, as createResize's style gives it, on the grid. */
function resizeStyle(state: BoardState, key: string) {
  const box = resizeDraft(state, key)
  return box
    ? `--resize-x:${box.x}px;--resize-y:${box.y}px;--resize-width:${box.width}px;--resize-height:${box.height}px`
    : undefined
}

/** What bindPan needs of the board's api. */
type PanApi = {
  panFrom(event: PointerEvent, el: HTMLElement): void
  spaceIsHand(event: KeyboardEvent, el: HTMLElement): boolean
  setHand(on: boolean): void
  focusedBlock(): string | null
  selection: { toggle(key: string, details: { reason: "item-press"; event?: Event }): unknown }
}

/** Whether a press is on the board's canvas: its world, a surface over it, or the board itself. */
function onCanvas(el: HTMLElement, target: EventTarget | null) {
  if (target === el) return true
  if (!(target instanceof Element) || !el.contains(target)) return false
  return !!target.closest('[data-slot="board-world"], [data-board-empty]')
}

/**
 * Pans like Figma, tldraw and Miro (whiteboard#60):
 * - A middle press anywhere on the canvas, on a block, a line, a port or
 *   empty space, pans from where it was pressed. It's taken in the window's
 *   capture phase, before the block, line or tool under it sees it, so
 *   nothing is selected, moved or drawn, and its default (focusing the block,
 *   whose focus pans the camera to it; the browser's autoscroll) is stopped.
 * - Holding Space shows the hand (the `hand` part), and a left drag on it
 *   pans. Key repeat changes nothing. A tap of Space on a focused block,
 *   with no repeat and no press while it's down, still selects it, as Space
 *   did before.
 * Space in a text field, or on a button or other control, stays its own.
 */
function bindPan(el: HTMLElement, api: PanApi) {
  const view = el.ownerDocument.defaultView ?? window
  const middle = (event: MouseEvent) => event.button === 1 && (!("pointerType" in event) || (event as PointerEvent).pointerType !== "touch")
  const pointerdown = (event: PointerEvent) => {
    if (tap) tap.pressed = true
    if (middle(event) && onCanvas(el, event.target)) {
      api.panFrom(event, el)
      return
    }
    // A press on a tool's or the pen's surface keeps focus where it was (the
    // surfaces prevent the press's default), often the drawing bar's button
    // for the tool, which would take Space as its own press. The board takes
    // focus instead, as a press on empty space gives it, so holding Space
    // there is the hand. A text field keeps focus.
    const target = event.target
    if (event.button === 0 && target instanceof Element && target !== el && target.hasAttribute("data-board-empty") && target.getAttribute("data-slot") !== "board-world" && el.contains(target)) {
      const doc = el.ownerDocument
      const active = doc.activeElement
      const world = el.querySelector('[data-slot="board-world"]')
      const typingThere = active instanceof HTMLElement && (active.isContentEditable || active.matches(blockTextFields))
      if (active !== el && !typingThere && !(active && world?.contains(active))) {
        el.focus({ preventScroll: true })
      }
    }
  }
  // The press's own default, which focuses what's under it (a block, whose
  // focus reveals it) and starts the browser's autoscroll.
  const stopDefault = (event: MouseEvent) => {
    if (middle(event) && onCanvas(el, event.target)) event.preventDefault()
  }
  let tap: { key: string | null; repeated: boolean; pressed: boolean } | null = null
  const isSpace = (event: KeyboardEvent) => event.key === " " || event.code === "Space"
  const keydown = (event: KeyboardEvent) => {
    if (!isSpace(event)) return
    if (tap) {
      event.preventDefault()
      event.stopPropagation()
      tap.repeated = true
      return
    }
    if (event.repeat || !api.spaceIsHand(event, el)) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.target instanceof HTMLElement ? event.target : null
    const key = target?.getAttribute("data-slot") === "board-block" && el.contains(target) ? api.focusedBlock() : null
    tap = { key, repeated: false, pressed: false }
    api.setHand(true)
  }
  const keyup = (event: KeyboardEvent) => {
    if (!isSpace(event) || !tap) return
    event.preventDefault()
    event.stopPropagation()
    const was = tap
    tap = null
    api.setHand(false)
    if (was.key && !was.repeated && !was.pressed) {
      api.selection.toggle(was.key, { reason: "item-press", event })
    }
  }
  const blur = () => {
    tap = null
    api.setHand(false)
  }
  view.addEventListener("pointerdown", pointerdown, true)
  view.addEventListener("mousedown", stopDefault, true)
  view.addEventListener("auxclick", stopDefault, true)
  view.addEventListener("keydown", keydown, true)
  view.addEventListener("keyup", keyup, true)
  view.addEventListener("blur", blur)
  return () => {
    view.removeEventListener("pointerdown", pointerdown, true)
    view.removeEventListener("mousedown", stopDefault, true)
    view.removeEventListener("auxclick", stopDefault, true)
    view.removeEventListener("keydown", keydown, true)
    view.removeEventListener("keyup", keyup, true)
    view.removeEventListener("blur", blur)
    api.setHand(false)
  }
}

const board = /* @__PURE__ */ definePrimitive({
  name: "board",
  options: {
    blocks: "value",
    defaultBlocks: "value",
    onBlocksChange: "callback",
    lines: "value",
    defaultLines: "value",
    onLinesChange: "callback",
    selected: "list",
    defaultSelected: "list",
    onSelectedChange: "callback",
    grid: "number",
  },
  state: (options: BoardOptions): BoardState => {
    const blocks = options.blocks ?? options.defaultBlocks ?? {}
    return {
      blocks,
      lines: nameLines(blocks, options.lines ?? options.defaultLines ?? []),
      selected: options.selected ?? options.defaultSelected ?? [],
      focused: null,
      moving: null,
      resizing: null,
      lasso: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      connecting: null,
      editing: null,
      panning: false,
      hand: false,
      grid: options.grid ?? 8,
    }
  },
  sync: (options) => ({
    grid: options.grid ?? 8,
    ...(options.blocks === undefined ? {} : { blocks: options.blocks }),
    ...(options.lines === undefined ? {} : { lines: options.lines }),
    ...(options.selected === undefined ? {} : { selected: options.selected }),
  }),
  // The agent bridge's snapshot shows these whole: every block by id with its
  // label and box, every line with its name, and the selection.
  controlled: ["blocks", "lines", "selected"],
  live: ["moving", "resizing", "lasso", "viewport", "connecting", "editing", "panning", "hand"],
  agent: {
    actions: [
      "select",
      "moveBlock",
      "resizeBlock",
      "connectBlocks",
      "disconnect",
      "fit",
      "zoomTo",
      "arrange",
    ],
  },
  api: (context) => {
    const { store } = context
    const change = createChange(context)
    const block = (key: string) => store.get().blocks[key]
    const grid = () => store.get().grid
    /** Whether a block is a freehand stroke, which has no ports and doesn't resize. */
    const isInk = (key: string) => !!block(key)?.ink

    // Lines keep their names as blocks are renamed or lines come in unnamed.
    const name = () => {
      const { blocks, lines } = store.get()
      const named = nameLines(blocks, lines)
      if (named !== lines) {
        store.set({ lines: named })
      }
    }
    context.onDestroy(store.subscribe(name))

    // A move or resize hands back boxes that may have lost their labels or
    // sizes; keep what each block had and take the new geometry.
    const setBoxes = (
      next: Record<string, Partial<BoardBlock> & MovePoint>,
      details: { reason: BoardBlocksChangeReason; event?: Event }
    ) => {
      const blocks = store.get().blocks
      const merged: BoardBlocks = {}
      for (const [key, box] of Object.entries(next)) {
        const was = blocks[key]
        // A locked block stays where it is.
        if (was && !was.locked) {
          merged[key] = {
            ...was,
            x: box.x,
            y: box.y,
            width: box.width ?? was.width,
            height: box.height ?? was.height,
          }
        }
      }
      return change("blocks", merged, details)
    }

    const viewport = createViewport<BoardState>(context, {
      key: "viewport",
      surface: () => context.element("root"),
      minZoom: () => 0.1,
      maxZoom: () => 4,
    })
    // The wheel zooms toward the cursor and glides (wheel-zoom.ts), in place
    // of UI SDK's viewport.wheel, which pans unless Ctrl is held. In the
    // Touchpad mode the person can pick (wheel-mode.ts) it pans as that did.
    const wheelZoom = createWheelZoom({
      viewport,
      surface: () => context.element("root"),
      minZoom: () => 0.1,
      maxZoom: () => 4,
      mode: wheelMode,
    })
    context.onDestroy(wheelZoom.stop)

    // A mouse or pen drag that pans: each move pans by how far the pointer
    // moved since the last one, and keeps the zoom as it is now. UI SDK's
    // viewport.pointerdown pans from the viewport at the press, zoom and all,
    // so the wheel zooming during a drag snapped back on the next move
    // (whiteboard#62). Touch keeps UI SDK's, for its two-finger pinch.
    let stopDrag: (() => void) | undefined
    context.onDestroy(() => stopDrag?.())
    const dragPan = (event: PointerEvent) => {
      const surface = context.element("root")
      if (!surface || event.pointerType === "touch") {
        viewport.pointerdown(event)
        return
      }
      event.preventDefault()
      stopDrag?.()
      try {
        surface.setPointerCapture(event.pointerId)
      } catch {}
      let last = { x: event.clientX, y: event.clientY }
      const move = (e: PointerEvent) => {
        if (e.pointerId !== event.pointerId) return
        const dx = e.clientX - last.x
        const dy = e.clientY - last.y
        last = { x: e.clientX, y: e.clientY }
        if (dx || dy) viewport.panBy(dx, dy, { reason: "drag", event: e })
      }
      const up = (e: PointerEvent) => {
        if (e.pointerId === event.pointerId) stopDrag?.()
      }
      surface.addEventListener("pointermove", move)
      surface.addEventListener("pointerup", up)
      surface.addEventListener("pointercancel", up)
      stopDrag = () => {
        surface.removeEventListener("pointermove", move)
        surface.removeEventListener("pointerup", up)
        surface.removeEventListener("pointercancel", up)
        stopDrag = undefined
      }
    }
    const roving = createRovingFocus<BoardState, { value: string }>(context, {
      slot: "block",
      key: "focused",
      move: spatialMove(),
      preferred: (item) => store.get().selected.includes(item.key),
    })
    const selection = createSelection(context, {
      key: "selected",
      set: (value, details) => change("selected", value, details),
      order: () => roving.items().map((item) => item.key),
      multiple: () => true,
    })
    const move = createMove<BoardState>(context, {
      key: "blocks",
      draft: "moving",
      set: (value, details) => setBoxes(value, details),
      group: (key) =>
        (store.get().selected.includes(key) ? store.get().selected : [key]).filter(
          (k) => !block(k)?.locked
        ),
      step: grid,
      largeStep: () => grid() * 8,
      scale: () => viewport.get().zoom,
      label: (key) => block(key)?.label,
    })
    const resize = createResize<BoardState>(context, {
      boxes: (state) => state.blocks,
      draft: "resizing",
      set: (value, details) => setBoxes(value, details),
      // The smallest box, rounded up onto the grid so the drop's rounding
      // can't take it below.
      min: () => ({
        width: Math.ceil(48 / grid()) * grid(),
        height: Math.ceil(32 / grid()) * grid(),
      }),
      step: grid,
      largeStep: () => grid() * 8,
      scale: () => viewport.get().zoom,
      label: (key) => block(key)?.label,
    })
    const lasso = createLasso<BoardState>(context, {
      slot: "block",
      draft: "lasso",
      selected: () => store.get().selected,
      set: (keys, details) => change("selected", keys, details),
      message: (count) =>
        `${count} ${count === 1 ? "block" : "blocks"} selected.`,
    })

    const between = (a: string, b: string) =>
      store
        .get()
        .lines.find(
          (line) =>
            (blockOf(line.from) === a && blockOf(line.to) === b) ||
            (blockOf(line.from) === b && blockOf(line.to) === a)
        )
    const addLine = (
      from: string,
      to: string,
      details: { reason: BoardLinesChangeReason; event?: Event }
    ) => {
      const { blocks, lines } = store.get()
      const line = { id: `${from}->${to}`, from, to }
      return change("lines", nameLines(blocks, [...lines, line]), details)
    }
    const removeLine = (
      id: string,
      details: { reason: BoardLinesChangeReason; event?: Event } = {
        reason: "imperative",
      }
    ) => {
      const lines = store.get().lines
      return (
        lines.some((line) => line.id === id) &&
        change(
          "lines",
          lines.filter((line) => line.id !== id),
          details
        )
      )
    }
    const connect = createConnect<BoardState>(context, {
      slot: "port",
      draft: "connecting",
      canConnect: (from, to) =>
        blockOf(from) !== blockOf(to) &&
        !isInk(blockOf(from)) &&
        !isInk(blockOf(to)),
      point: viewport.toCanvas,
      label: (port) =>
        `${block(blockOf(port))?.label ?? blockOf(port)} ${sideNames[endOf(port) as EdgeSide] ?? ""} side`,
      connect: (from, to, details) => {
        const existing = between(blockOf(from), blockOf(to))
        if (existing) {
          // From the keyboard, connecting a joined pair again disconnects it,
          // as in UI SDK's canvas experiment; a drag never removes a line.
          return (
            details.reason === "connect-key" &&
            removeLine(existing.id, details)
          )
        }
        return addLine(from, to, details)
      },
    })

    // Deletes blocks and strokes, the lines to them, and them from the selection.
    const deleteBlocks = (
      ids: string[],
      details: { reason: "imperative" | "delete-key"; event?: Event } = {
        reason: "imperative",
      }
    ) => {
      const { blocks, lines, selected } = store.get()
      const gone = new Set(ids.filter((id) => blocks[id] && !blocks[id].locked))
      if (!gone.size) {
        return false
      }
      const kept: BoardBlocks = {}
      for (const [id, box] of Object.entries(blocks)) {
        if (!gone.has(id)) {
          kept[id] = box
        }
      }
      const touches = (line: BoardLine) =>
        gone.has(blockOf(line.from)) || gone.has(blockOf(line.to))
      if (lines.some(touches)) {
        change(
          "lines",
          lines.filter((line) => !touches(line)),
          details
        )
      }
      if (selected.some((id) => gone.has(id))) {
        change(
          "selected",
          selected.filter((id) => !gone.has(id)),
          details
        )
      }
      return change("blocks", kept, details)
    }

    // Delete or Backspace deletes the selection, or the focused block when
    // nothing is selected.
    const deleteKeydown = (event: KeyboardEvent, focused?: string) => {
      if (
        (event.key !== "Delete" && event.key !== "Backspace") ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return false
      }
      const { selected } = store.get()
      const ids = selected.length ? selected : focused ? [focused] : []
      if (!ids.length) {
        return false
      }
      event.preventDefault()
      deleteBlocks(ids, { reason: "delete-key", event })
      return true
    }

    // Fit shows every block whole and centered in the part of the board no
    // panel covers: a panel floating over the board's left edge marks itself
    // `data-board-inset="left"` (the open block gallery does), and Fit keeps
    // to its right.
    const fit = () => {
      const rect = contentRect(store.get().blocks)
      const root = context.element("root") as HTMLElement | null
      if (!rect || !root) {
        return false
      }
      const box = root.getBoundingClientRect()
      let left = 0
      root.querySelectorAll('[data-board-inset="left"]').forEach((el) => {
        const panel = el.getBoundingClientRect()
        if (panel.width > 0) {
          left = Math.max(left, panel.right - box.left)
        }
      })
      // A panel wider than most of the board leaves Fit the whole width.
      if (left > box.width / 2) {
        left = 0
      }
      const padding = 48
      const width = Math.max(rect.right - rect.left, 1)
      const height = Math.max(rect.bottom - rect.top, 1)
      const room = box.width - left
      const zoom = Math.max(
        0.1,
        Math.min(
          (room - padding * 2) / width,
          (box.height - padding * 2) / height,
          1
        )
      )
      return viewport.setViewport({
        x: left + room / 2 - (rect.left + width / 2) * zoom,
        y: box.height / 2 - (rect.top + height / 2) * zoom,
        zoom,
      })
    }

    // Zoom keys and 1 to fit, from a block or the surface itself.
    const viewKeydown = (event: KeyboardEvent, at?: { x: number; y: number }) => {
      if (viewport.keydown(event, at)) {
        return true
      }
      if (
        event.key === "1" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        event.preventDefault()
        fit()
        return true
      }
      return false
    }

    const resizeKey: Record<string, readonly [number, number]> = {
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
    }

    const api = {
      viewport,
      wheelZoom,
      roving,
      selection,
      move,
      resize,
      lasso,
      connect,
      handles,
      sides,
      liveBox,
      portPoint,
      fit,
      removeLine,
      deleteBlocks,

      /** Puts a block on the board, like a finished ink stroke. Its id mustn't contain ":". */
      addBlock(id: string, box: BoardBlock) {
        if (!id || id.includes(":") || block(id)) {
          return false
        }
        return change(
          "blocks",
          { ...store.get().blocks, [id]: box },
          { reason: "imperative" }
        )
      },

      /** Every block on the board now, by id. */
      blocks() {
        return store.get().blocks
      },

      /** The ids of the selected blocks and strokes now. */
      selected() {
        return store.get().selected
      },

      /**
       * Puts new versions of blocks already on the board in one change, like
       * a reshaped or recoloured shape (shapes.ts). Ids not on the board are
       * left out. False if none were.
       */
      replaceBlocks(replace: BoardBlocks) {
        const { blocks } = store.get()
        const ids = Object.keys(replace).filter((id) => blocks[id])
        if (!ids.length) {
          return false
        }
        const next = { ...blocks }
        for (const id of ids) {
          next[id] = replace[id]
        }
        return change("blocks", next, { reason: "imperative" })
      },

      /**
       * Puts many blocks and lines on the board in one change each, like a
       * template. False, and nothing added, if an id is taken or has ":".
       */
      addBlocks(add: BoardBlocks, addLines: BoardLine[] = []) {
        const { blocks, lines } = store.get()
        const ids = Object.keys(add)
        if (!ids.length || ids.some((id) => !id || id.includes(":") || blocks[id])) {
          return false
        }
        const all = { ...blocks, ...add }
        const known = new Set(lines.map((l) => l.id))
        const fresh = addLines.filter(
          (l) => !known.has(l.id) && all[blockOf(l.from)] && all[blockOf(l.to)]
        )
        change("blocks", all, { reason: "imperative" })
        if (fresh.length) {
          change("lines", nameLines(all, [...lines, ...fresh]), {
            reason: "imperative",
          })
        }
        return true
      },

      // Agent actions (listed in `agent.actions`), in plain arguments.

      /**
       * Arranges blocks as Go's board.layout does: "grid", "tree" (follows
       * the lines) or "cluster" (one column per first tag). ids picks the
       * blocks; without them, the selection when two or more are selected,
       * else every block. Frames and ink strokes stay where they are. Returns
       * how many blocks moved.
       */
      arrange(kind: LayoutKind, ids?: string[], options?: LayoutOptions) {
        if (kind !== "grid" && kind !== "tree" && kind !== "cluster") {
          return 0
        }
        const { blocks, lines, selected } = store.get()
        const pick = ids?.length
          ? ids
          : selected.length > 1
            ? selected
            : Object.keys(blocks)
        const placed = pick
          .filter((id, i) => pick.indexOf(id) === i)
          .filter((id) => blocks[id] && !blocks[id].ink && !blocks[id].locked && blocks[id].type !== "frame")
          .map((id) => {
            const b = blocks[id]
            const tags = b.props?.tags
            return {
              id,
              x: b.x,
              y: b.y,
              w: b.width,
              h: b.height,
              tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : undefined,
            }
          })
        const pos = layout(
          placed,
          lines.map((l) => ({ from: blockOf(l.from), to: blockOf(l.to) })),
          kind,
          options
        )
        const next: BoardBlocks = { ...blocks }
        let moved = 0
        for (const [id, p] of Object.entries(pos)) {
          if (next[id].x !== p.x || next[id].y !== p.y) {
            next[id] = { ...next[id], x: p.x, y: p.y }
            moved++
          }
        }
        if (moved) {
          change("blocks", next, { reason: "imperative" })
          // Lines to moved blocks leave from the sides that now face.
          let turned = false
          const relined = lines.map((line) => {
            const a = blockOf(line.from)
            const b = blockOf(line.to)
            if ((!pos[a] && !pos[b]) || !next[a] || !next[b]) return line
            const [fs, ts] = facing(next[a], next[b])
            const from = `${a}:${fs}`
            const to = `${b}:${ts}`
            if (from === line.from && to === line.to) return line
            turned = true
            return { ...line, from, to }
          })
          if (turned) {
            change("lines", relined, { reason: "imperative" })
          }
        }
        return moved
      },

      /** Selects these blocks, by id. */
      select(ids: string[]) {
        return change(
          "selected",
          ids.filter((id) => block(id)),
          { reason: "imperative" }
        )
      },
      /** Moves a block's top left corner to x, y on the canvas. */
      moveBlock(id: string, x: number, y: number) {
        return !!block(id) && move.moveTo(id, { x, y })
      },
      /** Gives a block a new width and height, keeping its top left corner. Strokes don't resize. */
      resizeBlock(id: string, width: number, height: number) {
        const box = block(id)
        return (
          !!box &&
          !box.ink &&
          resize.resizeTo(id, { x: box.x, y: box.y, width, height })
        )
      },
      /** Draws a line from one block to another, between their facing sides. */
      connectBlocks(fromId: string, toId: string) {
        const a = block(fromId)
        const b = block(toId)
        if (!a || !b || a.ink || b.ink || fromId === toId || between(fromId, toId)) {
          return false
        }
        const [fromSide, toSide] = facing(a, b)
        return addLine(`${fromId}:${fromSide}`, `${toId}:${toSide}`, {
          reason: "imperative",
        })
      },
      /** Removes a line, by its id. */
      disconnect(lineId: string) {
        return removeLine(lineId)
      },
      /** Zooms to a scale, like 1 for 100%, about the middle of the board. */
      zoomTo(zoom: number) {
        return viewport.zoomTo(zoom)
      },

      // Event handlers, which the slots call.

      /**
       * Starts editing a block's text: the field under `at` (a point on
       * screen) with the caret there, else the block's first text field with
       * the caret at its end. False when the block has no text field.
       */
      editBlock(key: string, el: HTMLElement, at?: { x: number; y: number }, from?: EventTarget | null) {
        // The fields take the pointer once their block is editing, so the
        // attribute goes on before the point is looked up.
        store.set({ editing: key })
        el.setAttribute("data-editing", "")
        const hit =
          at && typeof el.ownerDocument.elementFromPoint === "function"
            ? el.ownerDocument.elementFromPoint(at.x, at.y)
            : null
        const atPoint = textFieldOf(el, hit) ?? textFieldOf(el, from ?? null)
        const field = atPoint ?? firstTextField(el)
        if (!field) {
          store.set({ editing: null })
          el.removeAttribute("data-editing")
          return false
        }
        placeCaret(field, atPoint ? at : undefined)
        // Editing holds only while focus is in one of the block's fields.
        if (el.ownerDocument.activeElement !== field) {
          store.set({ editing: null })
          return false
        }
        return true
      },
      /** Stops editing a block's text and focuses the block, selected. */
      stopEditing(key: string, el: HTMLElement) {
        store.set({ editing: null })
        if (!store.get().selected.includes(key)) {
          selection.choose(key, { reason: "item-press" })
        }
        el.focus({ preventScroll: true })
      },
      blockDblclick(event: MouseEvent, el: HTMLElement, key: string) {
        if (event.button !== 0 || store.get().editing === key || isInk(key)) {
          return
        }
        const target = event.target as Element | null
        const control = target && target !== el ? target.closest(blockControls) : null
        // A double-click on a quick control (a tick, a vote, a star) is two presses of it.
        if (control && el.contains(control) && !textFieldOf(el, target)) {
          return
        }
        if (api.editBlock(key, el, { x: event.clientX, y: event.clientY }, target)) {
          event.preventDefault()
        }
      },
      blockMousedown(event: MouseEvent, el: HTMLElement, key: string) {
        if (event.button !== 0) {
          return
        }
        const field = textFieldOf(el, event.target)
        if (store.get().editing !== key) {
          // A press on a text field of a block that isn't editing is a press
          // on the block: the field doesn't take focus or start a selection.
          if (field) {
            event.preventDefault()
            el.focus({ preventScroll: true })
          }
          return
        }
        // While editing, a press on the block around its fields (its rim,
        // a heading) keeps focus in the field; quick controls take theirs.
        const target = event.target as Element | null
        const control = target && target !== el ? target.closest(blockControls) : null
        if (!field && !(control && el.contains(control))) {
          event.preventDefault()
        }
      },
      blockFocusin(event: FocusEvent, el: HTMLElement, key: string) {
        // Focus reaching a text field another way (Tab, an agent filling it)
        // edits it, so presses in it go to the text.
        if (store.get().editing !== key && textFieldOf(el, event.target)) {
          store.set({ editing: key })
        }
      },
      blockFocusout(_event: FocusEvent, el: HTMLElement, key: string) {
        if (store.get().editing !== key) {
          return
        }
        // Wait for focus to land: still in one of the block's fields (another
        // field, or the window losing focus with the field kept) keeps editing.
        setTimeout(() => {
          if (store.get().editing === key && !textFieldOf(el, el.ownerDocument.activeElement)) {
            store.set({ editing: null })
          }
        }, 0)
      },
      blockKeydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        // Keys from inside a block, like a field in it, are that element's,
        // except Escape in a text field being edited, which stops editing.
        if (event.target !== el) {
          if (
            event.key === "Escape" &&
            store.get().editing === key &&
            textFieldOf(el, event.target)
          ) {
            event.preventDefault()
            event.stopPropagation()
            api.stopEditing(key, el)
          }
          return
        }
        if (connect.keydown(event) || move.keydown(event, key)) {
          return
        }
        if (
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !isInk(key)
        ) {
          // Enter edits the block's text, from the end.
          if (api.editBlock(key, el)) {
            event.preventDefault()
            return
          }
        }
        if (deleteKeydown(event, key)) {
          return
        }
        const arrow = resizeKey[event.key]
        if (arrow && (event.ctrlKey || event.metaKey) && !event.altKey && !isInk(key) && !block(key)?.locked) {
          // Ctrl with an arrow moves the block's bottom right corner.
          event.preventDefault()
          const by = event.shiftKey ? grid() * 8 : grid()
          resize.resizeBy(key, "se", arrow[0] * by, arrow[1] * by, {
            reason: "resize-key",
            event,
          })
          return
        }
        const at = el.getBoundingClientRect()
        if (
          viewKeydown(event, {
            x: at.left + at.width / 2,
            y: at.top + at.height / 2,
          })
        ) {
          return
        }
        const { selected } = store.get()
        if (
          (event.key === "c" || event.key === "C") &&
          !isInk(key) &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          event.preventDefault()
          connect.start(`${key}:right`)
        } else if (
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "a"
        ) {
          event.preventDefault()
          selection.toggleAll({ reason: "list-navigation", event })
        } else if (event.key === "Escape" && selected.length) {
          change("selected", [], { reason: "escape-key", event })
        } else {
          const moved = roving.keydown(event, el)
          if (moved?.shift) {
            const next = store.get().selected
            const add = [moved.from, moved.key].filter(
              (k): k is string => !!k && !next.includes(k)
            )
            if (add.length) {
              change("selected", [...next, ...add], {
                reason: "list-navigation",
                event,
              })
            }
          }
        }
      },
      blockPointerdown(event: PointerEvent, el: HTMLElement, key: string) {
        if (event.button !== 0) {
          return
        }
        event.stopPropagation()
        const target = event.target as Element | null
        const editing = store.get().editing
        // While a block is editing, presses in it go to its text: they
        // place the caret and drag a text selection, and never move it.
        if (editing === key) {
          if (!store.get().selected.includes(key)) {
            selection.choose(key, { reason: "item-press", event })
          }
          return
        }
        if (editing) {
          store.set({ editing: null })
        }
        const field = textFieldOf(el, target)
        const control =
          !field && target && target !== el && el.contains(target)
            ? target.closest(blockControls)
            : null
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
          selection.toggle(key, { reason: "item-press", event })
        } else if (!store.get().selected.includes(key)) {
          selection.choose(key, { reason: "item-press", event })
        }
        if ((control && el.contains(control)) || block(key)?.locked) {
          return
        }
        move.pointerdown(event, key, el)
      },
      handlePointerdown(event: PointerEvent, el: HTMLElement, key: string) {
        // The block under the handle must not start a move too.
        event.stopPropagation()
        resize.pointerdown(event, blockOf(key), endOf(key) as ResizeHandle, el)
      },
      /**
       * Pans from a press, with the grabbing cursor until it's let go: a
       * middle press anywhere on the board, or a left press on the hand.
       * Nothing under it is focused, selected or moved, and the browser's
       * middle-click autoscroll doesn't start (whiteboard#60).
       */
      panFrom(event: PointerEvent, el: HTMLElement) {
        event.preventDefault()
        event.stopPropagation()
        if (!store.get().panning) {
          const view = el.ownerDocument.defaultView ?? window
          const end = (e: PointerEvent) => {
            if (e.pointerId !== event.pointerId) return
            view.removeEventListener("pointerup", end, true)
            view.removeEventListener("pointercancel", end, true)
            store.set({ panning: false })
          }
          view.addEventListener("pointerup", end, true)
          view.addEventListener("pointercancel", end, true)
          store.set({ panning: true })
        }
        dragPan(event)
      },
      /** The block with keyboard focus, if any. */
      focusedBlock() {
        return store.get().focused
      },
      /** Shows or hides the hand, while Space is held. */
      setHand(on: boolean) {
        if (store.get().hand !== on) {
          store.set({ hand: on })
        }
      },
      /** Whether Space held now would be the hand: not while typing, nor on a control. */
      spaceIsHand(event: KeyboardEvent, el: HTMLElement) {
        if (event.ctrlKey || event.metaKey || event.altKey || store.get().editing) {
          return false
        }
        const doc = el.ownerDocument
        const active = doc.activeElement
        if (active instanceof HTMLElement && (active.isContentEditable || active.matches(blockTextFields))) {
          return false
        }
        const target = event.target
        if (target === doc.body || target === doc.documentElement || target === doc || target === doc.defaultView) {
          return true
        }
        if (!(target instanceof Element) || !el.contains(target)) {
          return false
        }
        if (target === el) {
          return true
        }
        // A block, or the board's world; not a control in a block (a tick,
        // a text field), nor the toolbars and panels drawn over the board.
        const world = el.querySelector('[data-slot="board-world"]')
        if (!world?.contains(target)) {
          return false
        }
        const control = target.closest(blockControls)
        return !(control && world.contains(control))
      },
      rootKeydown(event: KeyboardEvent, el: HTMLElement) {
        if (event.target === el && !deleteKeydown(event)) {
          viewKeydown(event)
        }
      },
      rootPointerdown(event: PointerEvent, el: HTMLElement) {
        const target = event.target as HTMLElement
        if (target !== el && !target.hasAttribute("data-board-empty")) {
          return
        }
        // The board takes keys once pressed, so + - 0 1 work without a block
        // focused (the viewport's press prevents the default that would focus it).
        if (document.activeElement !== el) {
          el.focus({ preventScroll: true })
        }
        // Touch always pans and pinches; Shift with a mouse or pen draws a lasso.
        if (event.shiftKey && event.pointerType !== "touch" && event.button === 0) {
          return lasso.pointerdown(event, el)
        }
        // A press outside a block being edited stops editing and leaves it
        // selected; the next press on empty space clears the selection.
        if (store.get().editing) {
          store.set({ editing: null })
        } else if (event.button === 0 && store.get().selected.length) {
          change("selected", [], { reason: "item-press", event })
        }
        // The grabbing cursor (board.css) shows while this press pans, until
        // the pointer is let go.
        if (event.button === 0 && !store.get().panning) {
          const view = el.ownerDocument.defaultView ?? window
          const end = (e: PointerEvent) => {
            if (e.pointerId !== event.pointerId) return
            view.removeEventListener("pointerup", end, true)
            view.removeEventListener("pointercancel", end, true)
            store.set({ panning: false })
          }
          view.addEventListener("pointerup", end, true)
          view.addEventListener("pointercancel", end, true)
          store.set({ panning: true })
        }
        dragPan(event)
      },
    }
    return api
  },
  slots: (slot) => ({
    root: slot<{}, BoardRootState>({
      state: (state) => ({
        blocks: state.blocks,
        lines: state.lines,
        selected: state.selected.length,
      }),
      attrs: (_state, { id }) => ({
        role: "region",
        "aria-roledescription": "whiteboard",
        "aria-describedby": `${id}-instructions`,
        tabindex: "0",
        style: css({
          position: "relative",
          overflow: "hidden",
          "touch-action": "none",
          "user-select": "none",
        }),
      }),
      // The dot grid (board.css) moves and scales with the canvas: a dot at
      // every `dotGrid` board units from (0, 0), stepping up as you zoom out
      // (dotBackground). Background image, size and position aren't
      // inherited, so changing them restyles the board alone;
      // a custom property here would restyle every element in it each frame.
      live: live<BoardState, any, {}>((state) => ({
        "data-connecting": state.connecting ? "" : undefined,
        "data-lassoing": state.lasso ? "" : undefined,
        "data-panning": state.panning ? "" : undefined,
        style: css(dotBackground(state.viewport)),
      })),
      on: {
        wheel: (event, { api }) => api.wheelZoom.wheel(event),
        pointerdown: (event, { el, api }) =>
          el && api.rootPointerdown(event, el),
        keydown: (event, { el, api }) => el && api.rootKeydown(event, el),
      },
      // Fit to the content once the board first has a size on screen.
      bind: (el, { api }) => {
        let fitted = false
        const fitOnce = () => {
          const { width, height } = el.getBoundingClientRect()
          if (!fitted && width > 0 && height > 0) {
            fitted = true
            api.fit()
          }
        }
        const frame = requestAnimationFrame(fitOnce)
        const watch =
          typeof ResizeObserver === "undefined"
            ? undefined
            : new ResizeObserver(fitOnce)
        watch?.observe(el)
        const stopPanKeys = bindPan(el, api)
        return () => {
          cancelAnimationFrame(frame)
          watch?.disconnect()
          stopPanKeys()
        }
      },
    }),
    // The hand: lies over the board while Space is held (whiteboard#60), so a
    // left press pans, with its grab cursor, over any tool. Always in the
    // page, hidden: putting an element in restyles the board (restyle-guards.ts).
    hand: slot({
      selects: ignoresBoard(),
      attrs: () => ({
        "aria-hidden": "true",
        "data-board-empty": "",
        style: css({ position: "absolute", inset: 0, "touch-action": "none" }),
      }),
      live: live<BoardState, any, {}>((state) => ({
        hidden: state.hand ? undefined : "",
        "data-active": state.hand ? "" : undefined,
        "data-panning": state.hand && state.panning ? "" : undefined,
      })),
      on: {
        pointerdown: (event, { el, api }) => {
          const root = el?.parentElement?.closest<HTMLElement>('[data-slot="board"]')
          if (root) {
            api.panFrom(event, root)
          }
        },
      },
    }),
    world: slot({
      attrs: () => ({
        role: "listbox",
        "aria-label": "Blocks",
        "aria-multiselectable": "true",
        "data-board-empty": "",
        style: css({
          position: "absolute",
          left: 0,
          top: 0,
          width: "1px",
          height: "1px",
        }),
      }),
      // UI SDK's viewport style also sets --canvas-zoom, which nothing here
      // reads; as an inherited custom property, every zoom step would restyle
      // every block under the world. Only the transform is kept.
      live: live<BoardState, any, {}>((state, { api }) => ({
        style: worldStyle(api.viewport.style(state)),
      })),
    }),
    block: slot<{ value: string }, BoardBlockState>({
      props: { value: "string" },
      // A selection change wakes only the blocks it adds or drops, a focus
      // change the two blocks it moves between (whiteboard#51), and editing
      // the block that starts or stops it (whiteboard#53). A change to the
      // blocks wakes only the blocks it changes: a block reads
      // only its own, and its neighbours' labels through the lines, which
      // nameLines renames with them (whiteboard#54).
      selects: selects({
        focused: ({ key }) => [key, null],
        selected: ({ key }) => [key],
        editing: ({ key }) => [key],
        blocks: ({ key }) => [key],
        // A drag or resize wakes only the blocks it moves or sizes: each
        // pointer move and the drop used to check all 78 blocks on Boxes Inc
        // (whiteboard#54).
        moving: {
          values: ({ key }) => [key],
          moved: (before, after, notify) => {
            for (const key of new Set([...(before?.keys ?? []), ...(after?.keys ?? [])])) notify(key)
          },
        },
        resizing: {
          values: ({ key }) => [key],
          moved: (before, after, notify) => {
            if (before) notify(before.key)
            if (after && after.key !== before?.key) notify(after.key)
          },
        },
      }),
      state: (state, { key }) => ({ selected: state.selected.includes(key) }),
      attrs: (state, part) => {
        const selected = state.selected.includes(part.key)
        const isStroke = !!state.blocks[part.key]?.ink
        const isLocked = !!state.blocks[part.key]?.locked
        const links = state.lines
          .filter(
            (line) =>
              blockOf(line.from) === part.key || blockOf(line.to) === part.key
          )
          .map((line) =>
            blockOf(line.from) === part.key
              ? `to ${state.blocks[blockOf(line.to)]?.label ?? blockOf(line.to)}`
              : `from ${state.blocks[blockOf(line.from)]?.label ?? blockOf(line.from)}`
          )
        return {
          role: "option",
          "aria-roledescription": "block",
          "aria-selected": String(selected),
          "aria-description":
            (isStroke
              ? "Freehand stroke."
              : links.length
              ? `Connected ${links.join(", ")}.`
              : "Not connected.") + (isLocked ? " Locked." : ""),
          tabindex: part.api.roving.tabIndex(state, part),
          "data-selected": selected ? "" : undefined,
          "data-ink": isStroke ? "" : undefined,
          "data-locked": isLocked ? "" : undefined,
          style: part.api.resize.boxStyle(state, part.key) + turn(state, part.key),
        }
      },
      live: live<BoardState, any, { value: string }>(
        (state, { key, api }) => ({
          "data-dragging": api.move.dragging(state, key) ? "" : undefined,
          "data-editing": state.editing === key ? "" : undefined,
          "data-resizing": api.resize.dragging(state, key),
          "data-lassoed": api.lasso.touches(state, key) ? "" : undefined,
          // What createMove's and createResize's styles give, with the
          // draft on the grid, so a block lands on the dots while it drags.
          style: [moveStyle(state, key), resizeStyle(state, key)]
            .filter(Boolean)
            .join(";") + turn(state, key) || undefined,
        })
      ),
      on: {
        keydown: (event, { el, api, key }) =>
          el && api.blockKeydown(event, el, key),
        pointerdown: (event, { el, api, key }) =>
          el && api.blockPointerdown(event, el, key),
        mousedown: (event, { el, api, key }) =>
          el && api.blockMousedown(event, el, key),
        dblclick: (event, { el, api, key }) =>
          el && api.blockDblclick(event, el, key),
        focusin: (event, { el, api, key }) =>
          el && api.blockFocusin(event, el, key),
        focusout: (event, { el, api, key }) =>
          el && api.blockFocusout(event, el, key),
        focus: (event, { el, api, store, key }) => {
          const box = api.liveBox(store.get(), key)
          if (box && event.target === el) {
            api.viewport.reveal({
              left: box.x,
              top: box.y,
              right: box.x + box.width,
              bottom: box.y + box.height,
            })
          }
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
    // A resize handle, keyed `<block>:<handle>`, like `idea:se`.
    handle: slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresBoard(),
      attrs: (_state, { key, api }) => ({
        "aria-hidden": "true",
        ...api.resize.handleAttrs(endOf(key) as ResizeHandle),
      }),
      on: {
        pointerdown: (event, { el, api, key }) =>
          el && api.handlePointerdown(event, el, key),
      },
    }),
    // A port lines start and end at, keyed `<block>:<side>`, like `idea:right`.
    port: slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresBoard(),
      attrs: (_state, { key }) => ({
        "aria-hidden": "true",
        "data-side": endOf(key),
      }),
      live: live<BoardState, any, { value: string }>(
        (state, { api, key }) => ({
          "data-connect": api.connect.role(state, key),
        })
      ),
      on: {
        pointerdown: (event, { el, api, key }) =>
          el && api.connect.pointerdown(event, key, el),
      },
    }),
    line: slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresSelection(),
      attrs: () => ({ fill: "none" }),
      live: lineD,
    }),
    // A wide see-through stroke along a line, so a press on it can pick the line.
    "line-hit": slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresSelection(),
      attrs: () => ({ fill: "none", "aria-hidden": "true" }),
      live: lineD,
      on: { pointerdown: (event) => event.stopPropagation() },
    }),
    // A line's label, written above its middle.
    "line-label": slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresSelection(),
      attrs: () => ({
        style: css({ position: "absolute", translate: "-50% calc(-100% - 12px)" }),
      }),
      live: live<BoardState, any, { value: string }>((state, { key, api }) => {
        const line = state.lines.find((l) => l.id === key)
        if (!line) {
          return {}
        }
        const { mid } = edgePath(api.portPoint(state, line.from), api.portPoint(state, line.to))
        return { style: css({ left: `${mid.x}px`, top: `${mid.y}px` }) }
      }),
    }),
    unlink: slot<{ value: string }>({
      props: { value: "string" },
      selects: ignoresSelection(),
      attrs: (state, { key }) => {
        const line = state.lines.find((l) => l.id === key)
        return {
          type: "button",
          tabindex: "-1",
          "aria-label": line ? `Disconnect ${line.name ?? key}` : undefined,
          style: css({ position: "absolute", translate: "-50% -50%" }),
        }
      },
      live: live<BoardState, any, { value: string }>((state, { key, api }) => {
        const line = state.lines.find((l) => l.id === key)
        if (!line) {
          return {}
        }
        const { mid } = edgePath(
          api.portPoint(state, line.from),
          api.portPoint(state, line.to)
        )
        return { style: css({ left: `${mid.x}px`, top: `${mid.y}px` }) }
      }),
      on: { pointerdown: (event) => event.stopPropagation() },
      press: ({ api, key }) => api.removeLine(key),
    }),
    // The loose line while one is being drawn.
    wire: slot({
      attrs: () => ({ fill: "none", "aria-hidden": "true" }),
      live: live<BoardState, any, {}>((state, { api }) => {
        const draft = state.connecting
        if (!draft) {
          return { d: "" }
        }
        const from = api.portPoint(state, draft.from)
        const opposite: Record<EdgeSide, EdgeSide> = {
          left: "right",
          right: "left",
          top: "bottom",
          bottom: "top",
        }
        const to = {
          x: draft.x,
          y: draft.y,
          side: draft.to
            ? (endOf(draft.to) as EdgeSide)
            : opposite[from.side],
        }
        return {
          d: edgePath(from, to).d,
          "data-snapped": draft.to ? "" : undefined,
        }
      }),
    }),
    lasso: slot({
      attrs: () => ({ "aria-hidden": "true" }),
      live: live<BoardState, any, {}>((state, { api }) => ({
        style: api.lasso.style(state),
      })),
    }),
    "zoom-in": slot({
      attrs: () => ({ type: "button", "aria-label": "Zoom in" }),
      press: ({ api }) => api.viewport.zoomBy(1.25),
    }),
    "zoom-out": slot({
      attrs: () => ({ type: "button", "aria-label": "Zoom out" }),
      press: ({ api }) => api.viewport.zoomBy(0.8),
    }),
    fit: slot({
      attrs: () => ({ type: "button", "aria-label": "Fit to content" }),
      press: ({ api }) => api.fit(),
    }),
    zoom: slot({
      attrs: () => ({ "aria-hidden": "true" }),
      // The store changes on every pointer move of a pan or drag. Setting
      // textContent each time would put a new text node in the board, which
      // makes the browser recheck UI SDK's :has() rules and restyle every
      // block (tens of ms a frame on a full board). So write only a new
      // percentage, into the one text node.
      bind: (el, { store }) => {
        const text = document.createTextNode("")
        el.replaceChildren(text)
        const write = () => {
          const shown = `${Math.round(store.get().viewport.zoom * 100)}%`
          if (text.data !== shown) {
            text.data = shown
          }
        }
        write()
        return store.subscribe(write)
      },
    }),
    instructions: slot({
      attrs: (_state, { id }) => ({ id: `${id}-instructions`, hidden: "" }),
    }),
  }),
})

/** The words the board's instructions part reads to screen readers. */
const boardInstructions =
  "Arrow keys move to the nearest block; Shift with an arrow adds it to the selection, and Space selects. " +
  "Enter edits the focused block's text and Escape stops editing; double-click a block to edit its text where you click. " +
  "Alt with an arrow moves the selection; Ctrl with an arrow resizes the block. Delete removes the selection. " +
  "C connects from the focused block: arrows choose a port, Enter connects, and connecting a joined pair again disconnects it. " +
  "Plus and minus zoom, 0 goes back to 100%, 1 fits the board. Drag empty space, drag with the middle button, or hold Space and drag to pan; Shift and drag to select an area."

export {
  blockControls,
  blockTextFields,
  blockOf,
  board,
  boardInstructions,
  type BoardBlock,
  type BoardBlocks,
  type BoardBlocksChangeReason,
  type BoardBlockState,
  type BoardLine,
  type BoardLinesChangeReason,
  type BoardOptions,
  type BoardRootState,
  contentRect,
  dotBackground,
  dotGrid,
  dotLevel,
  dotMinGap,
  endOf,
  facing,
  handleNames,
  nameLines,
  onGrid,
  sides,
}
