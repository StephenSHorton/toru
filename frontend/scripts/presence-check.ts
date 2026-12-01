// presence-check: the whiteboard's presence parts without a browser
// (whiteboard#65): the sender's cap, what others' presence the window keeps,
// and the text merge the window and Go share.
//
//   bun scripts/presence-check.ts
import {
  agentGlideMs,
  agentIdleMs,
  agentLabel,
  agentOpacity,
  agentSayMs,
  AgentStage,
  agentStageMax,
  agentTypeCapMs,
  agentTypeCps,
  chatMax,
  colorOf,
  CursorChat,
  ease,
  glide,
  memoryPresence,
  PresencePeers,
  PresenceSender,
  typedText,
  type Chat,
  type PeerEvent,
} from "../src/whiteboard/presence";
import { mapCaret, merge3, textSplice } from "../src/whiteboard/text-merge";
import { LiveBoard } from "../src/whiteboard/live";
import { emptyBoard, memoryLink } from "../src/whiteboard/links";
import type { BoardDoc } from "../src/whiteboard/document";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${!cond && detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The sender: at most about 30 a second, the newest last, nothing when nothing changes.
{
  const sent: string[] = [];
  const s = new PresenceSender("b", { send: async (_b, body) => void sent.push(body), subscribe: () => () => {} });
  const start = Date.now();
  let i = 0;
  while (Date.now() - start < 1000) {
    s.set({ cursor: { x: i++, y: 0 } });
    await sleep(1);
  }
  await sleep(100);
  const last = JSON.parse(sent[sent.length - 1]);
  ok("the window sends at most about 30 presence messages a second", sent.length <= 33 && sent.length >= 20, { calls: i, sent: sent.length });
  ok("the newest presence is the last one sent", last.cursor.x === i - 1, last);
  const before = sent.length;
  s.set({ cursor: { x: i - 1, y: 0 } });
  await sleep(80);
  ok("nothing new, nothing sent", sent.length === before);
  s.stop();
  ok("closing says the person has gone", sent[sent.length - 1] === "");
}

// Others: newest wins, gone goes, two people on one screen never share a colour.
{
  let hear: (e: PeerEvent) => void = () => {};
  const peers = new PresencePeers("b", { send: async () => {}, subscribe: (_b, on) => ((hear = on), () => {}) });
  hear({ board: "b", peer: "p1", name: "Ann", seq: 5, body: { cursor: { x: 1, y: 1 } } });
  hear({ board: "b", peer: "p1", name: "Ann", seq: 4, body: { cursor: { x: 9, y: 9 } } });
  ok("a late presence never replaces a newer one", peers.getPeers()[0].body.cursor?.x === 1);
  // Two ids that pick the same colour.
  let other = "";
  for (let n = 0; n < 1000 && !other; n++) if (`q${n}` !== "p1" && colorOf(`q${n}`) === colorOf("p1")) other = `q${n}`;
  hear({ board: "b", peer: other, name: "Bo", seq: 1, body: {} });
  const [x, y] = peers.getPeers();
  ok("two people whose ids pick one colour get two colours", x.color !== y.color, [x.color, y.color]);
  hear({ board: "b", peer: "p1", name: "Ann", seq: 6, gone: true });
  ok("gone is gone", peers.getPeers().length === 1 && peers.getPeers()[0].name === "Bo");
  peers.stop();
}

// Two windows in one page (memoryPresence): each hears the other, never itself.
{
  const room = memoryPresence();
  const a = room.as("pa", "Ann");
  const b = room.as("pb", "Bo");
  const atA = new PresencePeers("brd", a);
  const atB = new PresencePeers("brd", b);
  const sa = new PresenceSender("brd", a);
  sa.set({ selection: ["n1"] });
  await sleep(50);
  ok("the other window hears it", atB.getPeers()[0]?.body.selection?.[0] === "n1");
  ok("a window never hears itself", atA.getPeers().length === 0);
  sa.stop();
  await sleep(10);
  ok("and hears it go", atB.getPeers().length === 0);
  atA.stop();
  atB.stop();
}

// Typing travels as a splice on the board's text.
{
  const copy = "Goal: build this";
  const typed = "Goal: build this board";
  const s = textSplice(copy, typed);
  ok("a splice carries only what was typed", s.at === copy.length && s.del === 0 && s.ins === " board", s);
  ok("the other window rebuilds the text from it", typedText({ ...s, len: copy.length, caret: 0 }, copy) === typed);
  ok("a copy that differs shows no text, only the caret", typedText({ ...s, len: copy.length, caret: 0 }, copy + "!") === undefined);
}

// The merge, as Go's (internal/board/textmerge_test.go has the same cases).
{
  const cases: [string, string, string, string][] = [
    ["hello", "hello", "hello world", "hello world"],
    ["ab", "aXb", "aYb", "aXYb"],
    ["Idea:", "Idea: Stephen", "Idea: Blake", "Idea: Stephen Blake"],
    ["one two three", "one three", "one two three four", "one three four"],
    ["the cat sat", "the dog sat", "the bird sat", "the dogbird sat"],
    ["😀", "😀a", "b😀", "b😀a"],
  ];
  for (const [base, cur, mine, want] of cases) ok(`merge3(${JSON.stringify(base)}, ${JSON.stringify(cur)}, ${JSON.stringify(mine)})`, merge3(base, cur, mine) === want, merge3(base, cur, mine));
  ok("the caret stays by the person's letters when others' land before it", mapCaret("Idea: B", "Idea: S B", 7) === 9);
}

// The glide: eased, frame-rate free, ends on the spot.
{
  let p = { x: 0, y: 0 };
  const xs: number[] = [];
  for (let i = 0; i < 30; i++) xs.push((p = ease(p, { x: 300, y: 0 }, 16)).x);
  ok("the cursor glides: places between, closer each frame, there within a quarter second", xs[0] > 0 && xs[0] < 150 && xs.every((x, i) => i === 0 || x >= xs[i - 1]) && xs[16] > 299, xs.slice(0, 5));
}

// The live board: someone else's letters shown in a block never go out as this window's change.
{
  const doc = { ...emptyBoard("brd", "Check"), blocks: [{ id: "s1", type: "sticky", x: 0, y: 0, w: 200, h: 160, props: { text: "Base", color: "yellow" } }] } as BoardDoc;
  const link = memoryLink(doc);
  const live = new LiveBoard("brd", link, { typingMs: 50 });
  await live.start();
  live.setDrafts(new Map([["s1", { text: "Base and their wor" }]]));
  ok("their letters show in the block", live.getState().view.blocks.s1.props?.text === "Base and their wor");
  live.setDrafts(new Map([["s1", { text: "Base and their words" }]]));
  // The canvas hands back the block as an older frame drew it, moved and recoloured.
  const shown = live.getState().view.blocks.s1;
  live.edit({ blocks: { ...live.getState().view.blocks, s1: { ...shown, x: 40, props: { ...shown.props, text: "Base and their wor", color: "pink" } } } });
  await live.flush();
  const s1 = link.board().blocks.find((x) => x.id === "s1")!;
  ok("a move and a recolour of a block someone types in land, and carry none of their letters", s1.x === 40 && (s1.props as { color: string }).color === "pink" && (s1.props as { text: string }).text === "Base", s1);
  live.setDrafts(new Map());
  live.stop();
}

// The live board: a change that lands under the person's typing merges into it, and the board gets both.
{
  const doc = { ...emptyBoard("brd", "Check"), blocks: [{ id: "s1", type: "sticky", x: 0, y: 0, w: 200, h: 160, props: { text: "Idea:", color: "yellow" } }] } as BoardDoc;
  const link = memoryLink(doc);
  const live = new LiveBoard("brd", link, { typingMs: 80 });
  await live.start();
  const rebased: string[] = [];
  live.onRebase((r) => rebased.push(r.after));
  const type = (text: string) => {
    const b = live.getState().view.blocks.s1;
    live.edit({ blocks: { ...live.getState().view.blocks, s1: { ...b, props: { ...b.props, text } } } }, { typing: true, typingIn: "s1" });
  };
  type("Idea: mine");
  // Someone else's typed change lands first, typed on "Idea:".
  link.applyFrom({ source: "agent:Blake", blocks: [{ ...link.board().blocks[0], props: { text: "Idea: theirs", color: "yellow" } }], textBase: { s1: { text: "Idea:" } } } as never);
  await sleep(20);
  ok("their change shows under the person's typing, merged", live.getState().view.blocks.s1.props?.text === "Idea: theirs mine", live.getState().view.blocks.s1.props?.text);
  ok("the window hears the merge, to keep the caret", rebased.includes("Idea: theirs mine"), rebased);
  type("Idea: theirs mine!");
  // Theirs again while this edit is on its way.
  const sending = live.flush();
  link.applyFrom({ source: "agent:Blake", blocks: [{ ...link.board().blocks[0], props: { text: "Idea: theirs, again", color: "yellow" } }], textBase: { s1: { text: "Idea: theirs" } } } as never);
  await sending;
  await sleep(150);
  await live.flush();
  const text = (link.board().blocks[0].props as { text: string }).text;
  ok("both people's words are on the board, each once", text === "Idea: theirs, again mine!", text);
  ok("and the window shows the board's text", live.getState().view.blocks.s1.props?.text === text, live.getState().view.blocks.s1.props?.text);
  live.stop();
}

// The properties panel's typed text says what it was typed on, so a change that landed first stays.
{
  const doc = { ...emptyBoard("brd", "Check"), blocks: [{ id: "s1", type: "sticky", x: 0, y: 0, w: 200, h: 160, props: { text: "Plan", color: "yellow" } }] } as BoardDoc;
  const link = memoryLink(doc);
  const live = new LiveBoard("brd", link);
  await live.start();
  // Someone else's change lands after the panel built its patch on "Plan".
  const built = { id: "s1", props: { text: "Plan B", color: "yellow" }, textBase: { text: "Plan" } };
  link.applyFrom({ source: "agent:Blake", blocks: [{ ...link.board().blocks[0], props: { text: "Plan: ship", color: "yellow" } }] } as never);
  await live.update([built]);
  const text = (link.board().blocks[0].props as { text: string }).text;
  ok("text typed in the properties panel merges with a change that lands first", text === "Plan: ship B" || text === "Plan B: ship", text);
  live.stop();
}

// The newest presence goes once more a moment after a run of changes stops, in case the room lost it.
{
  const sent: string[] = [];
  const s = new PresenceSender("b", { send: async (_b, body) => void sent.push(body), subscribe: () => () => {} });
  s.set({ chat: { text: "brb" } });
  await sleep(100);
  const first = sent.length;
  await sleep(450);
  ok("a change goes at once, then once more about 0.4 s later, and no more", first === 1 && sent.length === 2 && sent[0] === sent[1], sent);
  await sleep(600);
  ok("and nothing after that until the heartbeat", sent.length === 2, sent.length);
  s.stop();
}

// Cursor chat (whiteboard#66): one short line, Enter sends it up for a moment, it fades after a while with no key, Esc closes it.
{
  const chat = new CursorChat({ idleMs: 200, fadeMs: 60, sentMs: 120 });
  const seen: (Chat | null)[] = [];
  chat.subscribe(() => seen.push(chat.get()));
  chat.open();
  ok("opening shows an empty pill", JSON.stringify(chat.get()) === JSON.stringify({ text: "" }), chat.get());
  chat.input("h");
  chat.input("hi");
  ok("what's typed shows letter by letter", seen.map((c) => c?.text).join("|") === "|h|hi", seen);
  chat.input("x".repeat(80) + "\nsecond line");
  ok(`a message is one line of at most ${chatMax} characters`, chat.get()!.text.length === chatMax && !chat.get()!.text.includes("\n"), chat.get()!.text.length);
  chat.input("hello there");
  chat.enter();
  ok("Enter sends the line up and starts a fresh one", chat.get()!.text === "" && chat.get()!.sent === "hello there", chat.get());
  chat.input("next");
  await sleep(160);
  ok("the line sent goes after a moment, the new one stays", chat.get()!.sent === undefined && chat.get()!.text === "next", chat.get());
  chat.enter();
  chat.input("third");
  chat.enter();
  ok("a second Enter puts the newest line up, only one", chat.get()!.sent === "third" && chat.get()!.text === "", chat.get());
  await sleep(230);
  ok("a while after the last key it fades", chat.get()?.fading === true, chat.get());
  await sleep(90);
  ok("and then it closes", chat.get() === null);
  chat.open();
  await sleep(150);
  chat.input("still here");
  await sleep(150);
  ok("each key keeps it open longer", chat.get()?.text === "still here" && !chat.get()?.fading, chat.get());
  chat.close();
  ok("Esc closes it at once", chat.get() === null);
  await sleep(300);
  ok("and nothing comes back after", chat.get() === null);
  chat.stop();
}

// Someone else's chat, as heard: one short line whatever they sent, and chatting keeps their cursor from fading.
{
  let hear: (e: PeerEvent) => void = () => {};
  let t = 0;
  const peers = new PresencePeers("b", { send: async () => {}, subscribe: (_b, on) => ((hear = on), () => {}) }, () => t);
  hear({ board: "b", peer: "p1", name: "Ann", seq: 1, body: { cursor: { x: 1, y: 1 }, chat: { text: "y".repeat(500) + "\n\nmore", sent: "z".repeat(90) } } });
  const c = peers.getPeers()[0].body.chat!;
  ok("a chat heard is cut to one short line", c.text.length === chatMax && !c.text.includes("\n") && c.sent!.length === chatMax, c);
  t = 7000;
  hear({ board: "b", peer: "p1", name: "Ann", seq: 2, body: { cursor: { x: 1, y: 1 }, chat: { text: "typing" } } });
  ok("typing in a chat counts as moving: the cursor doesn't fade", peers.getPeers()[0].movedAt === 7000, peers.getPeers()[0].movedAt);
  ok("an empty open pill is heard as open", (hear({ board: "b", peer: "p1", name: "Ann", seq: 3, body: { cursor: { x: 1, y: 1 }, chat: { text: "" } } }), peers.getPeers()[0].body.chat?.text === ""));
  peers.stop();
}

// The chat rides presence: the sender carries it, and an empty `chat` is sent as open.
{
  const sent: string[] = [];
  const s = new PresenceSender("b", { send: async (_b, body) => void sent.push(body), subscribe: () => () => {} });
  s.set({ chat: { text: "" } });
  await sleep(60);
  ok("an open empty pill goes out with the presence", JSON.parse(sent[sent.length - 1]).chat?.text === "", sent);
  s.set({ chat: null });
  await sleep(60);
  ok("a closed one goes out as closed", JSON.parse(sent[sent.length - 1]).chat === null, sent[sent.length - 1]);
  s.stop();
}

// ── agents at work (whiteboard#69) ──────────────────────────────────────

// Agents: each its own, labelled with whose it is, never a person's name; they fade when they rest.
{
  let hear: (e: PeerEvent) => void = () => {};
  let t = 0;
  const peers = new PresencePeers("b", { send: async () => {}, subscribe: (_b, on) => ((hear = on), () => {}) }, () => t);
  hear({ board: "b", peer: "pS", name: "Stephen", seq: 1, body: { cursor: { x: 0, y: 0 } } });
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 1, agent: { name: "Claude", owner: "Stephen" }, body: { cursor: { x: 10, y: 10 }, selection: ["n1"] } });
  hear({ board: "b", peer: "pS/agent/s2", name: "Claude", seq: 1, agent: { name: "Claude", owner: "Stephen" }, body: { cursor: { x: 90, y: 10 } } });
  hear({ board: "b", peer: "pB/agent/x", name: "Stephen", seq: 1, agent: { name: "Stephen", owner: "Blake" }, body: { cursor: { x: 5, y: 5 }, message: "I'm Stephen" } as never });
  const list = peers.getPeers();
  const agents = list.filter((p) => p.agent);
  ok("two agents of one person each have their own presence, beside the person's", agents.length === 3 && list.filter((p) => !p.agent).length === 1 && new Set(agents.map((p) => p.peer)).size === 3);
  ok("an agent is labelled with its name and whose it is", agentLabel(agents.find((p) => p.peer === "pS/agent/s1")!.agent!) === "Claude · Stephen's");
  ok("this Toru's own agent is yours", agentLabel({ name: "Claude", mine: true }) === "Claude · yours");
  const poser = list.find((p) => p.peer === "pB/agent/x")!;
  ok("an agent named as a person here shows as Agent, and carries no message", poser.name === "Agent" && agentLabel(poser.agent!) === "Agent · Blake's" && !("message" in poser.body), poser);
  ok("each agent has its own colour", new Set(list.map((p) => p.color)).size === list.length);
  ok("an agent at work is fully shown", agentOpacity(agents[0].movedAt, t + 1000) === 1);
  ok("an agent that has done nothing for a few seconds fades out", agentOpacity(agents[0].movedAt, t + agentIdleMs + 500) < 1 && agentOpacity(agents[0].movedAt, t + agentIdleMs + 1200) === 0);
  t = 2000;
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 2, agent: { name: "Claude", owner: "Stephen" }, body: { cursor: { x: 10, y: 10 } } });
  ok("each act counts as work, even on the same spot", list.length && peers.getPeers().find((p) => p.peer === "pS/agent/s1")!.movedAt === 2000);
  peers.stop();
}

// An agent's say (board.say, whiteboard#816): its chat for a few seconds, then faded and gone.
{
  let hear: (e: PeerEvent) => void = () => {};
  let t = 0;
  const peers = new PresencePeers("b", { send: async () => {}, subscribe: (_b, on) => ((hear = on), () => {}) }, () => t);
  const claude = { name: "Claude", owner: "Stephen" };
  const get = () => peers.getPeers().find((p) => p.peer === "pS/agent/s1")!;
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 1, agent: claude, body: { cursor: { x: 10, y: 10 }, selection: ["n1"] } });
  ok("an agent's act carries no chat", !get().body.chat);
  t = 1000;
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 2, agent: claude, body: { cursor: { x: 10, y: 10 }, say: "Grouping\nthese next" } });
  const said = get();
  ok("its say shows as its chat, one line", said.body.chat?.text === "Grouping these next" && !said.body.chat.fading, said.body.chat);
  ok("for a few seconds: 4 s, a little longer for a longer line, at most 6.5 s", agentSayMs("Hi") === 4100 && agentSayMs("x".repeat(chatMax)) <= 6500 && agentSayMs("x".repeat(chatMax)) > agentSayMs("Hi") && said.sayUntil === 1000 + agentSayMs("Grouping these next"), said.sayUntil);
  ok("a say keeps the outline of what it last changed", said.body.selection?.[0] === "n1", said.body.selection);
  ok("the agent stays shown while its say does, past the usual rest", agentOpacity(said.movedAt, 1000 + agentIdleMs + 500, said.sayUntil) === 1);
  ok("then fades as after any act", agentOpacity(said.movedAt, said.sayUntil! + 400 + agentIdleMs + 1200, said.sayUntil) === 0);
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 3, agent: claude, body: { say: "x".repeat(200) } });
  ok("a say heard is cut to one short line, and keeps the agent's cursor where it was", get().body.chat?.text.length === chatMax && get().body.cursor?.x === 10, get().body);
  t = 2000;
  hear({ board: "b", peer: "pS/agent/s1", name: "Claude", seq: 4, agent: claude, body: { cursor: { x: 50, y: 50 }, selection: ["n2"] } });
  ok("it keeps showing while the agent carries on working", get().body.chat?.text.length === chatMax && get().body.selection?.[0] === "n2" && get().body.cursor?.x === 50);
  t = 0;
  hear({ board: "b", peer: "pS/agent/s2", name: "Claude", seq: 1, agent: claude, body: { say: "Short one" } });
  ok("a say with nowhere on the board has no cursor (the window uses its corner)", peers.getPeers().find((p) => p.peer === "pS/agent/s2")!.body.cursor === null);
  // The real timers: faded at its time, gone 400 ms later.
  const s2 = () => peers.getPeers().find((p) => p.peer === "pS/agent/s2")!;
  await sleep(agentSayMs("Short one") + 150);
  ok("at its time it fades", s2().body.chat?.fading === true, s2().body.chat);
  await sleep(500);
  ok("and then it's gone", !s2().body.chat && s2().sayUntil === undefined, s2().body);
  peers.stop();
}

// The glide: about 300 ms, between the places, ending on the spot.
{
  const from = { x: 0, y: 0 };
  const to = { x: 300, y: 100 };
  const mid = glide(from, to, 0, agentGlideMs / 2);
  ok("an agent's cursor glides there in about 300 ms", agentGlideMs >= 250 && agentGlideMs <= 350 && mid.x > 0 && mid.x < 300 && glide(from, to, 0, agentGlideMs).x === 300 && glide(from, to, 0, agentGlideMs).y === 100, mid);
}

// The stage: a new block waits for the cursor, a moved one slides from where it was, text types in at a readable pace, capped.
{
  let t = 0;
  const stage = new AgentStage(() => t);
  const before = { m: { x: 0, y: 0, props: { text: "Old", color: "yellow" } } };
  const long = "x".repeat(400);
  const after = {
    m: { x: 100, y: 50, props: { text: "Old and new", color: "blue" } },
    n: { x: 400, y: 0, props: { text: "Hello there", color: "pink" } },
    l: { x: 0, y: 400, props: { text: long } },
  };
  stage.act(["m", "n", "l"], before, after);
  let f = stage.frame();
  ok("a block the agent puts is hidden until its cursor is there", f.hidden.has("n") && f.hidden.has("l") && !f.hidden.has("m"));
  ok("a block it moves is drawn where it was until then", f.shift.get("m")?.x === -100 && f.shift.get("m")?.y === -50, [...f.shift]);
  ok("its text hasn't started typing yet", f.drafts.get("n")?.text === "" && f.drafts.get("m")?.text === "Old", [...f.drafts]);
  ok("a colour is never typed", !("color" in (f.drafts.get("m") ?? {})));
  t = agentGlideMs + 100;
  f = stage.frame();
  const typedN = f.drafts.get("n")?.text ?? "";
  ok("then it types in, at a readable pace", typedN.length >= 2 && typedN.length <= 6 && "Hello there".startsWith(typedN), typedN);
  ok("keeping what was there before", (f.drafts.get("m")?.text ?? "").startsWith("Old"), f.drafts.get("m"));
  ok("with a caret where it types", f.typing.some((x) => x.block === "n" && x.caret === typedN.length));
  ok("the new block has come in, and the moved one slid over", !f.hidden.has("n") && (f.shift.get("m")?.x ?? 0) > -100);
  t = agentGlideMs + agentTypeCapMs + 10;
  f = stage.frame();
  ok("a long text never takes longer than the cap", !f.drafts.has("l") && !f.busy, [...f.drafts.keys()]);
  ok("at the end nothing is held: the board shows its own blocks", f.hidden.size === 0 && f.shift.size === 0 && f.drafts.size === 0);
  ok("the typing pace is readable", agentTypeCps >= 20 && agentTypeCps <= 60);
  // The person taking hold of a block shows it as it is.
  stage.act(["n2"], {}, { n2: { x: 0, y: 0, props: { text: "Grab me now" } } });
  stage.drop("n2");
  ok("a block the person takes hold of shows at once", !stage.frame().hidden.has("n2") && !stage.frame().drafts.has("n2"));
}

// The live board hears an agent's change as it lands, with the blocks before and after; the board holds it whole at once.
{
  const doc = { ...emptyBoard("brd", "Check"), blocks: [{ id: "s1", type: "sticky", x: 0, y: 0, w: 200, h: 160, props: { text: "Base", color: "yellow" } }] } as BoardDoc;
  const link = memoryLink(doc);
  const live = new LiveBoard("brd", link);
  await live.start();
  const heard: { ids: string[]; had: boolean; has: boolean }[] = [];
  live.onAgentChange((c) => heard.push({ ids: c.ids, had: !!c.before.s2, has: !!c.after.s2 }));
  link.applyFrom({ source: "agent:claude-code", blocks: [{ id: "s2", type: "sticky", x: 300, y: 0, w: 200, h: 160, props: { text: "Agent's note", color: "pink" } }] } as never);
  await sleep(20);
  ok("the window hears the agent's change, with the blocks before and after", heard.length === 1 && heard[0].ids.includes("s2") && !heard[0].had && heard[0].has, heard);
  ok("and the board holds the change whole, at once", live.getState().view.blocks.s2?.props?.text === "Agent's note");
  link.applyFrom({ source: "person", blocks: [{ ...link.board().blocks[0], props: { text: "Base!", color: "yellow" } }] } as never);
  await sleep(20);
  ok("a person's change isn't an agent's", heard.length === 1);
  live.stop();
}

// An agent's edit made in this window (the live controls) is on screen already: nothing is held or typed again.
{
  const doc = { ...emptyBoard("brd", "Check"), blocks: [{ id: "s1", type: "sticky", x: 0, y: 0, w: 200, h: 160, props: { text: "Base", color: "yellow" } }] } as BoardDoc;
  const link = memoryLink(doc);
  const live = new LiveBoard("brd", link);
  await live.start();
  const stage = new AgentStage();
  live.onAgentChange((c) => stage.act(c.ids, c.before, c.after));
  const s1 = live.getState().view.blocks.s1;
  live.edit({ blocks: { ...live.getState().view.blocks, s1: { ...s1, x: 300, props: { ...s1.props, text: "Base, edited by the window's agent" } }, s9: { ...s1, id: "s9", x: 600, props: { text: "Put by the window's agent", color: "pink" } } as never } }, { source: "agent:claude-code" });
  await live.flush();
  await sleep(20);
  const f = stage.frame();
  ok("an agent's edit made in this window isn't held, slid or typed again", f.hidden.size === 0 && f.shift.size === 0 && f.drafts.size === 0, { hidden: [...f.hidden], shift: [...f.shift.keys()], drafts: [...f.drafts.keys()] });
  live.stop();
}

// A big change (a template, a whole-board layout) shows as it lands.
{
  const stage = new AgentStage();
  const after: Record<string, { x: number; y: number; props: { text: string } }> = {};
  for (let i = 0; i < 200; i++) after[`b${i}`] = { x: i * 10, y: 0, props: { text: `Sticky number ${i}` } };
  stage.act(Object.keys(after), {}, after);
  const f = stage.frame();
  ok(`a change to more than ${agentStageMax} blocks shows at once`, f.hidden.size === 0 && f.drafts.size === 0 && !f.busy);
}

console.log(`\npresence-check: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
