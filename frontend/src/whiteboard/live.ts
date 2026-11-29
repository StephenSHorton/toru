// The live board (docs/whiteboard.md, section 2): the board window and Go's
// board store kept in sync both ways.
//
// Go owns the board. The window keeps a copy (`doc`) at a rev, and every
// change, the person's, an agent's, an undo, comes back from Go as one op
// with the rev it made. `receive` applies each op exactly once and in rev
// order: an op at or below the copy's rev is one it has (an echo of its own
// change, or an event that came twice), one past a gap waits for the ops
// before it, and a gap that doesn't fill reloads the board.
//
// The person's changes show at once: they're kept as `pending` edits laid
// over the copy, and sent as one op at a time (typing is gathered until a
// pause, so undo takes back words, not letters). An edit stays laid over
// the copy until the copy reaches the rev Go gave it, so an agent's op that
// lands in between never undoes what the person just did on screen. If Go
// refuses an op, its edits are dropped and the board reloads.
//
// Undo and redo are Go's: one history for the person and agents alike.
import { nameLines, type BoardBlock, type BoardBlocks, type BoardLine } from "./board"
import {
  applyOp,
  findItem,
  listKeys,
  sameItem,
  toCanvas,
  toDocItem,
  toDocLink,
  type BoardDoc,
  type BoardOp,
  type DocItem,
  type DocLink,
  type ListKey,
} from "./document"
import { isBuiltin } from "./catalog"
import { libraryType, setBoardTypes } from "./custom-types"
import { merge3 } from "./text-merge"

/** How the window reaches Go's board store. */
type BoardLink = {
  load: (id: string) => Promise<BoardDoc>
  apply: (id: string, op: BoardOp) => Promise<BoardOp>
  /** null when there's nothing to undo. */
  undo: (id: string) => Promise<BoardOp | null>
  redo: (id: string) => Promise<BoardOp | null>
  /** Hears every op applied to the board, from anyone, as Go applied it. */
  subscribe: (id: string, onOp: (op: BoardOp) => void) => () => void
}

type View = { blocks: BoardBlocks; lines: BoardLine[] }

/**
 * Fields to set on one document item, by its id (LiveBoard.update).
 * `textBase` isn't a field: for typed text, what each was typed on
 * (BoardOp.textBase), so the board merges it.
 */
type DocPatch = { id: string; textBase?: Record<string, string>; [field: string]: unknown }

type LiveState = {
  /** The board as Go has it, at `doc.rev`; null until it loads. */
  doc: BoardDoc | null
  /** What the canvas shows: the copy with the person's pending edits laid over it. */
  view: View
  /** The last thing that went wrong, for the window to show. */
  error: string | null
}

type Pending = {
  kind: "block" | "line"
  /** The edit; null when it removes the block or line. */
  value: BoardBlock | BoardLine | null
  source: string
  /** Counts edits to this id, so a send or an ack only clears the edit it carried. */
  seq: number
  /** The seq last sent, and the rev Go gave the op that carried it. */
  sentSeq?: number
  ackRev?: number
  /**
   * A block's texts as the copy had them when the person typed on them
   * (textFields): the base its typed texts are a change from. When a change
   * lands under the typing, what it changed is merged into the typing and
   * the base moves on (rebase), so the person keeps their letters and sees
   * the other's; the base goes to Go with the edit (BoardOp.textBase).
   */
  bases?: Record<string, string>
  /** The texts last sent, while Go hasn't answered: the base once it has. */
  sent?: Record<string, string>
  /**
   * The fields the person typed in. Only these merge; a field the edit left
   * as its base keeps the board's, and any other field it changed (a colour)
   * is the person's, as before.
   */
  typed?: string[]
}

/** Someone else's text being typed, laid over a block until it lands: field → text. */
type Drafts = Map<string, Record<string, string>>

/** A text in a block that merged with a change under it, for the window to keep the caret where it was. */
type Rebased = { id: string; field: string; before: string; after: string }

type LiveOptions = {
  /** How long a gap in revs may wait for its ops before the board reloads. */
  gapMs?: number
  /** How long typing waits for a pause before it's sent. */
  typingMs?: number
}

const emptyView: View = { blocks: {}, lines: [] }

/** How long after a block last showed someone else's typing its texts stay theirs (undrafted). */
const draftLingerMs = 5000

class LiveBoard {
  readonly id: string
  private link: BoardLink
  private opts: Required<LiveOptions>
  private doc: BoardDoc | null = null
  private pending = new Map<string, Pending>()
  private seq = 0
  private buffered = new Map<number, BoardOp>()
  private gapTimer: ReturnType<typeof setTimeout> | null = null
  private typingTimer: ReturnType<typeof setTimeout> | null = null
  private flushQueued = false
  private chain: Promise<void> = Promise.resolve()
  private off: (() => void) | null = null
  private listeners = new Set<() => void>()
  private state: LiveState = { doc: null, view: emptyView, error: null }
  private stopped = false
  // Canvas blocks made from document items, so an item Go didn't touch
  // keeps its block (and React doesn't redraw it).
  private made = new WeakMap<DocItem, BoardBlock>()
  // The canvas made from the copy, for the copy it was made from.
  private based: { doc: BoardDoc; blocks: BoardBlocks; lines: BoardLine[] } | null = null
  // Others' typing, shown in their blocks (presence.ts), never sent.
  private drafts: Drafts = new Map()
  // When each block last showed someone else's typing (ms), and in which fields.
  private draftAt = new Map<string, { at: number; fields: Set<string> }>()
  private rebaseListeners = new Set<(r: Rebased) => void>()
  private agentListeners = new Set<(c: AgentChange) => void>()

  constructor(id: string, link: BoardLink, opts: LiveOptions = {}) {
    this.id = id
    this.link = link
    this.opts = { gapMs: opts.gapMs ?? 400, typingMs: opts.typingMs ?? 700 }
  }

  /** Listens first, then loads, so no op falls between the two. Starting again after stop (React's dev mode does) carries on. */
  async start() {
    this.stopped = false
    this.off?.()
    this.off = this.link.subscribe(this.id, (op) => this.receive(op))
    await this.reload()
  }

  stop() {
    this.stopped = true
    this.off?.()
    this.off = null
    if (this.gapTimer) clearTimeout(this.gapTimer)
    if (this.typingTimer) clearTimeout(this.typingTimer)
  }

  // ── for React's useSyncExternalStore ────────────────────────────────
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getState = () => this.state

  /** The board's rev the window has. */
  get rev() {
    return this.doc?.rev ?? -1
  }

  private set(change: Partial<LiveState>) {
    this.state = { ...this.state, ...change }
    for (const l of this.listeners) l()
  }

  /** Lays the pending edits over the copy. */
  private render() {
    if (!this.doc) return
    const base = this.base()
    const blocks: BoardBlocks = { ...base.blocks }
    let lines = base.lines
    // Someone else's typing shows in a block the person isn't changing.
    for (const [id, fields] of this.drafts) {
      const b = blocks[id]
      if (b && !this.pending.has(id)) blocks[id] = withTexts(b, fields)
    }
    for (const [id, p] of this.pending) {
      if (p.kind !== "block") continue
      if (p.value) blocks[id] = p.value as BoardBlock
      else delete blocks[id]
    }
    const editedLines = [...this.pending].filter(([, p]) => p.kind === "line")
    if (editedLines.length) {
      const byId = new Map(lines.map((l) => [l.id, l]))
      for (const [id, p] of editedLines) {
        if (p.value) byId.set(id, p.value as BoardLine)
        else byId.delete(id)
      }
      lines = [...byId.values()]
    }
    const ends = (l: BoardLine) => !!blocks[l.from.slice(0, l.from.lastIndexOf(":"))] && !!blocks[l.to.slice(0, l.to.lastIndexOf(":"))]
    // Named as the canvas names them, so handing them to it changes nothing.
    lines = nameLines(blocks, lines.filter(ends))
    const view = this.same(blocks, lines)
    if (view === this.state.view && this.doc === this.state.doc) return
    this.set({ doc: this.doc, view })
  }

  /**
   * The copy's blocks and lines, as the canvas has them, made again only when
   * the copy changes: an edit lays itself over the same copy, and remaking
   * every block from it then was a tenth of a drop's frame (whiteboard#54).
   */
  private base(): { blocks: BoardBlocks; lines: BoardLine[] } {
    const doc = this.doc!
    if (this.based?.doc === doc) return this.based
    setBoardTypes(doc.types)
    const canvas = toCanvas(doc)
    // Reuse the blocks made for items Go didn't touch.
    const blocks: BoardBlocks = {}
    const itemsById = new Map<string, DocItem>()
    for (const key of listKeys) for (const x of doc[key] as DocItem[]) itemsById.set(x.id, x)
    for (const [id, b] of Object.entries(canvas.blocks)) {
      const item = itemsById.get(id)
      const was = item && this.made.get(item)
      if (was && sameBlock(was, b)) blocks[id] = was
      else {
        blocks[id] = b
        if (item) this.made.set(item, b)
      }
    }
    this.based = { doc, blocks, lines: canvas.lines }
    return this.based
  }

  /**
   * The view for these blocks and lines, keeping what the window shows now
   * wherever they draw the same: a block the board handed over and Go then
   * confirmed keeps the board's object, and a view that changes nothing is
   * the same view. Go's answer to a drop then hands the board nothing new, so
   * the board neither renders nor checks its parts again (whiteboard#54).
   */
  private same(blocks: BoardBlocks, lines: BoardLine[]): View {
    const was = this.state.view
    let kept = Object.keys(blocks).length === Object.keys(was.blocks).length
    for (const [id, b] of Object.entries(blocks)) {
      const old = was.blocks[id]
      if (old && old !== b && sameBlock(old, b)) blocks[id] = old
      if (blocks[id] !== old) kept = false
    }
    const sameLines =
      lines.length === was.lines.length &&
      lines.every((l, i) => {
        const o = was.lines[i]
        return l === o || (l.id === o.id && l.from === o.from && l.to === o.to && l.name === o.name && sameItem(l, o))
      })
    if (kept && sameLines) return was
    return { blocks: kept ? was.blocks : blocks, lines: sameLines ? was.lines : lines }
  }

  // ── Go → window ─────────────────────────────────────────────────────

  /** An op Go applied, from its event or as an answer. Each rev is applied once, in order. */
  receive(op: BoardOp) {
    if (this.stopped) return
    // The board was replaced whole (a copy of a shared board joining or
    // catching up with its host): load it again. Its rev may be 0, which
    // Go leaves out.
    if (op.kind === "reset") {
      this.buffered.clear()
      void this.reload()
      return
    }
    if (op.rev === undefined) return
    if (this.doc && op.rev <= this.doc.rev) return
    this.buffered.set(op.rev, op)
    this.drain()
  }

  private drain() {
    if (!this.doc) return
    let doc = this.doc
    // An agent's changes, for the window to show it at work (presence.ts's AgentStage).
    const agentOps: BoardOp[] = []
    // What the window shows now: an agent's edit made in this window (the
    // live controls) is on screen already, and isn't shown again.
    const before = this.agentListeners.size && this.buffered.has(doc.rev + 1) ? this.state.view.blocks : null
    for (let next = this.buffered.get(doc.rev + 1); next; next = this.buffered.get(doc.rev + 1)) {
      this.buffered.delete(next.rev!)
      doc = applyOp(doc, next)
      if (before && next.source?.startsWith("agent:")) agentOps.push(next)
    }
    for (const rev of this.buffered.keys()) if (rev <= doc.rev) this.buffered.delete(rev)
    const moved = doc !== this.doc
    this.doc = doc
    if (this.buffered.size && !this.gapTimer) {
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null
        if (this.buffered.size) void this.reload()
      }, this.opts.gapMs)
    } else if (!this.buffered.size && this.gapTimer) {
      clearTimeout(this.gapTimer)
      this.gapTimer = null
    }
    if (moved) {
      this.rebase()
      this.settle()
      if (before && agentOps.length) {
        const after = this.base().blocks
        for (const op of agentOps) {
          const ids = [...(op.blocks ?? []), ...(op.frames ?? []), ...(op.ink ?? [])].map((x) => x.id).filter((id): id is string => !!id)
          for (const l of this.agentListeners) l({ source: op.source, ids, before, after })
        }
      }
      this.render()
    }
  }

  /**
   * Hears each change an agent made, as it lands: which blocks it put and
   * the canvas's blocks before and after, so the window can show the agent
   * at work (presence.ts's AgentStage). Never on a load.
   */
  onAgentChange(listener: (c: AgentChange) => void) {
    this.agentListeners.add(listener)
    return () => this.agentListeners.delete(listener)
  }

  /** Clears the edits Go has confirmed and the copy now holds. */
  private settle() {
    for (const [id, p] of this.pending) {
      if (p.ackRev !== undefined && p.sentSeq === p.seq && p.ackRev <= this.rev) this.pending.delete(id)
    }
  }

  /** Loads the board as Go has it, and goes on from its rev. */
  async reload() {
    try {
      const doc = await this.link.load(this.id)
      if (this.stopped) return
      if (!this.doc || doc.rev >= this.doc.rev) this.doc = doc
      this.drain()
      this.rebase()
      this.settle()
      this.render()
      if (this.state.error?.startsWith("Couldn't open")) this.set({ error: null })
    } catch (err) {
      this.set({ error: `Couldn't open the board: ${message(err)}` })
      // Never opened: try again, as Go may still be starting.
      if (!this.doc && !this.stopped) setTimeout(() => void this.reload(), 1500)
    }
  }

  // ── window → Go ─────────────────────────────────────────────────────

  /**
   * The canvas changed: new blocks and/or lines, as the board hands them
   * over. Only what differs from the view becomes an edit. `source` is
   * "person", or "agent:<name>" for an agent using the live controls;
   * `typing` waits for a pause before sending.
   */
  edit(next: { blocks?: BoardBlocks; lines?: BoardLine[] }, opts: { source?: string; typing?: boolean; typingIn?: string } = {}) {
    const source = opts.source ?? "person"
    const { view } = this.state
    let changed = false
    const mark = (id: string, kind: Pending["kind"], value: Pending["value"]) => {
      const p = this.pending.get(id)
      // A new edit to a block is typed on the copy's texts. Someone else's
      // letters it showed (a draft) are theirs to send: they come out of
      // this edit, and come back when their change lands.
      let bases = p?.bases
      let typed = p?.typed
      if (kind === "block" && value && opts.typingIn === id) {
        const before = textFields((p?.value ?? view.blocks[id]) as BoardBlock | undefined)
        const now = textFields(value as BoardBlock)
        for (const f of Object.keys(now)) if (now[f] !== before[f] && !typed?.includes(f)) typed = [...(typed ?? []), f]
      }
      if (!p && kind === "block" && value && this.doc) {
        const copy = this.base().blocks[id]
        bases = copyTexts(copy)
        const had = textFields(copy)
        const shown = textFields(view.blocks[id])
        const mine = textFields(value as BoardBlock)
        const back: Record<string, string> = {}
        for (const f of Object.keys(shown)) {
          if (had[f] === undefined || shown[f] === had[f] || mine[f] === undefined) continue
          back[f] = merge3(shown[f], had[f], mine[f])
          if (back[f] !== mine[f]) for (const l of this.rebaseListeners) l({ id, field: f, before: mine[f], after: back[f] })
        }
        if (Object.keys(back).length) value = withTexts(value as BoardBlock, back)
      }
      this.pending.set(id, { ...p, kind, value, source, seq: ++this.seq, bases, typed })
      changed = true
    }
    if (next.blocks) {
      for (const [id, b] of Object.entries(next.blocks)) if (view.blocks[id] !== b) mark(id, "block", this.stamped(id, this.undrafted(id, b, opts.typingIn), source))
      for (const id of Object.keys(view.blocks)) if (!(id in next.blocks)) mark(id, "block", null)
    }
    if (next.lines) {
      const was = new Map(view.lines.map((l) => [l.id, l]))
      const now = new Map(next.lines.map((l) => [l.id, l]))
      for (const [id, l] of now) {
        const w = was.get(id)
        if (!w || w.from !== l.from || w.to !== l.to) mark(id, "line", l)
      }
      for (const id of was.keys()) if (!now.has(id)) mark(id, "line", null)
    }
    if (!changed) return
    this.render()
    if (opts.typing) {
      if (this.typingTimer) clearTimeout(this.typingTimer)
      this.typingTimer = setTimeout(() => {
        this.typingTimer = null
        void this.flush()
      }, this.opts.typingMs)
    } else if (!this.flushQueued) {
      // Changes made together (a delete takes its block and its lines) go as one op.
      this.flushQueued = true
      queueMicrotask(() => {
        this.flushQueued = false
        void this.flush()
      })
    }
  }

  /**
   * A block the canvas hands back while someone else is typing in it (a
   * move or a recolour spreads the block as it was drawn, their letters and
   * all, maybe a frame old): their letters are theirs to send, so unless the
   * person is typing in this very block, its texts go as the copy has them.
   */
  private undrafted(id: string, b: BoardBlock, typingIn?: string): BoardBlock {
    const seen = this.draftAt.get(id)
    const copy = this.doc && this.base().blocks[id]
    if (!copy || !seen || Date.now() - seen.at > draftLingerMs || this.pending.has(id) || id === typingIn) return b
    const had = textFields(copy)
    const now = textFields(b)
    const back: Record<string, string> = {}
    for (const f of seen.fields) if (had[f] !== undefined && now[f] !== undefined && now[f] !== had[f]) back[f] = had[f]
    return Object.keys(back).length ? withTexts(b, back) : b
  }

  /**
   * Lays changes that landed under the person's typing over what they typed:
   * for each typed text whose copy moved on from its base, what changed is
   * merged in (merge3), and the base moves on. While Go hasn't answered an
   * edit, its texts wait for the answer: then the texts sent are the base.
   */
  private rebase() {
    if (!this.doc) return
    const copy = this.base().blocks
    for (const [id, p] of this.pending) {
      if (p.kind !== "block" || !p.value || !p.bases) continue
      if (p.sent) {
        if (p.ackRev === undefined || p.ackRev > this.rev) continue
        p.bases = p.sent
        p.sent = undefined
      }
      const at = copy[id]
      if (!at) continue
      const cur = textFields(at)
      const mine = textFields(p.value as BoardBlock)
      const bases = { ...p.bases }
      const merged: Record<string, string> = {}
      for (const [f, base] of Object.entries(bases)) {
        if (cur[f] === undefined || cur[f] === base) continue
        // A field the person left as it was takes the board's; one they typed in merges; any other change is theirs.
        if (mine[f] !== undefined && (mine[f] === base || p.typed?.includes(f))) {
          const m = merge3(base, cur[f], mine[f])
          if (m !== mine[f]) {
            merged[f] = m
            for (const l of this.rebaseListeners) l({ id, field: f, before: mine[f], after: m })
          }
        }
        bases[f] = cur[f]
      }
      p.bases = bases
      if (Object.keys(merged).length) p.value = withTexts(p.value as BoardBlock, merged)
    }
  }

  /** Hears each typed text that merged with a change under it. */
  onRebase(listener: (r: Rebased) => void) {
    this.rebaseListeners.add(listener)
    return () => this.rebaseListeners.delete(listener)
  }

  /** Others' typing to show in their blocks (presence.ts): never sent, gone when set again without it. */
  setDrafts(drafts: Drafts) {
    const same =
      drafts.size === this.drafts.size &&
      [...drafts].every(([id, f]) => {
        const was = this.drafts.get(id)
        return was && Object.keys(f).length === Object.keys(was).length && Object.entries(f).every(([k, v]) => was[k] === v)
      })
    const t = Date.now()
    for (const [id, f] of [...this.drafts, ...drafts]) {
      const seen = this.draftAt.get(id)
      const fields = seen && t - seen.at <= draftLingerMs ? seen.fields : new Set<string>()
      for (const k of Object.keys(f)) fields.add(k)
      this.draftAt.set(id, { at: t, fields })
    }
    if (same) return
    this.drafts = new Map(drafts)
    this.render()
  }

  /** The text of one field of a block as the copy has it (presence.ts reads others' typing against it). */
  copyText(id: string, field: string): string | undefined {
    if (!this.doc) return undefined
    const b = this.base().blocks[id]
    return b ? textFields(b)[field] : undefined
  }

  /**
   * A block as Go will have it once it takes the edit: a change to it is
   * this source's, so Go sets "last changed by" (and "made by", on a new
   * block) to it. The view shows that at once, so Go's answer brings back
   * the block the view already has, and the board needn't render and check
   * its parts again for it (whiteboard#54). A block that doesn't change the
   * board's copy goes as it is, since Go is sent nothing for it.
   */
  private stamped(id: string, b: BoardBlock, source: string): BoardBlock {
    if (b.updatedBy === source && b.createdBy) return b
    const was = this.doc && findItem(this.doc, id)
    const item = toDocItem(id, b, was?.item)
    if (!item || (was && sameItem(item.item, was.item))) return b
    return { ...b, createdBy: b.createdBy ?? source, updatedBy: source }
  }

  /** Sends every edit not yet sent, one op per source, one op at a time. Resolves once Go has answered. */
  flush(): Promise<void> {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer)
      this.typingTimer = null
    }
    this.chain = this.chain.then(() => this.sendAll())
    return this.chain
  }

  private async sendAll() {
    for (;;) {
      if (this.stopped || !this.doc) return
      const unsent = [...this.pending].filter(([, p]) => p.sentSeq !== p.seq)
      if (!unsent.length) return
      const source = unsent[0][1].source
      // Typing goes on the copy as it is now.
      this.rebase()
      const batch = unsent.filter(([, p]) => p.source === source)
      const op = this.buildOp(source, batch)
      const sent = batch.map(([id, p]) => [id, p.seq] as const)
      for (const [, p] of batch) {
        p.sentSeq = p.seq
        p.ackRev = undefined
        if (op && p.bases && p.value) p.sent = textFields(p.value as BoardBlock)
      }
      if (!op) {
        // Nothing Go doesn't have already: the edits are done.
        for (const [id, seq] of sent) if (this.pending.get(id)?.seq === seq) this.pending.delete(id)
        this.render()
        continue
      }
      try {
        const applied = await this.link.apply(this.id, op)
        for (const [id, seq] of sent) {
          const p = this.pending.get(id)
          // The answer carries this edit's texts: later typing is a change from them (rebase).
          if (p && (p.seq === seq || p.sent)) p.ackRev = applied.rev
        }
        this.receive(applied)
        this.rebase()
        this.settle()
        this.render()
      } catch (err) {
        for (const [id, seq] of sent) {
          const p = this.pending.get(id)
          if (p?.seq === seq) this.pending.delete(id)
          else if (p) p.sent = undefined
        }
        this.set({ error: `That change wasn't saved: ${message(err)}` })
        await this.reload()
      }
    }
  }

  /** The op for a batch of edits, against the copy; null if it changes nothing. */
  private buildOp(source: string, batch: [string, Pending][]): BoardOp | null {
    const doc = this.doc!
    const op: BoardOp = { source }
    const lists: Partial<Record<ListKey, DocItem[]>> = {}
    const del: string[] = []
    const putting = new Set<string>()
    for (const [id, p] of batch) {
      const was = findItem(doc, id)
      if (!p.value) {
        if (was) del.push(id)
        continue
      }
      if (p.kind === "block") {
        const next = toDocItem(id, p.value as BoardBlock, was?.item)
        if (!next || (was && sameItem(next.item, was.item))) continue
        ;(lists[next.key] ??= []).push(next.item)
        putting.add(id)
        // Its texts say what they were made on, so Go merges a typed one
        // and keeps the board's for one this edit left alone: a move or a
        // recolour never takes back what someone typed meanwhile.
        if (was && p.bases) {
          const now = textFields(p.value as BoardBlock)
          const base: Record<string, string> = {}
          for (const [f, b] of Object.entries(p.bases)) if (now[f] === b || (now[f] !== undefined && p.typed?.includes(f))) base[f] = b
          if (Object.keys(base).length) (op.textBase ??= {})[id] = base
        }
      }
    }
    const gone = new Set(del)
    const has = (id: string) => putting.has(id) || (!!findItem(doc, id) && !gone.has(id))
    for (const [id, p] of batch) {
      if (p.kind !== "line" || !p.value) continue
      const was = findItem(doc, id)?.item as DocLink | undefined
      const link = toDocLink(p.value as BoardLine, was)
      // A line drawn on the canvas is named for its ports ("a:right->b:left"),
      // which Go's ids don't allow; it goes to Go under an id made from that.
      link.id = docId(link.id)
      if (!has(link.from) || !has(link.to)) continue
      if (was && sameItem(link, was)) continue
      ;(lists.links ??= []).push(link)
    }
    if (del.length) op.delete = del
    for (const key of listKeys) if (lists[key]?.length) (op as Record<ListKey, DocItem[]>)[key] = lists[key]!
    // A block of one of the person's own types the board doesn't carry yet
    // takes the type's definition with it, so the board shows it anywhere.
    for (const b of (lists.blocks ?? []) as { type?: string }[]) {
      const t = b.type
      if (!t || isBuiltin(t) || doc.types?.some((d) => d.type === t) || op.types?.some((d) => d.type === t)) continue
      const def = libraryType(t)
      if (def) (op.types ??= []).push(def)
    }
    return del.length || Object.keys(lists).length ? op : null
  }

  /**
   * Changes items as the document has them, fields the canvas doesn't carry
   * too (a block's rotation, frame or lock; a link's label and style), as
   * one op after what's pending: one change, one undo, through the same
   * store Go's board.update changes. Each patch names an item by id and
   * sets fields on it; a field set to undefined is removed. Items that
   * wouldn't change are left out. Given a function, the patches are made
   * from the board as it is once what's pending has gone, so they build on
   * it; a throw there rejects. Resolves to whether Go took it (true when
   * there was nothing to change).
   */
  update(patches: DocPatch[] | ((doc: BoardDoc) => DocPatch[]), opts: { source?: string } = {}): Promise<boolean> {
    void this.flush()
    const run = this.chain.then(async () => {
      if (this.stopped || !this.doc) return false
      if (typeof patches === "function") patches = patches(this.doc)
      const op: BoardOp = { source: opts.source ?? "person" }
      let any = false
      for (const { textBase, ...patch } of patches) {
        const found = findItem(this.doc, patch.id)
        if (!found) continue
        const next = { ...found.item, ...patch } as Record<string, unknown>
        for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
        delete next.createdBy
        delete next.updatedBy
        if (sameItem(next, found.item)) continue
        ;(((op as Record<ListKey, DocItem[]>)[found.key] ??= []) as DocItem[]).push(next as DocItem)
        // Typed text says what it was typed on, for Go to merge (textmerge.go).
        if (textBase && typeof textBase === "object") (op.textBase ??= {})[patch.id] = textBase as Record<string, string>
        any = true
      }
      if (!any) return true
      try {
        this.receive(await this.link.apply(this.id, op))
        return true
      } catch (err) {
        this.set({ error: `That change wasn't saved: ${message(err)}` })
        await this.reload()
        return false
      }
    })
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Gives the board a new name, as the person: one op, after what's
   * pending, so it undoes like any other change. Resolves to whether Go took it.
   */
  rename(name: string): Promise<boolean> {
    const run = this.chain.then(async () => {
      name = name.trim()
      if (this.stopped || !this.doc || !name || name === this.doc.name) return false
      try {
        this.receive(await this.link.apply(this.id, { source: "person", name }))
        return true
      } catch (err) {
        this.set({ error: `Couldn't rename the board: ${message(err)}` })
        return false
      }
    })
    this.chain = run.then(() => undefined)
    return run
  }

  /** Takes back the board's latest change, whoever made it, after sending what's pending. */
  undo() {
    return this.step("undo")
  }

  /** Makes the latest undone change again. */
  redo() {
    return this.step("redo")
  }

  private async step(which: "undo" | "redo") {
    await this.flush()
    try {
      const op = await this.link[which](this.id)
      if (op) this.receive(op)
      return !!op
    } catch (err) {
      this.set({ error: `Couldn't ${which}: ${message(err)}` })
      return false
    }
  }

  dismissError() {
    this.set({ error: null })
  }
}

const idPattern = /^[A-Za-z0-9_-]{1,64}$/

/** An id Go takes: the id itself if it can be one, else "lnk-" and a hash of it. */
function docId(id: string) {
  if (idPattern.test(id)) return id
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0
  return `lnk-${h.toString(36)}${id.length.toString(36)}`
}

/** A block's texts by field: a stroke's "text", else each string prop (a frame's "name" is one). */
function textFields(b: BoardBlock | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!b) return out
  if (b.ink) {
    if (typeof b.ink.text === "string") out.text = b.ink.text
    return out
  }
  for (const [k, v] of Object.entries(b.props ?? {})) if (typeof v === "string") out[k] = v
  return out
}

/** The copy's texts of a block, or undefined when it has none to type in. */
function copyTexts(b: BoardBlock | undefined): Record<string, string> | undefined {
  const t = textFields(b)
  return Object.keys(t).length ? t : undefined
}

/** A block with some of its texts set. */
function withTexts(b: BoardBlock, fields: Record<string, string>): BoardBlock {
  if (b.ink) return "text" in fields ? { ...b, ink: { ...b.ink, text: fields.text } } : b
  return { ...b, props: { ...b.props, ...fields } }
}

function sameBlock(a: BoardBlock, b: BoardBlock) {
  return sameItem(a, b) && a.createdBy === b.createdBy && a.updatedBy === b.updatedBy
}

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

/** An agent's change as it lands (LiveBoard.onAgentChange). */
type AgentChange = { source: string; ids: string[]; before: BoardBlocks; after: BoardBlocks }

export { docId, LiveBoard, textFields, type AgentChange, type BoardLink, type Drafts, type DocPatch, type LiveOptions, type LiveState, type Rebased, type View }
