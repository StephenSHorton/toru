# Contributing to Toru — the two-developer split

Toru is built by two developers in parallel behind one small, frozen contract.
This document is the rule of the road so you rarely touch the same files.

## Who owns what

| Area | Owner | Files |
| --- | --- | --- |
| **Shared core** (built first, together) | both | `internal/capture` `internal/overlay` `internal/export` `internal/dpi` `internal/hotkey` `internal/thumbnail` `internal/tray`, `main.go`, `frontend/src/routes/Overlay.tsx`, `frontend/src/components/ui`, `frontend/src/lib/contract.ts` |
| **Screenshot + annotation editor** | **Developer 1** | `internal/shot`, `frontend/src/routes/Editor.tsx`, `frontend/src/editor/*` |
| **Video record + trim editor** | **Developer 2** *(also leads `internal/overlay` + screen enumeration)* | `internal/vid`, `frontend/src/routes/Trim.tsx`, `frontend/src/trim/*`, staging `third_party/ffmpeg` |

After the shared week-1 work, the **only** file both developers share is
`internal/capture/contract.go`.

## The contract rule

`internal/capture/contract.go` (and its TS mirror `frontend/src/lib/contract.ts`)
is the entire Dev1 ↔ Dev2 interface: `CaptureRequest`, `CaptureResult`,
`TrimRequest`, `ScreenInfo`, plus the `capture:done` event that routes **by
`mode`**.

- Changing `contract.go` requires **both developers to sign off** on the PR.
- It must always keep `go build ./internal/capture` green (the contract gate; run it locally).
- After changing Go-side bindings, regenerate: `wails3 generate bindings -ts -clean`,
  and commit `frontend/bindings`.

## Work in isolation from day one (stub the other half)

You do **not** need the other developer's code, the real overlay, or the real
capture pipeline to build and test your half:

- **Developer 1:** open the editor on the bundled sample —
  `wails3 dev`, then in the dev hub click *Open screenshot editor*. It loads
  `frontend/public/sample.png`. Build the whole Konva editor against that.
- **Developer 2:** open the trim editor on the bundled sample — click *Open trim
  editor*. It loads `frontend/public/sample.mp4`. Build the whole recording +
  trim flow against that; `internal/capture.StubCapturer` returns a sample MP4.

`Capture()` currently returns checked-in samples; swap `StubCapturer` for the
real `Capturer` in `main.go` once the DXGI/FFmpeg paths land — the contract
does not move, so neither editor is disturbed.

## Git workflow

This repo may be edited by more than one person (and AI sessions) at once. **Do
not commit directly to `main`.** Branch, push, open a PR:

```sh
git switch -c dev1/editor-shapes        # or dev2/recording-lifecycle
# ... work, commit ...
git push -u origin HEAD                  # open a PR
```

For parallel local work, prefer a git worktree per task so working trees don't
collide.

## Checks (run locally - no CI)

There is no CI on PRs or pushes (to save GitHub Actions minutes). Before you
open or merge a PR, or push to `main`, run these locally on Windows; all must pass:

```sh
go build ./internal/capture     # contract gate
go build ./cmd/...
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o /dev/null ./cmd/toru-relay   # bash
go vet ./internal/... ./cmd/...
go test ./internal/... ./cmd/...
golangci-lint run ./internal/... ./cmd/...   # v2.12.2
cd frontend && bun install --frozen-lockfile && bun run build && cd ..   # tsc + vite
cd frontend && bun run test:frost && cd ..   # .frost keeps its blur in the built CSS
cd frontend && bun run test:group-selectors && cd ..   # Tailwind's group-* rules rewritten so a hover restyles only what changes; same matches in Chrome or Edge
cd frontend && bun run test:board && cd ..   # the whiteboard canvas (happy-dom)
cd frontend && bun run test:pan && cd ..   # the whiteboard's middle-drag and Space panning (happy-dom); `bun run test:pan-live` drives it in headless Chrome or Edge
cd frontend && bun run test:ink && cd ..     # the whiteboard pen; `bun scripts/ink-check.ts` rewrites its Go fixture
cd frontend && bun run test:blocks && cd ..  # whiteboard blocks: agent-ready, match the Go catalog
cd frontend && bun run test:templates && cd ..   # whiteboard templates and layout match Go's; `TORU_UPDATE_TEMPLATES=1 go test ./internal/board` rewrites the files they read
cd frontend && bun run test:custom-blocks && cd ..   # custom blocks agents design (board.block.define): drawn from their layout, filled by an agent, text stays text, placeholders
cd frontend && bun run test:live && cd ..   # the live board: window and Go ops in sync, undo, who made what; `--write` rewrites internal/board/testdata/window-ops.json, `TORU_UPDATE_LIVE=1 go test ./internal/board -run TestLiveOpsGolden` rewrites live-ops.json
cd frontend && bun run test:gallery && cd ..   # the whiteboard's block gallery: every catalog type, press, drag, one undo, collapse
cd frontend && bun run test:props-panel && cd ..   # the whiteboard's properties panel; `bun scripts/props-panel-check.tsx --write` rewrites internal/board/testdata/panel-ops.json, which Go's TestPanelOps replays
cd frontend && bun run test:presence && cd ..   # who's at a shared board: the window's presence parts and text merge
cd frontend && bun run test:presence-live && cd ..   # two Torus on one shared board in headless Chrome or Edge: cursors, selections, typing, cursor chat, leaving; `bun scripts/presence-live.ts --toru` does it on two real Toru copies (build/bin/toru.exe, the real room)
cd frontend && bun run test:agent-presence-live && cd ..   # agents at a shared board, live like a person: its cursor glides there, outlines, typing in, fading, the "Show agents' cursors" tickbox, what an agent says with board.say appearing and fading; `--toru` does it on two real Toru copies, the agent over real MCP (`toru.exe mcp`)
go test ./internal/boardshare -run TestRealRoom -count=1 -args -e2e   # shared boards over the real room (needs the internet)
go build -o build/bin/toru.exe .
```

## Agent control: every feature registers its actions

Toru can be driven by AI agents and scripts (`docs/agent-control.md`). A feature
isn't done until its actions are in the agent registry: Go services register
`agentctl.Command`s on the registry built in `main.go`, and windows register
theirs with `registerAgentCommand` from `frontend/src/lib/agent.ts`. Window
commands change state through the window's undo history; commands that delete
or overwrite things set `Destructive`/`destructive` (they then need
`"confirm": true`).

## Commit messages

Conventional-commit style (`feat:`, `fix:`, `chore:`, `docs:`). Keep the shared
core changes in their own commits, separate from your half's work.
