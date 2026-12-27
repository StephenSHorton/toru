> [!IMPORTANT]
> **Toru is archived.** It is being replaced by **[Mantel](https://github.com/HortonSoftware/mantel)**, a rewrite in Rust built around its own taskbar. Mantel's repository is private for now, so the link only opens for people with access.
>
> The last version of Toru stays available under [Releases](https://github.com/StephenSHorton/toru/releases/latest). It gets no more updates.

<p align="center"><img src=".github/assets/toru-banner.png" alt="Toru" width="720"></p>

# Toru (撮る)

A macOS-style **screenshot, screen recording, instant replay & game clips** tool for **Windows 11**.

Press <kbd>⊞</kbd> <kbd>Shift</kbd> <kbd>S</kbd> → pick a **region**, **window**, or **full screen** → annotate (or record) → **Done** auto-saves to your library.

> 撮る (*toru*) is the Japanese verb “to take a photo / shoot video.”

**Product site:** [stephenshorton.github.io/toru](https://stephenshorton.github.io/toru/)  
**Latest download:** [GitHub Releases](https://github.com/StephenSHorton/toru/releases/latest)

## Features

- **Global hotkey** capture (default Win+Shift+S; remappable)
- **Region / window / full screen** — window mode highlights on hover, click captures
- **Annotation editor** — overlay editor after a new shot; library items open in a window. Pen, shapes, arrows, text, emoji, crop, paste-as-layer
- **Library** — Done saves automatically; choose the folder in Settings. Views for All, Screenshots, Screen recordings, Clips (grouped by game) and Game sessions; a game session opens on a timeline to scrub and cut clips. Optional auto-delete (off by default): keep at most N captures and/or delete after N days. Multi-select delete; a Send button on screenshot and recording cards. Optional: skip the editor and auto-save + copy
- **Aspect lock** — freeform, 16:9, 9:16, 4:3, 3:2, 1:1, 21:9 while resizing the region
- **Screen recording & trim** — Record in the capture overlay, with optional system / per-app / mic audio (the overlay's Audio button, off until you pick sources); Discord-friendly export; share as a link (catbox.moe, no account, links never expire, 200 MB cap); trim and crop in the clip editor; Home/End jump to the clip ends, I/O set them at the playhead
- **Replay & recording** — three modes: **Instant replay** (keeps the last few minutes, hotkey saves a clip), **Background recording** (whole sessions, optionally only while a game is in focus) and **Hotkey recording** (hotkey starts and stops). Needs a graphics card with a hardware encoder (NVIDIA, AMD or Intel). Saver / Standard / High / Custom quality presets, HEVC when the graphics card supports it, a storage limit that rolls the oldest sessions off. Background recording can also **keep the last** 30 min to 24 h of footage across all games and sessions (off by default: until storage is full); hotkey recordings are never deleted automatically. Clips land in `Videos\Toru Replays` sorted by game, with a chime and a corner toast
- **Recording hotkeys** (remappable) — Alt+F10 save instant replay, Ctrl+F11 start / stop hotkey recording, Ctrl+F12 add timeline marker
- **Recording audio** — game, Discord voice chat and microphone as separate sources with per-source volume; mic noise suppression (Off / Light / Strong); optional separate tracks for editing
- **Share your screen** to a browser on the same Wi-Fi (phone, tablet, TV) straight from the overlay
- **Freeze or live** overlay while selecting
- **Tray recents**, game-recording toggle, Send files…, auto-copy on capture; updates download in the background and announce themselves — restart when you like, or they install when you quit Toru
- **Send Files** — send any file, folder or capture peer-to-peer with a short spoken code like `7-guitarist-revenge`, end-to-end encrypted; the receiver uses Toru or `wormhole receive`, files land in Downloads by default, and the code doubles as a QR for phones
- **Auto Clicker** — click a mouse button or press a key at up to 500 (or 1,000) a second, at the cursor or through a list of picked screen points; Ctrl+Shift+Y starts and stops it (toggle or hold). Stops by itself at screen corners and edges, in stop zones you draw, on Alt+Tab or when the wrong app is in front; presets, including import from Blur AutoClicker. See [`docs/clicker.md`](docs/clicker.md)
- **AI agents and scripts** — Claude Code and other MCP clients (`toru.exe mcp`) and scripts (`toru.exe ctl`) can build whiteboards, edit videos, take screenshots and run the rest of Toru's commands. Settings > Connect your agent has the command to paste, with this install's path filled in. Toru only answers on this computer, for this Windows user; no network port. See [`docs/agent-control.md`](docs/agent-control.md)

## Download

| Asset | |
| --- | --- |
| `toru-*-windows-amd64-installer.exe` | Per-user installer (no UAC) |
| `toru-*-windows-amd64.zip` | Portable `toru.exe`, plus the LAN files (`toru-lan.exe`, `wintun.dll`) |

Grab the latest from **[Releases](https://github.com/StephenSHorton/toru/releases/latest)**.

## LAN

**LAN** puts everyone in a Toru room on one virtual network, so LAN games find
each other over the internet as if everyone were in the same house. The room
code you share for **Call** is the network name and password; there is no
account and no separate VPN app. Windows gets a network adapter called
**Toru LAN**, and each friend gets a fixed address like `100.96.12.34`.

- The installer stays per-user with no UAC. LAN needs one administrator
  prompt the first time you turn it on: Toru runs `toru-lan.exe install`, which
  sets up the `ToruLan` service, the adapter and two firewall rules. After
  that, turning LAN on and off needs no prompts.
- Traffic between friends is end-to-end encrypted and goes directly between
  the PCs. No relay is deployed yet, so two PCs that are both behind strict
  NATs may not connect. A relay server ([`cmd/toru-relay`](cmd/toru-relay)),
  which can't read the traffic and would also help calls and streams between
  hard NATs, is built but not running anywhere.
- Uninstalling Toru asks for administrator approval once more to remove the
  service and adapter; if you refuse, it says what was left behind.

Design and status: [`docs/lan.md`](docs/lan.md).

## Stack

| Layer | Choice |
| --- | --- |
| Shell | **Wails v3** + Go |
| Frontend | **React 19** + TypeScript + **shadcn/ui** + Tailwind |
| Editor | react-konva |
| Stills | DXGI (`kbinani/screenshot`) |
| Video | FFmpeg (`ddagrab` / gdigrab) |
| Transfer | magic-wormhole (`wormhole-william`) |
| Package manager | **bun** |

Design notes: [`docs/PLAN.md`](docs/PLAN.md). Send Files (file transfer): [`docs/send-files.md`](docs/send-files.md). Contributing: [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Develop

### Prerequisites

- [Go](https://go.dev/dl/) (see `go.mod`)
- [Wails v3 CLI](https://v3.wails.io/): `go install github.com/wailsapp/wails/v3/cmd/wails3@v3.0.0-alpha.98`
- [Bun](https://bun.sh)
- WebView2 (ships with Windows 11)
- FFmpeg on `PATH` (or `TORU_FFMPEG`) for video
- NSIS for installer builds (`choco install nsis`)

### Quickstart

```sh
cd frontend && bun install && cd ..
wails3 dev
```

```sh
wails3 task windows:build PACKAGE_MANAGER=bun
```

### Checks (run locally - no CI)

There is no CI on PRs or pushes (to save GitHub Actions minutes). Before you
open or merge a PR, or push to `main`, run the check list in
[`CONTRIBUTING.md`](CONTRIBUTING.md#checks-run-locally---no-ci) (Go build/vet/test/lint,
frontend build, full app build) and make sure it passes.

## Release

```sh
git tag vX.Y.Z
git push origin vX.Y.Z
```

Tag push runs [`.github/workflows/release.yml`](.github/workflows/release.yml): builds the app + NSIS installer, publishes assets + `SHA256SUMS`. The in-app updater downloads newer releases in the background and announces them; restart when you like, or it installs when Toru quits.

## License

[MIT](LICENSE) © Stephen Horton and the Toru contributors. Third-party
components and their licenses: [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES)
(also installed next to `toru.exe`).

Notifications use [go-toast](https://github.com/StephenSHorton/go-toast) (MIT). Its three notification sounds come from the s&box editor, Copyright (c) 2025 Facepunch Studios Ltd, MIT; see go-toast's [sounds/NOTICE.md](https://github.com/StephenSHorton/go-toast/blob/v0.1.0/sounds/NOTICE.md).
