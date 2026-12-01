// Others at a shared board, drawn over it (whiteboard#65), and this
// person's presence sent to them. presence.ts holds the parts without React.
//
// - Each other person's pointer: an arrow in their colour with their name,
//   eased toward each update so it glides, never jumps. It hides when their
//   pointer leaves their board window or they close the board, and fades
//   once it has been still for a while.
// - What they have selected: an outline in their colour, with their name,
//   turned as the block is turned; a line they picked, highlighted along its
//   path in their colour, with their name (whiteboard#78).
// - What they type into a sticky, a block's text or a text label: the
//   letters as they type them, with a caret in their colour.
// - Cursor chat (whiteboard#66), as in Figma: / or ? (while no text box
//   has focus) opens a pill on this person's pointer, and what they type in
//   it shows on their cursor for the others, letter by letter. One short
//   line at most; Enter sends it up, faded, and starts a fresh one. It fades
//   5 s after the last key, Esc closes it, and it's never saved.
//
// Drawn on screen, over the world, from the viewport each frame, so it
// stays the same size at any zoom and never touches the board's blocks or
// their renders.
//
// Agents at work (whiteboard#69): an agent changing the board through
// Toru's agent commands shows as a presence of its own, in an agent's look
// (a hollow arrow with a spark, a dashed outline, "Claude · Stephen's").
// Its cursor glides to where it works, a block it puts shows once the
// cursor is there, one it moves slides over, and its new text types in
// (AgentStage). `agents` false ("Show agents' cursors" unticked): none of
// it, and agents' changes show as they land.
import * as React from "react"
import { useBoard } from "./BoardView"
import { blockOf, blockTextFields, endOf, type BoardBlocks, type BoardLine } from "./board"
import { edgePath } from "./edge-path"
import type { LiveBoard } from "./live"
import { agentLabel, agentOpacity, AgentStage, chatMax, CursorChat, cursorOpacity, ease, glide, typedText, type AgentFrame, type Chat, type Peer, type PresencePeers, type PresenceSender, type Point, type Typing } from "./presence"
import { mapCaret, textSplice } from "./text-merge"
import "./presence.css"

type Selection = { get(): readonly string[]; subscribe(listener: () => void): () => void }

type Props = {
  live: LiveBoard
  peers: PresencePeers
  sender: PresenceSender
  selection: Selection
  /** The line the window has picked, if any (usePropsSelection's `link`). */
  line?: string | null
  /** Show agents at work ("Show agents' cursors"); on unless the person unticked it. */
  agents?: boolean
  /** The board is shared now: only then does cursor chat open. */
  shared?: boolean
}

/** The editors a person types a text label in, with the text tool. */
const labelEditor = '[data-slot="shape-text-editor"]'

function PresenceLayer({ live, peers, sender, selection, line = null, agents = true, shared = false }: Props) {
  const api = useBoard()
  const layer = React.useRef<HTMLDivElement>(null)
  const all = React.useSyncExternalStore(peers.subscribe, peers.getPeers, peers.getPeers)
  const list = React.useMemo(() => (agents ? all : all.filter((p) => !p.agent)), [all, agents])
  const listRef = React.useRef(list)
  listRef.current = list

  // ── agents at work: what their changes look like as they land ───────
  const [stage] = React.useState(() => new AgentStage())
  const agentFrame = React.useRef<AgentFrame | null>(null)
  const holdStyle = React.useRef<HTMLStyleElement>(null)
  const applyDrafts = React.useRef<(() => void) | null>(null)
  React.useEffect(() => {
    // Written straight away, in the same task the change lands in, so the
    // board never draws a frame of it before the hold.
    const hold = (f: AgentFrame | null) => {
      if (holdStyle.current) holdStyle.current.textContent = f ? holdCss(f) : ""
      applyDrafts.current?.()
      if (f && layer.current) placeAgentCarets(layer.current, f, listRef.current)
    }
    if (!agents) {
      stage.clear()
      agentFrame.current = null
      hold(null)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = () => {
      timer = null
      const f = stage.frame()
      agentFrame.current = f
      hold(f)
      // Clock-driven, so a window that paints no frames still ends right.
      if (f.busy) timer = setTimeout(tick, 33)
      else agentFrame.current = null
    }
    const off = live.onAgentChange((c) => {
      stage.act(c.ids, c.before, c.after)
      if (!timer) tick()
    })
    // The person takes hold of a block: it shows as it is.
    const root = layer.current?.closest<HTMLElement>('[data-slot="board"]')
    const down = (e: PointerEvent) => {
      const id = (e.target as Element | null)?.closest?.("[data-block]")?.getAttribute("data-block")
      if (id) {
        stage.drop(id)
        if (!timer) tick()
      }
    }
    root?.addEventListener("pointerdown", down, true)
    return () => {
      off()
      root?.removeEventListener("pointerdown", down, true)
      if (timer) clearTimeout(timer)
      stage.clear()
      agentFrame.current = null
      hold(null)
    }
  }, [agents, live, stage])

  // ── this person's cursor chat ───────────────────────────────────────
  const [chat] = React.useState(() => new CursorChat())
  const mine = React.useSyncExternalStore(chat.subscribe, chat.get, chat.get)
  const pill = React.useRef<HTMLDivElement>(null)
  const pillInput = React.useRef<HTMLInputElement>(null)
  // Where this person's pointer is, in the board's own pixels, for the pill.
  const pointer = React.useRef<Point | null>(null)
  const sharedNow = React.useRef(shared)
  sharedNow.current = shared
  React.useEffect(() => {
    if (!shared) chat.close()
  }, [chat, shared])
  React.useEffect(() => chat.subscribe(() => sender.set({ chat: chat.get() })), [chat, sender])
  React.useEffect(() => () => chat.close(), [chat])
  // The pill takes the keys as it opens, and sits on the pointer.
  const open = mine !== null
  React.useLayoutEffect(() => {
    if (!open) return
    placePill(pill.current, pointer.current)
    const el = pillInput.current
    if (el && document.activeElement !== el) el.focus({ preventScroll: true })
  }, [open])

  // ── this person's presence ──────────────────────────────────────────
  React.useEffect(() => {
    const root = layer.current?.closest<HTMLElement>('[data-slot="board"]')
    if (!root) return
    let last: { x: number; y: number } | null = null
    const at = (clientX: number, clientY: number) => {
      const p = api.viewport.toCanvas(clientX, clientY)
      return { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 }
    }
    const move = (e: PointerEvent) => {
      last = { x: e.clientX, y: e.clientY }
      const box = root.getBoundingClientRect()
      pointer.current = { x: e.clientX - box.left, y: e.clientY - box.top }
      placePill(pill.current, pointer.current)
      sender.set({ cursor: at(e.clientX, e.clientY) })
    }
    // Cursor chat's keys: / or ? opens it while no text box has focus (in
    // one, they type themselves); in the pill, Enter sends the line and Esc
    // closes it, and no key reaches the board's own shortcuts.
    const key = (e: KeyboardEvent) => {
      const input = pillInput.current
      if (chat.isOpen() && input && e.target === input) {
        e.stopPropagation()
        if (e.isComposing) return
        if (e.key === "Escape") {
          e.preventDefault()
          chat.close()
        } else if (e.key === "Enter") {
          e.preventDefault()
          chat.enter()
          // At once, not at the next render: a key right after Enter starts the fresh line.
          input.value = chat.get()?.text ?? ""
        } else chat.touch()
        return
      }
      if (chat.isOpen() && e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        chat.close()
        return
      }
      if ((e.key !== "/" && e.key !== "?") || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      if (!sharedNow.current || inTextBox(e.target) || inTextBox(document.activeElement)) return
      // Not the board's, and not typed into the pill as it opens.
      e.preventDefault()
      e.stopPropagation()
      if (!pointer.current) {
        const box = root.getBoundingClientRect()
        pointer.current = { x: box.width / 2, y: box.height / 2 }
      }
      chat.open()
    }
    // A press anywhere but the pill closes it.
    const press = (e: PointerEvent) => {
      if (chat.isOpen() && !pill.current?.contains(e.target as Node)) chat.close()
    }
    window.addEventListener("keydown", key, true)
    root.addEventListener("pointerdown", press, true)
    // The pointer left the window (or the board): their cursor hides for the others.
    const out = (e: MouseEvent) => {
      if (!e.relatedTarget) {
        last = null
        sender.set({ cursor: null })
      }
    }
    const leave = () => {
      last = null
      sender.set({ cursor: null })
    }
    // A pan or zoom under a still pointer moves where it is on the board.
    const wheel = () => {
      if (last) requestAnimationFrame(() => last && sender.set({ cursor: at(last.x, last.y) }))
    }
    root.addEventListener("pointermove", move)
    root.addEventListener("pointerleave", leave)
    root.addEventListener("wheel", wheel, { passive: true })
    document.addEventListener("mouseout", out)
    window.addEventListener("blur", leave)
    const sendSelection = () => sender.set({ selection: [...selection.get()] })
    sendSelection()
    const offSel = selection.subscribe(sendSelection)

    // Typing: whatever text field has focus, as it changes.
    const typing = () => sender.set({ typing: typingNow(live) })
    document.addEventListener("input", typing, true)
    document.addEventListener("selectionchange", typing)
    document.addEventListener("focusin", typing)
    const blurred = () => setTimeout(typing, 0)
    document.addEventListener("focusout", blurred)

    // A change that lands under the person's typing merges into it: the caret stays by their letters.
    const offRebase = live.onRebase(({ id, before, after }) => {
      const el = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null
      if (!el || !("selectionStart" in el) || el.value !== before || !el.closest(`[data-block="${CSS.escape(id)}"]`)) return
      const start = mapCaret(before, after, el.selectionStart ?? before.length)
      const end = mapCaret(before, after, el.selectionEnd ?? before.length)
      setTimeout(() => {
        if (document.activeElement === el && el.value === after) el.setSelectionRange(start, end)
      }, 0)
    })
    return () => {
      window.removeEventListener("keydown", key, true)
      root.removeEventListener("pointerdown", press, true)
      root.removeEventListener("pointermove", move)
      root.removeEventListener("pointerleave", leave)
      root.removeEventListener("wheel", wheel)
      document.removeEventListener("mouseout", out)
      window.removeEventListener("blur", leave)
      document.removeEventListener("input", typing, true)
      document.removeEventListener("selectionchange", typing)
      document.removeEventListener("focusin", typing)
      document.removeEventListener("focusout", blurred)
      offSel()
      offRebase()
    }
  }, [api, chat, live, sender, selection])

  // The line this person picked.
  React.useEffect(() => sender.set({ line }), [sender, line])

  // ── others' typing, shown in their blocks ───────────────────────────
  React.useEffect(() => {
    const apply = () => {
      // An agent's text as far as it has typed it; a person's typing over it.
      const drafts = new Map<string, Record<string, string>>(agentFrame.current?.drafts ?? [])
      for (const p of peers.getPeers()) {
        const t = p.body.typing
        if (!t?.block || !t.field) continue
        const text = typedText(t, live.copyText(t.block, t.field))
        if (text !== undefined) drafts.set(t.block, { ...drafts.get(t.block), [t.field]: text })
      }
      live.setDrafts(drafts)
    }
    apply()
    applyDrafts.current = apply
    const off = peers.subscribe(apply)
    const offLive = live.subscribe(() => queueMicrotask(apply))
    return () => {
      off()
      offLive()
      applyDrafts.current = null
      live.setDrafts(new Map())
    }
  }, [live, peers])

  // ── drawing: positions each frame, eased ────────────────────────────
  const shown = React.useRef(new Map<string, { at: Point; t: number }>())
  const anyone = list.length > 0
  React.useEffect(() => {
    if (!anyone) return
    let frame = 0
    let prev = performance.now()
    const draw = (now: number) => {
      const dt = Math.min(100, now - prev)
      prev = now
      place(layer.current, api, live.getState().view, listRef.current, shown.current, dt)
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [anyone, api, live, peers])
  // An agent's glide and fade go by the clock: placed on a timer too, so a
  // window that paints no frames (hidden) still has them where they are.
  const anyAgent = list.some((p) => p.agent)
  React.useEffect(() => {
    if (!anyAgent) return
    const t = setInterval(() => place(layer.current, api, live.getState().view, listRef.current, shown.current, 0), 50)
    return () => clearInterval(t)
  }, [anyAgent, api, live])
  // Marks just drawn go in place at once, so a window that doesn't paint
  // frames (hidden) still has them where they are; cursors already shown
  // keep easing from where they are.
  React.useLayoutEffect(() => {
    place(layer.current, api, live.getState().view, list, shown.current, 0)
    if (layer.current && agentFrame.current) placeAgentCarets(layer.current, agentFrame.current, list)
  }, [list, api, live])

  return (
    <>
      <div ref={layer} data-slot="board-presence" aria-hidden="true">
        <style ref={holdStyle} data-slot="agent-hold" />
        {list.map((p) => (p.agent ? <AgentMarks key={p.peer} peer={p} /> : <PeerMarks key={p.peer} peer={p} />))}
        <div data-slot="agent-carets" />
      </div>
      {mine && (
        <div ref={pill} data-slot="cursor-chat" data-fading={mine.fading ? "" : undefined}>
          <ChatBubble chat={mine}>
            <input
              ref={pillInput}
              data-slot="cursor-chat-input"
              aria-label="Cursor chat: a message on your cursor for the others at the board"
              value={mine.text}
              maxLength={chatMax}
              placeholder="Say something"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => chat.input(e.target.value)}
            />
          </ChatBubble>
        </div>
      )}
    </>
  )
}

/** A cursor chat's bubble: the line just sent, faded, above the line being typed. */
function ChatBubble({ chat, children }: { chat: Chat; children: React.ReactNode }) {
  return (
    <>
      {chat.sent && <span data-slot="chat-sent">{chat.sent}</span>}
      <span data-slot="chat-line" data-empty={chat.text ? undefined : ""}>
        {children}
      </span>
    </>
  )
}

/** Puts this person's own pill on their pointer. */
function placePill(el: HTMLDivElement | null, at: Point | null) {
  if (el && at) el.style.transform = `translate(${at.x}px, ${at.y}px)`
}

/** Whether an element is a text box (or in one), where / and ? type themselves. */
function inTextBox(el: EventTarget | null) {
  return el instanceof Element && !el.closest('[data-slot="cursor-chat"]') && !!el.closest(`${blockTextFields}, select`)
}

/**
 * An agent's marks: a hollow arrow with a spark, its name and whose it is
 * on a dashed tag, and a dashed outline on what it just changed. Never a
 * person's look, and never a person's name alone.
 */
function AgentMarks({ peer }: { peer: Peer }) {
  const { body } = peer
  const label = agentLabel(peer.agent!)
  const style = { "--peer": peer.color } as React.CSSProperties
  return (
    <div data-slot="presence-peer" data-agent="" data-peer={peer.peer} data-name={peer.name} data-label={label} style={style}>
      {(body.selection ?? []).map((id) => (
        <div key={id} data-slot="presence-outline" data-of={id}>
          <span data-slot="presence-tag">{label}</span>
        </div>
      ))}
      {body.cursor ? (
        <div data-slot="presence-cursor" data-x={body.cursor.x} data-y={body.cursor.y}>
          <svg width="22" height="22" viewBox="0 0 22 22">
            <path d="M1.5 1.5 L1.5 15.5 L5.4 12 L8.1 18 L10.6 16.9 L8 11 L13.5 11 Z" fill="white" stroke="var(--peer)" strokeWidth="2" strokeLinejoin="round" />
            <path d="M17 1 L18.1 3.9 L21 5 L18.1 6.1 L17 9 L15.9 6.1 L13 5 L15.9 3.9 Z" fill="var(--peer)" />
          </svg>
          <span data-slot="presence-name">
            <span data-slot="agent-badge">AI</span>
            {label}
          </span>
          {body.chat && <AgentSay chat={body.chat} label={label} />}
        </div>
      ) : (
        // Nowhere on the board to say it (an empty board): in the window's bottom right corner.
        body.chat && (
          <div data-slot="agent-say-corner">
            <span data-slot="presence-name">
              <span data-slot="agent-badge">AI</span>
              {label}
            </span>
            <AgentSay chat={body.chat} label={label} />
          </div>
        )
      )}
    </div>
  )
}

/** What an agent said (board.say, whiteboard#816), under its tag, in a dashed ring as everything of an agent's is. */
function AgentSay({ chat, label }: { chat: Chat; label: string }) {
  return (
    <span data-slot="presence-chat" data-agent-say="" data-fading={chat.fading ? "" : undefined} data-text={chat.text} title={`${label} says`}>
      <ChatBubble chat={chat}>{chat.text}</ChatBubble>
    </span>
  )
}

/** The carets where agents are typing in, each in the colour of the agent that changed that block. */
function placeAgentCarets(layer: HTMLDivElement, f: AgentFrame, peers: Peer[]) {
  const box = layer.querySelector<HTMLElement>('[data-slot="agent-carets"]')
  const root = layer.parentElement
  if (!box || !root) return
  const rect = root.getBoundingClientRect()
  const agents = peers.filter((p) => p.agent)
  const marks: HTMLElement[] = []
  for (const t of f.typing) {
    const block = root.querySelector<HTMLElement>(`[data-block="${CSS.escape(t.block)}"]`)
    const text = f.drafts.get(t.block)?.[t.field]
    const fields = block ? [...block.querySelectorAll<HTMLElement>(blockTextFields)] : []
    const n = fields.findIndex((el) => (el as HTMLTextAreaElement).value === text)
    const who = agents.find((p) => p.body.selection?.includes(t.block)) ?? agents[0]
    const el = document.createElement("div")
    el.dataset.slot = "presence-caret"
    el.dataset.agentTyping = t.block
    el.dataset.field = t.field
    el.dataset.text = text ?? ""
    if (who) el.style.setProperty("--peer", who.color)
    const at = n >= 0 ? blockCaret(root, { block: t.block, n, caret: t.caret }, rect) : null
    if (at) {
      el.style.transform = `translate(${at.x}px, ${at.y}px)`
      el.style.height = `${at.h}px`
    } else el.style.display = "none"
    marks.push(el)
  }
  box.replaceChildren(...marks)
}

/** A block an agent just put waits for its cursor, then fades in; one it moved waits where it was, then slides over. */
function holdCss(f: AgentFrame) {
  const sel = (id: string) => `[data-slot="board"] [data-block="${CSS.escape(id)}"]`
  const rules: string[] = []
  for (const id of f.hidden) rules.push(`${sel(id)}{opacity:0 !important;pointer-events:none}`)
  for (const [id, o] of f.fade) rules.push(`${sel(id)}{opacity:${o.toFixed(3)} !important}`)
  for (const [id, s] of f.shift) rules.push(`${sel(id)}{translate:${s.x.toFixed(1)}px ${s.y.toFixed(1)}px}`)
  return rules.join("\n")
}

/** Where each agent's cursor glides from, to, and since when. */
const glides = new WeakMap<HTMLElement, { from: Point; to: Point; start: number }>()

/** One person's marks: their selection outlines, their caret, their cursor. Placed by `place`. */
function PeerMarks({ peer }: { peer: Peer }) {
  const { body } = peer
  const style = { "--peer": peer.color } as React.CSSProperties
  const label = body.typing?.label
  return (
    <div data-slot="presence-peer" data-peer={peer.peer} data-name={peer.name} style={style}>
      {(body.selection ?? []).map((id) => (
        <div key={id} data-slot="presence-outline" data-of={id}>
          <span data-slot="presence-tag">{peer.name}</span>
        </div>
      ))}
      {body.line && (
        <div data-slot="presence-line" data-of={body.line}>
          <svg width="1" height="1">
            <path />
          </svg>
          <span data-slot="presence-tag">{peer.name}</span>
        </div>
      )}
      {label && (
        <div data-slot="presence-label" data-text={label.text} style={{ color: label.color }}>
          {label.text || "\u200b"}
        </div>
      )}
      {body.typing && (
        <div data-slot="presence-caret" data-block={body.typing.block} data-caret={body.typing.caret}>
          <span data-slot="presence-tag">{peer.name}</span>
        </div>
      )}
      {body.cursor && (
        <div data-slot="presence-cursor" data-x={body.cursor.x} data-y={body.cursor.y}>
          <svg width="18" height="20" viewBox="0 0 18 20">
            <path d="M1 1 L1 16 L5.2 12.2 L8 18.5 L10.8 17.3 L8.1 11 L14 11 Z" fill="var(--peer)" stroke="white" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>
          {body.chat ? (
            <span data-slot="presence-chat" data-fading={body.chat.fading ? "" : undefined} data-text={body.chat.text} data-sent={body.chat.sent ?? ""} title={peer.name}>
              <ChatBubble chat={body.chat}>{body.chat.text || "\u200b"}</ChatBubble>
            </span>
          ) : (
            <span data-slot="presence-name">{peer.name}</span>
          )}
        </div>
      )}
    </div>
  )
}

type BoardApi = ReturnType<typeof useBoard>

/** Puts every peer's marks where they are on screen now. */
function place(layer: HTMLDivElement | null, api: BoardApi, view: { blocks: BoardBlocks; lines: BoardLine[] }, peers: Peer[], shown: Map<string, { at: Point; t: number }>, dt: number) {
  if (!layer) return
  const { blocks, lines } = view
  const root = layer.parentElement
  if (!root) return
  const box = root.getBoundingClientRect()
  const screen = (p: Point) => {
    const s = api.viewport.toScreen(p)
    return { x: s.x - box.left, y: s.y - box.top }
  }
  const zoom = api.viewport.get().zoom || 1
  const now = Date.now()
  for (const p of peers) {
    const el = layer.querySelector<HTMLElement>(`[data-slot="presence-peer"][data-peer="${CSS.escape(p.peer)}"]`)
    if (!el) continue
    // The cursor, eased toward where they are.
    const cursor = el.querySelector<HTMLElement>('[data-slot="presence-cursor"]')
    if (p.agent) {
      // An agent's glides there in agentGlideMs, from where it was (or, the
      // first time, from a little up and left of it), and all its marks
      // fade once it has done nothing for a few seconds.
      el.style.opacity = String(agentOpacity(p.movedAt, now, p.sayUntil))
      if (cursor && p.body.cursor) {
        const to = p.body.cursor
        let g = glides.get(cursor)
        if (!g || g.to.x !== to.x || g.to.y !== to.y) {
          const from = g ? glide(g.from, g.to, g.start, now) : { x: to.x - 60 / zoom, y: to.y - 45 / zoom }
          g = { from, to, start: now }
          glides.set(cursor, g)
        }
        const at = glide(g.from, g.to, g.start, now)
        const s = screen(at)
        cursor.style.transform = `translate(${s.x}px, ${s.y}px)`
        cursor.dataset.shownX = at.x.toFixed(1)
        cursor.dataset.shownY = at.y.toFixed(1)
      }
    } else if (cursor && p.body.cursor) {
      const target = p.body.cursor
      const was = shown.get(p.peer)
      const at = was ? ease(was.at, target, dt) : target
      shown.set(p.peer, { at, t: now })
      const s = screen(at)
      cursor.style.transform = `translate(${s.x}px, ${s.y}px)`
      cursor.style.opacity = String(cursorOpacity(p.movedAt, now))
    } else {
      // Gone off the board: next time it comes back, it starts where it is.
      shown.delete(p.peer)
    }
    // Their selection.
    for (const o of el.querySelectorAll<HTMLElement>('[data-slot="presence-outline"]')) {
      const b = blocks[o.dataset.of ?? ""]
      if (!b) {
        o.style.display = "none"
        continue
      }
      const a = screen({ x: b.x, y: b.y })
      o.style.display = ""
      // Turned about its centre, as the block is (the outline's own origin is its centre too).
      o.style.transform = `translate(${a.x - 3}px, ${a.y - 3}px)${b.rotation ? ` rotate(${b.rotation}deg)` : ""}`
      o.style.width = `${b.width * zoom + 6}px`
      o.style.height = `${b.height * zoom + 6}px`
    }
    // The line they picked: its path, drawn in world units scaled to the screen.
    const ln = el.querySelector<HTMLElement>('[data-slot="presence-line"]')
    if (ln) {
      const path = linePath(blocks, lines.find((l) => l.id === ln.dataset.of))
      if (!path) ln.style.display = "none"
      else {
        ln.style.display = ""
        const o = screen({ x: 0, y: 0 })
        const d = ln.querySelector("path")!
        if (d.getAttribute("d") !== path.d) d.setAttribute("d", path.d)
        d.setAttribute("transform", `translate(${o.x} ${o.y}) scale(${zoom})`)
        const m = screen(path.mid)
        ln.querySelector<HTMLElement>('[data-slot="presence-tag"]')!.style.transform = `translate(${m.x}px, ${m.y}px) translate(-50%, 8px)`
      }
    }
    // Their caret, and a label they're typing.
    const caret = el.querySelector<HTMLElement>('[data-slot="presence-caret"]')
    const t = p.body.typing
    if (caret && t) {
      const at = t.label ? labelCaret(t, zoom, screen) : blockCaret(root, t, box)
      if (at) {
        caret.style.display = ""
        caret.style.transform = `translate(${at.x}px, ${at.y}px)`
        caret.style.height = `${at.h}px`
      } else caret.style.display = "none"
    }
    const label = el.querySelector<HTMLElement>('[data-slot="presence-label"]')
    if (label && t?.label) {
      const a = screen({ x: t.label.x, y: t.label.y })
      label.style.transform = `translate(${a.x}px, ${a.y}px)`
      label.style.fontSize = `${t.label.size * zoom}px`
    }
  }
}

/** A line's path and middle on the board, between its ports as the board draws it (board.ts' lineD). */
function linePath(blocks: BoardBlocks, line: BoardLine | undefined) {
  if (!line) return null
  const port = (p: string) => {
    const b = blocks[blockOf(p)]
    if (!b) return null
    const side = endOf(p) as "left" | "right" | "top" | "bottom"
    return {
      x: side === "left" ? b.x : side === "right" ? b.x + b.width : b.x + b.width / 2,
      y: side === "top" ? b.y : side === "bottom" ? b.y + b.height : b.y + b.height / 2,
      side,
    }
  }
  const from = port(line.from)
  const to = port(line.to)
  return from && to ? edgePath(from, to) : null
}

/** The caret in a block's text field, on screen in the layer's units. */
function blockCaret(root: HTMLElement, t: Typing, box: DOMRect): { x: number; y: number; h: number } | null {
  if (!t.block) return null
  const block = root.querySelector<HTMLElement>(`[data-block="${CSS.escape(t.block)}"]`)
  const field = block ? [...block.querySelectorAll<HTMLElement>(blockTextFields)][t.n ?? 0] : null
  if (!field) return null
  const c = caretIn(field as HTMLTextAreaElement | HTMLInputElement, t.caret)
  return c ? { x: c.x - box.left, y: c.y - box.top, h: c.h } : null
}

/**
 * Where a caret at `at` sits in a text field, in client pixels: the text up
 * to it laid out in a copy of the field with the field's own font, width
 * and wrapping, scaled by the board's zoom.
 */
function caretIn(field: HTMLTextAreaElement | HTMLInputElement, at: number): { x: number; y: number; h: number } | null {
  if (!field.offsetWidth) return null
  const rect = field.getBoundingClientRect()
  const scale = rect.width / field.offsetWidth
  const spot = caretSpot(field, at)
  return {
    x: rect.left + (spot.x - field.scrollLeft) * scale,
    y: rect.top + (spot.y - field.scrollTop) * scale,
    h: spot.h * scale,
  }
}

// The last spot measured in each field: laid out again only when its text,
// the caret or its width changes, not on every frame.
const spots = new WeakMap<Element, { key: string; x: number; y: number; h: number }>()

/** Where a caret at `at` sits in a field, in its own unscaled pixels. */
function caretSpot(field: HTMLTextAreaElement | HTMLInputElement, at: number) {
  const text = field.value
  const key = `${field.offsetWidth}\u0000${at}\u0000${text}`
  const was = spots.get(field)
  if (was?.key === key) return was
  const css = getComputedStyle(field)
  const mirror = document.createElement("div")
  const textarea = field.tagName === "TEXTAREA"
  for (const k of ["boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textAlign", "textTransform", "wordSpacing", "tabSize"] as const) {
    mirror.style[k] = css[k]
  }
  mirror.style.position = "fixed"
  mirror.style.left = "-10000px"
  mirror.style.top = "0"
  mirror.style.visibility = "hidden"
  mirror.style.whiteSpace = textarea ? "pre-wrap" : "pre"
  mirror.style.overflowWrap = textarea ? "break-word" : "normal"
  mirror.style.borderStyle = "solid"
  mirror.textContent = text.slice(0, Math.min(at, text.length))
  const mark = document.createElement("span")
  mark.textContent = "\u200b"
  mirror.appendChild(mark)
  document.body.appendChild(mirror)
  const spot = { key, x: mark.offsetLeft, y: mark.offsetTop, h: parseFloat(css.lineHeight) || parseFloat(css.fontSize) * 1.25 }
  mirror.remove()
  spots.set(field, spot)
  return spot
}

let measure: CanvasRenderingContext2D | null = null

/** The caret in a text label being typed, from its text and size. */
function labelCaret(t: Typing, zoom: number, screen: (p: Point) => Point): { x: number; y: number; h: number } | null {
  const l = t.label!
  const before = l.text.slice(0, t.caret).split("\n")
  const line = before.length - 1
  measure ??= document.createElement("canvas").getContext("2d")
  let w = before[line].length * l.size * 0.55
  if (measure) {
    measure.font = `${l.size}px ${getComputedStyle(document.body).fontFamily}`
    w = measure.measureText(before[line]).width
  }
  const a = screen({ x: l.x + w, y: l.y + line * l.size * 1.25 })
  return { x: a.x, y: a.y, h: l.size * 1.25 * zoom }
}

/** What the person is typing in now, if anything, for the others. */
function typingNow(live: LiveBoard): Typing | null {
  const el = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null
  if (!el || !("selectionStart" in el) || typeof el.value !== "string") return null
  const caret = el.selectionStart ?? el.value.length
  if (el.matches(labelEditor)) {
    const x = parseFloat(el.style.left)
    const y = parseFloat(el.style.top)
    const size = parseFloat(el.style.fontSize)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(size)) return null
    return {
      label: { id: el.dataset.label || undefined, x, y, size, color: getComputedStyle(el).color, text: el.value.slice(0, 2000) },
      caret,
    }
  }
  const blockEl = el.closest<HTMLElement>("[data-block]")
  const id = blockEl?.getAttribute("data-block")
  if (!blockEl || !id || !el.matches(blockTextFields)) return null
  const n = [...blockEl.querySelectorAll<HTMLElement>(blockTextFields)].indexOf(el)
  const block = live.getState().view.blocks[id]
  const props = (block?.props ?? {}) as Record<string, unknown>
  const field = Object.keys(props).find((k) => props[k] === el.value)
  const t: Typing = { block: id, n: Math.max(0, n), caret }
  if (field) {
    const copy = live.copyText(id, field) ?? ""
    const s = textSplice(copy, el.value)
    t.field = field
    // A splice on the copy's text, so a long text isn't sent whole on each key.
    if (s.ins.length <= 8000) Object.assign(t, { at: s.at, del: s.del, ins: s.ins, len: copy.length })
  }
  return t
}

export { PresenceLayer }
