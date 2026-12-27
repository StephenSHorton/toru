// Two CallEngines (the offerer = lower id, offers; the waiter says hello) over a
// fake signalling bus and fake RTCPeerConnections. ICE gathering takes the
// full waitForIce cap (slow TURN). Stephen's state changes every 300 ms
// (speaking flips), which re-runs apply().
// Fails (exit 1) unless both sides reach "connected".
// usage: bun scripts/call-connect-check.ts [offerer Call.tsx] [waiter Call.tsx]
//   (defaults: src/routes/Call.tsx for both; pass an old copy to compare)
//   DROP=offer|answer|hello loses the first message of that kind.
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
const here = join(import.meta.dir, "../src/routes/Call.tsx");
const [blakeSrc = here, stephenSrc = here] = process.argv.slice(2);
const tmp = mkdtempSync(join(tmpdir(), "toru-call-check-"));
const G = globalThis as any;
G.window = G;
G.document = { body: { appendChild() {} } };
G.URL.createObjectURL = () => "blob:x";
class Node_ { connect(n: any) { return n; } disconnect() {} port = {}; gain = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }; channelCount = 1; stream = { getAudioTracks: () => [track()] }; frequency = { value: 0 }; start() {} stop() {} }
G.AudioWorkletNode = class extends Node_ {};
G.AudioContext = class { state = "running"; currentTime = 0; destination = new Node_(); audioWorklet = { addModule: async () => {} };
  createGain() { return new Node_(); } createMediaStreamSource() { return new Node_(); } createMediaStreamDestination() { return new Node_(); }
  createOscillator() { return new Node_(); } resume() {} close() {} };
const track = () => ({ enabled: true, kind: "audio", stop() {} });
G.navigator = { mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track()], getTracks: () => [track()] }) } };
G.Audio = class { play() { return Promise.resolve(); } remove() {} };
G.MediaStream = class { constructor(public t: any[] = []) {} };

const LAT = 60, GATHER = 3000, CONNECT = 300;
let seq = 0;
const alive = new Map<string, FakePC>(); // offer token -> answering pc
class FakePC {
  connectionState = "new"; signalingState = "stable"; iceGatheringState = "new";
  localDescription: any = null; remote: any = null; closed = false; token = "";
  onconnectionstatechange: any = null; ontrack: any = null; ls = new Set<any>();
  addTrack() {} addTransceiver() {}
  getSenders() { return [{ track: track(), replaceTrack: async () => {}, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} }]; }
  async getStats() { return new Map(); }
  addEventListener(_: string, f: any) { this.ls.add(f); } removeEventListener(_: string, f: any) { this.ls.delete(f); }
  async createOffer() { return { type: "offer", sdp: "offer:" + ++seq }; }
  async createAnswer() { return { type: "answer", sdp: "answer:" + this.remote.sdp }; }
  async setLocalDescription(d: any) {
    this.localDescription = d;
    this.signalingState = d.type === "offer" ? "have-local-offer" : "stable";
    if (d.type === "offer") this.token = d.sdp;
    this.iceGatheringState = "gathering";
    setTimeout(() => { this.iceGatheringState = "complete"; this.ls.forEach((f) => f()); }, GATHER);
  }
  async setRemoteDescription(d: any) {
    this.remote = d;
    if (d.type === "offer") { this.token = d.sdp; alive.set(d.sdp, this); this.signalingState = "have-remote-offer"; return; }
    this.signalingState = "stable";
    this.set("connecting");
    // Connects only if the answer is for THIS pc's offer and that answerer is still open.
    setTimeout(() => {
      const other = alive.get(this.token);
      if (!this.closed && d.sdp === "answer:" + this.token && other && !other.closed) { this.set("connected"); other.set("connected"); }
      else if (!this.closed) this.set("failed");
    }, CONNECT);
  }
  set(s: string) { this.connectionState = s; this.onconnectionstatechange?.(); }
  close() { this.closed = true; this.connectionState = "closed"; }
}
G.RTCPeerConnection = FakePC;

const sent = { hello: 0, offer: 0, answer: 0 };
const engines: Record<string, any> = {};
const reports: Record<string, any> = {};
function svc(me: string) {
  return {
    ICEServers: async () => { await new Promise((r) => setTimeout(r, 5)); return []; },
    CallSend: async (to: string, kind: string, sdp: string) => {
      (sent as any)[kind]++;
      if (process.env.DROP && kind === process.env.DROP && (sent as any)[kind] === 1) return;
      setTimeout(() => engines[to]?.onSignal({ from: me, kind, sdp }), LAT);
    },
    CallReport: async (r: any) => { reports[me] = r.peers; },
  };
}
async function load(src: string, me: string) {
  let s = readFileSync(src, "utf8");
  s = s.replace(/^import .*$/gm, "");
  s = `const StreamService: any = (globalThis as any).__svc["${me}"]; type StreamState = any; const dfWasmUrl = ""; const dfWorkletUrl = ""; const workletShimUrl = "";\n` + s;
  s = s.replace(/export default function Call\(\)[\s\S]*$/, "export { CallEngine };\n");
  const f = join(tmp, `eng_${me}.tsx`);
  writeFileSync(f, s);
  return (await import(f)).CallEngine;
}
const ids = { blake: "a07", stephen: "z60" };
G.__svc = { blake: svc(ids.blake), stephen: svc(ids.stephen) };
const B = await load(blakeSrc, "blake"), S = await load(stephenSrc, "stephen");
// ids: "a…" sorts below "z…", so Blake offers.
const be = new B(), se = new S();
engines[ids.blake] = be; engines[ids.stephen] = se;
const state = (self: string, other: string) => ({ self, call: { inCall: true, micDevice: "", noiseMode: "off", muted: false, deafened: false, volumes: {}, speakerDevice: "" }, room: { members: [{ id: other, inCall: true }] } });
// re-bind StreamService per engine: each module captured __svc[name] at load,
// so point those names at the id-based services.
void be.apply(state(ids.blake, ids.stephen));
void se.apply(state(ids.stephen, ids.blake));
const chatty = setInterval(() => void se.apply(state(ids.stephen, ids.blake)), 300);
const t0 = Date.now();
const until = 30_000;
const done = await new Promise<number | null>((res) => {
  const t = setInterval(() => {
    const b = be.peers.get(ids.stephen)?.pc.connectionState, s = se.peers.get(ids.blake)?.pc.connectionState;
    if (b === "connected" && s === "connected") { clearInterval(t); res(Date.now() - t0); }
    else if (Date.now() - t0 > until) { clearInterval(t); res(null); }
  }, 50);
});
clearInterval(chatty);
console.log(JSON.stringify({ connectedAfterMs: done, blake: be.peers.get(ids.stephen)?.pc.connectionState ?? "(none)", stephen: se.peers.get(ids.blake)?.pc.connectionState ?? "(none)", sent }));
be.close(); se.close();
rmSync(tmp, { recursive: true, force: true });
process.exit(done === null ? 1 : 0);
