// transcribe-language-check.mjs: feeds a WAV of short spoken lines to a test
// copy of Toru through WebView2's fake microphone and reads back the call
// transcript, to check every line comes out in the language chosen. It is
// the real path: the call window's speech cutter, internal/stream's checks,
// whisper-server started by internal/transcript.
//
//   node scripts/transcribe-language-check.mjs --toru <toru.exe>
//        --wav testdata/transcribe-language/short-english-lines.wav
//        --out <empty folder> [--gpu] [--lang en|auto|<code>] [--cdp 47813]
//
// Build the copy without -X main.version (a "dev" build): any other version
// makes its updater fetch and launch the public installer.
//
// Nothing plays out loud (--mute-audio) and nothing takes focus: the copy
// runs under TORU_PROFILE with its own APPDATA and LOCALAPPDATA in --out,
// with a copy of this PC's downloaded whisper (the CPU build, plus the GPU
// build with --gpu). Its call window is hidden; transcription is turned on
// through that window's own binding (Chromium's debugging port), not a
// click. Prints a JSON report and exits 1 if any line has letters outside
// Latin script while --lang is a Latin-script language.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync, existsSync, readFileSync, openSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
};
const toru = resolve(arg("toru", ""));
const wav = resolve(arg("wav", ""));
const out = resolve(arg("out", ""));
const gpu = !!arg("gpu", false);
const lang = String(arg("lang", "en"));
const cdp = Number(arg("cdp", 47813));
if (!existsSync(toru) || !existsSync(wav) || !arg("out", "")) {
  console.error("usage: --toru <toru.exe> --wav <mic.wav> --out <folder> [--gpu] [--lang en] [--cdp 47813]");
  process.exit(2);
}

// Bindings method IDs (frontend/bindings/.../stream/streamservice.ts).
const SetTranscribe = 779149342;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wavSeconds = (() => {
  const b = readFileSync(wav);
  return b.readUInt32LE(40) / b.readUInt32LE(28);
})();

// The copy's own folders.
const appdata = join(out, "appdata");
const local = join(out, "localappdata");
const whisperFrom = join(process.env.LOCALAPPDATA, "toru", "whisper");
const whisperTo = join(local, "toru", "whisper");
mkdirSync(join(appdata, "toru"), { recursive: true });
mkdirSync(join(out, "temp"), { recursive: true });
mkdirSync(whisperTo, { recursive: true });
for (const d of ["b5907", "models", ...(gpu ? ["b5907-cuda12"] : [])]) {
  if (!existsSync(join(whisperTo, d))) cpSync(join(whisperFrom, d), join(whisperTo, d), { recursive: true });
}
writeFileSync(join(appdata, "toru", "stream.json"), JSON.stringify({ name: "LangTest", transcribeLanguage: lang, noiseMode: "off" }));

const profile = "langtest" + process.pid;
const env = {
  ...process.env,
  TORU_PROFILE: profile,
  APPDATA: appdata,
  LOCALAPPDATA: local,
  TEMP: join(out, "temp"), // the updater's downloads and the capture leftovers stay in out too
  TMP: join(out, "temp"),
  TORU_BROWSER_ARGS: [
    "--mute-audio",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${wav}%noloop`,
    `--remote-debugging-port=${cdp}`,
  ].join(" "),
};

const ctl = (command, input = {}) =>
  JSON.parse(execFileSync(toru, ["ctl", command, "--json", JSON.stringify(input)], { env, windowsHide: true }).toString());

// Every process whose exe is under out (the copy's whisper-server), by PID.
const ours = () => {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${out.replace(/'/g, "''")}*' } | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`;
  return execFileSync("powershell", ["-NoProfile", "-Command", ps], { windowsHide: true })
    .toString()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => ({ pid: Number(l.split("\t")[0]), cmd: l.split("\t")[1] ?? "" }));
};

async function evalInCallWindow(expr) {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdp}/json`)).json();
      target = list.find((t) => t.type === "page" && t.url.includes("view=call"));
    } catch {
      // not up yet
    }
    if (!target) await sleep(500);
  }
  if (!target) throw new Error("the call window never showed up on the debugging port");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  const reply = new Promise((r) => (ws.onmessage = (m) => r(JSON.parse(m.data))));
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } }));
  const res = await reply;
  ws.close();
  return res.result?.result?.value;
}

const logFd = openSync(join(out, "toru.log"), "w");
const app = spawn(toru, [], { env, windowsHide: true, detached: false, stdio: ["ignore", logFd, logFd] });
let exited = null;
app.on("exit", (code) => (exited = code));
const report = { lang, gpu, wavSeconds, lines: [], servers: [] };
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try {
      ctl("call.status");
      up = true;
    } catch {
      await sleep(500);
    }
  }
  if (!up) throw new Error("the test copy of Toru didn't answer");
  ctl("call.start", { new: true });
  // Transcription on, as the Transcribe button does, from the call window.
  const on = await evalInCallWindow(`fetch("/wails/runtime", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({object: 0, method: 0, args: {"call-id": "langtest", methodID: ${SetTranscribe}, args: [true]}})})
    .then(r => r.text())`);
  report.turnedOn = String(on).includes('"on":true');
  const started = Date.now();
  // The file plays once from when the mic opened; wait it out, plus time
  // for the last lines to be transcribed.
  for (let t = 0; t < (wavSeconds + 25) * 2 && exited === null; t++) await sleep(500);
  if (exited !== null) throw new Error(`the test copy of Toru exited (${exited}): see toru.log in --out`);
  report.servers = ours().map((p) => p.cmd);
  const list = ctl("transcript.list");
  const live = (list.transcripts ?? list).find?.((t) => t.live) ?? (list.transcripts ?? list)[0];
  // full: the JSON form (the default answer is compact text, for agents).
  const read = ctl("transcript.read", { id: live.id, full: true });
  report.transcript = live.id;
  report.lines = read.lines.filter((l) => l.kind === "line").map((l) => l.text);
  report.seconds = Math.round((Date.now() - started) / 1000);
} finally {
  try {
    ctl("call.leave");
  } catch {
    // gone already
  }
  await sleep(2000);
  try {
    execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // exited
  }
  for (const p of ours()) {
    try {
      execFileSync("taskkill", ["/PID", String(p.pid), "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {
      // exited
    }
  }
}
const foreign = report.lines.filter((t) => /[^\p{Script=Latin}\p{N}\p{P}\p{Zs}\p{S}]/u.test(t));
report.count = report.lines.length;
report.foreign = foreign;
// What must hold: transcription came on, lines came back, and every
// whisper-server ran in the chosen language (the check that matters: a line
// guessed as Danish is still Latin script). With a Latin-script language,
// no line may be in another script either.
const started = report.servers.map((c) => (c.match(/ -l (\S+)/) ?? [])[1]);
report.problems = [
  ...(report.turnedOn ? [] : ["transcription didn't turn on"]),
  ...(report.count > 0 ? [] : ["no lines came back"]),
  ...(started.length > 0 ? [] : ["no whisper-server was running"]),
  ...started.filter((l) => l !== lang).map((l) => `whisper-server ran with -l ${l}, not ${lang}`),
  ...(gpu && !report.servers.some((c) => c.includes("cuda")) ? ["the GPU build didn't run"] : []),
  ...(!gpu && report.servers.some((c) => c.includes("cuda")) ? ["the GPU build ran on a CPU run"] : []),
  ...(lang !== "auto" && foreign.length > 0 ? [`${foreign.length} line(s) not in Latin script`] : []),
];
console.log(JSON.stringify(report, null, 2));
process.exit(report.problems.length > 0 ? 1 : 0);
