import { useEffect, useRef } from "react";
import { Events as WailsEvents, Window } from "@wailsio/runtime";
import dfWasmUrl from "@lofcz/deepfilternet-web/df_bg.wasm?url";
import dfWorkletUrl from "@lofcz/deepfilternet-web/worklet?url";
import workletShimUrl from "@/stream/workletShim.js?url";
import { StreamService, StreamState } from "@/lib/api";

// Call — the hidden window that runs a voice call. It never renders anything:
// it holds the microphone, one audio peer connection to every other person in
// the call (mesh), and plays them. Chromium's audio processing does echo
// cancellation, auto gain and, in "standard" mode, noise suppression. In "ai"
// mode Chromium's suppressor is off and the mic goes through DeepFilterNet3
// (a speech enhancement model, bundled as WASM and run in an AudioWorklet)
// before it is sent: it takes out key presses and other sudden sounds that
// Chromium's suppressor lets through, at 48 kHz fullband. Signaling goes
// through StreamService.CallSend / "call:signal"; mute, deafen, devices and
// who's in the call all come from "stream:state". Speaking levels are
// measured on the audio thread (an AudioWorklet), so they stay live even
// though a hidden window's timers are throttled.
//
// Each person's volume (0-200%, set on their call tile) comes in
// call.volumes. Up to 100% it is the audio element's own volume, the same
// path as always; above that the peer plays through a WebAudio gain on this
// window's AudioContext instead (an element can't go past 1.0), with the
// element kept attached but muted so Chromium keeps the remote track
// flowing. Deafen silences both paths; the speaking meter always reads the
// unscaled stream.
//
// While the call is being transcribed (call.transcribe.mine: on, this PC has
// the speech model, and we're not muted), a second worklet cuts our own mic
// as sent into stretches of speech and hands them to
// StreamService.TranscribeSegment, which transcribes them on this PC and
// sends only the text to the room (internal/stream/transcribe.go).

// iceServers is the shared ICE list (STUN, plus TURN with fresh
// credentials when a relay is set up), asked for before each connection.
function iceServers(): Promise<RTCIceServer[]> {
  return StreamService.ICEServers()
    .then((list) => list as RTCIceServer[])
    .catch(() => []);
}

// Opus mono at 96 kbps is already transparent fullband speech; noise is a
// suppression problem, not a bitrate one.
const VOICE_BITRATE = 96_000;
const SAMPLE_RATE = 48_000; // DeepFilterNet3's rate; also what Opus runs at
const SPEAKING_LEVEL = 0.015; // RMS
const SPEAKING_HOLD_MS = 350;
const CONNECT_TIMEOUT_MS = 12_000;
// The waiting side says hello at most this often per person. It used to say
// it on every state change, and each hello made the offering side start
// over, so a chatty room never let an offer finish gathering.
const HELLO_EVERY_MS = 3_000;
// A hello only restarts an offer older than this: a younger one may still be
// gathering or on its way, and the hello likely crossed it.
const REOFFER_AFTER_MS = 6_000;

interface CallSignal {
  from: string;
  kind: string;
  sdp: string;
}

interface Peer {
  id: string;
  pc: RTCPeerConnection;
  initiator: boolean;
  audio: HTMLAudioElement;
  stream?: MediaStream;
  meter?: AudioWorkletNode;
  source?: MediaStreamAudioSourceNode;
  // The boosted path (volume over 100%): stream -> gain -> speakers.
  boost?: MediaStreamAudioSourceNode;
  gain?: GainNode;
  timer?: number;
  started: number; // performance.now() when this connection was made
}

// Denoiser is the DeepFilterNet3 node and the track it feeds. It is built
// once per call and kept: every node holds its own copy of the model in the
// worklet, and the package has no way to free one.
interface Denoiser {
  node: AudioWorkletNode;
  out: MediaStreamAudioDestinationNode;
}

// The level meter: posts the block RMS ~20 times a second from the audio thread.
const METER_WORKLET = `
class Meter extends AudioWorkletProcessor {
  constructor() { super(); this.acc = 0; this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) { let s = 0; for (let i = 0; i < ch.length; i++) s += ch[i] * ch[i]; this.acc += s; this.n += ch.length; }
    if (this.n >= 2400) { this.port.postMessage(Math.sqrt(this.acc / this.n)); this.acc = 0; this.n = 0; }
    return true;
  }
}
registerProcessor("toru-meter", Meter);

// Speech: while on, cuts the mic (as sent) into stretches of speech for
// transcription. It brings the audio down to 16 kHz mono, measures 20 ms
// frames, and starts a stretch at the first loud frame (with 300 ms before
// it), ending it after 700 ms of quiet or at 20 s. Stretches with under
// 300 ms of speech are dropped. Each goes to the window as 16-bit samples
// with its start and end on the audio clock.
class Speech extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.step = Math.max(1, Math.round(sampleRate / 16000));
    this.acc = 0; this.accN = 0;
    this.frame = new Float32Array(320); this.fn = 0;
    this.pre = []; this.seg = null;
    this.port.onmessage = (e) => { this.on = !!e.data.on; if (!this.on) { this.pre = []; this.seg = null; this.fn = 0; } };
  }
  flush(now) {
    const seg = this.seg; this.seg = null;
    if (!seg || seg.speech < 15) return;
    const keep = Math.max(seg.frames.length - Math.max(seg.silence - 15, 0), 1);
    const pcm = new Int16Array(keep * 320);
    for (let f = 0; f < keep; f++) {
      const fr = seg.frames[f];
      for (let i = 0; i < 320; i++) { const v = Math.max(-1, Math.min(1, fr[i])); pcm[f * 320 + i] = v < 0 ? v * 32768 : v * 32767; }
    }
    const end = now - Math.max(seg.silence - 15, 0) * 0.02;
    this.port.postMessage({ start: seg.start, end, pcm: pcm.buffer }, [pcm.buffer]);
  }
  process(inputs) {
    if (!this.on) return true;
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.accN++;
      if (this.accN < this.step) continue;
      this.frame[this.fn++] = this.acc / this.accN; this.acc = 0; this.accN = 0;
      if (this.fn < 320) continue;
      this.fn = 0;
      const fr = this.frame.slice();
      let e = 0; for (let k = 0; k < 320; k++) e += fr[k] * fr[k];
      const loud = Math.sqrt(e / 320) > 0.01;
      const now = currentTime + i / sampleRate;
      if (!this.seg) {
        this.pre.push(fr); if (this.pre.length > 15) this.pre.shift();
        if (loud) { this.seg = { frames: this.pre, start: now - this.pre.length * 0.02, speech: 1, silence: 0 }; this.pre = []; }
        continue;
      }
      this.seg.frames.push(fr);
      if (loud) { this.seg.speech++; this.seg.silence = 0; } else this.seg.silence++;
      if (this.seg.silence >= 35 || this.seg.frames.length >= 1000) this.flush(now);
    }
    return true;
  }
}
registerProcessor("toru-speech", Speech);
`;

// base64 of a byte buffer, in chunks (a 20 s stretch is 640 KB).
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function payload<T>(d: unknown): T | null {
  const v = Array.isArray(d) ? d[0] : d;
  return v && typeof v === "object" ? (v as T) : null;
}

function waitForIce(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      window.clearTimeout(t);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const t = window.setTimeout(done, ms);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

// chime plays a short two-note cue: up for someone joining, down for leaving.
function chime(ctx: AudioContext, up: boolean) {
  const notes = up ? [660, 880] : [660, 440];
  notes.forEach((f, i) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.value = f;
    const t0 = ctx.currentTime + i * 0.09;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.08, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
    o.connect(g).connect(ctx.destination);
    o.start(t0);
    o.stop(t0 + 0.18);
  });
}

class CallEngine {
  self = "";
  peers = new Map<string, Peer>();
  // offering: ids with an offer between start and newPeer (waiting on the
  // ICE servers), so a second offer can't start beside it.
  offering = new Set<string>();
  // want: who is in the call besides us, as of the last apply.
  want = new Set<string>();
  lastHello = new Map<string, number>();
  ctx = new AudioContext({ latencyHint: "interactive", sampleRate: SAMPLE_RATE });
  workletReady: Promise<void>;
  mic: MediaStream | null = null;
  // send is the track every sender carries: the mic's own track, or in ai
  // mode the denoised one.
  send: MediaStreamTrack | null = null;
  micKey = "";
  micMeter?: AudioWorkletNode;
  micSource?: MediaStreamAudioSourceNode;
  // micBus is the mic as sent (denoised in ai mode); the speaking meter
  // listens to it.
  micBus: GainNode;
  denoiser: Promise<Denoiser> | null = null;
  // speech cuts our own (sent) mic into stretches for transcription while
  // the call is being transcribed (call.transcribe.mine).
  speech?: AudioWorkletNode;
  transcribing = false;
  muted = false;
  deafened = false;
  speaker = "";
  volumes: Record<string, number> = {};
  lastSpeak = new Map<string, number>();
  lastReport = "";
  lastStats = 0;
  audioStats: Record<string, Record<string, number>> | null = null;
  closed = false;
  reportTimer: number;

  constructor() {
    const url = URL.createObjectURL(new Blob([METER_WORKLET], { type: "application/javascript" }));
    this.workletReady = this.ctx.audioWorklet.addModule(url);
    this.micBus = this.ctx.createGain();
    this.reportTimer = window.setInterval(() => this.report(), 150);
  }

  meter(id: string, source: AudioNode): AudioWorkletNode {
    const node = new AudioWorkletNode(this.ctx, "toru-meter");
    node.port.onmessage = (e) => {
      if ((e.data as number) > SPEAKING_LEVEL) this.lastSpeak.set(id, performance.now());
    };
    // Into a muted gain so the graph runs without playing the audio twice.
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    source.connect(node).connect(sink).connect(this.ctx.destination);
    return node;
  }

  // greet says hello to everyone we wait on for an offer (they have the
  // lower id) and have no connection with yet, at most every HELLO_EVERY_MS.
  greet() {
    const now = performance.now();
    for (const id of this.want) {
      if (this.self < id || this.peers.has(id)) continue;
      if (now - (this.lastHello.get(id) ?? -Infinity) < HELLO_EVERY_MS) continue;
      this.lastHello.set(id, now);
      void StreamService.CallSend(id, "hello", "").catch(() => {});
    }
  }

  report() {
    if (this.closed) return;
    this.greet();
    const now = performance.now();
    const speaking: string[] = [];
    this.lastSpeak.forEach((t, id) => {
      if (now - t < SPEAKING_HOLD_MS && (id !== this.self || !this.muted)) speaking.push(id);
    });
    const peers: Record<string, string> = {};
    this.peers.forEach((p, id) => (peers[id] = p.pc.connectionState));
    speaking.sort();
    if (now - this.lastStats > 3000) {
      this.lastStats = now;
      void this.collectStats();
    }
    const audio = this.audioStats;
    this.audioStats = null;
    const key = JSON.stringify([speaking, peers]);
    if (key === this.lastReport && !audio) return;
    this.lastReport = key;
    void StreamService.CallReport({ speaking, peers, audio: audio ?? undefined } as Parameters<typeof StreamService.CallReport>[0]).catch(() => {});
  }

  // collectStats reads each peer's incoming audio stats (loss, jitter,
  // concealment) for the next report: call.status shows them.
  async collectStats() {
    const out: Record<string, Record<string, number>> = {};
    for (const [id, p] of this.peers) {
      try {
        const stats = await p.pc.getStats();
        stats.forEach((r: Record<string, unknown>) => {
          if (r.type !== "inbound-rtp" || r.kind !== "audio") return;
          out[id] = {
            packetsReceived: Number(r.packetsReceived ?? 0),
            packetsLost: Number(r.packetsLost ?? 0),
            jitter: Number(r.jitter ?? 0),
            concealedSamples: Number(r.concealedSamples ?? 0),
            totalSamples: Number(r.totalSamplesReceived ?? 0),
          };
        });
      } catch {
        // closed mid-read
      }
    }
    this.audioStats = out;
  }

  // apply brings the engine in line with the Go side's state.
  async apply(st: StreamState) {
    if (this.closed) return;
    this.self = st.self;
    const call = st.call;
    if (!call.inCall) return;
    if (this.ctx.state === "suspended") void this.ctx.resume();

    await this.ensureMic(call.micDevice, call.noiseMode);
    this.muted = call.muted;
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = !call.muted));
    if (this.send) this.send.enabled = !call.muted;

    const volumes = (call.volumes ?? {}) as Record<string, number>;
    const volumesChanged = JSON.stringify(volumes) !== JSON.stringify(this.volumes);
    if (call.deafened !== this.deafened || volumesChanged) {
      this.deafened = call.deafened;
      this.volumes = volumes;
      this.peers.forEach((p) => this.applyVolume(p));
    }
    if (call.speakerDevice !== this.speaker) {
      this.speaker = call.speakerDevice;
      this.peers.forEach((p) => this.setSink(p.audio));
      // The boosted path (and the join/leave chimes) play through the context.
      const ctx = this.ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (ctx.setSinkId) void ctx.setSinkId(this.speaker).catch(() => {});
    }

    void this.setTranscribing(!!call.transcribe?.mine && !call.muted);

    const want = new Set((st.room?.members ?? []).filter((m) => m.inCall).map((m) => m.id));
    this.want = want;
    for (const id of [...this.peers.keys()]) {
      if (!want.has(id)) {
        this.drop(id);
        chime(this.ctx, false);
      }
    }
    for (const id of this.lastHello.keys()) if (!want.has(id)) this.lastHello.delete(id);
    for (const id of want) {
      if (this.self < id && !this.peers.has(id)) void this.offer(id);
    }
    this.greet();
  }

  // setTranscribing starts or stops sending our own speech to be
  // transcribed (on this PC; only the text goes to the room).
  async setTranscribing(on: boolean) {
    if (on === this.transcribing) return;
    this.transcribing = on;
    if (on && !this.speech) {
      await this.workletReady;
      if (this.closed) return;
      const node = new AudioWorkletNode(this.ctx, "toru-speech");
      node.port.onmessage = (e) => {
        const d = e.data as { start: number; end: number; pcm: ArrayBuffer };
        // Audio clock -> wall clock.
        const now = Date.now();
        const at = Math.round(now - (this.ctx.currentTime - d.start) * 1000);
        const end = Math.round(now - (this.ctx.currentTime - d.end) * 1000);
        void StreamService.TranscribeSegment(at, end, toBase64(d.pcm)).catch(() => {});
      };
      const sink = this.ctx.createGain();
      sink.gain.value = 0;
      this.micBus.connect(node).connect(sink).connect(this.ctx.destination);
      this.speech = node;
    }
    this.speech?.port.postMessage({ on: this.transcribing });
  }

  setSink(a: HTMLAudioElement) {
    const el = a as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (el.setSinkId) void el.setSinkId(this.speaker).catch(() => {});
  }

  // applyVolume plays p at its volume: the element up to 100%, a WebAudio
  // gain above it. Deafened, both are silent.
  applyVolume(p: Peer) {
    const pct = Math.min(Math.max(this.volumes[p.id] ?? 100, 0), 200);
    if (pct > 100 && p.stream) {
      if (!p.gain) {
        p.boost = this.ctx.createMediaStreamSource(p.stream);
        p.gain = this.ctx.createGain();
        p.boost.connect(p.gain).connect(this.ctx.destination);
      }
      p.gain.gain.value = this.deafened ? 0 : pct / 100;
      p.audio.volume = 1;
      p.audio.muted = true; // attached but silent: the gain plays it
      return;
    }
    this.unboost(p);
    // Over 100% with no stream yet: 100% until the track arrives and boosts.
    p.audio.volume = Math.min(pct, 100) / 100;
    p.audio.muted = this.deafened;
  }

  unboost(p: Peer) {
    p.boost?.disconnect();
    p.gain?.disconnect();
    p.boost = undefined;
    p.gain = undefined;
  }

  // loadDenoiser builds the DeepFilterNet3 node the first time ai mode is
  // used: mic source -> model -> a MediaStream track for the senders (and the
  // speaking meter). The model is compiled here and handed to the worklet,
  // which has no fetch. A failed load is retried the next time.
  loadDenoiser(): Promise<Denoiser> {
    if (!this.denoiser) {
      this.denoiser = (async () => {
        const [wasmModule] = await Promise.all([
          fetch(dfWasmUrl).then(async (r) => {
            if (!r.ok) throw new Error(`denoiser model: HTTP ${r.status}`);
            return WebAssembly.compile(await r.arrayBuffer());
          }),
          // The shim must run first: the worklet scope has no TextDecoder.
          this.ctx.audioWorklet.addModule(workletShimUrl).then(() => this.ctx.audioWorklet.addModule(dfWorkletUrl)),
        ]);
        const node = new AudioWorkletNode(this.ctx, "deepfilternet-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: "explicit",
          outputChannelCount: [1],
          processorOptions: { wasmModule, attenuationLimit: 100 },
        });
        const out = this.ctx.createMediaStreamDestination();
        out.channelCount = 1;
        node.connect(out);
        node.connect(this.micBus);
        return { node, out };
      })();
      this.denoiser.catch(() => (this.denoiser = null));
    }
    return this.denoiser;
  }

  // ensureMic (re)opens the microphone when the device or noise suppression
  // mode changes, swapping the new track into every connection in place.
  async ensureMic(device: string, mode: string) {
    const key = `${device}|${mode}`;
    if (this.mic && key === this.micKey) return;
    this.micKey = key;
    // ai mode turns Chromium's suppressor off (the model does that job) but
    // keeps echo cancellation and auto gain, which run before the model. If
    // the model can't load, fall back to Chromium's suppressor.
    const den = mode === "ai" ? await this.loadDenoiser().catch(() => null) : null;
    const constraints = {
      echoCancellation: true,
      autoGainControl: true,
      noiseSuppression: den ? false : mode !== "off",
      channelCount: 1,
    };
    let next: MediaStream;
    try {
      next = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: device ? { exact: device } : undefined, ...constraints },
      });
    } catch {
      // The chosen device is gone: fall back to the default one.
      next = await navigator.mediaDevices.getUserMedia({ audio: constraints });
    }
    const track = next.getAudioTracks()[0];
    const old = this.mic;
    this.mic = next;
    this.micSource?.disconnect();
    this.micSource = this.ctx.createMediaStreamSource(next);
    this.micSource.connect(den ? den.node : this.micBus);
    const send = den ? den.out.stream.getAudioTracks()[0] : track;
    track.enabled = send.enabled = !this.muted;
    this.send = send;
    this.peers.forEach((p) => {
      const sender = p.pc.getSenders().find((s) => s.track?.kind === "audio" || s.track === null);
      if (sender) void sender.replaceTrack(send);
    });
    old?.getTracks().forEach((t) => t.stop());
    if (!this.micMeter) {
      await this.workletReady;
      this.micMeter = this.meter(this.self, this.micBus);
    }
  }

  newPeer(id: string, initiator: boolean, ice: RTCIceServer[]): Peer {
    this.drop(id);
    const pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: "max-bundle" });
    const audio = new Audio();
    audio.autoplay = true;
    this.setSink(audio);
    document.body.appendChild(audio);
    const peer: Peer = { id, pc, initiator, audio, started: performance.now() };
    this.applyVolume(peer);
    if (this.send && this.mic) pc.addTrack(this.send, this.mic);
    else pc.addTransceiver("audio", { direction: "sendrecv" });
    pc.ontrack = (e) => {
      const ms = e.streams[0] ?? new MediaStream([e.track]);
      e.receiver.jitterBufferTarget = 0;
      audio.srcObject = ms;
      this.unboost(peer); // a new stream: rebuild the boosted path on it
      peer.stream = ms;
      this.applyVolume(peer);
      void audio.play().catch(() => {});
      void this.workletReady.then(() => {
        if (this.peers.get(id) !== peer) return;
        peer.source?.disconnect();
        peer.meter?.disconnect();
        peer.source = this.ctx.createMediaStreamSource(ms);
        peer.meter = this.meter(id, peer.source);
      });
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(id) !== peer) return;
      if (pc.connectionState === "connected") {
        window.clearTimeout(peer.timer);
        chime(this.ctx, true);
        const sender = pc.getSenders()[0];
        if (sender) {
          const params = sender.getParameters();
          if (params.encodings?.length) {
            params.encodings[0].maxBitrate = VOICE_BITRATE;
            void sender.setParameters(params).catch(() => {});
          }
        }
      }
      if (pc.connectionState === "failed") this.retry(id);
      this.report();
    };
    peer.timer = window.setTimeout(() => {
      if (this.peers.get(id) === peer && pc.connectionState !== "connected") this.retry(id);
    }, CONNECT_TIMEOUT_MS);
    this.peers.set(id, peer);
    return peer;
  }

  retry(id: string) {
    const p = this.peers.get(id);
    if (!p) return;
    if (p.initiator) void this.offer(id);
    else void StreamService.CallSend(id, "hello", "").catch(() => {});
  }

  async offer(id: string) {
    if (this.offering.has(id)) return;
    this.offering.add(id);
    let peer: Peer;
    try {
      const ice = await iceServers();
      if (this.closed) return;
      peer = this.newPeer(id, true, ice);
    } finally {
      this.offering.delete(id);
    }
    const pc = peer.pc;
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc, 2500);
    if (this.peers.get(id) !== peer || !pc.localDescription) return;
    await StreamService.CallSend(id, "offer", pc.localDescription.sdp).catch(() => {});
  }

  async onSignal(sig: CallSignal) {
    if (this.closed) return;
    switch (sig.kind) {
      case "hello": {
        // They're waiting for us to start. Offer if we haven't, or if our
        // offer is old and still not connected (it got lost). A younger one
        // is left alone: the hello was likely sent before it arrived, and
        // starting over here is what kept calls stuck on "Connecting…".
        if (this.self >= sig.from || this.offering.has(sig.from)) break;
        const p = this.peers.get(sig.from);
        const stale = p && p.pc.connectionState !== "connected" && performance.now() - p.started > REOFFER_AFTER_MS;
        if (!p || stale) void this.offer(sig.from);
        break;
      }
      case "offer": {
        const ice = await iceServers();
        if (this.closed) return;
        const peer = this.newPeer(sig.from, false, ice);
        const pc = peer.pc;
        await pc.setRemoteDescription({ type: "offer", sdp: sig.sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        await waitForIce(pc, 2500);
        if (this.peers.get(sig.from) !== peer || !pc.localDescription) return;
        await StreamService.CallSend(sig.from, "answer", pc.localDescription.sdp).catch(() => {});
        break;
      }
      case "answer": {
        const p = this.peers.get(sig.from);
        if (p && p.pc.signalingState === "have-local-offer") {
          await p.pc.setRemoteDescription({ type: "answer", sdp: sig.sdp }).catch(() => {});
        }
        break;
      }
    }
  }

  drop(id: string) {
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    this.lastSpeak.delete(id);
    window.clearTimeout(p.timer);
    p.pc.ontrack = null;
    p.pc.onconnectionstatechange = null;
    p.pc.close();
    p.source?.disconnect();
    p.meter?.disconnect();
    this.unboost(p);
    p.audio.srcObject = null;
    p.audio.remove();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    window.clearInterval(this.reportTimer);
    for (const id of [...this.peers.keys()]) this.drop(id);
    this.mic?.getTracks().forEach((t) => t.stop());
    this.send?.stop();
    void this.ctx.close();
  }
}

export default function Call() {
  const engine = useRef<CallEngine | null>(null);

  useEffect(() => {
    const e = new CallEngine();
    engine.current = e;
    // Serialize applies: each one may reopen the mic.
    let chain = Promise.resolve();
    const apply = (st: StreamState) => {
      chain = chain.then(() => e.apply(st)).catch(() => {});
    };
    const offState = WailsEvents.On("stream:state", (ev) => {
      const st = payload<StreamState>(ev.data);
      if (st) apply(st);
    });
    const offSignal = WailsEvents.On("call:signal", (ev) => {
      const sig = payload<CallSignal>(ev.data);
      if (sig) chain = chain.then(() => e.onSignal(sig)).catch(() => {});
    });
    const offEnd = WailsEvents.On("call:end", () => {
      e.close();
      void Window.Close().catch(() => {});
    });
    void StreamService.GetState().then((st) => {
      chime(e.ctx, true);
      apply(st);
    });
    return () => {
      offState();
      offSignal();
      offEnd();
      e.close();
    };
  }, []);

  return null;
}
