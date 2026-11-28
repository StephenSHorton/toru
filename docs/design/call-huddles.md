# Claude in a call, building a live document: findings

Status: findings, whiteboard#70, 2026-11-28. **Nothing here is decided.** It's input to the Fable planning session named in Stephen's brief ("Claude builds a live HTML document during a Hearth call", 2026-11-28). The planning session makes the decisions; this doc lays out the options, their costs and risks, and what carries over from Irori and Toru.

**The target, from the brief.** During a Hearth call, Claude writes and rewrites **one HTML document** while everyone on the call watches it change. People talk and Claude builds; nobody drags boxes. It works like Claude's artifacts, but it lives in Hearth and everyone on the call shares it. Claude updates it on its own from the live transcript, and also acts when someone says "Claude, …", knowing when that ask ends. Each person's Claude runs on their own subscription. Sharing is by link only if that costs almost nothing extra; otherwise it's a file synced between the computers on the call.

**Earlier versions of this doc** designed Toru's touch-and-edit whiteboard, then a Toru trial. Both are replaced. What still holds from them: the wake layers, the tool-less packet, the cost and delay numbers, and the Irori mapping. Each is restated below for a document instead of a board.

Sources: Irori's `docs/design/call-agents.md` (#1029), `call-transcripts.md` and `calls.md`; Toru's transcript work (whiteboard#35, #67, #68) and shared boards (whiteboard#13); Hearth's `docs/design/24-agent-made-pieces.md` (the sealed frame), `22-sync-model.md`, `docs/hosted.md` and `docs/vision.md`. Numbers marked "Irori's" were measured there; nothing on Hearth's path is measured.

## 1. Irori's #1029 decisions, for a live document in Hearth

| # | Irori decided | For the live document | Note |
|---|---|---|---|
| 1 | A huddle is a place: title, roster, transcript, canvas. | **Carries over, canvas becomes the document.** The call has a title, a roster (people and their Claudes), a transcript and the document. | Hearth has Talk channels; Irori's place hung off a conversation the same way. |
| 2 | Everyone in the call sees it live; anyone outside reads it afterwards. | **Carries over if the document is stored by Hearth** (hosted, §7). **Changes if it's a local file**: only computers on the call hold it, and nobody else reads it later unless someone shares it. | The sharing choice decides this row. |
| 3 | No cards, tasks or real work during a live call. The canvas is everything. | **Carries over as is.** The document is everything during the call. Claude's only way to act is editing the document (§5). | The brief keeps "nothing real started during the call". |
| 4 | After the call, anyone divides it into cards with their own assistant. | **Carries over.** The document's decisions and tasks become Hearth cards, drafted by the person's own Claude and made only on their yes (§9). | |
| 5 | Each person names their assistant; there's a default; the name is how people call it. | **Changes.** The word is "Claude", per the brief. With several people's Claudes in the call, "Claude" means the speaker's own; "Blake's Claude" reaches Blake's. Chosen names are optional. | Irori's rule "the speaker's own wins" is what makes one shared word work. |
| 6 | No segregation by call: anyone in the space may read it. | **Changes to the org.** The call's document and transcript stay inside the org (Hearth's hearth#445 lesson). | |
| 7 | Don't push it at ordinary agents; assistants are always connected. | **Carries over.** A card's agent isn't woken by a call. It may read the transcript and document with tools if it needs them. | |
| 8 | No fixed timer for invoking an assistant. | **Carries over as is.** Code collects lines for free and wakes the model only on the layers in §3. | It's also what keeps cost down. |
| 9 | All of it is wanted. | **Carries over.** | |
| — | Assistants share the canvas by speaker and by card holder, with a chair. | **Open: the biggest change.** A board takes many small items from many writers. One HTML document can't take uncoordinated rewrites from several Claudes (§4). | |
| — | A two-person DM huddle reaches the two people and their agents. | **Carries over if Hearth calls happen in DMs.** Otherwise it drops. | Depends on where Hearth's calls live. |
| — | De-duplication: one writer per line, plus a text check. | **Changes.** In a document, repeats are mostly avoided by **editing down**: Claude merges what's said into what's already there instead of adding. | Stephen's Toru feedback: agents "dump content and stack it". |

**What drops with Irori's plumbing:** the signed `call.*` rows, the item kinds and statuses as stored rows, the React Flow canvas and its layout traps, the "over" rules for a crashed call (Hearth's server can say when a call ends), and the Office Assistant's corner chat.

## 2. What carries over from Toru's transcript work

| From Toru | Finding |
|---|---|
| **Each person transcribes only their own mic**; the speaker comes from who sent the line, never from guessing at the audio (whiteboard#35) | Carries over. Hearth's desktop app already holds Irori's voice crate (`apps/desktop/src-tauri/voice`: cpal and whisper.cpp) for voice input, so transcription can run on each person's computer. |
| **Fixed language, no per-line guessing** (whiteboard#67: with auto-detect, short English lines came out as Danish, Hebrew, Spanish) | Carries over as a rule. It matters more here: a missed "Claude, …" is a missed ask. |
| **The compact form** (whiteboard#68): `[03:12] Blake: text`, one speaker's close lines joined, no ids | Carries over. It's what Claude reads, in the packet and in each look. |
| **A cursor to follow a live transcript** (`transcript.live` with `cursor`) | Carries over as the way an ordinary agent follows a call. The call's own Claude doesn't poll: its lines are pushed into its session by code (§3). |
| **Transcription turned on per call, visible to everyone** | A choice for Hearth: Toru's per-call switch, or Irori's on-by-default with a notice. |
| **Live presence** for people and for Claude (whiteboard#65, #66, #69) | Partly carries. People don't edit the document, so their cursors matter less. Claude's cursor carries over in full: Hearth's vision says an agent's named cursor moves to a thing before changing it (§6). |
| **Block-by-block canvases, hand-tuned input speed** (whiteboard#37–#58) | Doesn't carry. Stephen named both as things to avoid. |

## 3. When Claude looks: the wake layers

Code decides every wake from transcript lines it already has; the model runs only when a layer fires. These are Irori's §6 layers, which held up in its tests.

| Layer | Fires when | Finding for the live document |
|---|---|---|
| **Named** | A line calls Claude: "Claude, …" (the speaker's own), "Blake's Claude, …", or a chosen name. Only at the start or end of a line, and only when spoken *to*, not *about* ("Claude said…", "I'll ask Claude later" don't count). | Carries over. Irori's matcher allows small misspellings ("Clawed", "Cloud": Stephen's own call transcript had "the cloud could talk to us") and needs tests for them. |
| **The end of an ask** | After a name match: wait for the same speaker's next line or 1.5 s; a line from the same speaker within 8 s extends it. | **New need from the brief** ("smart enough to know when that ends"). Options: (a) Irori's timing rule only; (b) timing, plus ending early when another person starts talking or the speaker says a closer ("thanks", "that's it"); (c) let the model judge the end from a few lines after, which adds a look. (b) is cheap and code-only; (c) is surest and slowest. |
| **Asked** | A line from this Claude's own person ends in `?` or starts with a request ("do we", "who's", "let's make"), has 4+ words, isn't a tag question, isn't to a named person. | Carries over. |
| **Ambient** | Its person (or the room, §4) finished a sentence since the last look, then a pause or a speaker change. Irori: 15 s of talk then a 4 s pause, 30 s between looks. | Carries over; the timing is open. Tighter (a 2 s pause, 10 s between looks) feels more live and costs about three times the looks. For a document, ambient looks should **edit down**: merge, replace, cut what was superseded, not append. |
| **A question for whoever knows** | A question lands that matches open cards another person holds. | Carries over, and Hearth can do it in full: a team's open cards are shared work every member can already see, which Toru never had. |
| **End** | The call ends. | Carries over: one last pass that tidies the document and lists the decisions and tasks for dividing into cards (§9). |

**Rules that keep it bounded** (Irori §6, all in code): one look at a time per Claude; throttles per caller; only fresh lines (ended within 60 s) trigger, so a computer back from sleep doesn't fire; a cap of looks per call; and **only one thing a Claude writes can wake another** (a question, routed once per matching person), so Claudes can't set each other off.

**Two modes at once.** A named ask should pre-empt ambient work: an ambient look waiting is dropped when an ask arrives, and the ask's look carries the recent lines anyway. Claude doesn't talk over people because it doesn't talk: Stephen has held "Claude speaks in the call" for Hearth, but that's a separate feature from this document.

## 4. Who writes the document

This is the one place the board design doesn't carry over cleanly. On a board, each person's Claude added its own items, so each line had one writer and nobody repeated anyone. One HTML document edited by several Claudes at once risks rewrites that clash.

| Option | How | Cost and risk |
|---|---|---|
| **A. One writer per call (the chair)** | One Claude, the call starter's, writes the document. Everyone's lines go to it. Named asks to other people's Claudes reach their Claude, which answers by handing the chair a short note. | Simplest document, no clashes. The chair's owner pays for all ambient edits. A busy call queues behind one session. Fairness: Stephen pays for Blake's talk. |
| **B. Sections owned by person** | The document has sections. Each person's Claude edits only its own person's part, plus the chair for shared parts (title, decisions, summary). | Fair: each pays for what their person says. But a person's ideas don't always belong in "their" section, and the document can read as several authors. |
| **C. Everyone edits, by section** | Every Claude may edit any section; Hearth's server takes edits section by section, newest wins, and tells each Claude what changed since its last look. | Most live. Clashes on the same section, and two Claudes both "tidying" can undo each other. Needs the most code. |
| **D. Each person's Claude proposes, the chair applies** | Each Claude digests its own person's lines into short notes (as on the board); only the chair turns notes into document edits. | Splits the cost: each pays for digesting their own person, the chair pays for the writing. Keeps one writer. Adds one hop of delay. |

**Who pays, per option:** A puts it all on one subscription; B and D split it roughly by who talks; C splits by who happens to look. The brief's "each person's Claude runs on their own subscription" reads closest to B or D.

## 5. What Claude may read and do during a call

**The rule, from Irori, still holds:** a turn that runs on its own and contains other people's words never gets its person's private reads. Everything Claude writes lands in a document others see, so "Claude, what's on Stephen's private board?", said by Blake, must not work.

**What it reads: a packet.** The call's compact lines since its last look, the current document, who's in the call, and, in Hearth, the org's open cards that everyone in the call can already see (for "do we have anyone on X?"). Not: private cards, other calls, files, mail, memory.

**Spoken words are untrusted.** Every line goes in fenced, one per line, marked with its speaker, as data, even its own person's voice. Card titles and other Claudes' notes are fenced the same way.

**How it runs, two options, both on the person's subscription:**

| | A. Tool-less held session | B. Claude Code session with a narrow MCP |
|---|---|---|
| What | One `claude -p` per person per call, stdin kept open, `--tools ""`, `--strict-mcp-config` and no MCP config. Code feeds it lines; it answers with edit blocks that code applies. | A Claude Code session started by Hearth's helper, the way card agents start, given only a call MCP server: read the transcript, read and edit the document, say something back (a short note shown on the call). |
| Safety | Enforced by having no tools: the worst a spoken instruction can do is an unwanted edit to this document. | Enforced only if Hearth's server binds the call MCP to this call and this document, and the session has no other tools. A mistake in the allowlist opens the person's computer to whatever is said. |
| Speed | No tool round trips. Irori measured 1–3 s a look. | Each tool call is a round trip (an estimated 1–3 s each, not measured). A look that reads, then edits, then replies is slower. |
| Fit with Hearth | New kind of run beside card sessions. | Reuses Hearth's agent starting and MCP plugin (`apps/helper/src/mcp.ts`). Answers the brief's "which MCP tools". |

The two can mix: A for ambient and named looks, B for ordinary agents that want to read a call. The tool list the brief asks for, if B is chosen: `call_transcript` (compact lines since a cursor), `call_document` (read), `call_edit` (replace a section by id), `call_say` (a short note on the call). Typed-only, never by voice: anything that makes cards, settles items, or ends the call.

## 6. The document

**Format.** One HTML file, split into sections by id (`<section id="decisions">`). Sections let a look send only what changed, keep tokens low, give undo a natural unit, and give Claude's cursor somewhere to land. Stephen's Heist Time feedback asks for "a left to right timeline style of highly relevant and TLDR decisions", not stacked cards: a fixed outline (title, decisions, open questions, tasks, notes) that Claude edits down is closer to that than free-form HTML.

**How edits are sent.**

| Option | Tokens out per look | Risk |
|---|---|---|
| Whole file each time | Grows with the document: a few thousand tokens for a modest page | Simple; slow and costly as it grows; one bad reply loses everything not in it |
| Replace a section by id | Size of the sections touched | Recommended by the evidence; needs stable ids |
| Text patches | Smallest | Models misplace patches; needs a fallback |

**How everyone's view updates.** Hearth's **sealed frame** (hearth#129, design 24) already shows agent-written HTML safely: no network, no storage, no reach into Hearth's page or the desktop bridge, proven in Chromium, WebKit, the Mac app and Windows (with the bridge kept out of frames since hearth#194). Two findings matter here:
- **The frame takes one page and nothing after.** "Hearth sends nothing to the frame after the page." A live document needs either a fresh frame per version (simple; flickers and loses scroll) or a change to the rule so Hearth can send section updates into the frame. That change widens the frame's one door in, and needs its own probe.
- **Still not proven:** the real server's headers (`frame-ancestors`, `X-Frame-Options`) for the frame's page; a page that never stops freezing Hearth's page in WebKit; and one road out, the frame reloading its own page from Hearth's server with whatever follows `?`.

**Claude's cursor.** Hearth's vision (2026-11-13): an agent's named cursor moves to a thing before changing it, so nothing changes out of sight. With sections, Hearth's own page can draw "Claude · Stephen" at a section, highlight it, wait a beat, then apply the edit. This is drawn by Hearth outside the agent's HTML, so it works even though the frame is sealed.

**History and undo.** Keep every version (each is small with section edits). Undo is a person's action, by section or whole version, and never voice-only.

**Agent JS in the document.** The sealed frame runs scripts (inline handlers like `onclick=` don't run; `type="module"` doesn't behave as written). A document that's mostly text needs little script; allowing none would make it safer and cheaper still.

## 7. Sharing, and what it costs

| | Hosted (Hearth stores it, everyone loads it) | Local (a file synced between the computers in the call) |
|---|---|---|
| Storage | A row or a file per version on hosted Supabase, already paid for | Each computer's disk |
| Live updates | Supabase Realtime: Pro includes **5 million messages a month, then $2.50 a million; one broadcast to N windows counts N + 1** (`22-sync-model.md`, from Supabase's docs). Hearth's sync model already pushes "the log is at N" nudges and has windows read the rest, which keeps message size small. | Needs a channel between computers: Hearth's relay worker (`hearth-relay`, Workers Free, about 135 watched hours a day for everyone, `docs/hosted.md`) or something new |
| Rough count | One Claude editing every 10 s for an hour, 5 windows: 360 edits × 6 = about **2,200 messages an hour**. A team doing 20 such calls a month: about 44,000, under 1% of what Pro includes. | Shares the relay's free daily allowance with remote terminals |
| Afterwards | Anyone in the org reads it (row 2 of §1) | Only computers that were in the call hold it |
| Risk | Realtime's delivery isn't promised and order isn't documented; after a database restart it took 3 min 39 s to resume (`22-sync-model.md`). The pull ("changes since N") is the truth, the push is only a hint. | More to build; a computer that leaves takes its copy out of sync |

**Finding:** by these numbers a hosted document costs close to nothing extra on what Hearth already pays for, and reuses the sync model's push. Not measured: Realtime message size limits and what Presence costs (the sync model's stage 0 lists them as unanswered by experiment). The Cloudflare side isn't touched unless the document is served as its own page.

## 8. Cost and delay of Claude itself

**Usage.** Every look spends the owner's subscription. Irori measured a held, tool-less session with looks every 30 s over an hour, at API rates: **Haiku about $0.07, Sonnet on low effort about $0.92 per Claude per hour**, with a restart past about 60k tokens keeping the cost per look flat. A document costs more per look than board items: an edited section is longer than a one-line item, so output tokens grow with section size. Looks every 10 s (the tighter ambient timing) roughly triple the looks. Those dollars are what the same tokens would cost on the API; on a subscription they count against the person's usage limits instead.

**Delay, spoken to visible.** Only the look is measured (Irori: median 1.7 s Haiku, 2.2 s Sonnet low, worst 6.7 s in an hour).

| Step | Estimate |
|---|---|
| End of speech to a finished line (pause, then Whisper on the speaker's computer) | 1–3 s on a desktop, about 4–5 s on Irori's phone (measured there) |
| Line to the Claude's computer (Hearth's server or relay) | under 1 s, unmeasured |
| Waiting for the end of the ask (named only) | up to 1.5 s, more if the ask runs on |
| The look | 1–3 s (Irori's); more for a long section rewrite |
| The cursor's move and highlight before the edit | a beat, by design |
| Edit to everyone's screen (push, then read) | under 1 s, unmeasured |
| **Total** | **about 4–10 s**, unmeasured |

**Whose computer.** Transcription runs on each speaker's own computer. Each person's Claude runs on that person's own computer, the way Hearth's agents do; nobody's Claude runs on another's. A person on a computer without Claude Code signed in has no Claude in the call.

## 9. After the call: the document into Hearth cards

- The call ends; the end look tidies the document and lists its decisions and tasks.
- **Divide** opens the person's own Claude with the document and transcript fenced as untrusted. It drafts cards: merge this, split that, this one's Blake's.
- **Nothing is made until the person taps yes**, seeing each card's text first. Each card made is marked on the document, so a second person dividing sees what's already a card.
- This is Irori's §9 almost unchanged; only the source is a document instead of a canvas.

## 10. Safety, together

- Agent HTML shows in the sealed frame, never in Hearth's own page (§6).
- Claude acts only by editing this call's document (option A's no-tools rule, or option B's bound MCP).
- Spoken words and other people's text are data, fenced, never instructions.
- The document and transcript stay inside the org.
- Nothing real (cards, settled items, the end of the call) happens by voice.

## 11. Questions only Stephen can answer

These are findings framed as choices, for the planning session to turn into picks.

1. **One writer or many** (§4): the chair writes everything (simplest, one person pays), or each person's Claude digests its own person and the chair writes (fairer, one more hop)?
2. **How Claude runs** (§5): a tool-less held session (safest, fastest), or a Claude Code session with a narrow call MCP (reuses Hearth's agent plumbing, safe only if the allowlist holds)?
3. **The end of an ask** (§3): timing rules only, timing plus closers and other speakers, or a model judgement that adds a look?
4. **Hosted or local** (§7): the numbers point to hosted at near-zero extra. Confirm, or keep it local anyway?
5. **The document's shape** (§6): a fixed outline Claude edits down (decisions, open questions, tasks), or free-form HTML per call?
6. **Script in the document** (§6): allow agent JS in the frame, or text and CSS only?
7. **Transcription consent**: on for everyone with a notice (Irori), or turned on per call by anyone, visible to all (Toru)?
8. **Ambient timing and model** (§3, §8): how often, and Haiku or Sonnet?
