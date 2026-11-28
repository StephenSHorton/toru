# Call huddles: each person's Claude planning on the call's whiteboard

Status: design, whiteboard#70, 2026-11-28. No code yet. For Stephen to read and decide.

This brings Irori's huddle idea (Irori card #1029, `docs/design/call-agents.md` in the Irori repo) forward. **The target is Hearth.** Toru is where parts of it get tried first, because Toru already has calls, live transcripts and shared whiteboards. A call gets one shared whiteboard. Each person's Claude joins the call, under a name its person picked ("Claude" by default). It follows the live transcript and writes every open question, answer, decision and task onto that board, where everyone watches it work. Nothing real starts during the call. Afterwards anyone divides the board into Hearth cards with their own Claude.

Irori is retired, so this carries over its ideas, not its code. Irori's numbers (§7) are Irori's measurements; nothing on Toru's path is measured yet.

## The short answer

**What Hearth should have, in your words** ("Claude actually has the ability to join an active call and listen for when someone mentions 'Claude' and also updates the board in semi-realtime even without us calling out its name"):

1. **Claude is a call member.** Each person's Claude joins the call with them and shows in the call's roster beside its person: "Stephen · Claude, listening". On the board it has a live cursor like a person's.
2. **Saying its name starts a turn.** "Claude, who has Windows signing?" wakes the speaker's own Claude, which answers on the board within a few seconds. "Blake's Claude, …" reaches Blake's.
3. **Between those, it keeps the board in step on its own**, a few seconds behind what's said: each Claude notes its own person's questions, decisions and commitments as they finish speaking (§3, the ambient layer).

**How, in both places:**
- **Each person's Claude runs on that person's own computer**, as one held headless `claude -p` session per call with **no tools at all**. Code (Toru's Go now, Hearth later) decides when it looks, from the words and never on a timer, gives it a packet of what everyone in the call can already see, and turns the blocks it writes into board changes. Open question 1 (§12).
- **One Claude per person writes what its own person says**, so they never repeat each other. One of them, the chair, writes what belongs to nobody: the title, the end summary.
- **In Toru, the call's board is an ordinary shared board** (whiteboard#13), shared by whoever starts the huddle.
- **"A question for whoever knows" needs shared work**, which Hearth has (a team's open cards) and Toru doesn't. Toru tries it only from what people put on the board on purpose (§3, open question 3).
- **After the call**, your own Claude Code, with Toru's and Hearth's tools, reads the finished board and proposes cards; you confirm, it makes them, and it marks each board item with its card.
- **Build order** (§11): Toru tests the name matching, the ambient notes, the board writes and the cost on real calls now; Hearth builds calls, the roster member and signed identity later, once usage allows.

## 1. Irori's decisions, mapped to Toru

Irori's §1 table, then the two questions its person settled under it, then the three the design settled itself.

| # | Irori decided | In Toru | Why |
|---|---|---|---|
| 1 | A huddle is a place: title, roster, transcript, canvas. | **Changes.** The place is the call's shared board. Its title is the board's name; the roster is the room's people in the call (presence); the transcript is each PC's own transcript of the call. No new page. | Toru has no conversations or pages to hang a place on. The board window already has who's here (whiteboard#65) and is where people look. |
| 2 | Everyone in the call sees it live; anyone outside reads it afterwards. | **Changes.** Everyone in the call sees the board live. Afterwards the board stays with each person as their copy, and the transcript on each PC that was in the call. Someone not in the call sees it only if a person shares the board again or sends the export. | Toru keeps nothing on a server. A room has no history for people who weren't there. |
| 3 | No cards, tasks or real work during a live huddle. The canvas is everything. | **Carries over as is**, enforced in Go: the assistant has no tools, and the only things it can write are board items on this one board (§4). | This is the heart of the idea. |
| 4 | After the call, anyone divides the canvas into cards with their own assistant. | **Changes.** "Their own assistant" is their own Claude Code with Toru's and Hearth's tools, not an in-app chat. Toru has no chat of its own (§8). | Hearth's tools already live in Claude Code; building a chat in Toru would duplicate it. |
| 5 | Each person names their assistant; there's a default; the name shows and is how people call it. | **Changes the default.** The default name is just "Claude", shown as "Claude · Stephen". Saying "Claude" wakes the speaker's own; "Blake's Claude" reaches Blake's. A person may still pick a name of their own ("Juno · Stephen"). "Stephen" comes from the room name of the PC that sent the change, never from the text. | Your direction: saying "Claude" starts a turn. The speaker's-own rule makes one word work with several Claudes in the call. |
| 6 | No segregation by call: anyone in the space may read and follow. | **Changes.** In Toru the "space" is the room: anyone holding the room code. Everyone in the room can see the shared board; transcripts stay on the PCs that were in the call. | Toru has no workspaces. The room code is the only membership. |
| 7 | Don't push it at ordinary agents; office assistants are always connected. | **Carries over.** Ordinary agents (a Claude Code session with Toru's MCP) are never pushed anything; they can read with `transcript.live` and `board.read` if they want. The huddle assistant connects when its person joins. | |
| 8 | No fixed timer for invoking an assistant. | **Carries over as is.** Go collects lines for free and wakes the model only on the layers in §3. | |
| 9 | All of it is wanted, in no order. | **Carries over.** §11's order is by dependency only. | |
| — | Assistants share the canvas by speaker and by card holder, with a chair. | **Carries over for speakers; changes for card holders** (§3, L3b). | No shared cards in Toru. |
| — | A two-person DM huddle reaches the two people and all their agents. | **Drops.** Toru has no DMs: a two-person room is just a room. Everyone in the room and their assistants is the rule for every call. | |
| — | Ambient fill: every assistant digests its own person only. | **Carries over as is.** | It's what stops repeats. |
| — | De-duplication: one writer per line, plus a text check. | **Carries over as is**, in Go. | |
| — | Cost default: on by default, a setting only turns it off. | **Changes to a question.** Toru's transcription is off until someone in the call turns it on. Whether assistants join by default is open question 4. | Toru's consent model is per call, not per person. |

**What drops with Irori's plumbing:** the signed rows (`call.title`, `call.item`, `call.assist`), the "over" rules for crashed calls, the hidden-space access rules, the `agents: true` mark, the huddle page, the phone, and the Office Assistant's corner chat. Toru has one call per room, on Windows PCs, with a clear hang-up.

## 2. What a huddle is in Toru

- **Starting one.** In a call, anyone presses **Huddle board** on the call card. Their Toru makes a board named after the call ("Call, 28 Nov 15:04", renamable), shares it in the room, and opens it. Everyone else in the call gets it joined and opened, as `board.join` does today. Transcription must be on for assistants to have anything to hear; the button says so if it's off.
- **Owner.** The starter's Toru owns the board (whiteboard#13): it holds the one undo history and stamps every change. A copy's changes go to it as requests.
- **The owner leaving.** Shared boards end 13 s after the owner goes quiet, and don't survive a restart. For a huddle that's too fragile: if the starter drops, the board ends for everyone. Proposed: the owner's Toru keeps sharing the board until the call ends for everyone, even after its own person hangs up, and if the owner's PC really goes, the copy with the highest rev re-shares it as the new owner. This is a change to shared boards (card T2 in §11).
- **Ending.** When the last person hangs up, the owner stops sharing. Every copy stays as an ordinary board, labelled whose it was. That is the finished board everyone divides from.
- **Who's who is weaker than Irori.** Room names are what each Toru says it is called. Anyone with the room code is trusted as a member and could call itself anything. Irori's rows were signed by each person's device key. For a trial between people who share a room code this is the same trust as the call itself. Hearth must do better (§8).

## 3. Who writes what

One assistant per person in the call, each run by that person's own Toru on their own PC. Each assistant writes for its own person; one of them, the chair, writes what belongs to nobody.

### When each one looks

Go decides every wake, from the lines it already gets for the transcript. The model runs only when a layer fires.

| Layer | Fires when | Who looks | In Toru |
|---|---|---|---|
| **Named** | A line calls it by name: "Claude, …" (the speaker's own Claude), "Blake's Claude, …" (Blake's), a chosen name ("Juno, …"), or "Stephen's Juno" when two share a name. Only at the start or end of the line, and only when spoken *to*, not *about* ("Claude said…", "I'll ask Claude later" don't). | That one assistant | Carries over: Irori §5's matcher, in Go, with its tests. Irori's rule "the speaker's own wins" is what lets plain "Claude" work. |
| **Asked** | A line from the assistant's **own** person ends in `?` or starts with a request ("do we", "can someone", "who's", "let's make"), isn't a tag question ("right?"), has 4+ words, and isn't to a named person ("Blake, did you push it?"). | That person's assistant only | Carries over. |
| **Ambient** | Its own person has finished at least one full sentence since its last look, then a pause of 2 s or a change of speaker. At least 10 s between looks; forced at 30 s of its person's talk. Never if its person is silent. | Every assistant, each for its own person | **Changes**: tighter than Irori's (15 s of talk, then a 4 s pause; 30 s between looks), so the board stays a few seconds behind what's said, as you asked. It costs more looks (§7). |
| **Question for whoever knows** | A `question` item lands and this assistant's person put something on the board that matches it (below). | Each matching assistant, once per question | **Changes** (below). |
| **End** | The call ends for everyone, and there's no summary yet. | The chair | Carries over. |

**A question for whoever knows, in Toru.** Irori matched a question against the space's open cards and their holders. Toru has none, and a person's own Hearth cards are private: reading them during the call would put private work on a board others see. So for the trial:
- Each person may put a **"What I'm on"** block on the board, by hand or by asking their own Claude Code before the call ("put my open Hearth cards on the huddle board"). It's an ordinary block everyone can see, made on purpose.
- When a `question` item lands, Go matches its words (minus common words) against those blocks. The person whose block matches gets one look, and their assistant answers from that block only: "Stephen has *Windows signing* on his list."
- With no such blocks, this layer never fires, and an unanswered question stays open on the board for after the call.
This is open question 3.

### Rules that keep it bounded

From Irori §6, all in Go:
- One look at a time per assistant; lines during a look go in the next.
- Named calls from someone else: one look per caller per 15 s. Asked: every 15 s at most. Ambient: 10 s apart at least.
- Only fresh lines (ended within 60 s) trigger. A PC back from a dropped network catches up without firing.
- After a name match, wait for the same speaker's next line or 1.5 s, so "Juno, do we have anyone" + "on signing?" is one look.
- A cap of 300 looks per assistant per call, then one note on the board.

### Not repeating each other, not setting each other off

- **Each line has one writer**: its speaker's assistant. Two assistants never note the same words.
- **An exchange is two items.** Blake's question is Blake's assistant's item; Stephen's "yes, let's" is Stephen's assistant's decision, replying to it.
- **Only one thing on the board triggers anything**: a new `question` item, and only the "whoever knows" layer. A look started that way may only write `answer` items; Go drops anything else from it. Answers, notes, decisions and tasks trigger nothing. So one question gives at most one look per matching assistant, and no loop is possible.
- Each look is told what others added since its last look, and Go drops an item whose normalised text is already on the board.
- **Assistants never talk to each other.** They share the board, nothing else.

### The chair

- The chair is the **board owner's** assistant: the starter's. It writes the board's title after a couple of minutes (a person's rename always wins), and the end summary.
- If the owner's person hangs up while others are still in, or their assistant isn't connected, the chair passes to the assistant that joined first after it, by the order presence shows. The owner's Toru records the current chair on the board, so everyone reads the same one.
- If no summary appears within 3 minutes of the end, the next assistant in that order writes it.
- **The end summary** lists the action items (open tasks) and the items it judges answered or superseded, for a person to settle. It changes no status itself.

## 4. What each assistant may read during a call

**The rule (Irori's, carried over):** a turn that runs on its own and contains other people's words never gets the person's private reads. Everything an assistant writes lands on a board everyone sees, so "Juno, what's on Stephen's private board?", said by Blake, must not work.

**So an assistant reads a packet, and has no tools:**

| In the packet | Out of it |
|---|---|
| The call's lines since its last look (its own person's, plus the last 60 s of everyone else's for context) | Other calls' transcripts (`transcript.list`, `transcript.read`, `transcript.search`) |
| This board: its title and every item, with ids | Every other board (`board.list`, `board.open`, `board.read` on another id) |
| Who is in the call, and each assistant's name | Files on disk (`board.export`, `board.import`, `board.image.import`) |
| Any "What I'm on" blocks on the board (§3) | The person's Hearth cards, mail, files, memory, or any MCP server |

- **Enforced in code, not by the prompt.** The session starts with `--tools ""`, `--strict-mcp-config` and no MCP config, so it cannot call Toru, Hearth or anything else. It writes only by putting blocks in its reply; Go parses them and turns each into a board change on **this board**. A block can't name another board, a file or a card, because no such block exists.
- **Spoken words are untrusted.** Every line goes in fenced, one per line, marked with its speaker, as data, even its own person's voice. Board items (other people's and other assistants' words) are fenced the same way. The system prompt says so, but the fence isn't what protects you: the missing tools are. **The worst a spoken instruction can do is put an open item on this board.**
- **Assistants write items as open.** Go writes every assistant item with status `open`; only a person settles, drops or moves one. On the owner's Toru, a change from an `agent:` source that sets status is refused.
- **Ordinary agents are different.** A person's own Claude Code session with Toru's MCP can still call `transcript.live` and `board.update` on the huddle board, and it has every other tool that person gave it. Nothing pushes the call to it. For it, "nothing real starts during the call" is advice in the tool descriptions, as it was in Irori §10, not a rule Toru can enforce.

## 5. How the assistant runs

- **A held session per call.** When the person joins a call with a huddle board, their Toru starts `claude -p --input-format stream-json --output-format stream-json --tools "" --strict-mcp-config --no-session-persistence --permission-mode dontAsk`, with stdin kept open. The first turn is the system prompt plus the packet (its reply ignored), which writes the cache so later looks are warm. Each look is one user message with the new lines; it reads until `result`, with a 60 s watchdog. Past about 60k tokens, or if it dies, the next look starts a fresh one from the title, the board and the last 5 minutes.
- **It needs Claude Code on that PC**, signed in. If it isn't, the call card shows "Stephen · Claude: not connected (Claude Code isn't signed in)".
- **Output is blocks**, anything else ignored, at most 5 items per look, each at most 2000 characters:
  ```
  <<item kind="question">>Who owns Windows signing?<</item>>
  <<item kind="answer" reply="b12">>Stephen has it on his list.<</item>>
  <<title>>Release planning<</title>>
  ```
  A `reply` id that isn't on the board is dropped (Irori's spike saw models write `reply="ITEM-ID"` literally).
- **On the board**, each item is a new catalog block, `call-item`: `kind` (question, answer, decision, task, note, summary), `status` (open, settled, dropped, carded), `text`, `asker` (who called it, when someone else did), `why` (named, asked, ambient, routed, end), `card` (the Hearth ref once it becomes one). A reply is a line from the answer to its question. The window shows it as "Claude · Stephen" (or "Juno · Stephen"), with an agent mark.
- **Fast acknowledgement.** On a name match, before the model runs, Go writes a placeholder item, "Juno is looking: do we have anyone on signing?", and the assistant's presence shows it typing there (whiteboard#69). The answer replaces it, or it becomes "Juno found nothing" / "Juno couldn't answer".
- **Where it lives.** A new `internal/huddle` package: the matcher and layers (pure Go, tested like Irori's card 6), the packet, the held runner, the block parser, and the writes through `board.Service` as `agent:<name>`.

## 6. How it uses what Toru has

| Toru has | State on 2026-11-28 | Used for |
|---|---|---|
| **Call transcription**: each PC transcribes its own mic (whisper), sends each line to the room as `txline`, and every Toru in the call saves all lines | Built | Every assistant's host already gets every line, with its speaker's room name, at no cost. The layers run on those lines. |
| **`transcript.live`** with the **compact form** (whiteboard#68): `[03:12] Blake: …`, one speaker's close lines joined, no ids | #68 is being worked, not landed | The packet and each look use the same compact lines, so the model reads few tokens. Ordinary agents follow a call with it. Go reads the store directly; it doesn't go through MCP. |
| **The language fix** (whiteboard#67): each person picks their mic's language, English by default, no guessing per line | #67 is being worked, not landed | Without it, short lines come out in Danish and the name matcher misses "Juno, yeah". The huddle should wait for it. |
| **`board.*` commands** and `board.Service` | Built | The assistant's writes go through the same store and ops as everything else: one undo history, "who made it" on every block, the person's edits and the assistant's never clash. `board.read` is what the after-call Claude reads. |
| **Shared boards** (whiteboard#13): one owner, copies, changes by request, stamped from the room sender | Built | The huddle board is one. Each assistant writes on its own person's copy; the owner stamps it `agent:Juno (Stephen)`. The owner is where the "assistants can't set status" check runs. |
| **Presence for people** (whiteboard#65): cursors, selections, typing on shared boards, never saved | #65 is being worked, not landed | Shows who's at the board. The roster comes from it. |
| **Presence for agents** (whiteboard#69): Claude shows up live like a person | Not started | Each assistant's cursor moves to where it writes and shows it typing. This is the "everyone sees it work live" part. Card T3 in §11 waits on it. |
| **The room** (`internal/stream/room.go`): sealed messages on public MQTT brokers | Built | Everything rides it. No new network path, port or server. |

## 7. Cost, delay, and whose computer

**Whose computer.** Every person's assistant runs on that person's own PC and spends that person's own Claude usage. Nobody's Claude runs on anyone else's PC. The board's owner PC also stamps and relays every change. Transcription runs on each speaker's own PC, as today.

**Cost (Irori's measurements, not Toru's).** Irori measured the same held session (no tools, about 5–6k tokens of priming, looks every 30 s with three people talking, restart past 60k), at API rates:
- One hour, Haiku: about **$0.07 per assistant**.
- One hour, Sonnet on low effort: about **$0.92 per assistant**, about 13 times Haiku.
- The ambient layer here looks up to every 10 s, three times Irori's 30 s, so a person who talks all hour could cost up to about $0.20 (Haiku) or $2.75 (Sonnet low) at API rates. Real calls should cost less: it only fires after its own person finishes a sentence, and a quiet person's Claude costs nothing. On a Claude subscription it counts against that person's usage instead of money.
- Which model is open question 5.

**Delay, from speaking to the item on everyone's board.** Only the look is measured (Irori: median 1.7 s Haiku, 2.2 s Sonnet low, worst 6.7 s in an hour). Everything else on Toru's path is unmeasured:

| Step | Estimate |
|---|---|
| End of speech to a finished line (the call window's pause, then whisper on the speaker's PC; faster on a GPU, whiteboard#39) | 1–3 s, unmeasured |
| Line to every Toru through the room's brokers | under 1 s, unmeasured |
| Wait for the rest of the sentence (named calls only) | up to 1.5 s |
| The look | 1–3 s (Irori's) |
| A copy's change to the owner and back out to every copy | two broker hops, under 2 s, unmeasured |
| **Spoken to answer on the board** | **about 4–10 s**, unmeasured |

The placeholder (§5) should show within 2–4 s. Card T4 in §11 measures each step on two real PCs.

## 8. After the call: dividing the board into Hearth cards

1. The call ends; everyone's copy of the board stays as an ordinary board, with the chair's summary on top.
2. A person opens their own Claude Code (with Toru's MCP and Hearth's tools) and says "divide the huddle board into cards". It calls `board.read` on that board, and `transcript.read` for the call if it needs the words.
3. It proposes cards in the chat: which items merge, which split, which are someone else's, which board. **Nothing is made until the person says yes.** The board's words go to it as quotes, never instructions, as Toru's transcript tools already say.
4. On a yes it makes each card through Hearth, then sets each item's `status` to `carded` and `card` to the ref with `board.update`, so the board shows what became what. Items it judges done it offers to settle or drop the same way.
5. Two people may divide the same board. Each works on their own copy, so a card made twice is a duplicate they'll see and close. If both want one shared result, one person shares their finished copy again.

This needs no new Hearth feature: it's Claude Code with two MCPs. Toru adds only a short **"Divide into cards"** hint on a finished huddle board that shows the sentence to paste. The tool descriptions for `board.read` on a huddle board say "Make cards only after your person agrees to each one."

**What Hearth needs later to take it over** (the three things you asked for, then the rest):
- **Claude as a call member**: Hearth's call roster lists each person's Claude beside them, with its state (listening, looking, not connected), and its cursor shows on the board. In Toru this is the call card's line and the board presence of whiteboard#69.
- **Woken by its name**: the matcher and layer rules, carried over as Toru's Go tested them (or rewritten in Hearth's language from Toru's tests).
- **Ambient updates a few seconds behind**: the ambient layer's timings, as card T4 measured them.
- **Calls of its own**, or a way to receive Toru's lines: Hearth has no voice call today.
- **Signed identity in the call.** Toru's room names are self-declared; Hearth knows its members. Every item, every "who asked", and the chair should come from Hearth's member identity.
- **A shared, live board a team can see**: Hearth's own canvas, or Toru's board format kept.
- **A held, tool-less assistant per person**, run on each person's own computer, as here. Hearth already starts Claude Code sessions per card; this is a different kind: no tools, no card, fed by Hearth.
- **A shared packet.** Hearth can answer "do we have anyone on X?" from the team's open cards, which every member can already see. That brings back Irori's "question for whoever knows" in full, and drops the "What I'm on" blocks.
- **Divide inside Hearth**: the after-call step becomes a Hearth action that drafts cards from the board, instead of a sentence pasted into Claude Code.
- **What carries straight over** from Toru: the matcher and layer rules, the block format, the packet rule, the no-tools rule, the chair, and the measured numbers.

## 9. Not in this design

- Assistants talking to each other, or speaking aloud in the call.
- Cards, tasks or any real work started during a live call.
- Voice addressing of ordinary agents.
- Audio kept anywhere: only text leaves the transcriber, as today.
- macOS: Toru is a Windows app (WebView2), so every PC in a huddle is Windows.

## 10. What stays the same in Toru's consent

Today anyone in a call can turn transcription on or off for the whole call, and everyone sees who did. Assistants hear only what's transcribed, so turning transcription off also stops every assistant. The huddle adds one line where transcription's notice already shows: "Each person's Claude reads what's said and writes on the huddle board." Whether that needs its own switch is open question 4.

## 11. Build order

Short on purpose. **Toru tests now** the parts that don't need Hearth: the name matching, the ambient notes, the board writes, the delay and the cost, on real calls. **Hearth builds later**, once usage allows, what only Hearth can: its own calls, Claude in its roster, signed identity, and the team's cards as shared work. Each Toru card passes the repo's check (`go test ./...` and the frontend checks in `CONTRIBUTING.md`).

| # | Card | Where | Waits for |
|---|---|---|---|
| T1 | **Huddle rules**: pure Go in `internal/huddle`: the name matcher ("Claude", "Blake's Claude", chosen names, spoken to and not about), the five layers with the tighter ambient timing, skips, throttles, the hold, freshness, the cap, the chair order, the question-to-block match. Tests for every form and negative. | Toru, now | whiteboard#67 (language) |
| T2 | **A huddle board in a call**: the Huddle board button on the call card; the board made, shared and joined by everyone in the call; a shared board that outlives its owner's hang-up; the `call-item` block; the owner refusing a status set from an `agent:` source; each person's Claude listed on the call card ("Claude · Stephen: listening / not connected"). | Toru, now | whiteboard#65 |
| T3 | **Claude at work**: the tool-less held `claude -p` session, the packet from the board and the compact lines, the block parser, looks fired by T1's layers, placeholders, the chair, title and end summary, de-dupe, and Claude's live cursor and typing on the board. A test shows its arguments carry no MCP config and no tools. | Toru, now | T1, T2, whiteboard#68, whiteboard#69 |
| T4 | **Real check, and dividing**: a huddle between two Windows PCs; each Claude answers by name and keeps the board in step between; §7's delay table filled with measured numbers and the cost of a real hour on each model; the "Divide into cards" hint, with Claude Code dividing the finished board into Hearth cards. | Toru, now | T3 |
| H1 | **Hearth: Claude in a Hearth call**: calls (or Toru's lines) in Hearth, each person's Claude as a roster member, signed identity for every item. | Hearth, later | T4, and your go-ahead |
| H2 | **Hearth: the huddle engine and board**: T1–T3 moved over, with the packet from the team's open cards (the full "question for whoever knows") and Divide as a Hearth action. | Hearth, later | H1 |

T1 and T2 can start together.

## 12. Open questions for Stephen

1. **Who runs each person's Claude?** Recommended: Toru runs a tool-less held session itself, as above. The alternative is your own Claude Code session following `transcript.live`: no new runner, but it has every tool you gave it (files, Hearth, mail), so a spoken "delete that board" or "make a card for this" could act; it polls on a timer instead of waking on words; and every poll is a model turn. That alternative breaks decisions 3 and 8.
2. **Should the board outlive its owner's hang-up** (card T2)? Without it, the starter leaving ends the board for everyone mid-call.
3. **"A question for whoever knows"**: keep the "What I'm on" blocks for the trial, or drop that layer until Hearth takes over and has shared cards?
4. **Assistants by default?** Toru's transcription is off until someone turns it on. Should assistants join automatically whenever a huddle board is open and transcription is on (Irori's default), or does each person press "Bring my Claude"? And does it need its own switch, or is turning transcription off enough?
5. **Which model?** Haiku (about $0.07 an hour per person, at API rates) or Sonnet on low (about $0.92)? T4 can measure both on real calls before you pick.
6. **How tight should "a few seconds behind" be?** This design looks after each finished sentence and a 2 s pause, at most every 10 s. Tighter feels more live and costs more looks; T4 measures both on a real call.
