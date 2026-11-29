// Who else is at a shared board, live (whiteboard#65): each person's
// pointer, what they have selected and what they're typing, as in Figma or
// FigJam. PresenceLayer.tsx draws it; this is the part without React.
//
// The window sends its person's presence to Go's ShareService.Presence
// (internal/boardshare/presence.go), which rides the room the board's
// changes ride, at most 30 messages a second, and never saves it. Go hands
// each other member's presence back as `board:presence` events. Presence is
// never a change: nothing here goes through the live board's ops.
//
// What's sent (PresenceBody) is the window's own: Go only carries it.
// whiteboard#66's cursor chat adds `chat` to it: a short message on the
// person's cursor (CursorChat, below), which the layer shows beside it.

/** A point on the board, in canvas units. */
type Point = { x: number; y: number }

/**
 * Text being typed. In a block: `block`, the prop it types in (`field`) and
 * which of the block's text fields it is (`n`), with the text as a splice on
 * the board's copy of it (`at`, `del`, `ins`; `len` is the copy's length,
 * so a copy that differs shows the caret only). A text label being typed
 * with the text tool: `label`, where it sits, and its whole text.
 */
type Typing = {
  block?: string
  field?: string
  n?: number
  at?: number
  del?: number
  ins?: string
  len?: number
  label?: { id?: string; x: number; y: number; size: number; color: string; text: string }
  /** The caret, in UTF-16 units of the text as typed. */
  caret: number
}

/** One person's presence on a board, as their window sends it. */
type PresenceBody = {
  /** Their pointer, or null when it's off the board window. */
  cursor?: Point | null
  /** What they have selected, by id. */
  selection?: string[]
  /** The line they have picked, by id (whiteboard#78): a line is picked on its own, never with blocks. */
  line?: string | null
  typing?: Typing | null
  /** Their cursor chat, while it's open (whiteboard#66). */
  chat?: Chat | null
}

/**
 * A cursor chat that's open: the line being typed (`text`, "" for an empty
 * pill), the line just sent with Enter (`sent`, for a moment), and whether
 * it's fading out (`fading`) after a while with no key. The sender's own
 * timers say all three; whoever sees it only shows what it says.
 */
type Chat = { text: string; sent?: string; fading?: boolean }

/** One member's presence, as Go's boardshare.Presence. */
type PeerEvent = {
  board: string
  peer: string
  name: string
  seq: number
  gone?: boolean
  body?: PresenceBody
}

/** How the window reaches Go for presence. */
type PresenceLink = {
  /** Sends the person's presence; "" says they're gone. */
  send: (board: string, body: string) => Promise<void>
  /** Hears others' presence on the board. */
  subscribe: (board: string, on: (e: PeerEvent) => void) => () => void
}

// ── over Wails ──────────────────────────────────────────────────────────

const shareService = () => import("../../bindings/github.com/StephenSHorton/toru/internal/boardshare/shareservice.js")

const wailsPresence: PresenceLink = {
  send: async (board, body) => void (await (await shareService()).Presence(board, body)),
  subscribe: (board, on) => {
    let offs: (() => void)[] = []
    let stopped = false
    void import("@wailsio/runtime")
      .then(({ Events }) => {
        if (stopped) return
        offs = [
          Events.On("board:presence", (ev: { data: unknown }) => {
            const e = ev.data as PeerEvent
            if (e?.board === board) on(e)
          }),
          // The board stopped or started following someone: who's there starts over.
          Events.On("board:shared", (ev: { data: unknown }) => {
            if ((ev.data as { board?: string })?.board === board) on({ board, peer: "*", name: "", seq: 0, gone: true })
          }),
        ]
      })
      .catch(() => {})
    return () => {
      stopped = true
      offs.forEach((off) => off())
    }
  },
}

/** Over Go's demo servers (board_share_demo_test.go, presence_rig_test.go). */
function httpPresence(base: string): PresenceLink {
  return {
    send: async (board, body) => {
      await fetch(`${base}/presence`, { method: "POST", body: JSON.stringify({ board, body }) })
    },
    subscribe: (board, on) => {
      const events = new EventSource(`${base}/presence-events?board=${encodeURIComponent(board)}`)
      events.onmessage = (ev) => on(JSON.parse(ev.data) as PeerEvent)
      return () => events.close()
    },
  }
}

/** Two or more windows in one page, each a member (checks and the demo). */
function memoryPresence() {
  const subs = new Map<string, Set<{ me: string; on: (e: PeerEvent) => void }>>()
  const seq = new Map<string, number>()
  return {
    as(me: string, name: string): PresenceLink {
      return {
        send: async (board, body) => {
          const n = (seq.get(me) ?? 0) + 1
          seq.set(me, n)
          const e: PeerEvent = { board, peer: me, name, seq: n, gone: body === "", body: body ? (JSON.parse(body) as PresenceBody) : undefined }
          for (const s of subs.get(board) ?? []) if (s.me !== me) queueMicrotask(() => s.on(structuredClone(e)))
        },
        subscribe: (board, on) => {
          const s = { me, on }
          if (!subs.has(board)) subs.set(board, new Set())
          subs.get(board)!.add(s)
          return () => subs.get(board)!.delete(s)
        },
      }
    },
  }
}

// ── sending ─────────────────────────────────────────────────────────────

/** At most this often, in ms (Go caps at 30 a second too). */
const sendEvery = 1000 / 30
/** While the window is open, presence goes again this often, so others know it's still there. */
const heartbeatMs = 2500
/** After a run of changes, the newest goes once more this long after (in case the room lost it). */
const settleMs = 400
/** The longest one send waits for the one before it to finish. */
const sendWaitMs = 1000

/**
 * The person's presence, sent as it changes: at most 30 times a second,
 * newest wins, and again every few seconds while nothing changes.
 */
class PresenceSender {
  private body: PresenceBody = {}
  private sent = ""
  private lastAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private beat: ReturnType<typeof setInterval> | null = null
  private settle: ReturnType<typeof setTimeout> | null = null
  // One send at a time, the newest waiting its turn: Go numbers presence in
  // the order it arrives, so two sends in flight at once could land the
  // older one last and show it as the newest.
  private inFlight = false
  private waiting: string | null = null
  private stopped = false
  private board: string
  private link: PresenceLink

  constructor(board: string, link: PresenceLink) {
    this.board = board
    this.link = link
    this.beat = setInterval(() => {
      if (!this.stopped && Date.now() - this.lastAt >= heartbeatMs) this.flush(true)
    }, heartbeatMs)
  }

  /** Changes part of the presence. */
  set(change: Partial<PresenceBody>) {
    if (this.stopped) return
    this.body = { ...this.body, ...change }
    this.schedule()
  }

  get(): PresenceBody {
    return this.body
  }

  private schedule() {
    if (this.timer) return
    const wait = sendEvery - (Date.now() - this.lastAt)
    if (wait <= 0) this.flush(false)
    else this.timer = setTimeout(() => this.flush(false), wait)
  }

  private flush(again: boolean) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.stopped) return
    const json = JSON.stringify(this.body)
    if (json === this.sent && !again) return
    this.sent = json
    this.lastAt = Date.now()
    this.push(json)
    // The room can lose a message: the newest goes once more a moment after
    // a run of changes stops, so the last letter typed, a caret going or a
    // chat closing shows in well under a second, not at the next heartbeat.
    if (this.settle) clearTimeout(this.settle)
    this.settle = again
      ? null
      : setTimeout(() => {
          this.settle = null
          this.flush(true)
        }, settleMs)
  }

  /** The person left the board: says so, once, and stops. */
  stop() {
    if (this.stopped) return
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    if (this.beat) clearInterval(this.beat)
    if (this.settle) clearTimeout(this.settle)
    // At once, as the window may be going (pagehide waits for nothing); and,
    // if a send was still on its way, once more after it, so it can't land last.
    void this.link.send(this.board, "").catch(() => {})
    if (this.inFlight) this.waiting = ""
  }

  private push(body: string) {
    if (this.inFlight) {
      this.waiting = body
      return
    }
    this.inFlight = true
    // A send that hangs holds the next one up for a second at most.
    void Promise.race([this.link.send(this.board, body).catch(() => {}), new Promise((r) => setTimeout(r, sendWaitMs))])
      .finally(() => {
        this.inFlight = false
        const next = this.waiting
        this.waiting = null
        if (next !== null) this.push(next)
      })
  }
}

// ── hearing others ──────────────────────────────────────────────────────

/** A cursor that hasn't moved for this long fades out. */
const idleMs = 8000
/** A member not heard from for this long has gone (they send every 2.5 s). */
const quietMs = 9000

/** Someone else at the board. */
type Peer = {
  peer: string
  name: string
  color: string
  seq: number
  body: PresenceBody
  /** When they were last heard, and when their cursor last moved (ms). */
  heardAt: number
  movedAt: number
}

/** Colours for others' cursors, picked by their room id so everyone sees the same one. */
const peerColors = ["#e5484d", "#3e63dd", "#30a46c", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#c2a500", "#0090ff", "#e54666", "#46a758", "#ad7f58"]

function colorOf(peer: string) {
  let h = 2166136261
  for (let i = 0; i < peer.length; i++) h = Math.imul(h ^ peer.charCodeAt(i), 16777619)
  // Mixed, so ids that differ little still spread over the colours.
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  return peerColors[(h >>> 0) % peerColors.length]
}

/** Everyone else at the board, newest presence each, for the layer to draw. */
class PresencePeers {
  private peers = new Map<string, Peer>()
  private listeners = new Set<() => void>()
  private list: Peer[] = []
  private sweep: ReturnType<typeof setInterval>
  private off: () => void
  private now: () => number

  constructor(board: string, link: PresenceLink, now: () => number = Date.now) {
    this.now = now
    this.off = link.subscribe(board, (e) => this.hear(e))
    this.sweep = setInterval(() => this.expire(), 1000)
  }

  hear(e: PeerEvent) {
    if (e.peer === "*") {
      if (this.peers.size) {
        this.peers.clear()
        this.changed()
      }
      return
    }
    const was = this.peers.get(e.peer)
    if (was && e.seq <= was.seq) return
    if (e.gone) {
      if (was) {
        this.peers.delete(e.peer)
        this.changed()
      }
      return
    }
    const body = { ...(e.body ?? {}) }
    // A chat from someone else is one short line, whatever they sent.
    if (body.chat) body.chat = chatLine(body.chat)
    const t = this.now()
    const moved =
      !was ||
      JSON.stringify(was.body.cursor) !== JSON.stringify(body.cursor) ||
      JSON.stringify(was.body.typing) !== JSON.stringify(body.typing) ||
      JSON.stringify(was.body.chat) !== JSON.stringify(body.chat)
    this.peers.set(e.peer, {
      peer: e.peer,
      name: e.name || "Someone",
      color: colorOf(e.peer),
      seq: e.seq,
      body,
      heardAt: t,
      movedAt: moved ? t : was!.movedAt,
    })
    this.changed()
  }

  private expire() {
    const t = this.now()
    let any = false
    for (const [id, p] of this.peers) {
      if (t - p.heardAt > quietMs) {
        this.peers.delete(id)
        any = true
      }
    }
    if (any) this.changed()
  }

  private changed() {
    // Each person keeps the colour their room id picks, unless someone else
    // here has it: then the next free one, in the order their room
    // ids sort, so two people on one screen never share a colour.
    const used = new Set<string>()
    for (const p of [...this.peers.values()].sort((a, b) => a.peer.localeCompare(b.peer))) {
      let i = peerColors.indexOf(colorOf(p.peer))
      for (let n = 0; n < peerColors.length && used.has(peerColors[i]); n++) i = (i + 1) % peerColors.length
      if (p.color !== peerColors[i]) this.peers.set(p.peer, { ...p, color: peerColors[i] })
      used.add(peerColors[i])
    }
    this.list = [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name) || a.peer.localeCompare(b.peer))
    for (const l of this.listeners) l()
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }
  getPeers = () => this.list

  stop() {
    this.off()
    clearInterval(this.sweep)
  }
}

// ── cursor chat (whiteboard#66) ─────────────────────────────────────────

/** A chat message is one short line: at most this many characters (as Figma's). */
const chatMax = 52
/** The pill fades this long after the last key, */
const chatIdleMs = 5000
/** over this long, then closes. */
const chatFadeMs = 400
/** A line sent with Enter shows above the pill this long. */
const chatSentMs = 2500

/** One line, at most chatMax characters: no line breaks, never a paragraph. */
function chatText(text: unknown): string {
  return [...String(text ?? "").replace(/[\r\n\t]/g, " ")].slice(0, chatMax).join("")
}

/** A chat as heard from someone, cut to what's shown. */
function chatLine(c: Chat): Chat {
  const out: Chat = { text: chatText(c.text) }
  if (c.sent) out.sent = chatText(c.sent)
  if (c.fading) out.fading = true
  return out
}

type ChatTimes = { idleMs?: number; fadeMs?: number; sentMs?: number }

/**
 * This person's cursor chat: open, typed into, sent with Enter, faded
 * after a while with no key, closed with Esc. It's never saved: it lives in
 * this window and in the presence it sends, and nowhere else.
 */
class CursorChat {
  private chat: Chat | null = null
  private idle: ReturnType<typeof setTimeout> | null = null
  private fade: ReturnType<typeof setTimeout> | null = null
  private sentTimer: ReturnType<typeof setTimeout> | null = null
  private listeners = new Set<() => void>()
  private times: Required<ChatTimes>

  constructor(times: ChatTimes = {}) {
    this.times = { idleMs: chatIdleMs, fadeMs: chatFadeMs, sentMs: chatSentMs, ...times }
  }

  get = () => this.chat
  isOpen = () => this.chat !== null
  subscribe = (l: () => void) => {
    this.listeners.add(l)
    return () => void this.listeners.delete(l)
  }

  /** Opens an empty pill (or keeps the open one), as a key does. */
  open() {
    this.set(this.chat ? { ...this.chat, fading: undefined } : { text: "" })
    this.keyed()
  }

  /** What's typed in the pill now. */
  input(text: string) {
    if (!this.chat) return
    this.set({ ...this.chat, text: chatText(text), fading: undefined })
    this.keyed()
  }

  /** Enter: the line goes up, faded, for a moment, and a fresh one starts. */
  enter() {
    if (!this.chat) return
    const line = this.chat.text.trim()
    if (line) {
      this.set({ text: "", sent: line })
      if (this.sentTimer) clearTimeout(this.sentTimer)
      this.sentTimer = setTimeout(() => {
        this.sentTimer = null
        if (this.chat?.sent === line) this.set({ ...this.chat, sent: undefined })
      }, this.times.sentMs)
    } else this.set({ ...this.chat, fading: undefined })
    this.keyed()
  }

  /** A key that isn't text (an arrow, Backspace on an empty pill): it stays open. */
  touch() {
    if (!this.chat) return
    if (this.chat.fading) this.set({ ...this.chat, fading: undefined })
    this.keyed()
  }

  /** Esc, a press elsewhere or leaving the board: closed at once. */
  close() {
    this.clear()
    if (this.chat) this.set(null)
  }

  private keyed() {
    if (this.idle) clearTimeout(this.idle)
    if (this.fade) clearTimeout(this.fade)
    this.fade = null
    this.idle = setTimeout(() => {
      this.idle = null
      if (!this.chat) return
      this.set({ ...this.chat, fading: true })
      this.fade = setTimeout(() => this.close(), this.times.fadeMs)
    }, this.times.idleMs)
  }

  private clear() {
    for (const t of [this.idle, this.fade, this.sentTimer]) if (t) clearTimeout(t)
    this.idle = this.fade = this.sentTimer = null
  }

  private set(chat: Chat | null) {
    if (chat) {
      if (chat.sent === undefined) delete chat.sent
      if (!chat.fading) delete chat.fading
    }
    this.chat = chat
    for (const l of this.listeners) l()
  }

  stop() {
    this.clear()
    this.chat = null
    this.listeners.clear()
  }
}

/** A peer's typed text in a block, from their splice on the copy's text; undefined when the copy differs. */
function typedText(t: Typing, copy: string | undefined): string | undefined {
  if (copy === undefined || t.at === undefined || t.del === undefined || t.ins === undefined) return undefined
  if (t.len !== copy.length || t.at + t.del > copy.length) return undefined
  return copy.slice(0, t.at) + t.ins + copy.slice(t.at + t.del)
}

/** How faded a cursor is: 1 while it moves, down to 0 once it's been still for a while. */
function cursorOpacity(movedAt: number, now: number) {
  const still = now - movedAt
  if (still < idleMs) return 1
  return Math.max(0, 1 - (still - idleMs) / 1500)
}

/** Eases a shown point toward its target: each frame closes this share of the gap (frame-rate free). */
function ease(shown: Point, target: Point, dtMs: number): Point {
  const k = 1 - Math.pow(0.001, dtMs / 250) // ~99.9% of the way in 250 ms
  const dx = target.x - shown.x
  const dy = target.y - shown.y
  if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) return target
  return { x: shown.x + dx * k, y: shown.y + dy * k }
}

export {
  chatLine,
  chatMax,
  chatText,
  colorOf,
  CursorChat,
  cursorOpacity,
  ease,
  httpPresence,
  memoryPresence,
  PresencePeers,
  PresenceSender,
  typedText,
  wailsPresence,
  type Chat,
  type Peer,
  type PeerEvent,
  type Point,
  type PresenceBody,
  type PresenceLink,
  type Typing,
}
