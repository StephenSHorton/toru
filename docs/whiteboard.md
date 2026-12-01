# Whiteboard (plan)

Status: plan, whiteboard#1, 2026-11-27. No code yet.

A whiteboard and brainstorming tool inside Toru. Every piece of it is built
from Vercel's UI SDK (`@ui-sdk/core` + `@ui-sdk/react`, github.com/vercel-labs/ui),
so agents can read it, compose it and drive it. People's agents connect over
Toru's existing MCP entry point and build boards with the person watching.

Toru is a **Wails v3** app (Go + WebView2 + React/Vite), not Tauri. Everything
below is planned for Wails.

## What was read

- UI SDK at `0.1.0-beta.18` (Apache-2.0): `packages/core` (components,
  foundation behaviors, `page/agent`, `page/history`), the `ui-sdk` skill and
  its references (`agent-ready.md`, `styles.md`), and the canvas experiments
  in `examples/experiments/react/` (`canvas.tsx`, `board.tsx`, `edge-path.ts`).
- `ui-sdk-glass` (Stephen's fork of Liquid Glass UI): every control is a WebGL
  lens with spring physics on top of UI SDK `beta.17`. Used as a reference for
  how UI SDK was wired before, not for the look.
- Toru: `docs/agent-control.md` and `internal/agentctl` (the MCP/CLI
  registry), `frontend/src/lib/agent.ts` (window commands), `windows.go` and
  `App.tsx` (one Wails window per `?view=`), `frontend/src/index.css` (the
  design tokens), `internal/presets` (an `%AppData%\toru\…` JSON store).

## 1. What UI SDK's generative UI gives a whiteboard

UI SDK has no "generative UI" renderer or JSON spec. What it has is the
three things that make UI composable by an agent, and that is what this
whiteboard is built on:

1. **Behaviors and unstyled components.** 50 components (checkbox, select,
   slider, rating, tabs, tree, token input, toolbar, menu, popover, dialog,
   toast, color picker, timeline…) and the behaviors under them (focus,
   selection, drag and drop, direct manipulation). Every block on a board is
   one of these, so it has real keyboard, focus and ARIA for free.
2. **Canvas behaviors built for whiteboards.** `@ui-sdk/core` ships
   `createViewport` (pan/zoom one world layer, screen↔canvas points, fit,
   reveal), `createConnect` (drag a line from port to port, keyboard too),
   `createMove`, `createResize`, `createLasso`, `createSelection` and
   `spatialMove`. The `canvas.tsx` and `board.tsx` experiments are a working
   node canvas and a free-position board made from them. All of these are
   `@experimental`.
3. **An agent bridge.** `createAgent()` gives `snapshot()` (every component,
   its label, state and actions), `act({ steps })` (run steps by label, like
   `{ ref: "Vote", action: "press" }`) and `query()`. Changes made through it
   arrive with `details.source === "agent"` and can be refused;
   `data-agent-confirm` makes a person approve a step. `createHistory`
   records every change with who made it, for undo and rewind.

What that gives the board:

- **Blocks are live UI, not pictures.** A sticky note is text; a poll is a
  real radio group people and agents vote in; a checklist ticks; a table
  sorts; a slider scores ideas. An agent fills and presses them the same way
  a person does, and Toru sees which was which.
- **A fixed block catalog, rendered from board data.** Agents compose boards
  by placing typed blocks (`{ type: "poll", props: {...}, x, y, w, h }`), not
  by sending markup. Toru renders each type with UI SDK parts. The board
  window holds Wails bindings, so agent-sent HTML or scripts never run in
  it. New block types are added as code: an agent with the `ui-sdk` skill
  writes a primitive in the repo, and it ships with Toru.
- **Freehand ink is Toru's own primitive.** UI SDK has no ink or stroke
  behavior. A pen block is written as a `definePrimitive` on UI SDK's pointer
  drag session, drawing SVG paths, so the board stays UI SDK only. Toru's
  existing konva editor is not used here.

### Block catalog v1 (built, whiteboard#6)

- **One file, two readers.** `internal/board/catalog.json` lists every block
  type with its label, default size and props as JSON Schema. Go embeds it
  (`internal/board/catalog.go`: `board.catalog`, and `CheckProps` for what
  agents send); the window imports it (`frontend/src/whiteboard/catalog.ts`).
  Schemas use only the keywords Go checks; a Go test fails on any other.
- **Types:** `sticky`, `text`, `card`, `checklist`, `poll`, `rating`,
  `table`, `tag-list`, `image`, `frame`. `frame` is listed for its schema but
  stays the board file's `frames` list, not a block.
- **Renders:** `frontend/src/whiteboard/blocks.tsx`, one per type, from UI SDK
  parts (Textarea, Input, Checkbox, RadioGroup, Rating, TokenInput, FileInput,
  Popover, Button, Collapsible). Every control is named after its block, like
  "Rate How useful is this board?" or "Owners row 2 Owner", and no control's
  name holds every word of another's (the bridge finds controls by whole
  words; `test:blocks` checks it).
- **Editing in place:** sticky, card and frame have a colour swatch row
  ("Sticky colour: …"); a poll's "Options" and a table's "Columns" open a
  list to rename, remove and add ("Option 2 text in …", "Remove column 3
  from …"); checklist items have a remove cross; a filled image block has
  Replace and Library over its picture ("New picture file for …"). Swatches,
  crosses and the image buttons show while the block is hovered, selected
  or in use. Every remove control carries `data-agent-confirm`, so an
  agent's removal waits for the person (and fails with "Needs a person"
  while the window's bridge has no `allow`).
- **Click selects, double-click edits (whiteboard#30):** a press or drag
  anywhere on a block, its text fields included, selects and moves it.
  Double-click (or Enter on the focused block) edits its text, with the
  caret where you double-clicked; Escape or a press outside stops editing
  and leaves the block selected. While a block edits, presses and drags in
  it go to its text and never move it. Quick controls (ticks, votes, stars,
  buttons, swatches) still take one press. The rule is the board's, by
  selector (`blockTextFields` in `board.ts`), so a new block type gets it
  for free; `board.css` stops text fields taking the pointer until their
  block edits, and the hover cursor is "move" on blocks and "text" only in
  a field being edited. Agents fill fields through the bridge as before.
- **Images** are copied into `%AppData%\toru\boards\images`, named by their
  SHA-256, from a chosen or dropped file or a Library screenshot
  (`board.ImageService`, served at `/__board/image/<name>`). Agents import one
  with `board.image.import` and place it as `{"asset": …}`.
- **Checks:** `bun run test:blocks` renders the sample board (one block of
  every type, `sample-board.json`) and has an agent fill every type through
  UI SDK's bridge; Go's catalog test checks every sample block against the
  catalog. A new type is a catalog entry, a render, a sample block and its
  `act` steps in that check.

## 2. How people's agents connect over MCP

Toru already has one: `toru.exe mcp` (stdio MCP) and `toru.exe ctl`, both
reaching the running Toru over a named pipe only the current user can open.
Always on while Toru runs: no setting; Settings > Connect your agent shows
the commands to add it. No network port. The whiteboard adds its commands
to that registry; it opens nothing new.

```
claude mcp add --scope user toru -- "%LOCALAPPDATA%\Programs\Toru\toru.exe" mcp
```

**Board commands (Go, always available, window open or not).** The board
document lives in Go, so an agent can build a whole board without the
window, and the window shows each change live when it is open:

| Command | Does |
| --- | --- |
| `board.list`, `board.create`, `board.open` | Find, make, show a board |
| `board.read` | The board as JSON, or as a Markdown outline for reading |
| `board.catalog` | Every block type with its props schema, so an agent knows what it can place |
| `board.add`, `board.update`, `board.move`, `board.group` | Place and change blocks, many in one call |
| `board.connect`, `board.disconnect` | Lines between blocks |
| `board.draw` | Freehand ink: strokes through points, in a pen colour token and width |
| `board.shape` | Shapes on the ink layer: rectangles, ellipses, lines, arrows, text labels and emoji, each from one point to another, which the person can then select, move and reshape |
| `board.layout` | Arrange blocks (grid, tree, cluster by tag) |
| `board.delete` | Destructive: needs `"confirm": true` |
| `board.export`, `board.import` | Any format in section 3, to a path; a `.toruboard` back in |
| `board.block.define`, `.list`, `.update`, `.remove`, `.save` | The person's own block types, designed by agents (below) |

**Live controls (window commands, while the board is open).**
`board.snapshot` and `board.act` pass straight through to UI SDK's
`createAgent` in the board window, so an agent can vote in a poll, tick a
checklist or move a slider exactly as a person would. Board commands carry
the heavy lifting because the bridge's snapshot stops at 100 components and
window commands time out (30 s default).

### Custom blocks built by agents (built, whiteboard#27)

People ask their agent for a new kind of block ("a feature idea with
votes", "a bug report") and keep it. The plan's rule stands: **no markup
or code from an agent is ever run.** A custom block is data only.

- **A definition** (`board.BlockDef`, `internal/board/blockdef.go`):
  `type` (like `feature-idea`, never a built-in name), `label`, `icon`
  (one of Toru's lucide icons), default `w`/`h`, `props` (a closed JSON
  Schema in the catalog's keyword subset), `defaults` (a new block's
  props, checked against it), `layout`, optional `nameProp`, and
  `version` and `origin`, which Toru sets.
- **The layout** is a tree of parts from `internal/board/blockparts.json`,
  which Go and the window both read: `stack` (rows, columns, tinted
  panels), `heading`, `text`, `badge`, `icon`, `divider`, and parts bound
  to a prop: `field`, `checkbox`, `choice`, `counter` (votes), `slider`,
  `rating`, `progress`, `checklist`, `list`, `tags`, `poll`, `table`,
  `image`. Each part names the kinds of prop it takes, and Go refuses a
  definition with an unknown part or field, a wrong binding, an unchecked
  schema keyword, defaults that break the schema, more than 200 parts or
  12 levels. Text templates (`"Votes: {votes}"`) are plain text.
- **The library** is `%AppData%\toru\blocks\<type>.json`
  (`internal/board/library.go`). `board.block.define` saves version 1
  with a new origin; `board.block.update` saves the next version, same
  origin; `board.block.remove` (needs `confirm`) leaves boards' copies
  alone; a file that can't be read is listed under `broken`.
  `board.catalog` lists the library under `custom`, with the parts, prop
  kinds and icons, and a board's own types under `boardTypes` given `id`.
  The window gets the library from `BlockLibraryService` and
  `blocks:changed`.
- **Boards carry copies.** The board file has `types`: every custom type
  its blocks use. `board.add` (or the window placing one of the person's
  blocks) copies the definition in with the same op, so undo takes it off
  again. Ops carry `types`/`dropTypes`; a type already on the board is
  replaced only by a newer version of the same origin, and only when every
  block of it still fits. A different block with the same name is
  refused. So a board renders the same on any Toru, in shared boards, and
  in `.toruboard`, HTML, PNG and PDF exports.
- **Saving someone else's block:** a custom block the person's library
  lacks shows "Save to my blocks" (`board.block.save` for agents); a
  name clash saves it under a free name (`as`).
- **Never a crash.** A definition that fails its check when a board file
  is read is left out, so the board still opens. A block whose type the
  window doesn't have, or whose layout throws while drawing, shows as a
  plain placeholder card (`custom-blocks.tsx`).
- **Checks:** `go test ./internal/board` (validation, bad definitions,
  library, ops/undo/file/import round trips), `go test -run
  TestBoardBlock .` (the commands), `go test -run TestMCPBuildsCustomBlocks
  .` (an MCP client on the real `toru.exe mcp` code builds a feature idea
  and a bug report and exports the board; `TORU_CUSTOM_BLOCKS_OUT=<folder>`
  keeps the PNG), `bun run test:custom-blocks` (the window draws and an
  agent fills every part; text stays text; placeholders).
- **Gallery (built, whiteboard#31):** the window's block gallery
  (whiteboard#26, `BlockGallery.tsx`) has a "Your blocks" section under
  Blocks and Frames, one tile per type in `libraryBlocks()`
  (`custom-types.ts`) showing its icon and label; no section while the
  library is empty. It redraws on every library change
  (`subscribeTypes`), so a type an agent defines shows up while the window
  is open (`blocks:changed` → `block-library.ts`). Dragging or pressing a
  tile places a block with the type's `defaults` through `LiveBoard.edit`;
  `live.ts` copies the type onto the board in the same op, so one undo
  takes both off. Checked by `bun run test:gallery` (section 6).

### Live board (built, whiteboard#9)

- **Go owns the board; the window keeps a copy.** `board.Service`
  (`internal/board/service.go`, bound to the window) loads a board and
  takes the window's changes, undo and redo. The store sends every change
  from anyone as one `board:op` event, in rev order (`Store.OnOp`, wired in
  `main.go`). The window (`frontend/src/whiteboard/live.ts`) applies each
  op once, by its rev: an op it has is skipped, one after a gap waits, and
  a gap that doesn't fill reloads the board.
- **The person's changes show at once** and are sent as ops: a move,
  resize, delete (with its lines), template or layout is one op; typing is
  gathered until a pause. An edit stays on screen until Go's copy has it,
  so an agent's op landing in between never takes it away. A refused op is
  dropped and the board reloads.
- **Mapping** (`document.ts`): frames are canvas blocks of type `frame`,
  strokes are blocks with `ink`, links are lines between `block:side`
  ports. What the canvas doesn't carry (a block's frame, group, rotation; a
  link's label and props) is kept from Go's item.
- **Undo:** Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z in the window go to Go's one
  history for the board, the person's and agents' changes alike, inside a
  block's text too.
- **Who made it:** each block and frame shows "You" or the agent's name
  above it (`createdBy`); its tooltip adds who changed it last. Changes an
  agent makes through `board.act` or `board.arrange` carry its name
  (`agent:call` now says who called).
- **Checks:** `bun run test:live` replays Go's ops
  (`testdata/live-ops.json`, written by Go) shuffled, doubled and with a
  gap, and drives the real window against a store in the page; the ops the
  window sent go to `testdata/window-ops.json`, which Go's `TestWindowOps`
  applies through the real store.
- **Demo in a browser:** `cd frontend && bun x vite --mode board-demo
  --port 47801`, then `/?view=whiteboard&id=brd-demo&link=http`. Vite
  starts Go's real store and board commands (`board_live_demo_test.go`) on
  a temporary folder, and while a window watches, an agent named Claude
  Code builds a board, clears what it made and builds it again.

### Properties panel (built, whiteboard#29)

- **Down the right side, over the canvas** (`frontend/src/whiteboard/PropsPanel.tsx`,
  `props-panel.css`): it shows what's selected and slides away (inert) when
  nothing is; the canvas never moves or shrinks. F6 hops from the board
  to the panel and back to the selected block.
- **A form from the schema.** A block's props are fields made from its
  catalog type's JSON Schema keywords (enum, items, properties, required,
  min/max, lengths), so a type added to the catalog later (or an AI-built
  type that `blockType()` finds, whiteboard#27) gets a form with no new
  code. The panel draws again when custom types arrive (`subscribeTypes`),
  since the library can load after the board. A schema it can't map is a JSON box. Under the props: X, Y, width,
  height, rotation, the frame it sits in, Locked, and who made it and last
  changed it. A frame shows its name and colour; ink its colour and width;
  a block lists its lines, each a button that picks the line.
- **Lines** are picked by pressing them (`board-line-hit`, a wide
  see-through stroke) or from a block's list. A line shows its label above
  its middle and its style from the link's props: `start` and `end`
  (`"arrow"` or none), `dash` (`"dashed"`, `"dotted"`, or solid) and
  `color` (a block colour). `board.connect`'s `style` takes the same keys.
- **Several selected:** the props their types share (same keywords),
  marked "(mixed)" where they differ; a change goes to each. A list of
  words (tags) adds or removes the word on each, keeping their own.
- **One change, one undo:** every edit is one `LiveBoard.update`: one op to
  Go's store, the store `board.update` changes, so Ctrl+Z takes it back.
  The op is built from the board as it is once what's pending is sent, so
  it never puts back a value that changed meanwhile.
  Text and numbers are sent when the field is left or on Enter, never per
  key; while a field has unsent typing, Ctrl+Z is the field's own.
- **Lock** (`locked` on blocks, frames, strokes and links; `board.update`
  sets it): on the canvas a locked item can't be dragged, resized, arranged
  or deleted, by the person or by an agent using the window (`board.act`,
  `board.arrange`); it still selects, so it can be unlocked, and the
  panel's X and Y still move it. A locked line has no disconnect button.
  The shared board code holds it against agents too
  (`internal/board/lock.go`): any change from an agent that would move,
  resize, delete or unlock a locked item (or delete what a locked line
  hangs on) is refused with "… is locked, so it can't be moved: only the
  person can unlock it, in the board window". That covers `board.move`,
  `board.update`, `board.delete`, `board.layout` (which skips locked
  blocks unless they're named) and an agent driving the window. Agents can
  still lock things, and change a locked item's text and style. The
  person's own changes, and undo and redo, aren't held.
- **Rotation** is drawn (CSS `rotate`); moving, resizing, lassoing and
  ports still use the unturned box.
- **Checks:** `bun run test:props-panel` drives the real window against a
  store in the page and writes the ops it sent to
  `internal/board/testdata/panel-ops.json` (`--write`), which Go's
  `TestPanelOps` applies through the real store.

**Rules.**

- Every agent change is a board op tagged with its source (`agent:<name>`
  from the MCP client name, or a person). The window shows who placed each
  block and an agent's changes go through the same undo history as a
  person's.
- Deleting blocks or boards and overwriting an export need confirmation
  (`confirm: true` from the CLI; `data-agent-confirm` in the window).
- **Other people's agents** (a friend's Claude building on your board)
  work through shared boards (below): each person's agent talks to their
  own Toru over its own pipe, and Toru syncs the board over the room
  connection Toru already uses for Call and LAN. No MCP port is opened to
  the network.

### Shared boards (built, whiteboard#13)

- **Over the room, nothing else.** `internal/boardshare` rides the room
  Call and LAN use (`internal/stream/room.go`: sealed messages on public
  MQTT brokers, topic and key from the room code) as `board` messages
  (`internal/stream/board.go`, which never reads them and passes on only
  members heard in presence). It imports no networking package and opens
  no port or socket of its own (`TestNoNetworkingOfItsOwn`; the real-room
  check lists the process's listening ports before and after: none).
- **One owner.** The person who shares a board (the board window's Share
  button, "Share in room") keeps it and its one undo history. Everyone in
  the room sees it on their Whiteboards page under "Shared in your room"
  and joins it there (or their agent does, `board.join`): their Toru keeps
  a **copy** (`board.Board.MirrorOf`, `internal/board/mirror.go`).
- **Changes.** A change to a copy, by its person or their agents, goes to
  the owner's Toru as a request; the owner stamps who made it from the
  sender's name in the room (never from the request: their person is
  `person:<name>`, their agents `agent:<agent> (<name>)`), applies it
  through its own store, which checks it like any change, and answers with
  the op as applied. The owner sends every op on a shared board to the
  room; copies apply them exactly as applied (same rev, time and who made
  what) in rev order. Undo and redo from a copy step the owner's one
  history. Ops replace whole items, so when two people change the same
  block at once, the later change wins.
- **Catching up.** The owner says what it shares, and at which rev, every
  4 s; a copy that's behind, or has a gap in revs that doesn't fill,
  asks for the whole board again. A message too big for one room message
  (a whole board, a big picture) goes in 48 KB parts. Windows reload on a
  `reset` op when a copy is replaced whole.
- **Who's who.** "You" is always this Toru's person; the owner's person
  shows by name on copies (`person:<name>`), and this Toru's person, whom
  the owner knows by name, is "You" again on its copy.
- **Pictures** go by name on demand: whoever gets a change with a picture
  it lacks asks the peer it came from, and checks the bytes against the
  name. Only pictures a shared board shows (or that this Toru just sent)
  are given out. An image that fails to load in the window tries again for
  a while, so a picture that arrives late shows.
- **Ending.** "Stop sharing", leaving the room, or the owner not heard from
  for 13 s ends it: copies stop following and stay as ordinary boards,
  labelled whose they were. A copy's "Stop following" does the same for
  one copy. Joining again follows the same copy, unless it was changed
  after it stopped following: then it's kept as it is and the new copy
  gets an id of its own. Each share has a token, so a late "stopped
  sharing" never ends a newer share. Shares don't survive a restart:
  share again.
- **Checks:** `go test ./internal/boardshare` (two Torus on a fake room,
  out of order and losing messages: share, join, both people and both
  agents building, undo, catch-up, pictures, a forged board or source
  refused, leaving, rejoining); `go test ./internal/boardshare -run
  'TestRealRoom|TestTwoStreamServices' -args -e2e` does it on the real
  brokers, with a 2 MB picture, and through two of Toru's own room
  services (`stream.StreamService`).
- **Demo in a browser:** `cd frontend && bun x vite --mode share-demo
  --port 47820`, then `/share-demo.html`: two Torus with their own stores,
  Stephen's and Blake's, sharing a board through a fresh real room, side by
  side; each one's agent builds on it through its own Toru
  (`board_share_demo_test.go`).

### Who's at a shared board (built, whiteboard#65)

On a shared board everyone with it open sees the others live, as in Figma
or FigJam: each person's pointer, what they have selected, and what they
type, in that person's colour with their name.

- **Cursors.** An arrow in the person's colour with their name, where they
  point on the board (sent in board units, so it lands on the same spot at
  any pan and zoom), eased toward each update so it glides. It hides when
  their pointer leaves their board window or they close the board, and
  fades out after 8 s without moving. A colour comes from the person's
  room id; two people on one screen never share one (the next free colour).
- **Selections.** What someone has selected shows to the others as an
  outline in their colour with their name on it.
- **Typing.** While someone types in a sticky, a block's text (a card's
  title or notes, a frame's name, any text field in a block) or a text
  label with the text tool, the others see the letters appear as they type,
  with that person's coloured caret and name. A block's text travels as a
  splice on the board's copy of it, so a long text isn't sent whole on each
  key; a label being typed, which isn't on the board yet, travels whole with
  its place, size and colour.
- **Two people in one text.** A typed change says which text it was typed
  on (`textBase` on the op). The board's owner merges what it changed with
  what changed since (`internal/board/textmerge.go`, `Merge3`; the window
  has the same merge in `text-merge.ts`), so both people keep every letter.
  Each window also lays a change that lands under the person's typing over
  what they typed (`LiveBoard.rebase`) and keeps the caret by their letters.
  Changes in different places of one text keep each person's words whole;
  two people typing at the very same spot at once can interleave their
  letters, never lose them. Another person's letters shown in a block are
  never sent as this window's change (a move or recolour of that block
  sends the board's text).
- **How it travels.** The window (`PresenceLayer.tsx`, `presence.ts`) sends
  its person's presence to Go's `ShareService.Presence`
  (`internal/boardshare/presence.go`) as an opaque JSON body (whiteboard#66's
  cursor chat adds `chat`, below). Go
  sends it to the room as a `here` message beside the board's changes, at
  most 30 a second for the whole Toru, newest wins, skipping the queue
  changes wait in; the window also sends at most 30 a second, only when
  something changed, once more 0.4 s after a run of changes stops (the
  room can lose a message: the last letter or a chat closing still shows
  at once), and again every 2.5 s. It sends one at a time, the newest
  waiting its turn (a second at most), because Go numbers them as they
  arrive; and for 1.5 s after a board's window closes, Go drops anything
  still on its way from it (`BoardClosed`), so it can't land after the
  "gone". Each `here` has a count, so a
  late one is dropped. Others' Torus hand it to their window for that board
  (`board:presence`), naming the sender from the room, and only from the
  board's owner or someone whose hello says they joined it. A window not
  heard from for 9 s, or that says it closed, is gone.
- **Cursor chat (built, whiteboard#66).** As Figma's: on a shared board,
  `/` or `?` (while no text box has focus; in a sticky or any text field
  they type themselves) opens a pill on the person's pointer, and what they
  type shows there for everyone, letter by letter, in their colour, in
  place of their name. A message is one line of at most 52 characters,
  never wrapped. Enter sends it: it moves up above the pill, faded, for
  2.5 s, and a fresh line starts. The pill fades 5 s after the last key and
  closes; Esc or a press elsewhere on the board closes it at once. While
  it's open, its keys never reach the board's shortcuts. It travels in
  presence as `chat: { text, sent?, fading? }`, set by the sender's own
  timers (`CursorChat` in `presence.ts`); others only show what it says, cut
  to one short line. Like the rest of presence it is never saved.
- **Never saved.** Presence never goes through the store: not in the board
  file, the undo history or an export (`TestPresenceCap` checks the board's
  files byte for byte and its revs).
- **Checks:** `go test ./internal/boardshare -run Presence` and `go test
  ./internal/board -run 'Merge|TypedOps'`; `bun run test:presence` (the
  window's parts); `bun run test:presence-live` (two Torus in one room,
  each window in headless Edge or Chrome, driven by synthetic events in the
  page: cursors, glide, hiding, fading, selections, typing, two people in one
  sticky, labels, cursor chat, closing, each seen from the other);
  `bun scripts/presence-live.ts --toru` runs the same on two real Toru
  copies (`build/bin/toru.exe` started twice with `TORU_PROFILE`,
  `TORU_TEST_QUIET=1` and `--mute-audio`, hidden windows, the real room).
- **Demo:** `cd frontend && bun x vite --mode presence-demo --port 47806`,
  then `/presence-demo.html`: Stephen's and Blake's Torus side by side, each
  person's pointer, selection and typing played in their own window and
  shown in the other's.

### Agents at a board, live (built, whiteboard#69)

An agent changing a board through Toru's agent commands (`board.add`,
`move`, `update`, `connect`, `draw`, `shape`, `delete`...) shows at work,
as a person does: a cursor that glides to where it works, an outline on
what it changes, and its new text typed in. Blocks no longer pop in from
nowhere.

- **Looks like an agent, never a person.** A hollow arrow in its colour
  with a spark, an `AI` badge and a dashed tag reading its name and whose
  it is (`Claude · Stephen's`; `Claude · yours` in your own windows), and a
  dashed outline (people's are solid, with their name alone). Each agent
  session has its own cursor and colour: two Claude Code sessions are two
  cursors.
- **What shows.** The cursor glides to the change in 300 ms (from where it
  was; the first time, from a little up and left). A block the agent puts
  waits until the cursor is there, then fades in; a block it moves waits
  where it was, then slides over. New words type in at 40 letters a second,
  never longer than 1.5 s for one change (a colour, a size or an id is
  never typed). A link outlines the two things it joins, with the cursor
  between them; a drawing sends the cursor to where it starts. A change to
  more than 24 blocks at once (a template, a whole-board layout) shows as it
  lands, cursor only. An agent's edit made in the window itself (the live
  controls, `board.act`) is on screen already and isn't shown again. The
  whole agent fades once it has done nothing for 3.5 s, and is gone after
  9 s.
- **Not held yet:** a delete removes the block before the cursor gets
  there, and a recolour, resize or rotate lands at once (the cursor and
  outline still go there).
- **The board is never held up.** The op lands and is saved first, and the
  tool call returns then: Go only queues the agent's presence
  (`boardshare.AgentAt`, never a wait). The board window applies the op at
  once, as ever; what's drawn is held for a moment by a style over those
  blocks and drafts of their texts (`AgentStage` in `presence.ts`, driven by
  `LiveBoard.onAgentChange`), never by holding the op. So the board, the
  undo history and what this window sends are exactly as if the change were
  instant, and a hidden window that paints no frames still ends right (the
  stage runs on the clock). A person taking hold of a block it is showing
  gets it as it is, at once.
- **Show agents' cursors.** A tickbox on the board's toolbar, on until
  unticked, kept in this computer's window storage for every board. Off:
  no agent cursors, and agents' changes show as they land.
- **Protocol** (small, for when it moves into Hearth):
  - A call to Toru's agent pipe carries `client` (the MCP client's name,
    like `claude-code`) and, new, `session`: a random id per `toru.exe mcp`
    process (`agentctl.Session`). The session is never saved: changes are
    still tagged `agent:<client>`.
  - After an agent command saves its op, Go makes an act:
    `{"cursor":{"x","y"},"selection":[ids]}`, in board units: the middle of
    the first block or frame it put, the start of its first stroke, between
    a link's ends (both ends go in the selection), or where the first thing
    it deleted was (`agentActOf` in `agent_commands_boards.go`).
  - This Toru's windows get it at once as `board:presence` with `peer`
    `<my room id>/agent/<session>` (`agent/<session>` when not in a room,
    so it has the same colour here as in the others' windows), `name`, and
    `agent: {name, mine: true}`, shared or not.
  - A shared board's room gets a `here` message whose envelope, not body,
    says it's an agent: `{"t":"here","host","board","seq","body":<act>,
    "agent":{"id":<session>,"name":<client>}}`. It has its own place in the
    30-a-second queue (newest wins per agent), and its own count.
  - Another Toru hands it on as `board:presence` with `peer`
    `<member>/agent/<session>` and `agent: {name, owner}`. The owner is the
    sender's name from the room, never from the message.
  - The name is cleaned at both ends: Claude's clients are `Claude`, any
    other keeps letters, digits, spaces and `. _ -`, at most 32. A name that
    is a person's here (this Toru's, a member's) becomes `Agent`, and the
    window does the same against the people at the board. A person's
    window body can never make it an agent, and an agent's presence carries
    no message but its own `say` (`board.say`), which Go sets.
- **Saying something (built, whiteboard#816).** `board.say` puts a short
  line (at most 52 characters, one line) on the agent's cursor, as a
  person's cursor chat: under its dashed `AI` tag, in its colour, ringed
  dashed like the rest of its marks. It shows for 4 s plus 50 ms a
  character (at most 6.5 s) while the agent carries on working, fades in
  400 ms, and the agent stays shown until then. The cursor stays where the
  agent last worked on that board (Go keeps each agent's last place in
  memory, `ShareService.agentPlaces`); with none yet, at the top left of
  what's on the board; on an empty board there is no cursor and the window
  shows the tag and line in its bottom right corner. On the wire it is one
  more field of the act: `{"cursor","selection","say":"..."}` (a say sends
  no selection, so the window keeps the outline it had). Go never sends it
  to the board's store, so it's never saved, undone or exported, and a
  window that opens later never sees it. "Show agents' cursors" unticked
  hides an agent's says in that window too, as it hides the rest of the
  agent. Demo: `/presence-demo.html?scene=agent-say` (`&still` keeps it up
  for a picture).
- **Checks:** `go test ./internal/boardshare -run Agent`, `go test . -run
  'TestBoardCommandsShowTheAgent|TestBoardSay'`, `bun run test:presence` (the stage, the
  glide, labels, fading), `bun run test:agent-presence-live` (two Torus in
  headless Chrome or Edge, frames painted: glide, typing pace, the
  tickbox), and `bun scripts/agent-presence-live.ts --toru`: two real Toru
  copies on a shared board, Stephen's MCP (`toru.exe mcp`, three sessions)
  changes it, and Blake's hidden window is checked.
- **Demo:** the presence demo above now has Stephen's Claude at work too;
  `/presence-demo.html?scene=agent-rest` puts one sticky and rests, to see
  the fade.

## 3. Export formats

| Format | How it is made | For |
| --- | --- | --- |
| `.toruboard` | The board document as JSON (blocks, positions, links, ink, images inlined or beside it). Import reads it back | Native save, sending a board to someone, version control |
| PNG | Rasterized inside the board window: the world layer at fit bounds drawn to a canvas at 2× through an SVG `foreignObject` (reliable in WebView2's Chromium; a small library such as `modern-screenshot`). Works for boards larger than the screen | Pasting into chat, docs |
| PDF | WebView2's `PrintToPdf` on a print view of the board: vector text and lines. Wails alpha.98 and its `go-webview2` don't expose it, so the card adds that one COM call (`ICoreWebView2_7`) in Go; until then Wails' `Print()` with Microsoft Print to PDF | Printing, sharing a readable copy |
| HTML | One standalone file: the board JSON, Toru's UI SDK theme CSS and a bundled UI SDK web-components build inlined. Opens offline in any browser, still live (polls, checklists work) | Sharing a living board without Toru |
| Markdown | Outline: frames as headings, stickies and text as bullets, checklists as `- [ ]`, tables as tables, links as "A → B" lines | Notes, handing a board to an agent, issues |

Copy to clipboard (PNG and Markdown) goes on the same menu. SVG is not
planned: a DOM board has no faithful SVG path (`foreignObject` breaks in
most viewers).

### Export and import (built, whiteboard#10)

- **One path for the person and agents.** The board window's Export menu
  (`BoardExportService` in `board_export.go`: Save as each format, Copy as
  picture, Copy as Markdown, Import board…) and agents' `board.export` /
  `board.import` all go through `internal/boardexport`, so they make the
  same files. None needs the board window open; the window sends what's
  waiting to Go first.
- **`.toruboard`:** the board file plus an `images` object (asset name →
  base64), from `board.EncodePortable`. `Store.ImportFile` checks each
  picture's name is the SHA-256 of its bytes, copies it into the board
  images, and keeps the file's id unless a board has it (then a new
  `brd-` id): an import never replaces a board. Toru's own board files
  never carry `images`, and a plain board file still imports.
- **HTML:** `frontend/board-export.html` + `src/board-export` is the board
  window's canvas and blocks over a store in the page (`memoryLink`),
  built as one file (`vite.board-export.config.ts`, part of `bun run
  build`) into `dist/board-export.html`, which Go embeds. Go puts the board
  and its pictures (data: URLs) in its `#toru-board` script; `json.Marshal`
  escapes `<`, so a note saying `</script>` stays text. Offline in any
  browser, polls vote, checklists tick, notes take typing; changes stay in
  the page.
- **PNG and PDF:** `internal/webprint` opens that page with `#print` in a
  WebView2 of its own (its own window, off every screen, its own data
  folder under the user cache folder, `toruoard-export-webview`). The
  page swaps the canvas for a still copy of the whole board at zoom 1
  (`whiteboard/snapshot.ts`: no ports, handles or who-made-it tags, no dot
  grid). PNG: the page draws the copy through an SVG `foreignObject` into
  tiles at 2× (4096 px a side at most) and Go joins them, so a board of
  any size comes out whole (up to 144 million pixels; past that it says to
  export a PDF). PDF: `ICoreWebView2_7::PrintToPdf`, which Wails alpha.98's
  go-webview2 lacks, called through its vtable (slot 80) with print
  settings from `ICoreWebView2Environment6` (slot 14): one page the board's
  size, backgrounds on, no header or footer; text stays text.
- **Markdown:** `board.Markdown`, as `board.read` gives it.
- **Checks:** `go test ./internal/board` (round trip, plain import, bad
  pictures, the outline), `go test ./internal/boardexport` (every format of
  the sample board plus a note far off-screen; the HTML stays live in a
  WebView2; skips when the viewer isn't built), `go test
  ./internal/webprint` (PrintToPdf). `TORU_EXPORT_SAMPLES=<folder> go test
  ./internal/boardexport` writes a sample of each format.

## 4. Theming UI SDK with Toru's design system

UI SDK components render no styles. `@ui-sdk/core/web.css` is an optional
default look themed entirely by `--ui-*` tokens. The Glass look came from
the fork's WebGL lenses, not from UI SDK, so none of it comes along.

The plan is a **Toru UI SDK theme**: one stylesheet,
`frontend/src/whiteboard/toru-ui-sdk.css`, that loads `web.css` and maps
Toru's tokens onto it:

```css
@layer ui-sdk;            /* top of index.css, above @import "tailwindcss" */

:root {
  --ui-background: var(--background);
  --ui-foreground: var(--foreground);
  --ui-muted: var(--muted);
  --ui-muted-foreground: var(--muted-foreground);
  --ui-border: var(--border);
  --ui-input: var(--input);
  --ui-primary: var(--primary);
  --ui-primary-foreground: var(--primary-foreground);
  --ui-destructive: var(--destructive);
  --ui-ring: var(--ring);
  --ui-ring-border: var(--ring);
  --ui-radius: 0;                         /* Toru is sharp-edged */
  --ui-font-sans: "Inter", ui-sans-serif, system-ui, "Segoe UI", sans-serif;
}
```

- ~~Toru's tokens stay the one source: change `index.css` and the whiteboard
  follows. Dark only, like the rest of Toru.~~ Replaced by the two themes
  below (whiteboard#25).
- Popups and toolbars take Toru's existing `.frost` (CSS blur, 1px border),
  not WebGL glass. Board blocks sit flat on the canvas.
- Icons swap to lucide (Toru's icon set) through the `--ui-icon-*` tokens or
  inline `<svg>`.
- Contrast pairs from `styles.md` are checked in a real WebView2, not jsdom.
- The theme file is written so it can later move out into its own package
  for any Toru-styled UI SDK app. The whiteboard uses none of Toru's
  shadcn `components/ui` files.

### Light and dark themes (built, whiteboard#25)

Stephen found the dark-only board too dark, and asked for a light mode as
the default. So the whiteboard has two themes; the rest of Toru keeps its
dark look.

- **Light is the default.** **Dark is slate grey** (canvas `oklch(0.35
  0.025 257)`, about `#323b48`), not the near-black of Toru's other windows.
- **One token set.** `toru-ui-sdk.css` sets the `--ui-*` tokens twice, under
  `<html data-theme="light">` and `data-theme="dark"`: canvas, cards, text,
  muted text, borders, control edges, primary (links, selection, who-made-it
  tags), shadows, the dot grid and lines (`--ui-board-dot`,
  `--ui-board-line`), the pens (`--ui-ink-*`) and the catalog's colours
  (`--ui-board-<colour>` for a sticky's paper and swatches,
  `--ui-board-<colour>-accent` for a frame's border and name and a card's
  edge). Toru's own token names (`--background`, `--card`, `--primary`, ...,
  `--ink-*`) are pointed at them in the whiteboard window only, so `.frost`,
  Tailwind classes, `board.css`, `blocks.css` and `ink.css` follow. This
  reverses the direction above: the whiteboard's `--ui-*` tokens are now the
  source, not `index.css`.
- **The switch** is a Light/Dark pair of icon toggles in the toolbar. The
  choice is one for every board, saved by Go in
  `%AppData%\toru\whiteboard.json` (`WhiteboardsService.Theme`/`SetTheme`,
  `whiteboard_theme.go`). Go puts it in a board window's address
  (`&theme=`) and window colour so the first paint is right; a switch in one
  board window reaches the others (`whiteboard:theme`).
- **Pens follow the theme.** A stroke keeps its pen's token name, so every
  existing stroke redraws in the theme's colour. `ink-white` is the board's
  ink colour: dark on a light board (its pen is called Black there), white
  on a dark one. Yellow and green are darker on light boards so they keep
  3:1 on the canvas.
- **Stickies** keep dark text on their paper in both themes; frame and card
  accents are dark on light boards and light on dark ones.
- **Exports** (PNG, PDF, HTML, and agents' `board.export`) are drawn in the
  saved theme: Go puts it in the exported page's `#toru-board` payload. An
  exported page from before themes opens light.
- **Contrast** is measured in WebView2 by
  `TestWhiteboardThemeContrastInWebView2` (`whiteboard_theme_windows_test.go`,
  `testdata/theme-contrast.js`): every text against what's behind it (4.5:1,
  3:1 when large), the edges of text fields, checkboxes, radios and selects
  (3:1) and every pen stroke on the canvas (3:1), in both themes, on the
  exported page and, with `TORU_THEME_WINDOW_URL`, the whiteboard window
  itself. `TORU_THEME_BOARD` measures a real `.toruboard` instead of the
  built-in one; `TORU_THEME_OUT` writes each theme's PNG, PDF and HTML.
- The board demo server (`bun x vite --mode board-demo`) takes
  `TORU_BOARD_DEMO_BOARD=<file.toruboard>` to show a copy of a real board,
  still, for checks like this one.

## 5. Where it sits in Toru's Wails app

- **Window:** a new Wails window, `/?view=whiteboard&id=<board>`, opened by
  `WindowsService.OpenWhiteboard(id)` in `windows.go`; `App.tsx` routes it to
  `routes/Whiteboard.tsx`. One window per open board.
- **Front end:** `frontend/src/whiteboard/` holds the canvas primitive,
  block catalog, ink primitive, theme CSS and the window's agent commands.
  `@ui-sdk/core` and `@ui-sdk/react` pinned to exactly `0.1.0-beta.18`
  (canvas behaviors are experimental and may change between betas).
- **Go:** `internal/board` (document, op log, undo, `%AppData%\toru\boards\
  <id>.toruboard`, like `internal/presets`), `agent_commands_boards.go`
  (the board commands), a `BoardService` bound to the window that streams
  ops both ways.
- **Ways in:** a Whiteboards page in the main Toru window (list, new, open,
  import), "New whiteboard" in the tray, and a "Send to whiteboard" action on
  Library screenshots so a capture lands on a board as an image block.

### Frame times (whiteboard#23)

Measured on a copy of "Boxes Inc: the game on one board" (8 frames, 45
blocks, 15 links, 15 ink strokes; 2,270 elements in the board), in WebView2
on DESKTOP-STEPHEN, window 1384×861, monitor at 238 Hz (4.2 ms a frame),
production build, after the Light/Dark themes (whiteboard#25) and custom
blocks (whiteboard#27) merged in. Time between frames over three 2.5 s runs
of each action, main before this change and after it, in each theme:

| Action | Before, light | Before, dark | After, light | After, dark |
| --- | --- | --- | --- | --- |
| Pan (drag empty space) | 68 fps, p95 37.5 ms, worst 50 ms | 55 fps, 41.6 ms, 50 ms | 239 fps, 4.3 ms, 13 ms | 239 fps, 4.3 ms, 25 ms |
| Scroll (wheel pans) | 76 fps, 37.5 ms, 46 ms | 78 fps, 37.5 ms, 46 ms | 238 fps, 4.3 ms, 17 ms | 240 fps, 4.3 ms, 4 ms |
| Zoom (Ctrl and wheel) | 134 fps, 41.6 ms, 63 ms | 128 fps, 37.5 ms, 54 ms | 240 fps, 4.3 ms, 8 ms | 240 fps, 4.3 ms, 5 ms |
| Drag a block and drop it | 55 fps, 41.7 ms, 183 ms | 55 fps, 41.7 ms, 192 ms | 234 fps, 4.3 ms, 67 ms | 238 fps, 4.3 ms, 75 ms |
| Click one block after another | 200 fps, 4.3 ms, 100 ms | 200 fps, 4.3 ms, 92 ms | 234 fps, 4.3 ms, 13 ms | 235 fps, 4.3 ms, 17 ms |

The themes change no costs: both measure the same, before and after.

What cost the frames, found in Chrome DevTools traces (style invalidation
tracking): style recalculation of the whole board, 35–60 ms a frame.

- **The zoom label rewrote its text on every store change**, so every
  pointer move of a pan or drag. A new text node inside the board makes
  Blink recheck UI SDK's `:has()` rules (in `@ui-sdk/core/dist/web.css`,
  such as `:not([data-slot="field"]):has(…)`, whose subject is any element),
  and that restyles every `[data-slot]` and `svg` under the board. Now it
  writes into its one text node, and only when the percentage changes.
- **Zoom was written as inherited custom properties**, `--board-zoom` on the
  board (for the dot grid) and UI SDK's `--canvas-zoom` on the world, so each
  zoom step restyled every element. The dot grid now takes `background-size`
  and `background-position` from the viewport (not inherited), and the world
  keeps only its transform.
- **Every change to the board re-rendered every block** in React, and a
  re-rendered block rewrote its text fields (UI SDK's `Textarea` hands React a
  `defaultValue`, which replaces the field's text node), tripping the same
  `:has()` restyle. Blocks are now memoized (`BlockItem` in `BoardView.tsx`)
  and skip moves and resizes; the pen toolbar reads its width tokens once
  instead of forcing a style recalculation while it renders.

Checked and not a cost here: the four `.frost` toolbars' backdrop blur
(frames hold the refresh rate with it on), lines and ink re-routed per move
(under 1 ms of script a frame in all), and paint or layers (no culling
needed at this size).

What was left after that: one long frame the first time a person moves or
edits a block an agent made, and a board-wide restyle of about 30–40 ms for
each keystroke or vote in a block. whiteboard#37 took those out.

### Typing and first moves (whiteboard#37)

Measured on a board the size of Boxes Inc (8 frames, 48 blocks, all made by
an agent, 15 links, 15 ink strokes; 2,646 elements), in Chrome on
MACBOOK-STEPHEN, window 1400×900, 120 Hz (8.3 ms a frame), production build
of `board-perf.html`, main before this change and after it, two runs of each
in each theme. `type` double-clicks a sticky and types a key every 50 ms;
`drag` moves a block not moved yet in each of its three runs, so each drop
is the first change to an agent's block.

| Action | Before | After |
| --- | --- | --- |
| Type in a sticky | 103–106 fps, worst 27–32 ms, 38–59 frames over 2 intervals; style 245 ms a second | 120 fps, worst 10–17 ms, none over 2 intervals; style 4 ms a second |
| Move an agent's block the first time | worst 32–35 ms (the first drop), 1 frame over 2 intervals a run | worst 10–17 ms, none over 2 intervals |

What costs a frame, found by removing rules and by DevTools traces: with
UI SDK's `:has()` rules on the page (any one of several, among them the
board's own `[data-slot="board"]:has(…) [data-slot="board-port"]`), Blink
restyles every `[data-slot]` and `svg` under the board, 17–30 ms, whenever
**an element is put into or taken out of the board** (or straight into
`#root`; not the right panel, see below), or **an element's last text is
taken out**. Text added, text changed in place, and attribute
changes cost nothing. Overriding the rules can't help (a rule's selector
costs whatever it declares), so the window now avoids those changes where
nothing on screen changes (`whiteboard/restyle-guards.ts`, loaded by the
window):

- **A textarea's words were rewritten on every keystroke.** React sets a
  controlled `<textarea>`'s `defaultValue` (its text node) after each change
  to its value, and sets an uncontrolled one's on every render (UI SDK's
  hidden form field in a Select, in the right panel). The window skips a
  `defaultValue` write that changes nothing: the same default, or the words
  the field already shows when it isn't in a form.
- **UI SDK's screen-reader announcer made its live regions on the first
  drop** ("Moved"). They're made when the window opens
  (`prepareAnnouncements`).
- **The right panel put in its "Last changed by" line** on the first change
  to an agent's block. Both lines now stay in the panel, hidden when empty.
- **The block gallery's tiles rendered again on every board change** (new
  sections each render beat `TilePreview`'s memo): script time only, now
  kept.

Still there, not from this: each drop renders every block's UI SDK canvas
item and handles again (script, under a frame here). In WebView2 at 238 Hz it
costs frames: see whiteboard#46 below.

**Where an element goes matters (whiteboard#45).** Measured again on the same
board in Chrome on MACBOOK-STEPHEN, 120 Hz, production build, both themes,
by putting one element in and taking it out again: inside the board
(`[data-slot="board"]`) or straight into `#root`, that restyles about 2,200
elements, 17–23 ms; inside the right panel (`[data-slot="props-panel"]`, a
child of `#root` beside the board, not inside it), about 6 elements, under
1 ms, with the panel open or closed. So the right panel can put in and take
out its rows freely. It does so on every selection change (its body is keyed
by what's selected, so even sticky to sticky makes it again), and a click
costs about 4 ms of style over about 300 elements and 8–9 ms of script.
`bun scripts/board-perf.ts --only select`: 119–120 fps, worst 9–18 ms, no
frame over 2 intervals in 17 of 18 measurements across both themes; the
other was the first in a browser just started (worst 50 ms, 2 frames), and a
new browser profile didn't bring it back. Not measured in WebView2.

### Typing and first moves in WebView2 at 238 Hz (whiteboard#46)

Measured on a copy of the real "Boxes Inc: the game on one board" (rev 9: 8
frames, 45 blocks, 15 links, 15 ink strokes; 212 ports and 424 resize
handles), in WebView2 on DESKTOP-STEPHEN, window 1384×861 at 1×, monitor at
238 Hz (4.2 ms a frame, so two intervals are 8.4 ms), production build of
`board-perf.html` served with `vite preview`, the `board-perf-host` window
from **Measuring again** below. `bun scripts/board-perf.ts --no-profile --only
drag,type`, two runs of three in each theme:

| Action | Light | Dark |
| --- | --- | --- |
| Move a block (press, drag 2.5 s, drop) | 229–230 fps, p95 4.3 ms, worst 54–104 ms, 8 frames over 2 intervals in 3 drags | 233–234 fps, p95 4.3 ms, worst 42 ms, 6–7 over 2 intervals |
| Type in a sticky (a key every 50 ms) | 207–209 fps, p95 12.4 ms, p99 16.7 ms, worst 38–46 ms, 107–111 over 2 intervals in about 150 keys | 205–209 fps, p95 12.4 ms, p99 16.7–20.9 ms, worst 38–50 ms, 100–106 over 2 intervals |

Main thread a second: drag about 150 ms script, 100 ms style; typing about
225 ms script, under 10 ms style. The themes cost the same; the causes below
were traced in light. Dragging holds 238 fps between the press and the drop.
The long frames are these, timed by frame in all six drags and found in
DevTools traces of an unminified build (traced times run longer, so they are
given as shares):

- **Every keystroke, 8–17 ms (two in three keys over 2 intervals).** Script
  in the `input` event: React renders every block and every port and handle
  again, 68 block parts and 636 port and handle parts a key, though
  `BlockItem`'s memo lets only the typed sticky's own `BlockItem` through.
  The board is a controlled UI SDK primitive: its blocks change with each
  key, so UI SDK's `usePrimitive` hands the board a new "preview" handle that
  render (counted: one a key), and `usePart` passes the handle to every part
  under the board by React context, which no memo stops. React's render pass
  is about two thirds of the key's script, half of it these block, port and
  handle parts, and its commit about a third, though nothing on the board
  changes in the page. The right panel's radio and check inputs
  rewrite their `name` and `type` on each key too (attributes, so no
  restyle; a little script). The 120 Hz Mac had a whole 8.3 ms interval for
  this and stayed under 2 intervals; at 238 Hz it takes 2–3.
- **The press, 42–75 ms, every drag.** Selecting a block not selected yet:
  React renders the board's parts again (as above), the right panel puts in
  its header, "made by" line and four sections, and the block takes
  `data-selected`, `aria-selected` and `tabindex`; then 228 elements are
  restyled. whiteboard#45 measured the panel's rows at about 6 elements, so
  most of that restyle is the selection's change on the board, not narrowed
  further here. The Wails runtime's own `mousedown` listener
  (`@wailsio/runtime`, checking `--wails-draggable` with `getComputedStyle`)
  makes the restyle happen at once inside the event, about a quarter of the
  frame. The restyle and the renders would cost the frame without Wails too.
- **The drop, 46–62 ms, every drag, not only the first.** The move is
  committed to the board, and React renders every block and port and handle
  part again, twice (1,272 port and handle renders in one drop), with the
  right panel's fields; about four fifths script, then a restyle of about
  150 elements in the frame. This is whiteboard#37's "each drop renders every
  block's UI SDK canvas item and handles again", which is no longer under a
  frame here.
- **The first moves, 12–17 ms, in four drags of six.** For about 350 ms after
  the press, frames restyle 30–50 elements, layerize and paint while the
  ports' 120 ms fade (`board.css`, `[data-slot="board-port"]`'s transition)
  runs and the dragged block takes its shadow. Three such frames halfway through one drag
  weren't caught in a trace. One 10 ms minor garbage collection showed in a
  trace just after a press.

So the one thing to take out at 238 Hz is the board-wide re-render on each
change to the board: one cause of the typing frames and most of the press
and the drop.

The dots stay on the board: one every 24 board units from (0, 0), the same
grid Snap to grid uses (whiteboard#24). Zoomed out, the grid shows every 2nd,
4th, ... of those dots (whiteboard#61, below).

### Only the changed block renders on a key or a drop (whiteboard#50)

whiteboard#46's board-wide render on each change is gone. Every part under
the board got the board's handle from one React context, keyed by the
primitive, and a controlled board gets a new handle each render (UI SDK's
"previewing" handle), so React rendered every block, port and handle on each
key and twice on each drop. A provider further in with a steady value
doesn't stop that: React still renders a part whose context changed above it.

`BoardView.tsx` now gives the block, port and handle parts a steady handle
(`useSteadyHandle`) under a primitive of their own (`steadyBoard`, the board
under another name), so the root's context never reaches them. The root
keeps the previewing handle, so its `blocks` and `lines` are new in the same
render; once the new options are set, in the board's layout effect before
paint, UI SDK checks each part and renders again only those whose state or
attributes changed. `useBoard()` gets the steady handle too. Lines, their
press targets, labels and disconnect buttons are drawn by the root itself
and still render on each change (about 60 small parts here).

`bun scripts/board-perf.ts` now also counts renders, from counters
`BoardView.tsx` keeps when `board-perf.html` asks: block items, blocks, and
ports and handles, per key, per press, during the moves and per drop.

Measured in Chrome on MACBOOK-STEPHEN, 120 Hz, production build of
`board-perf.html`, on a stand-in the size of Boxes Inc (66 blocks, 15 links,
15 ink strokes; not the real board, which is on DESKTOP-STEPHEN), three runs
of each, main (with only the counters added) against this change. Not yet
measured in WebView2 at 238 Hz:

| Renders | Main | This change |
| --- | --- | --- |
| A key in a sticky | 1 block item, 71 blocks, 672 ports and handles | 1 block item, 1 block, 12 ports and handles (the typed sticky's own) |
| The press | about 4 blocks (those whose selection changed), no ports or handles | the same |
| The moves | none | none |
| A drop that changes the board | the whole board twice: 142 blocks, 1,344 ports and handles | the dropped block twice: 2 blocks, 12 ports and handles |

The press was never board-wide here; whiteboard#46's press cost is its
restyle and the right panel's sections. The drag's figure of eight ends where
it began, so most drops change nothing: of three drops, one or two changed
the board (the first change to an agent's block, which sets "last changed
by", or a block left a little off its place), and only those render. A sticky
with lines can also render its neighbours' blocks once a key, since a block's
`aria-description` names the blocks it links to by their labels.

| Frames, CPU 4× (DevTools throttling) | Main, light | This change, light | Main, dark | This change, dark |
| --- | --- | --- | --- | --- |
| Type (a key every 50 ms), six runs | 98 fps, p95 25.1 ms, worst 41 ms, 176 over 2 intervals | 109 fps, p95 16.6 ms, worst 43 ms, 6 over 2 | 98 fps, p95 25.1 ms, worst 42 ms, 166 over 2 | 109 fps, p95 16.6 ms, worst 49 ms, 14 over 2 |
| Typing's script, three runs | 351 ms a second | 234 ms a second | 336 ms a second | 232 ms a second |
| Drag (press, 2.5 s, drop) | 113 fps, worst 25–75 ms, 5 over 2 | 114 fps, worst 32–59 ms, 4 over 2 | 112 fps, worst 18–85 ms, 4 over 2 | 115 fps, worst 32–42 ms, 4 over 2 |

At CPU 1× both hold 120 fps with no frame over 2 intervals; typing's script
falls from about 110 to about 70 ms a second. At 4× the worst typing frame
is still 40–50 ms, mostly in each page's first run, as on main; in an earlier
three-run set one run each had a single 75–85 ms frame, which six runs didn't
show again. The press's long frame (its restyle and the right panel putting
in its sections) is untouched here.

### Typing, press and drop in WebView2 at 238 Hz after whiteboard#50 (whiteboard#52)

Measured as whiteboard#46 was: the same copy of "Boxes Inc: the game on one
board" (rev 9; `board-perf.ts` counts 63 blocks, 15 links, 15 ink strokes),
WebView2 on DESKTOP-STEPHEN, window 1384×861 at 1×, 238 Hz (two intervals
are 8.4 ms), production build of `board-perf.html`, the `board-perf-host`
window, `bun scripts/board-perf.ts --no-profile --only idle,drag,type`.

**What whiteboard#50 left, measured first.** A key now renders 1 block item,
1 block and 12 ports and handles (the typed sticky's own; whiteboard#46 had
68 blocks and 636 ports and handles), and a drop 1 block item, 2 blocks and
12 ports and handles. Typing still had 8–12 frames over 2 intervals in about
150 keys and 130 ms of script a second. Counting React's renders by
component (a DevTools hook on the page) showed why: each key still rendered
about 375 components, because the whole window renders on each key (its
board's blocks are its state) and made new props for everything in it. The
drawing bar was 81 of them, the right panel 74, the toolbar 40, the gallery,
export and share menus about 35, and the lines the board's root draws (each
line, its press target, label and disconnect button) about 65.

**What this card changed:**

- **The window's controls over the board are made once** (`routes/Whiteboard.tsx`):
  the toolbar, block gallery, arrange command, drawing bar, board name and
  ask dialog are kept with `useMemo`, `useCallback` and `React.memo`. They are
  made again only when their own settings change.
- **The right panel renders only when its own props change**
  (`PropsPanel.tsx`: `PropsPanel` is memoized, and the window keeps `source`
  and the selection's `bridge` steady). The board's document doesn't change
  while typing, so neither does the panel.
- **Lines are on the steady handle** (`BoardView.tsx`: `LineItem`, `LineHit`,
  `Unlink`, `LineLabel`), like whiteboard#50's blocks. Each renders again only
  when its own look or selection changes. UI SDK moves a line's path itself
  when its blocks move, during a drag and after the drop, as before. A drop
  rendered 200 components drawn by the root (the root renders twice on a drop);
  now it renders 40.

Before the lines change, a key rendered about 135 components. About half of
them were the lines, which no longer render on a key. Script while typing
fell from 130–133 to 84–91 ms a second.

`board-perf.ts` now prints typing twice. The whole run counts the press and
double click that put the cursor in the sticky. **The keys alone** counts
only the frames from the first key on. `idle` measures the same 2.5 s
runs with no input and a DevTools message every 50 ms. It is the noise floor:
frames the computer and browser lose alone.

| Action | whiteboard#46, light | whiteboard#46, dark | After #50, light | After #50, dark | This card, light | This card, dark |
| --- | --- | --- | --- | --- | --- | --- |
| Idle (no input), per set of three runs | not measured | not measured | not measured | not measured | 0–2 over 2 intervals, worst 4.5–17 ms | 0–2 over 2, worst 8.4–21 ms |
| Type, the keys alone (about 150 keys a set) | not split | not split | not split | not split | 0 over 2 in four sets, 1 in a fifth; worst 8.5–16.6 ms | 0 over 2 in three sets, 2 in a fourth; worst 8.5–12.5 ms |
| Type, the whole run | 207–209 fps, worst 38–46 ms, 107–111 over 2 | 205–209 fps, worst 38–50 ms, 100–106 over 2 | 228 fps, worst 21 ms, 8 over 2 | 228 fps, worst 21 ms, 12 over 2 | 236–237 fps, worst 13–25 ms, 4 over 2 | 235–237 fps, worst 17–25 ms, 2–5 over 2 |
| Typing's script | about 225 ms a second | | 133 ms a second | 130 ms a second | 84–91 ms a second | 85–90 ms a second |
| Move a block (3 drags of 2.5 s) | 229–230 fps, worst 54–104 ms, 8 over 2 | 233–234 fps, worst 42 ms, 6–7 over 2 | 235 fps, worst 58 ms, 7 over 2 | 236 fps, worst 29 ms, 6 over 2 | 236–238 fps, worst 17–29 ms, 5–6 over 2 | 237–238 fps, worst 17–21 ms, 5–7 over 2 |
| The press, one frame a drag | 42–75 ms | | | | 12–21 ms | 12–21 ms |
| The drop, one frame a drag | 46–62 ms | | | | 12.5–29 ms | 12.5–21 ms |

"After #50" is one set of three runs a theme, on this card's base before its
changes. "This card" is four to five sets a theme. The first two of each were
taken before the lines change, and they measure the same: the lines change
cut the drop's renders, not its long frame. whiteboard#48 (the right panel
no longer rebuilt on each selection) came into this card between the two
columns, so the drag and whole-run columns differ by it too. The fall in
typing's script was measured before it came in.

So typing itself holds the refresh rate. In 9 sets (about 1,350 keys), 3
frames went over 2 intervals, while idle lost 0–2 frames in each set of the
same length with no input. The press and the drop still take one frame of 3
to 7 intervals each, every drag. The first and second clicks into a sticky
take one or two such frames each. That is all of typing's "whole run" count.

**What's left, traced in WebView2** (an unminified build, so times run long;
given as what the frame spent):

- **The press** (also the first click into a sticky): Wails' own `mousedown`
  listener (`@wailsio/runtime`'s `primaryDown`, reading `--wails-draggable`
  with `getPropertyValue`) forces a restyle of about 167 elements inside the
  event, after the block took `data-selected`, `aria-selected` and
  `tabindex`. React then renders the about 4 blocks whose selection changed,
  and the right panel follows in a transition. This is selecting a block.
  whiteboard#51 is working on it, so this card leaves it alone.
- **The double click into a sticky's text** (`editBlock` in `board.ts`): it
  sets `data-editing` on the block, and `elementFromPoint` then forces a
  restyle of about 168 elements and a layout. The caret goes in, focus moves
  to the field, and React renders the `editing` change. A sticky has only 31
  elements, so the restyle reaches well past the block. The press and the
  drop restyle about the same 167–168 elements, so it is one set wider than
  the block, likely through UI SDK's `:has()` rules. Which rule brings it in
  isn't found here; that needs a trace with style invalidation tracking. In
  the page, flipping `data-editing` on a sticky costs about 1.2 ms with its
  restyle, and moving focus into its field 2.1 ms. The rest of the frame is
  React's render of the change and of the panel.
- **The drop**: about a third is React's render (the root twice, the dropped
  block twice, the right panel's X and Y fields). A quarter is UI SDK's
  check of every part once the board's new options are set (`setOptions`
  in the board's layout effect, whiteboard#50). About a third is UI SDK's
  drag end (`onEnd`, `setBoxes`, port points). Then about 168 elements
  restyle as the block stops dragging. The check of every part is UI SDK's
  own work for a controlled primitive, so this card leaves it.

### Selecting a block with the properties panel (whiteboard#42)

The properties panel (whiteboard#29) brought back one long frame per click
that changes the selection. What cost it, found with a mutation observer and
DevTools traces on a board like Boxes Inc (8 frames, 48 blocks, 8 links, 16
ink strokes):

- **The board's selection was controlled** (`selected` passed back to
  `<Board>`), and UI SDK rechecks every part of a primitive when a
  controlled option changes value: every block, port and handle rendered
  again on each click (74 blocks and 672 ports and handles here). The board
  now keeps its own selection; `usePropsSelection` hears of it through
  `onSelectedChange` into a small store the panel follows, and the panel's
  own picks (a line's ends, a line from a block's list) go through the
  board's `select`.
- **The whole window rendered again on each click**, since the selection was
  its state. That drew the block gallery's previews again (`catalogSections()`
  made new items each render, so `TilePreview`'s memo never held) and the
  toolbars, and their fields rewritten inside the board set off the
  board-wide `:has()` restyle. Now nothing outside the panel renders, and the
  gallery's sections are rebuilt only when the block library changes.
- **The panel built its new form in the click's own frame.** It now follows
  the selection as a React transition: the click paints the block selected,
  and the panel's render comes in the frames after, split into small tasks.
- The ink section read its pen widths from their tokens (a computed-style
  read) on every render; it reads them once.

Not a cost: UI SDK's popup code reading `display` reads an inline style, which
doesn't restyle. The computed-style read in the profiles comes from Wails'
drag code (`@wailsio/runtime`'s `primaryDown`), which reads
`--wails-draggable` on every mouse press and so pays, there, for whatever the
press changed.

Measured on this card in Chrome on a Mac (120 Hz), production build, with
DevTools' CPU throttling standing in for a slower computer: frames over 1.5
refreshes past each run's first click, three runs of 2.5 s.

| CPU | Main, light | This card, light | Main, dark | This card, dark |
| --- | --- | --- | --- | --- |
| 1× | 21 of 906, worst 33 ms | 7 of 995, worst 19 ms (reruns: 2, then 0) | 10 of 937, worst 25 ms | 0 of 985, worst 10 ms |
| 2× | 26 of 903, worst 35 ms | 11 of 909, worst 19 ms | 25 of 906, worst 43 ms | 17 of 900, worst 33 ms |
| 4× | 24 of 800, worst 100 ms | 35 of 905, worst 50 ms | 28 of 803, worst 93 ms | 35 of 906, worst 50 ms |

The Mac was busy with other work while measuring, so single runs vary. At 4×
there are more slow frames than on main but each is half as long: the click's
own frame and, separately, the panel's.

What's left is the board's own cost of selecting: at 4× throttling a click
still takes about 25 ms, half of it restyling the two blocks whose selection
changed (rules keyed on `[data-selected]` and Tailwind's `group-hover`) and
half UI SDK's selection and roving focus code. That was there before the
panel.

**In WebView2 on DESKTOP-STEPHEN (whiteboard#43).** Measured on the copy of
Boxes Inc the earlier WebView2 numbers used (board `brd-f69a6b74ac65797b`,
rev 9, taken from Toru's board folder: 45 blocks, 8 frames, 15 links, 15 ink
strokes; the script counts 63 `board-block` elements, 45 of them clickable),
window 1384×861, 238 Hz (4.2 ms a frame, so 1.5 refreshes is 6.3 ms), with
`main` at whiteboard#45 (641cc53). `bun scripts/board-perf.ts --cdp 9339
--board <copy> --only select --no-profile --theme light|dark`, three runs of
2.5 s, a click every 250 ms, about 27 clicks measured past each run's first:

| Build | Theme | Past the first click |
| --- | --- | --- |
| Vite dev server (47830) | light | worst 58.4 ms, 78 of 1723 frames over 1.5× refresh (6.3 ms) |
| Vite dev server | dark | worst 41.7 ms, 62 of 1710 frames over 1.5× refresh |
| Vite dev server | light, again | worst 37.6 ms, 62 of 1688 frames over 1.5× refresh |
| Vite dev server | dark, again | worst 41.7 ms, 68 of 1704 frames over 1.5× refresh |
| Production | light | worst 33.4 ms, 55 of 1773 frames over 1.5× refresh |
| Production | dark | worst 25.1 ms, 49 of 1749 frames over 1.5× refresh |
| Production | light, again | worst 21.0 ms, 48 of 1793 frames over 1.5× refresh |
| Production | dark, again | worst 20.9 ms, 47 of 1792 frames over 1.5× refresh |

Runs taken again for the card's proof landed in the same range (dev: 56 and
59 frames; production: 47 and 56), except one production dark run with a
single 67 ms frame, not seen in any other run. So every click still brings
about two frames over 1.5 refreshes; the themes measure the same. On a 238 Hz screen 6.3 ms is a tight budget: the click's
own task alone is twice that. A DevTools trace of ten clicks (production
build, light; frames counted from the compositor's begin-frame ticks, 22
slow frames over 9 clicks) names each one:

- **The press, every click: 13–22 ms.** UI SDK's `pointerdown` (its
  selection store `set` notifying every block part's listener, `choose` /
  `replace`, then roving focus's `setStop` / `focused`) is 3–4 ms of script,
  and the restyle of the two blocks whose selection changes (about 200
  elements: UI SDK rewrites `data-slot` / `data-part` on their spans,
  inputs and buttons, and each block's handles come and go) is 5–7 ms. That
  restyle is the one Wails' `primaryDown` forces with its
  `--wails-draggable` read on `mousedown`; the read only moves it earlier,
  but the focus change after it costs two more small restyles (about 35
  elements, 1–2 ms). Not the board-wide `:has()` restyle: the press restyles
  no more than 202 elements.
- **The release, most clicks: 6.4–10 ms.** On `pointerup` Blink restyles
  about 136 elements (4–5 ms) for the `:active` / `:hover` change on the
  board's `h-full w-full` wrapper, in the same frame as the CSS transitions
  the selection started (on spans inside the two blocks; which rules, not
  traced).
- **The panel's commit, some clicks: 8 ms.** The React transition that
  rebuilds the properties panel commits in one task (about 6–12 ms, taking
  out and putting in about 30 rows). It restyles only the panel (see
  whiteboard#45), but its script and layout run over the budget in one
  frame.
- **Not selection:** moving the mouse onto the next block (the hover before
  the press) sometimes takes 7–10 ms: a `:hover` restyle of 50–70 elements,
  forced in the `mousemove` by the same Wails read.

whiteboard#23 measured clicking in WebView2 at worst 13 ms before the panel
existed; the press's frame is that same cost, and the release and panel
frames come on top. whiteboard#51 takes these on.

**Two refreshes in WebView2 on DESKTOP-STEPHEN (whiteboard#49).** Does
clicking from block to block hold every frame within 2 refresh intervals
(8.4 ms at 238 Hz)? Not yet: after whiteboard#48 (the panel no longer
rebuilt on each selection), #50 and #52, about one click in five to eight
still has one frame over, in both themes. Before #48 it was about one frame
every click.

Measured on a copy of Boxes Inc (`brd-f69a6b74ac65797b`, rev 9: 45 blocks,
8 frames, 15 links, 15 ink strokes; 45 clickable blocks), window 1384×861,
238 Hz (4.2 ms), production build of `board-perf.html`. `bun
scripts/board-perf.ts --only select --cdp 9339 --board <copy> --theme
light|dark --no-profile`: each line is three runs of 2.5 s, a click every
250 ms, about 80 clicks past each run's first. "Over 2×" counts frames that
missed more than one refresh.

| `main` | Theme | Over 2×, past the first click | Over 1.5× | Worst |
| --- | --- | --- | --- | --- |
| Before #48 (641cc53) | light | 27, 26 of about 1,870 | 40, 51 | 25.1, 33.4 ms |
| Before #48 | dark | 24, 24 of about 1,850 | 42, 37 | 25.1, 25.0 ms |
| With #48, #50, #52 (c1ddeeb) | light | 18, 10, 14 of about 1,910 | 31, 32, 32 | 16.7, 17.2, 16.7 ms |
| With #48, #50, #52 | dark | 12, 13, 11 of about 1,930 | 29, 35, 30 | 16.8, 16.8, 20.8 ms |

Median 4.2 ms and 233–234 fps with #48; main thread per second went from
script 36–39, style 58–64, layout 4–5 ms to script 26–28, style 44–47,
layout 3 ms. The themes measure the same. whiteboard#51 measured the same
`main` and found the same (6–15 over 2× past the first click).

What each frame over 2× spends, from DevTools traces of twelve clicks in
each theme on `c1ddeeb` (main thread self time per frame, between
`BeginMainThreadFrame` ticks). Tracing makes every task slower, so the
traced click shows one or two frames over 2× where an untraced one shows
one now and then; the kinds are the same:

- **The press, every click: style, then script.** 11–20 ms traced (12.6–17
  ms untraced, so over 2× whenever it misses a third refresh), about 5–11 ms
  of style and 4–6 ms of script. The style is the restyle of the two blocks
  whose selection changed, forced inside `mousedown` by Wails' `primaryDown`
  (`@wailsio/runtime` reading `--wails-draggable`: an `UpdateLayoutTree`
  inside that call); the script is UI SDK's `pointerdown` (selection store,
  roving focus) and the `focus` that follows.
- **15–30 ms later, about one click in three: script.** 11–14 ms traced,
  7–10 ms script and 1–4 ms style: React's scheduled render of the
  properties panel. Before #48 it was 10–17 ms of script on every click.
- **Gone since #48:** the separate style frame 25–75 ms after the click.
- Layout is under 1 ms in every slow frame: not a cost.

So what is left is style (the press's restyle of the two blocks, forced
early by Wails' read) and script (UI SDK's press, then the panel's smaller
render), not layout. whiteboard#51 takes these on.

**Selecting within 1.5 refreshes at 238 Hz (whiteboard#51).** Measured as
whiteboard#43 was (the same Boxes Inc copy, window, `board-perf-host` and
production build), on `main` at whiteboard#52 (`c1ddeeb`) and on this change,
three sets of three runs a theme taken in turn, about 27 clicks a set.
`bun scripts/board-perf.ts --cdp 9339 --url <build> --board <copy> --only
select --no-profile --theme light|dark`:

| Build | Theme | Past the first click |
| --- | --- | --- |
| `main` (`c1ddeeb`) | light | worst 16.8, 16.8, 12.6 ms; 35, 30, 36 of about 1,930 frames over 1.5× refresh (6.3 ms); 15, 6, 10 over 2× |
| `main` (`c1ddeeb`) | dark | worst 12.6, 16.8, 16.7 ms; 33, 33, 34 over 1.5×; 14, 11, 6 over 2× |
| This change | light | worst 4.5, 4.4, 4.5 ms; 0, 0, 0 over 1.5× |
| This change | dark | worst 8.4, 4.5, 8.3 ms; 1, 0, 1 over 1.5×; 0 over 2× |

Main thread a second while clicking: `main` 23–29 ms of script and 41–46 ms
of style, this change 15–17 ms and 11–12 ms. With no input at all
(`--only idle`, four sets) the same window also drops one 8.4 ms frame now
and then. So the one frame left in dark is the computer's and the browser's,
not the click's.

What changed, each found with style invalidation tracking in WebView2 and in
Chrome:

- **Rules that follow a block's state ended in `[data-slot=…]` or
  `[data-part=…]`.** Blink picks what a change restyles by the last part of
  each rule's selector. So `[data-selected] [data-slot="board-port"]`, the
  handles' rule and the block controls' rule (that one also follows `:hover`
  and `:focus-within`) restyled every element in the block with a `data-slot`
  or `data-part`, about 33 per block, two blocks a click (the rest of the
  press's 202 elements were the cursor, below). UI SDK doesn't
  rewrite those attributes; nothing is written to them. Ports and handles now
  carry the classes `board-port` and `board-handle` (`BoardView.tsx`). A
  block's colour swatches, remove buttons and picture replace carry
  `block-extra` (`blocks.tsx`, `custom-blocks.tsx`). The rules end in those
  classes, so the press restyles only the two blocks' 28 ports, handles and
  controls. The pen's and tools' `:has()` rules that hide ports end in
  `.board-port` too.
- **The board's grabbing cursor was `:active`.** The board is `:active`
  while any block in it is pressed, and `cursor` is inherited. So each click
  restyled about 136 elements on the press, and again on the release. The
  cursor now follows `data-panning`, which `board.ts` sets while a press on
  empty space pans. The release restyles nothing now. A Shift-drag lasso
  keeps the open hand; before, it showed the closed one, since the board
  was `:active`.
- **A click woke every part on the board.** UI SDK checks every part that
  follows the whole store on each change. The selection's change ran the
  checks of 78 blocks and 636 ports and handles to find two blocks changed,
  about 2.6 ms of the press's script in Chrome. Blocks now follow the
  selection by their own key, and focus by theirs (`selects` in `board.ts`).
  Ports, handles and lines ignore both, since they never read them. The
  press's script fell to about 0.8 ms there. A block's tab stop reads only
  which block has focus, so it still moves as before.
- **Ports and block controls faded in and out over 120 ms.** The fade ran on
  the main thread in the frames after each click. With the right panel's
  frames on top, it took one of them past a refresh most clicks. They now show
  and hide at once, on hover as well as on selection. Ports keep their grow
  on hover and their colour while connecting.
- **Rules this window can't match restyled a whole block on each hover and
  focus change.** These are Tailwind's `group-*` utilities
  (`.x:is(:where(.group):hover *)`) and UI SDK's Tree focus ring
  (`[data-slot="tree-item"]:focus-visible > [data-slot="tree-label"]`).
  Blink picks what a pseudo-class change restyles by the pseudo-class alone.
  So a block the pointer entered or left, and the two blocks focus moved
  between, each restyled 30–40 elements. Nothing in the whiteboard window has
  a `group` class or a Tree: the pages that use them belong to other windows,
  which share the one style sheet. So `restyle-guards.ts` takes those
  selectors out of this window's style sheets when it opens and as more
  sheets arrive, and keeps the other selectors in the same rules. The
  other windows use `group` classes, so the build now writes Tailwind's
  `group-*` rules the other way round instead, `:where(.group):hover .x`
  (`frontend/group-selectors.ts`, whiteboard#56): a hover there restyles
  only the elements with that class. See "Tailwind's group rules" below. In 40
  clicks timed as `board-perf.ts` times them, dropping the fade or these
  rules alone left 11–26 frames over 1.5×, and doing both left 2–5 (main:
  49–50).

What a click costs now, traced in WebView2 (production build; traced times
run a little long). This list and the two checks after it were taken on this
change before whiteboard#52 came into it; the table above is on `c1ddeeb`:

- **The press**, 4.3–5.6 ms in one task:
  - two hit tests, about 1 ms;
  - UI SDK's `pointerdown` (the selection and roving focus), about 1 ms;
  - Wails' `mousedown` read of `--wails-draggable`, which forces the restyle
    of the 28 elements, about 1 ms;
  - the focus change, two restyles of 5–9 elements, under 1 ms;
  - the block's `focus` handler, about 0.5 ms.
  
  Its paint and layers take 1.5–2 ms after it.
- **The hover onto the block**, in the same frame when `board-perf.ts`
  moves, presses and releases together. Wails' `mousemove` read forces a
  restyle of 5–14 elements, about 1 ms. whiteboard#43 measured it at 50–70.
- **The release**, about 0.5 ms, with no restyle.
- **The right panel**, in the frames after. Its transition renders and
  commits in one task of 2–4 ms, then the panel's style and layout take 2–4 ms
  in the next frame. In 240 clicks timed against each press with
  `requestAnimationFrame`, none of the panel's frames went over 1.5×. With the
  CPU profiler on as well as tracing, a few of its tasks ran 7.5–10 ms. Most
  of that was React's commit setting the fields' values (`input.value`), and
  untraced it didn't show.

`--only pan,drag,type` on `main` and on this change, light: the same render
counts and frames within one set's spread.

### Double-clicking into a sticky's text (whiteboard#53)

**The 168 elements were the board's `:active` cursor, not `data-editing`.**
Traced in WebView2 with style invalidation tracking on a build of `main` at
whiteboard#52 (`c1ddeeb`). The press restyles 136 elements: the board takes
`:active`, and `[data-slot="board"]:active { cursor: grabbing }` (board.css)
changes an inherited property. The release takes `:active` off again, and
that restyle waits for the next style read. That read is `editBlock`'s
`elementFromPoint`, in the same task as the `data-editing` change. So
`elementFromPoint` restyled 136 elements for `:active` plus 32 for
`data-editing`, 168 in all. Deleting only that one rule in the page (CSSOM,
same build) gave 33 elements in the double click and no restyle in the press.
whiteboard#51 had already replaced the rule with `[data-panning]`. On `main`
now (`640f90e`), the double click restyles 33 elements, then 6 as focus moves.

The 33 left come from the block's own rules. `[data-slot="board-block"][data-editing]
{ cursor: default }` changes an inherited property on the block, so its 31
elements restyle. The text-field rules (`pointer-events`, `cursor: text`)
restyle the field.

**What the double click spends now**, traced on `640f90e`:
- `editBlock`'s `store.set({ editing })`. UI SDK ran the live attributes of
  every block, port and handle, because `editing` wasn't narrowed. That was
  about a third of the handler's script. **Changed:** blocks follow `editing`
  by their own key (`selects` in `board.ts`), and ports, handles and lines
  ignore it (`ignoresSelection`). Only the block that starts or stops editing
  wakes. Traced, this part fell from 5.0 to 1.2 ms.
- `elementFromPoint`: the 33-element restyle and a hit test.
- `focus()` on the field: the 6-element restyle, focus events, and native
  work that the trace doesn't break down (about 2–3 ms untraced in production).
- Then paint and layers, about 2–3 ms.

**Measured** as whiteboard#52 was: the same Boxes Inc copy, window and
`board-perf-host`, production builds of `board-perf.html`. Each set is three
runs of `--only idle,type --no-profile`, about 150 keys plus the two clicks
into the sticky; the builds are taken in turn. Frames over 2 intervals
(3 or more, 12.5 ms and up), whole run with the clicks:

| Build | Light, by set | Dark, by set | Worst frame in the run | Idle, by set |
| --- | --- | --- | --- | --- |
| `c1ddeeb` (whiteboard#52) | 1, 0 | 1, 0 | 12.5–12.6 ms in 3 of 4 sets | 0 in all |
| `640f90e` (`main`, whiteboard#51) | 0, 1, 1 | 1, 0, 0 | 12.4–12.5 ms in 4 of 6 sets | 0–1 |
| This change | 0, 0, 0 | 0, 0, 0 | 8.3–8.5 ms in all 6 sets | 0–1 |

The keys alone: 0 over 2 intervals in every set of every build. Script while
typing: 62–70 ms a second on all three builds. In 18 runs on this change no
frame went past 2 intervals; idle, with no input, lost one such frame in 4 of
the same 6 sets. So the whole run sits at the idle floor. On `main` the
double click still costs one 12.5 ms frame in about a third of runs. Two
intervals are 8.4 ms at 238 Hz.

These were taken at 33–44% CPU, with two idle Roblox Studio windows open.
Earlier runs this session were taken at 80–100% CPU (a game and another
program). There every build, `c1ddeeb` too, lost 3–17 frames over 2 intervals
on the keys alone, so those runs aren't in the table. whiteboard#52's 2–5
"whole run" count was on `c1ddeeb`, which measures 0–1 here. Part of it was
the clicks' 168-element restyle (removed by whiteboard#51), part the
computer's load at the time.

Checked in the page: after Escape, after a click outside, and when editing
moves straight from one sticky to another, `data-editing` is on at most one
block. `scripts/board-check.ts` passes (91).

**Measuring again.** `frontend/board-perf.html` (Vite only) opens the
whiteboard window on a board in memory; `frontend/scripts/board-perf.ts`
drives it over the DevTools protocol with synthetic input only, so it never
moves the mouse or takes focus, and prints frame times per action plus where
the main thread's time went. For WebView2, a tiny Wails app opens the page in
a window that can't be activated and lets the mouse through:

```go
app := application.New(application.Options{
	Name: "board-perf-host",
	Windows: application.WindowsOptions{
		WebviewUserDataPath: os.Args[2],
		AdditionalBrowserArgs: []string{"--remote-debugging-port=9339",
			"--disable-features=CalculateNativeWinOcclusion",
			"--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"},
	},
})
app.Window.NewWithOptions(application.WebviewWindowOptions{
	Width: 1400, Height: 900, InitialPosition: application.WindowXY, X: 200, Y: 2000, // below the screens
	URL: os.Args[1], IgnoreMouseEvents: true,
	Windows: application.WindowsWindow{ExStyle: 0x08000000 | 0x80}, // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
})
_ = app.Run()
```

```sh
cd frontend && bunx vite --host 127.0.0.1 --port 47830
host.exe http://127.0.0.1:47830/board-perf.html <profile dir>
bun scripts/board-perf.ts --cdp 9339 --board <copy.toruboard> --no-profile --theme dark
```

In Chrome, start it with `--remote-debugging-port` and its own
`--user-data-dir`, plus `--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding`, and pass that port as `--cdp`. For
production React, build `board-perf.html` with a Vite config that adds it as
`build.rollupOptions.input` and serve it with `vite preview`. Give that
config an absolute `build.outDir` outside `frontend/`, and drop the
`toru-keep-dist-placeholder` plugin from it, since that plugin joins the
root and `outDir` again. With `emptyOutDir`, an empty or wrong `outDir`
empties the folder it names, `frontend/` itself included.

Export the board to `.toruboard` first and measure the file; the page keeps
the board in memory and never touches Toru's store.

`--only select` also prints the frames past each run's first click (the
first opens the panel), which is what "no long frame when selecting" counts,
and how many of them go over 2 refreshes.
`--cpu 4` slows the page with DevTools' CPU throttling, for measuring on a
computer much faster than the one people use. Any Chrome or Edge started with
`--remote-debugging-port=9339` serves as the browser off Windows.

### The drop within 2 refreshes (whiteboard#54)

whiteboard#52 left the drop at one frame of 12.5–29 ms a drag at 238 Hz (3
to 7 intervals). Traced in WebView2, a drop ran as one task: the board's
root rendered twice, UI SDK checked every part once the board's new options
were set, and its drag end (`onEnd`, `setBoxes`, port points) ran. Then
about 18–39 elements restyled.

**Why the root rendered twice.** The board handed the drop to the window
(`onBlocksChange`), and the window rendered the board with the new blocks.
Then Go answered with the same blocks, stamped with "last changed by". The
window made new block objects for them and new props for the board, so the
board rendered a second time. Each render handed UI SDK new options, and UI
SDK checked all 78 blocks and 636 ports and handles on Boxes Inc to find the
one block that moved.

**What changed:**

- **Go's answer to a drop hands the board nothing new** (`live.ts`). An
  edit is stamped with its source ("last changed by", and "made by" on a new
  block) as it goes to Go, so Go's answer brings back the block the window
  already has. A view that draws the same as the one shown keeps its
  objects, and the copy's blocks are made again only when the copy changes,
  not on each edit laid over it.
- **The board renders only when its props change** (`BoardView.tsx`:
  `Board` is memoized, and `routes/Whiteboard.tsx` keeps its handlers and
  the controls over it steady). The board's root is on the steady handle, like
  its blocks and lines since whiteboard#50, and draws the blocks and lines
  from its props. On the previewing handle, the context it gave its parts
  changed on each change, and React walked every part under the board to
  find the few that read it.
- **A change to the blocks wakes only the blocks it changes** (`selects` in
  `board.ts`). This covers a block's own entry, the blocks being moved and
  the block being resized. Ports and resize handles ignore the blocks and
  lines entirely, since they read neither. Before, each pointer move and the
  drop checked all 78 blocks, and the drop checked all 636 ports and handles
  twice.
- **The right panel follows the drop a moment later** (`useDeferredValue`
  in `routes/Whiteboard.tsx`). After a drop, the panel only rewrites the
  block's X and Y, and React now does that after the drop's frame.

A drop now renders the board once, 1 block item, 2 blocks and 12 ports and
handles (`board-perf.ts` prints a `boards` count now too).

**The drop's own task, traced** (`Tracing.start` in WebView2, production
build, the Boxes Inc copy; each trace a fresh page, so each drop is the
page's first; the 1st, 2nd and 3rd block `board-perf.ts` finds), on `main`
at whiteboard#51 (`640f90e`) and on this change:

| Build | Theme | Drop task, three blocks | Script in it |
| --- | --- | --- | --- |
| `main` (`640f90e`) | light | 11.3, 10.9, 16.4 ms | 8.3–11.9 ms |
| `main` (`640f90e`) | dark | 15.7, 12.7, 12.6 ms | 9.1–12.1 ms |
| This change | light | 8.5, 5.4, 7.2 ms | 3.0–4.9 ms |
| This change | dark | 6.6, 5.6, 7.1 ms | 3.2–4.3 ms |

Style in the drop is 0.5–1.5 ms (18 elements, or 39 when the block has
lines) and layout under 0.5 ms, on both builds. whiteboard#52 saw about 168 elements restyle
as the block stopped dragging. On `main` at whiteboard#51 that is already 18–39, so
the rule changes in whiteboard#51 most likely took the rest out; this card
changes no styles. Tracing adds to every task, so untraced
tasks run shorter.

**Frames** (`bun scripts/board-perf.ts --cdp 9339 --url <build> --board
<copy> --only drag --runs 5 --no-profile --theme light|dark`), taken on
2026-11-28 with the 238 Hz screen off, so the window ran at 145 Hz (6.9 ms a
frame) on a 144 Hz screen:

| Build | Theme | The drop, five drags |
| --- | --- | --- |
| `main` (`640f90e`) | light | 7.1, 7.1, 7.1, 7.0, 7.1 ms (1 interval each) |
| `main` (`640f90e`) | dark | 7.1, 7.1, 13.9, 7.0, 7.1 ms (1, 1, 2, 1, 1) |
| This change | light | 7.1 ms each (1 interval each) |
| This change | dark | 7.0–7.1 ms (1 interval each) |

At 145 Hz both builds drop within 2 intervals, so this doesn't separate
them; the trace does. At 238 Hz two intervals are 8.4 ms. Main's 11–16 ms
task can't fit, and this change's 5.4–8.5 ms does on all but the page's
first drop in light, which is on the edge.

**Measured again on `main` with this change (whiteboard#58).** The card
was to take the frames at 238 Hz, but on 2026-11-28 the 238 Hz ultrawide
was not on as a desktop screen (Windows listed it as not present), so the
window again ran at 145 Hz (6.9 ms a frame) on a 144 Hz screen. The
production build of `board-perf.html` at `9f1a537`, the same Boxes Inc copy
(63 blocks, 15 links, 15 ink strokes), window 1384×861 at 1×, CPU at
26–49% (other work on the computer):

| Run | Theme | The drop, five drags |
| --- | --- | --- |
| First set | light | 7.0, 7.0, 7.1, 7.1, 7.1 ms (1 interval each) |
| Second set | dark | 7.0, 7.1, 7.1, 7.1, 7.1 ms (1 interval each) |
| Third set | light | 7.1, 7.1, 7.0, 7.1, 7.1 ms (1 interval each) |

Every drop, the page's first in light included, fits in one 145 Hz interval,
and no frame in the second and third sets went over 2 intervals. The first light set had one long
frame (41.6 ms) during its first drag, before the drop. This
does not show the drop at 238 Hz: that still needs the ultrawide on at 240 Hz
and `bun scripts/board-perf.ts --only drag --runs 5 --no-profile` in light
and dark. Whether the page's first drop in light still takes 3 intervals
there is open.

### Tailwind's group rules, in every window (whiteboard#56)

Tailwind v4 builds `group-hover:x` as `.x:is(:where(.group):hover *)`. Blink
picks what a hover or focus change restyles by the pseudo-class, and this
rule's subject inside `:is()` is `*`, so every `group` element that was
hovered, focused or left had its whole subtree restyled. The whiteboard
window takes these rules out (whiteboard#51); the editor, the timeline, the
library browsers and the main window use them.

- **The rewrite.** `frontend/group-selectors.ts` is a PostCSS step in both
  Vite configs (`css.postcss`), after Tailwind. It writes each group variant
  the other way round, `:where(.group):hover .x`: the same meaning and the
  same specificity, and Blink restyles only descendants with class `x`.
  Named groups (`group/edge`) work the same. In the dev server Tailwind's
  rules are still nested (`&:is(…)`), and those become `:where(.group):hover &`.
- **Stacked variants.** `group-enabled:group-hover:x` is
  `.x:is(G1 *):is(G2 *)`: an ancestor matching each, in either order or the
  same one. The groups on a pointer or focus state go in front and the
  others stay where they were: `:where(.group):hover .x:is(:where(.group):enabled *)`,
  the same meaning and specificity. Only a change of `:enabled` (rare) still
  restyles a subtree. With several pointer or focus groups stacked, it's the
  list of every way they can sit on one line of ancestors
  (`G1 G2 .x, G2 G1 .x, G1G2 .x`). The list would do for the first kind too,
  but Blink restyles the hovered element itself whenever a group compound
  sits above the hovered one, even where nothing changes (a disabled effect
  tile: 5 elements restyled over 10 hovers became 62).
- **Checked by** `bun run test:group-selectors`: no rule left with a hover
  or focus state in a subtree-wide `:is()`, in the build or the dev server;
  and, in Chrome or Edge, each old and new selector matches the same
  elements of random trees and wins the cascade the same (a wrong order for
  stacked variants is caught).
- **Measured by** `bun scripts/hover-trace.ts` (headless Chrome, style
  invalidation tracking, the same hovers with and without the rewrite, on
  the dev server and a production build) on `hover-trace.html`, the editor's
  timeline and library browsers on a sample project, and on the main
  window's Whiteboards page. Whole-subtree invalidations went from 147 to 0
  and from 15 to 0. On the editor page the elements restyled stayed at 484,
  the same for each kind of group hovered (effect, filter and transition
  tiles, trim edges): those have few children, and Blink restyled as many
  of them either way. Only how they were invalidated changed. On the Whiteboards page they fell from about 1,150 to about 850;
  hovering a board card restyles 88 elements over 5 hovers, from about 260.
  With `--looks` it forces each group look (hover, focus-visible,
  focus-within, a named group, a stacked variant on an enabled and a
  disabled tile) and finds every computed property of each element and its
  descendants the same before and after.

### The wheel zooms, smoothly (whiteboard#62)

The plain mouse wheel zooms toward the cursor, as Miro's does, and the zoom
glides instead of jumping a step a notch. `frontend/src/whiteboard/wheel-zoom.ts`
is the board root's wheel handler, in place of UI SDK's `viewport.wheel`
(which pans unless Ctrl is held).

| Input | What it does now | Before |
| --- | --- | --- |
| Wheel up or down | Zooms in or out at the cursor, 1.22× a notch (100 px), gliding | Panned up and down |
| Ctrl and the wheel | The same as the plain wheel: 1.22× a notch, gliding | Zoomed 1.65× a notch, in one jump |
| Touchpad pinch (reaches the page as Ctrl and small wheel steps) | Zooms with the fingers: each step is 100 × the log of the fingers' scale, eased over a few frames | Zoomed with the fingers, at once |
| Shift and the wheel | Pans sideways, at once | Panned sideways where Chromium sends it as `deltaX` (a real wheel on Windows), else up and down |
| A sideways wheel (tilt wheel), or a touchpad moved mostly sideways | Pans sideways, at once | Panned sideways |
| Touchpad two-finger scroll up or down | Zooms, like the wheel | Panned up and down |

**Why a touchpad's two-finger scroll zooms.** Windows sends it to WebView2 as
ordinary wheel events. Nothing on them tells them apart from a
high-resolution mouse wheel's: no flag, the same `deltaMode`, the same small
steps. So two fingers up and down zoom at the cursor, smoothly, since the small
steps add up the same way. The dominant axis of each event decides: mostly
sideways pans sideways, mostly up or down zooms. Panning with a touchpad is now a
drag on empty space, two fingers sideways, or Shift and two fingers. Miro gives a choice between mouse and
touchpad for this; the board has it too (below, whiteboard#63).

**Mouse or Touchpad (whiteboard#63).** Since the two can't be told apart, the
toolbar has a switch beside Light/Dark: a mouse icon (Mouse: the wheel zooms,
as above; the default) and a touchpad icon (Touchpad: a two-finger scroll pans
both ways at once, as UI SDK's `viewport.wheel` did before whiteboard#62, and
a pinch still zooms with the fingers). Shift and the wheel pan sideways in
both. `frontend/src/whiteboard/wheel-mode.ts` keeps the choice in the window's
localStorage (`toru.whiteboard.wheel`), like the drawing bar's tool and pen, so
every board and the next session open with it; the wheel handler reads it on
each event, so a switch takes effect at once, and another open board window
follows it through the storage event.

**How it glides.** Each wheel event moves a target zoom, kept as a
logarithm so a notch in and a notch out cancel. Each animation frame, the
zoom closes the same share of the gap to the target per millisecond (a
40 ms time constant: 95% of a notch within about 120 ms, about 30 frames at
238 Hz). Each frame zooms at the latest cursor point, through `zoomTo`, so the
board point under the cursor stays under it while it glides, and also after
the cursor moves.

- **No overshoot.** The easing only ever closes the gap, so it never passes
  the target. The target stays within 10%–400%, so spinning past a bound builds
  up nothing: one notch back moves at once.
- **Fast spins build up.** Notches during a glide add to its target. The
  target runs at most 4× ahead of the zoom on screen, so a frantic spin
  stops soon after the wheel does.
- **Small steps** (high-resolution wheels, touchpads) add up the same way:
  20 steps of 5 px reach the same 1.22× as one notch, in moves of under 0.4%
  a frame.
- **Something else wins.** If Fit, a zoom key or an agent changes the zoom
  during a glide, the glide stops there. A pan during a glide (a drag, or
  whiteboard#60's middle drag) is kept.
- One wheel event moves the zoom by at most a notch, so a Ctrl notch (whose
  pixels count 5× for the pinch's sake) zooms as much as a plain one.
- **The wheel during a drag pan.** A mouse or pen drag that pans (a middle
  drag, a left drag with Space held, a left drag on empty space) pans by each
  move's distance and keeps the zoom as it is (`dragPan` in `board.ts`).
  UI SDK's `viewport.pointerdown`, which these used before, pans from the
  viewport at the press, zoom and all. With it, the wheel during a drag
  zoomed and the next move snapped the zoom back to where the drag began.
  Touch keeps UI SDK's, for its two-finger pinch.

**Checked by** `bun run test:wheel-zoom` (`scripts/wheel-zoom-check.ts`, the
glide frame by frame on a 238 Hz clock of its own, and both wheel modes and
that the choice is saved, 39 checks),
`bun run test:board` (the wheel on the mounted board in happy-dom, in both
modes),
`bun run test:wheel-together` (`scripts/wheel-together-check.ts`, 32 checks:
a middle drag, a Space drag and a left drag on empty space during a glide,
the wheel during a drag, the wheel over the Space hand, and the dot grid frame
by frame through a glide from 100% to 10% and back), and
`bun scripts/board-wheel-live.ts --cdp 9339 --url <build> --board <copy>`. That last one runs the same wheel
events inside the real page in WebView2 (Chromium 157), sent over the DevTools
protocol, with the camera read from the world element every frame, 20 checks. A notch glided over 46 frames at
238 Hz. The board point under the cursor strayed at most 0.004 px. Six notches
12 ms apart built up to 3.32× with no frame past the end. 5 px steps moved
under 0.4% a frame. Ctrl zoomed and Shift panned only sideways. After whiteboard#60 and #61
came in, 30 checks: the wheel during a middle drag zoomed a notch and the
drag went on panning by its next move, with Space held the wheel zoomed and
a Space drag panned, and over 592 frames of a glide from 245% to 10% and back
every frame's dot grid was the one for its zoom, never under 12 px apart, with
no dot changing faster than its fade. A Shift wheel sent over the protocol reaches the page as `deltaY`
with `shiftKey`, while Chromium turns a real one on Windows into `deltaX`:
both pan sideways.

**Frames** (`bun scripts/board-perf.ts --cdp 9339 --url <build> --board <copy>
--runs 3 --no-profile --theme light|dark`), in WebView2 on DESKTOP-STEPHEN on
2026-11-28, with the ultrawide on at 238 Hz (4.20 ms a frame; two intervals are 8.4 ms). The
`board-perf-host` window, 1384×861 at 1×. Production builds of `board-perf.html`:
`main` at whiteboard#58 (`2f91274`) and this change. The same Boxes Inc copy
(63 blocks, 15 links, 15 ink strokes). CPU at 66–100%, from other work on the
computer. The actions in `board-perf.ts` are new or changed here:

- `zoom`: the plain wheel, a notch every 40 ms, six in then six out
- `spin`: fast spins of eight notches 12 ms apart
- `fine`: 5 px steps every 8 ms
- `pinch`: Ctrl and 4 px steps every 8 ms
- `scroll`: Shift and the wheel

| Action | Build | Light | Dark |
| --- | --- | --- | --- |
| Wheel notches (`zoom`) | This change | 237 fps, p99 8.3 ms, worst 12.5 ms, 1 of 2,005 frames over 2 intervals | 235 fps, p99 8.3 ms, worst 37.6 ms, 5 of 2,008 |
| Fast spins (`spin`) | This change | 236 fps, p99 8.3 ms, worst 12.5 ms, 2 of 2,133 | 237 fps, p99 8.3 ms, worst 8.5 ms, 0 of 2,168 |
| Small steps (`fine`) | This change | 236 fps, p99 8.3 ms, worst 8.5 ms, 0 of 1,992 | 233 fps, p99 8.4 ms, worst 12.4 ms, 2 of 1,970 |
| Pinch (`pinch`) | This change | 237 fps, p99 8.3 ms, worst 16.7 ms, 2 of 1,998 | 236 fps, p99 8.3 ms, worst 16.7 ms, 5 of 1,997 |
| Pinch (`pinch`) | `main` | 239 fps, p99 4.3 ms, worst 25.1 ms, 1 of 2,014 | 240 fps, p99 4.4 ms, worst 8.4 ms, 0 of 2,019 |
| Shift and the wheel (`scroll`) | This change | 239 fps, p99 4.3 ms, worst 8.4 ms, 0 of 2,014 | 238 fps, p99 4.3 ms, worst 12.6 ms, 3 of 2,008 |
| No input (`idle`) | This change | 240 fps, worst 4.5 ms, 0 of 2,033 | |

The median frame is 4.20 ms in every row: one refresh. 98.6–99.0% of the
glide's frames fit in one interval and 99.75–100% in two.

The few frames over two came and went with the computer's load. In
five pinch runs each, taken one after another, `main` had 6 of 3,364 frames
over 2 intervals and this change 2 of 3,330, then 6 of 3,333. So these runs
don't separate the builds, and the cause is not the glide.

**Again after whiteboard#60 and #61 came in** (the dot grid draws up to four
layers on each zoom frame now), the same window, 238 Hz, CPU at 79–82%, three
runs each:

| Action | Light | Dark |
| --- | --- | --- |
| Wheel notches (`zoom`) | 236 fps, worst 8.4 ms, 0 of 2,009 over 2 intervals | 239 fps, worst 8.3 ms, 0 of 2,025 |
| Fast spins (`spin`) | 235 fps, worst 8.4 ms, 0 of 2,129 | 237 fps, worst 12.5 ms, 1 of 2,097 |
| Small steps (`fine`) | 234 fps, worst 12.5 ms, 1 of 1,971 | 238 fps, worst 8.4 ms, 0 of 2,011 |
| No input (`idle`) | 240 fps, worst 12.6 ms, 1 of 2,026 | 239 fps, worst 16.7 ms, 2 of 2,023 |

A glide zooms on every frame, where `main`'s Ctrl and the wheel jumped once
an event: about 1,200 zoom frames in 5 s of notches, against about 125. Per
zoom frame it does the same work: about 0.7 ms of script (UI SDK writing the
world's transform and the dot grid), 0.15 ms of style and 0.1 ms of layout
(the zoom percentage), then paint.

Traced (`Tracing` over the DevTools protocol, 5 s of notches every 40 ms),
the longest main-thread tasks were 6–8.4 ms frames, almost all in Blink's
paint: cull rects, paint and layerizing the scaled world. That is the cost of a
zoom step on a full board on `main` too.

Making the world its own compositor layer while it zooms
(`will-change: transform`) was tried in whiteboard#64, below: it blurs text
and costs more frames than it saves, so it isn't built.

### A compositor layer while the zoom glides: tried, not built (whiteboard#64)

**What was tried.** The glide in `wheel-zoom.ts` told the board when it
started and ended, and the board put `data-zooming` on its world while it
glided, with `will-change: transform` on `[data-slot="board-world"][data-zooming]`.
So the world was its own compositor layer for the glide only, and an ordinary
part of the page between glides. The change is taken out again; what stays is
`board-perf.ts`'s new `notch` action (single notches 400 ms apart, so each is
its own glide and a cost at a glide's start or end counts once a notch).

**It blurs text.** Chromium draws a `will-change: transform` layer at the
scale it had when it became a layer and stretches that while the transform
changes. Pictures in WebView2 (DESKTOP-STEPHEN, the Boxes Inc copy, both
themes), taken over the DevTools protocol 60, 150 and 300 ms into a glide and
once it settled, `main` and the change side by side:

- Zooming in from the fit (29%), ten notches 12 ms apart: the change's
  text is soft, stretched from a smaller raster, where `main`'s is sharp at
  every frame. In dark the two builds were at matching zooms (113–214%) and
  the softness is plain at 60 ms and mild after. In light the change's glide
  ran behind `main`'s (95/139/176% against 117/170/214%) and landed at 177%
  where `main` reached 216%, seen once and not explained; there the text is
  grey and soft. At four notches from 100% (to 210%) the same, milder.
- Zooming out from 150%, six notches: the change's text is thin and jagged
  (shrunk from the 150% raster) until the glide lands.
- Once the glide ends and the layer comes off, the text is drawn sharp again,
  the same as `main`'s.

**It doesn't save main-thread time.** Traced (`Tracing` over the DevTools
protocol, 5 s, light), totals on the renderer's main thread:

| 5 s of | Build | Paint | Layerize | Paint phase in all | Raster (worker threads) | Main-thread tasks over 6 ms |
| --- | --- | --- | --- | --- | --- | --- |
| Notches every 40 ms (one long glide) | `main` | 1,595 ms | 881 ms | 1,998 ms | 2,114 ms | about 17 |
| Notches every 40 ms | The change | 228 ms | 1,955 ms | 2,190 ms | 79 ms | 5 |
| Notches every 400 ms (a glide each) | `main` | 837 ms | 514 ms | 1,074 ms | 992 ms | 0 |
| Notches every 400 ms | The change | 206 ms | 1,056 ms | 1,255 ms | 70 ms | 12 |

(Tasks are counted once each, one run of each.)
Paint and raster nearly vanish, but Blink layerizes the page (decides its
compositor layers again) on every zoom frame, at about 1.5 ms a frame against
0.7 ms on `main`: the paint phase as a whole costs as much as before. It is
not the repaints around the world: freezing the dot grid and the zoom
percentage as well (so nothing repaints at all) left Layerize at 1,834 ms in
5 s. So the transform the glide writes each frame (`transform:
translate(...) scale(...)` in the world's style) itself makes Blink
layerize again; why Chromium doesn't hand that change straight to the
compositor wasn't traced.

With notches spaced out, there is about one main-thread task of 6–8 ms a
glide (11–12 tasks in 5 s of about 12 notches), mostly paint and layerizing,
around the layer coming on or off. `main` had none.

**Frames** (`bun scripts/board-perf.ts --cdp 9339 --url <build> --board <copy>
--only zoom,spin,notch,fine,pinch --runs 3 --no-profile --theme light|dark`),
WebView2 157 on DESKTOP-STEPHEN on 2026-11-28, the ultrawide at 238 Hz (4.20 ms
a frame; two intervals are 8.4 ms), the `board-perf-host` window 1384×861 at
1×, production builds of `board-perf.html`: `main` at whiteboard#62
(`5d112d2`) and the change. The Boxes Inc copy (63 blocks, 15 links, 15 ink
strokes). Two sets, `main` and the change taken in turn, CPU at 37–77% from
other work on the computer. Frames over 2 intervals, of about 2,000–2,270
an action; worst frame in brackets:

| Action | `main`, light | The change, light | `main`, dark | The change, dark |
| --- | --- | --- | --- | --- |
| Wheel notches (`zoom`) | 1, 0 (12.5, 8.4 ms) | 4, 3 (20.9, 29.1 ms) | 2, 0 (20.7, 8.4 ms) | 3, 3 (21.0, 20.9 ms) |
| Fast spins (`spin`) | 1, 0 (12.5, 8.5 ms) | 6, 6 (16.7, 20.8 ms) | 0, 0 (8.5, 8.4 ms) | 6, 4 (16.7, 12.6 ms) |
| Single notches (`notch`) | 0, 0 (8.4, 8.4 ms) | 3, 3 (16.7, 16.6 ms) | 0, 0 (8.4, 8.6 ms) | 2, 4 (12.5, 16.7 ms) |
| Small steps (`fine`) | 0, 0 (8.7, 8.5 ms) | 3, 3 (16.7, 16.6 ms) | 0, 0 (8.4, 8.4 ms) | 3, 3 (16.7, 20.9 ms) |
| Pinch (`pinch`) | 0, 0 (8.5, 8.4 ms) | 1, 1 (16.7, 12.5 ms) | 0, 0 (8.4, 8.4 ms) | 1, 1 (12.5, 16.6 ms) |

The median frame is 4.20 ms in every run of both: one refresh. Unlike the
earlier cards' runs, this one separates the builds: `main` holds an action
within 2 refreshes in 17 of 20 sets (4 frames over in all, all in the first
set), the change misses in all 20, with 1–6 frames of 12.5–29 ms a set:
about one a run of 5 s, whether the run is one long glide (`zoom`) or a
dozen short ones (`notch`). Their cause wasn't traced; the traced tasks
above are 6–8 ms, under two refreshes, so they don't name them.

**What's left on `main`.** In these runs `main` went over 2 refreshes 4
times in about 20,000 zoom frames, all in one set; those 4 frames weren't
traced and are unnamed. Traced, its zoom frames' main-thread tasks reach
about 7 ms and no more, almost all Blink's paint of the scaled world (cull
rects, paint, then layerizing it). An untested idea for taking that off the
main thread: run the glide as an animation of the world's transform on the
compositor thread. Any layer drawn once and scaled would blur text the same
way, so it isn't built.

### The dot grid steps up as you zoom out (whiteboard#61)

Before, the dots were one every 24 board units at every zoom, so zoomed out
they bunched up: 7 px apart at 30%, 2.4 px at 10%, a grey wash. Now the grid
works as tldraw, Figma and Miro do (`dotLevel` and `dotBackground` in
`whiteboard/board.ts`):

- **Levels.** From 100% up every 24-unit dot shows. Zooming out from 100%
  to 50%, every other dot fades out, leaving every 2nd (48 units); from 50%
  to 25% every other of those fades, leaving every 4th; and so on. Each
  level's dots are a subset of the finer ones, so a dot never moves.
- **Never under 12 px.** The finest dots shown (`fine`) are at least 12 px
  apart on screen (`dotMinGap`). Between 12 and 24 px they fade in
  (smoothstep), and every 2nd of them, the coarse grid, shows in full. At 24
  px every dot is in full, which is exactly what the next level shows with its
  own fine dots at 0, so stepping from one level to the next changes nothing
  on screen: no pop.
- **Same size and colour.** Each dot is 1 px across on screen at every zoom,
  in the theme's `--board-dot`. While fine dots fade the background is four
  layers, the coarse grid in full and three layers of the fine dots between
  its dots at their strength (`color-mix` of `--board-dot`), so no dot is
  drawn twice. With fine dots in full it is one layer, as before.
- **Cost.** Background image, size and position are set on the board alone
  and aren't inherited, as whiteboard#43 left them. The strength is rounded to
  1/64, so a pan keeps the same image string; only a zoom changes it.
- The grid doesn't fade out at the farthest zoom (10%): there every 16th dot
  shows in full, 38.4 px apart, and every 8th between them at about two
  thirds strength, 19.2 px apart.

**Snap to grid keeps the 24-unit grid.** Every dot on screen is on it, so a
block snapped to 24 lines up with the dots and with blocks placed at any other
zoom. Snapping to the dots shown would make a block's place depend on the
zoom it was dragged at: zoomed out to 10% a drag would jump in 192-unit
steps, and blocks laid out at 100% would no longer line up with blocks moved
at 30%. At 10% a 24-unit step is 2.4 px on screen, finer than a pointer moves.

**Checked** by `bun scripts/board-check.ts` (the levels from 400% to 10% in
0.1% steps: shown dots never under 12 px, every level 24 × 2ⁿ, and no dot's
strength changes by more than 2% between steps; the layers, positions and
1 px size), and in WebView2 on DESKTOP-STEPHEN on the Boxes Inc copy:
screenshots at 100%, 50%, 30%, 15% and 10% in both themes, and a sweep from
200% to 10% in 1% steps, main against this change. In the sweep the smallest
gap between clearly visible dots is 17 px on this change and 3 px on main.
The dots' total ink in a patch of board drops by about 30% for a few steps
just under each level's hand-over (100%, 50%, 25%, 12.5%, where the tile
crosses 24 px). Enlarged, the same dots stay in the same places at the same
peak contrast; only each dot's pixels change shape, from a "+" centred on a
pixel to a 2×2 blob, as the browser rasterises a dot on a tile just under 24
px. Main does exactly the same at 100% (258 to 198 in a dot's 3×3 ink, against
271 to 198 here at 50%), where nothing changes level, so it is not a level
popping.

**Frames.** Measured as the whiteboard cards were: WebView2 on
DESKTOP-STEPHEN in the `board-perf-host` window, 1384×861 at 1×, the 238 Hz
screen on (4.2 ms a frame, so two intervals are 8.4 ms), production builds of
`board-perf.html`, the Boxes Inc copy (63 blocks, 15 links, 15 ink strokes),
CPU at 82–87% from other work on the computer. `bun scripts/board-perf.ts
--only idle,pan,scroll,zoom --no-profile`, three runs a set, two sets of each
build in each theme, `main` (`2f91274`) and this change taken in turn. The
board opens fitted at 29%, where this change draws the four layers, so pan
and scroll measure the new path; the zoom action's wheel sweeps 10% to 400%
and back, through every level. A new `--zoom` option opens the board at a
zoom of choice instead of the fit.

| Action | `main`, light | This change, light | `main`, dark | This change, dark |
| --- | --- | --- | --- | --- |
| Pan | 239–240 fps, p95 4.3 ms, worst 8.3–12.4 ms, 0–1 over 2 intervals | 239–240 fps, p95 4.3 ms, worst 8.4–12.5 ms, 0–1 | 239–240 fps, p95 4.3 ms, worst 12.5–20.8 ms, 1–2 | 239–240 fps, p95 4.3 ms, worst 8.4–12.5 ms, 0–1 |
| Scroll | 239–240 fps, p95 4.3 ms, worst 8.5–12.5 ms, 0–1 | 239–240 fps, p95 4.3 ms, worst 8.4 ms, 0 | 239–240 fps, p95 4.3 ms, worst 8.3–12.4 ms, 0–1 | 238–239 fps, p95 4.3 ms, worst 8.4–12.5 ms, 0–1 |
| Zoom | 240 fps, p95 4.3 ms, worst 8.3–12.5 ms, 0–1 | 238–240 fps, p95 4.3 ms, worst 8.4–16.8 ms, 0–2 | 237–240 fps, p95 4.3 ms, worst 8.4–33.2 ms, 0–5 | 240 fps, p95 4.3 ms, worst 8.4–12.4 ms, 0–1 |
| Idle (no input) | worst 16.6 ms, 1 over 2 intervals | worst 12.5–12.7 ms, 1–2 | worst 12.6 ms, 1–2 | worst 12.5–12.6 ms, 1–2 |

Main thread a second, the same on both builds: pan 118–137 ms script and
31–39 ms style, scroll 72–85 ms and 17–19 ms, zoom 27–38 ms and 4–6 ms. The
odd frame over 2 intervals comes as often idle as in any action, on both
builds. With the CPU slowed 4× (`--cpu 4`, light, two runs of each in turn)
both builds drop frames and vary run to run: pan 67–87 fps on `main`, 88–103
on this change; zoom 153–156 and 159–185. Painting four layers of dots
instead of one costs nothing these runs can see.

### Middle-drag and Space pan, like Figma, tldraw and Miro (whiteboard#60)

- **What was wrong.** A middle press on a block did nothing the board
  handled, so the browser's default ran: it focused the block, and the
  block's focus handler (which pans to show a block focused from the
  keyboard) moved the camera to it. Lines and ports stopped the press too.
  Holding Space toggled the focused block's selection on every key repeat.
- **Middle press** (`bindPan` in `board.ts`): taken in the window's capture
  phase, before any block, line, port or tool sees it, when it lands on the
  board's world, a surface over it, or the board. It pans from where it was
  pressed with the grabbing cursor, and its defaults (focus, autoscroll,
  auxclick) are stopped, so nothing is focused, selected, moved or drawn,
  and a block being edited keeps editing. Presses on the toolbars and
  panels over the board are left alone.
- **Space** shows the board's `hand` part, an element always in the page
  (putting one in restyles the board) and hidden until Space is held. It lies
  over the tool and pen surfaces with a grab cursor, and a left drag on it
  pans. The tool itself never changes, so letting go puts it back; key
  repeat and the release leave the selection alone. A tap of Space on a
  focused block (let go with no repeat and no press) still selects it, now
  on the release. The window losing focus drops the hand.
- **Space stays a space** in any text field, while a block's text is being
  edited, and on buttons and other controls (a tick in a block, the zoom
  buttons), which keep Space as their press.
- **Checks:** `bun run test:pan` (happy-dom, synthetic events) and
  `bun run test:pan-live` (board-perf.html in headless Edge or Chrome,
  driven by the DevTools protocol's mouse and key input, so the browser's
  own focus, autoscroll and typing run; nothing shows on screen).

## 6. Build, split into cards

In order. Cards 1 and 2 start when this plan is done; the rest wait on the
card named.

| # | Card | Waits for |
| --- | --- | --- |
| 1 | Whiteboard window and Toru's UI SDK theme | — |
| 2 | Board document and store in Go | — |
| 3 | Board canvas: pan, zoom, select, move, resize, connect | 1 |
| 4 | Block catalog v1 | 3 |
| 5 | Freehand ink block | 3 |
| 6 | Board commands for agents over MCP | 2 |
| 7 | Live board: window and Go in sync, undo, who-did-what | 4 |
| 8 | Export and import | 7 |
| 9 | Whiteboards page, tray entry and Send to whiteboard | 7 |
| 10 | Brainstorm templates and auto-layout | 6 |
| 11 | Shared boards between Toru installs (built, whiteboard#13) | Stephen |

Not built in this plan: agent-sent markup or custom code at runtime, SVG
export, a light theme, an MCP port on the network.
