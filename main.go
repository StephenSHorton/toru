// Toru — a macOS-style screenshot & screen-recording tool for Windows 11.
//
// Architecture (see screen-capture-app-plan.md / CONTRIBUTING.md):
//   - internal/capture  : the SHARED seam. ONE contract (contract.go), ONE
//     Capture() entrypoint. Both editors import only this.
//   - internal/overlay  : shared dim/crop overlay + screen source-of-truth.
//   - internal/export   : shared copy-to-clipboard + save-as (both media types).
//   - internal/shot     : Developer 1 — screenshot editor helpers.
//   - internal/vid      : Developer 2 — video record + trim.
package main

import (
	"embed"
	"log"
	"net/http"
	"os"
	"slices"
	"time"

	toast "github.com/StephenSHorton/go-toast"
	"github.com/StephenSHorton/toru/internal/agentctl"
	agentcli "github.com/StephenSHorton/toru/internal/agentctl/cli"
	"github.com/StephenSHorton/toru/internal/board"
	"github.com/StephenSHorton/toru/internal/boardshare"
	"github.com/StephenSHorton/toru/internal/capture"
	"github.com/StephenSHorton/toru/internal/clicker"
	"github.com/StephenSHorton/toru/internal/dpi"
	"github.com/StephenSHorton/toru/internal/export"
	"github.com/StephenSHorton/toru/internal/history"
	"github.com/StephenSHorton/toru/internal/hotkey"
	"github.com/StephenSHorton/toru/internal/inputtag"
	"github.com/StephenSHorton/toru/internal/media"
	"github.com/StephenSHorton/toru/internal/overlay"
	"github.com/StephenSHorton/toru/internal/presets"
	"github.com/StephenSHorton/toru/internal/replay"
	"github.com/StephenSHorton/toru/internal/share"
	"github.com/StephenSHorton/toru/internal/shot"
	"github.com/StephenSHorton/toru/internal/stream"
	"github.com/StephenSHorton/toru/internal/transcript"
	"github.com/StephenSHorton/toru/internal/transfer"
	"github.com/StephenSHorton/toru/internal/update"
	"github.com/StephenSHorton/toru/internal/upload"
	"github.com/StephenSHorton/toru/internal/vid"
	"github.com/StephenSHorton/toru/internal/voice/voicesvc"
	"github.com/StephenSHorton/toru/internal/voiceover"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed all:frontend/dist
var assets embed.FS

// trayIconPNG is the system-tray icon. //go:embed requires the embedded path to
// live under the embedding package's directory (no parent ".." paths), so the
// embed MUST be in package main here — this is why the tray is built on the App
// in main.go rather than in a separate internal/tray package. The Windows tray
// (w32.CreateSmallHIconFromImage) magic-byte-checks PNG/ICO and auto-scales the
// 1024px PNG down to the system small-icon size, so no manual .ico is needed.
//
//go:embed build/appicon.png
var trayIconPNG []byte

// version is the running app version, injected at release build time via
// -ldflags "-X main.version=X.Y.Z" (see build/windows/Taskfile.yml). It stays
// "dev" for local/dev builds, which the updater treats as "never offer updates".
var version = "dev"

// updateRepo is the GitHub repo the in-app updater checks for releases.
const updateRepo = "StephenSHorton/toru"

func init() {
	// Typed event payloads picked up by the binding generator.
	application.RegisterEvent[capture.CaptureResult](overlay.EventCaptureDone)
	// overlay-v2 Go->JS events: engage resets a reused window to capture mode with
	// the fresh backdrop; edit morphs the same window into the annotation editor.
	// RegisterEvent is init-time + constant-name + panics on dup — these names are
	// new, so safe.
	application.RegisterEvent[overlay.MonitorSession](overlay.EventOverlayEngage)
	application.RegisterEvent[overlay.OverlayEditPayload](overlay.EventOverlayEdit)
	// overlay:cropRect relays the ONE shared cross-monitor crop (virtual-desktop
	// physical px) between the per-monitor windows so a straddle selection moves as
	// a single rect across the seam.
	application.RegisterEvent[capture.Rect](overlay.EventOverlayCropRect)
	application.RegisterEvent[overlay.OverlayUi](overlay.EventOverlayUi)
	// Send Files (peer-to-peer file transfer) progress: one event per transfer slot.
	// transfer:open carries no payload and is deliberately NOT registered.
	application.RegisterEvent[transfer.SendState](transfer.EventSend)
	application.RegisterEvent[transfer.ReceiveState](transfer.EventReceive)
	// update:status carries the updater's phase (downloading / ready / installing)
	// so the hub can show the "Toru vX is ready" banner.
	application.RegisterEvent[update.Status](update.EventUpdateStatus)
	// Auto clicker: run state, settings changed from Go (tray, hotkeys, pickers,
	// presets) and picker lifecycle. clicker:open carries no payload and is
	// deliberately NOT registered.
	application.RegisterEvent[clicker.Status](clicker.EventStatus)
	application.RegisterEvent[clicker.Settings](clicker.EventSettings)
	application.RegisterEvent[clicker.PickEvent](clicker.EventPick)
	application.RegisterEvent[stream.State](stream.EventState)
	application.RegisterEvent[stream.Offer](stream.EventOffer)
	application.RegisterEvent[stream.HostEvent](stream.EventHost)
	application.RegisterEvent[stream.CallSignal](stream.EventCallSignal)
	application.RegisterEvent[application.Void](stream.EventCallEnd)
	application.RegisterEvent[stream.LanState](stream.EventLan)
	application.RegisterEvent[stream.TranscriptEntry](stream.EventTranscriptEntry)
}

func main() {
	// `toru.exe mcp` / `toru.exe ctl ...` (docs/agent-control.md) are clients
	// of the running Toru's agent pipe: handled before anything else so they
	// never open a window or hand off to the running app.
	if len(os.Args) > 1 && (os.Args[1] == "mcp" || os.Args[1] == "ctl") {
		if os.Args[1] == "ctl" {
			agentcli.AttachConsole()
		}
		os.Exit(agentcli.Main(os.Args[1:], agentcli.DefaultEnv(version)))
	}

	// Notification cards (go-toast): Toru's look and window classes, set before
	// anything can post. Square dark cards, kept out of screenshots and
	// recordings, and the auto clicker's own injected clicks (tagged with
	// inputtag.Toru) never press a card.
	toast.Configure(toast.Config{
		AppName:        "Toru",
		ClassPrefix:    "ToruToast", // cards ToruToast, host ToruToastHost, as before
		Palette:        toast.Dark,
		CornerRadius:   0,
		CaptureExclude: true,
		IgnoreInput:    func(extra uintptr) bool { return extra == inputtag.Toru },
	})

	// startedAtLogin is true when Toru was launched by the Windows "Run at login"
	// registry entry, which SettingsService.SetLaunchAtLogin writes WITH the
	// --startup flag. In that case we boot SILENT in the tray (install the systray
	// + prewarm overlays, but do NOT open the Settings/home window) so signing in
	// doesn't flash a window. Every other launch opens Settings as before.
	startedAtLogin := slices.Contains(os.Args[1:], startupArg)
	// A quiet test copy (agentctl.TestQuiet) starts silent too, takes no
	// global hotkeys and opens its board windows hidden.
	testQuiet := agentctl.TestQuiet()
	startedAtLogin = startedAtLogin || testQuiet

	// Per-Monitor-V2 DPI awareness MUST be set before any window is created so
	// screen coordinates and gdigrab capture come back in true physical pixels.
	dpi.EnsurePerMonitorV2()

	// The shared capture seam. RealCapturer does real still (screenshot)
	// capture via kbinani/screenshot and delegates the video path to the real
	// FFmpeg Recorder (ddagrab GPU path with gdigrab software fallback; VP9/
	// WebM by default per the codec policy in internal/capture/encoders.go).
	recorder := capture.NewRecorder()
	capturer := capture.NewRealCapturer(recorder)

	// Services bound to the frontend.
	overlaySvc := overlay.NewService(capturer)
	exportSvc := export.NewService()
	shotSvc := shot.New()
	vidSvc := vid.New()
	mediaSvc := media.New()
	// Mic voiceover takes from the editor (internal/voiceover, Irori #129).
	voiceoverSvc := voiceover.New()
	presetSvc := presets.NewService()
	voiceSvc := voicesvc.New()
	// Agent control: one registry of commands for AI agents and scripts,
	// served over a per-user named pipe whenever Toru runs.
	agentReg := agentctl.NewRegistry()
	agentSvc := agentctl.New(agentReg)
	windowsSvc := &WindowsService{cap: capturer}
	updateSvc := update.New(updateRepo, version)

	// Recent-captures store for the tray menu + dashboard Library. onChange is
	// wired after the tray controller exists so the first Add doesn't fire a nil rebuild.
	var tray *trayController
	var replaySvc *replay.ReplayService
	var hist *history.Store
	lastHistTop := ""
	hist = history.New(func() {
		if tray != nil {
			tray.rebuildMenu()
		}
		// A new screenshot drops a marker on the session recording's timeline.
		if items := hist.List(); len(items) > 0 && items[0].ID != lastHistTop {
			lastHistTop = items[0].ID
			if replaySvc != nil && items[0].Kind == history.KindImage && time.Since(items[0].TakenAt) < 5*time.Second {
				replaySvc.NoteScreenshot()
			}
		}
	})
	overlaySvc.SetHistory(hist)
	histSvc := history.NewService(hist)
	// Pictures for the whiteboard's image blocks: chosen files and Library
	// screenshots, served at /__board/ (internal/board/images.go).
	boardImageSvc := board.NewImageService(boardLibrary(hist))
	// boardStore is the one store of whiteboards. The board window's service
	// shares it with the agents' board commands, so the person and agents
	// share one undo history, and every change reaches open board windows
	// as a board:op event (wired below, once app exists).
	boardStore := board.NewStore()
	blockLibrary := board.NewLibrary()
	blockLibrarySvc := &BlockLibraryService{library: blockLibrary, boards: boardStore}
	boardSvc := board.NewService(boardStore)
	// Exports and import for the board window's Export menu and agents'
	// board.export / board.import (board_export.go).
	boardExporter := newBoardExporter()
	boardExportSvc := &BoardExportService{store: boardStore, exporter: boardExporter, copier: exportSvc}
	// The main window's Whiteboards page, the tray's "New whiteboard" and the
	// Library's "Send to whiteboard" (whiteboards.go); its window opener and
	// events are wired once app exists.
	whiteboardsSvc := &WhiteboardsService{boards: boardStore, images: boardImageSvc}
	// Shared boards between Toru installs, over the room Call and LAN use
	// (internal/boardshare): no port, no socket of its own.
	boardShareSvc := boardshare.New(boardStore)

	// App-level preferences ("launch at Windows login", notifications). Launch
	// at login is backed by Wails' AutostartManager; app is injected after
	// application.New below.
	settingsSvc := &SettingsService{}
	// Apply the saved notification settings (on/off, sound, volume, corner)
	// before anything can post: the updater and the login-time recording
	// notice both run right after startup.
	toast.SetOptions(loadNotifications())

	// Send Files: send/receive files peer-to-peer with a short code (magic-wormhole,
	// in-process). The app is injected after application.New like the others.
	transferSvc := transfer.NewService()

	// Auto clicker: clicks or presses a key at a set rate, with click points,
	// failsafes and presets (internal/clicker). Nothing runs until started.
	clickerSvc := clicker.NewService()

	// Global hotkeys. The Manager owns a low-level keyboard hook (WH_KEYBOARD_LL)
	// so it can capture AND swallow Win-key combos — the default is Win+Shift+S,
	// which RegisterHotKey can't claim from the Snipping Tool. HotkeyService
	// exposes the combo-builder to the React Shortcuts panel.
	keys := hotkey.New()
	hotkeySvc := hotkey.NewService(keys)

	// Instant replay: an opt-in background buffer (GPU capture -> hardware
	// encoder -> rolling segments on disk) whose hotkey saves the last N
	// seconds. Nothing runs until the user enables it in Settings.
	replaySvc = replay.NewService()
	uploadSvc := upload.New()
	streamSvc := stream.NewService()
	// LAN: the Call page's virtual LAN card, talking to the toru-lan service
	// (docs/lan.md). Nothing starts until the user turns LAN on.
	lanSvc := stream.NewLanService(streamSvc, version)
	// Call transcripts (internal/transcript): saved per call in
	// %APPDATA%	oru	ranscripts; the call's transcription runs in streamSvc.
	transcriptDir, err := transcript.DefaultDir()
	if err != nil {
		log.Printf("toru: transcripts: %v", err)
	}
	transcriptStore := transcript.NewStore(transcriptDir)
	streamSvc.SetTranscripts(transcriptStore)
	transcriptSvc := &TranscriptService{store: transcriptStore}

	app := application.New(application.Options{
		Name:        "Toru",
		Description: "macOS-style screenshot & screen recording for Windows",
		Services: []application.Service{
			application.NewService(overlaySvc),
			application.NewService(exportSvc),
			application.NewService(shotSvc),
			application.NewService(vidSvc),
			application.NewService(mediaSvc),
			application.NewService(voiceoverSvc),
			application.NewService(presetSvc),
			application.NewService(voiceSvc),
			application.NewService(agentSvc),
			application.NewService(windowsSvc),
			application.NewService(updateSvc),
			application.NewService(hotkeySvc),
			application.NewService(settingsSvc),
			application.NewService(histSvc),
			application.NewService(boardImageSvc),
			application.NewService(boardSvc),
			application.NewService(blockLibrarySvc),
			application.NewService(boardExportSvc),
			application.NewService(whiteboardsSvc),
			application.NewService(boardShareSvc),
			application.NewService(replaySvc),
			application.NewService(uploadSvc),
			application.NewService(transferSvc),
			application.NewService(clickerSvc),
			application.NewService(streamSvc),
			application.NewService(lanSvc),
			application.NewService(transcriptSvc),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
			// Overlay backdrops + served captures, then instant-replay thumbnails,
			// then the video editor's imported media.
			Middleware: func(next http.Handler) http.Handler {
				return overlaySvc.ShotMiddleware()(replaySvc.ClipMiddleware()(mediaSvc.Middleware()(boardImageSvc.Middleware(next))))
			},
		},
		// Closing every overlay window (Cancel/Esc/commit) drops the live window
		// count to zero. On Windows that posts WM_QUIT the instant windowMap
		// empties (application_windows.go), which would race-quit the app before
		// the Hub/Editor window is created — and would reliably kill an
		// in-progress video recording (StartRecording dismisses the overlay and
		// opens no window). Keep the app alive across a fully-windowless moment.
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
			// Watch windows start a stream's sound without a click first.
			AdditionalBrowserArgs: append([]string{"--autoplay-policy=no-user-gesture-required"}, agentctl.ProfileBrowserArgs()...),
		},
		// Toru is a single-instance tray app. Without this, launching it again
		// (e.g. the user double-clicks the desktop icon while the login-started
		// instance is already resident in the tray) would spawn a SECOND tray icon
		// and a SECOND global keyboard hook — and the hotkey trampoline explicitly
		// assumes one instance (internal/hotkey/hook_windows.go). Instead, the
		// second launch hands off to the running instance, which surfaces the
		// Settings/home window, then the second process exits.
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: "com.stephenshorton.toru" + agentctl.ProfileSuffix(), // TORU_PROFILE: a second copy for testing
			OnSecondInstanceLaunch: func(application.SecondInstanceData) {
				windowsSvc.OpenSettings()
			},
		},
	})

	// Inject the running app into services that emit events / open windows / quit.
	overlaySvc.SetApp(app)
	windowsSvc.app = app
	windowsSvc.quiet = testQuiet
	// A board window closing: the others at a shared board see its person go.
	windowsSvc.boardClosed = func(id string) { boardShareSvc.BoardClosed(id) }
	windowsSvc.overlay = overlaySvc
	updateSvc.SetApp(app)
	settingsSvc.app = app // for app.Autostart (launch-at-login)
	// Re-point a stale "Start with Windows" entry at this exe so the switch
	// reflects reality (see autostart_repair_windows.go).
	if !testQuiet { // a test copy never touches the installed Toru's login entry
		repairLaunchAtLogin()
	}
	replaySvc.SetClipOpener(windowsSvc.OpenClipEditor)
	windowsSvc.clipURL = replaySvc.ClipURL
	replaySvc.SetSessionOpener(windowsSvc.OpenTimeline)
	histSvc.SetOpeners(windowsSvc.OpenLibraryEditor, windowsSvc.OpenTrim)
	transferSvc.SetApp(app)           // transfer:send / transfer:receive emits
	windowsSvc.transfer = transferSvc // file drops on the hub window start a send
	clickerSvc.SetApp(app)
	clickerSvc.SetHotkeys(keys)
	streamSvc.SetApp(app)
	streamSvc.SetWatchOpener(windowsSvc.OpenWatch)
	streamSvc.SetCallOpener(windowsSvc.OpenCall)
	transcriptSvc.app = app
	transcriptSvc.copy = exportSvc.CopyTextAs
	// App-wide agent commands (agent_commands.go); windows add their own.
	registerAppAgentCommands(agentReg, &appAgentDeps{
		version: version, overlay: overlaySvc, capturer: capturer, recorder: recorder,
		history: histSvc, replay: replaySvc, export: exportSvc, windows: windowsSvc,
		app: func() *application.App { return app },
	})
	registerStreamAgentCommands(agentReg, streamSvc, lanSvc)  // agent_commands_stream.go
	registerTranscriptAgentCommands(agentReg, transcriptDeps{ // agent_commands_transcripts.go
		store: transcriptStore,
		call:  func() stream.CallState { return streamSvc.GetState().Call },
	})
	registerMoreAgentCommands(agentReg, moreAgentDeps{ // agent_commands_more.go
		clicker: clickerSvc, transfer: transferSvc, upload: uploadSvc, hotkeys: hotkeySvc,
		settings: settingsSvc, replay: replaySvc, update: updateSvc,
	})
	registerProjectAgentCommands(agentReg, projectAgentDeps{ // agent_commands_projects.go
		projects: vidSvc, newProject: windowsSvc.OpenNewEditProject, openPage: windowsSvc.OpenVideoEditor,
		openProject: windowsSvc.OpenEditProject,
		emit:        func(name string, data any) { app.Event.Emit(name, data) },
	})
	registerPresetAgentCommands(agentReg, presetAgentDeps{ // agent_commands_presets.go
		presets: presetSvc,
		emit:    func(name string, data any) { app.Event.Emit(name, data) },
	})
	// Whiteboards: the board document lives in Go, so agents build boards
	// with the window open or closed (agent_commands_boards.go).
	boardStore.OnOp(func(id string, op board.Op) {
		app.Event.Emit(evBoardOp, boardOpEvent(id, op))
		boardShareSvc.OnOp(id, op) // sends ops on shared boards to the room; only queues
	})
	streamSvc.SetBoardHandler(boardShareSvc.Receive)
	boardShareSvc.Attach(streamSvc, func(name string, data any) { app.Event.Emit(name, data) })
	registerBoardAgentCommands(agentReg, boardAgentDeps{
		boards:   boardStore,
		open:     windowsSvc.OpenWhiteboard,
		emit:     func(name string, data any) { app.Event.Emit(name, data) },
		exporter: boardExporter,
		blocks:   blockLibrary,
		// Agents show live in board windows (whiteboard#69).
		agentAt: func(id string, a boardshare.AgentRef, act boardshare.AgentAct) {
			boardshare.AgentAt(boardShareSvc, id, a, act)
		},
	})
	blockLibrary.OnChange(func() { app.Event.Emit(evBlocksChanged, nil) })
	boardExportSvc.SetApp(app)
	boardExportSvc.open = windowsSvc.OpenWhiteboard
	boardExportSvc.emit = func(name string, data any) { app.Event.Emit(name, data) }
	registerBoardImageAgentCommands(agentReg, boardImageSvc)                            // agent_commands_board_images.go
	registerBoardShareAgentCommands(agentReg, boardShareSvc, windowsSvc.OpenWhiteboard) // agent_commands_board_share.go
	whiteboardsSvc.open = windowsSvc.OpenWhiteboard
	whiteboardsSvc.close = windowsSvc.CloseWhiteboard
	whiteboardsSvc.emit = func(name string, data any) { app.Event.Emit(name, data) }
	lanSvc.SetApp(app)
	// Recording a shortcut stops the clicker first, so its input can't land in
	// the recorder.
	hotkeySvc.SetOnRecordStart(func() { clickerSvc.StopFor(clicker.StopKeyCapture) })
	// A rebound shortcut refreshes the clicker's status (its hotkey caption
	// and the running pill) and the tray menu labels.
	hotkeySvc.SetOnBindingChange(func(string) { clickerSvc.BindingsChanged() })
	// Suspend alt-tab-cancels while a native Save dialog is up (dialog steals
	// focus but the user is still mid-edit).
	exportSvc.SetBeforeDialog(func() (restore func()) {
		overlaySvc.SetSuspendDismiss(true)
		return func() { overlaySvc.SetSuspendDismiss(false) }
	})

	// overlay-v2: a SINGLE-monitor screenshot is annotated IN PLACE on the same
	// overlay surface (single-surface morph via OverlayService.EnterEdit) — no
	// separate editor window. A STRADDLE screenshot (crop spanning >1 monitor) can't
	// morph in place, so EnterEditMulti stitches the region and opens it in the
	// standalone editor window via this opener.
	overlaySvc.SetEditorOpener(windowsSvc.OpenEditorAfterCapture)
	//
	// Video keeps its Go-side window opener: StartRecording dismisses the overlay
	// windows (record the live region, not the dim), which destroys the calling
	// JS context — so the recording pill (timer + Stop) MUST be opened from Go.
	overlaySvc.SetRecordingControlsOpener(windowsSvc.OpenRecordingControls)
	// A FAILED start (e.g. ffmpeg missing) also needs a Go-opened surface, since the
	// overlay is dismissed before the error is known — otherwise the user just sees a
	// blank screen. And a SUCCESSFUL start opens the click-through glowing border that
	// outlines the recorded region until StopRecording closes it.
	overlaySvc.SetRecordingErrorOpener(windowsSvc.OpenRecordingError)
	overlaySvc.SetRecordingFrameOpener(windowsSvc.OpenRecordingFrame)
	overlaySvc.SetRecordingFrameCloser(windowsSvc.CloseRecordingFrame)
	// Screen share reuses the capture region and the outline window. The card
	// (link + QR) is opened from Go because StartShare hides the overlay first.
	overlaySvc.SetShare(share.New())
	overlaySvc.SetShareControlsOpener(windowsSvc.OpenShareControls)
	overlaySvc.SetRecordingActive(recorder.Active)
	// Audio capture is a privacy-sensitive OPT-IN, per SOURCE: the recorder
	// starts with no audio selected; the overlay's Audio picker pushes the
	// user's selection (system mix / individual apps / microphone) through
	// the bound SetAudioSources (the frozen Capturer seam carries no flag).
	overlaySvc.SetAudioConfigSetter(recorder.SetAudioConfig)

	// Global Escape-to-cancel. The capture overlay is a transparent, frameless,
	// always-on-top window that may not hold WebView2 keyboard focus, so the in-page
	// DOM Esc handler can be missed (e.g. triggering capture over a fullscreen app).
	// We route Escape through the SAME low-level keyboard hook that powers
	// Win+Shift+S: the overlay arms it on engage (SetEscapeArmer -> ArmEscape) and an
	// armed Escape press fires Cancel. The hook never SWALLOWS Escape, so this can't
	// affect Escape anywhere else. Wire BOTH before Register so the action exists the
	// instant the hook installs.
	// The capture overlay is not click-through, so a running auto clicker would
	// click it: engaging the overlay (which arms Escape) stops the clicker first.
	overlaySvc.SetEscapeArmer(func(on bool) {
		if on {
			clickerSvc.StopFor(clicker.StopOverlay)
		}
		keys.ArmEscape(on)
	})
	keys.SetEscapeAction(func() { _ = overlaySvc.Cancel() })

	// Install the global hotkey hook AFTER injection (windowsSvc.overlay is set
	// above), so a hotkey press that lands before app.Run can still open the
	// overlay (OpenOverlay also nil-guards w.overlay). Register the persisted
	// "overlay" binding (default Win+Shift+S); the first Register installs the
	// low-level keyboard hook on a dedicated OS thread.
	registerKey := func(id string, b hotkey.Binding, cb func()) error {
		if testQuiet {
			return nil // a quiet test copy leaves the keyboard to the person at the PC
		}
		return keys.Register(id, b, cb)
	}
	overlayBinding := hotkey.LoadBinding("overlay", hotkey.DefaultOverlay)
	_ = registerKey("overlay", overlayBinding, windowsSvc.OpenOverlay)
	defer keys.Close()

	// "Save instant replay" (default Alt+F10). The save waits for the segment in
	// progress to close (~2s), so it runs off the hotkey dispatch goroutine to
	// keep other hotkeys responsive. The combo is only intercepted while instant
	// replay is enabled — otherwise the keys pass through to the game.
	replayBinding := hotkey.LoadBinding("replaySave", hotkey.DefaultReplaySave)
	_ = registerKey("replaySave", replayBinding, func() {
		go func() { _, _ = replaySvc.SaveReplay() }()
	})
	// Steam-style recording: start/stop a manual recording (Ctrl+F11) and
	// drop a timeline marker (Ctrl+F12). Only intercepted in the modes that
	// use them.
	_ = registerKey("recordToggle", hotkey.LoadBinding("recordToggle", hotkey.DefaultRecordToggle), func() {
		go func() {
			_, _ = replaySvc.ToggleRecording()
			tray.rebuildMenu()
		}()
	})
	_ = registerKey("timelineMarker", hotkey.LoadBinding("timelineMarker", hotkey.DefaultTimelineMarker), func() {
		go func() { _ = replaySvc.AddMarker() }()
	})
	// Auto clicker hotkeys. The service decides what a press means (toggle or
	// hold mode, armed or not) and gates the combos with SetActive itself.
	_ = registerKey("clickerToggle", hotkey.LoadBinding("clickerToggle", hotkey.DefaultClickerToggle), func() {
		go clickerSvc.HotkeyToggle()
	})
	_ = registerKey("clickerArm", hotkey.LoadBinding("clickerArm", hotkey.DefaultClickerArm), func() {
		go clickerSvc.HotkeyArm()
	})
	clickerSvc.SetOnChange(func() {
		if tray != nil {
			tray.rebuildMenu()
		}
	})
	armRecordingKeys := func(st replay.Settings) {
		keys.SetActive("replaySave", st.Enabled)
		keys.SetActive("recordToggle", st.Enabled && st.Mode == replay.ModeManual)
		keys.SetActive("timelineMarker", st.Enabled && st.Mode != replay.ModeReplay)
	}
	armRecordingKeys(replaySvc.GetSettings())
	// Recording notices name the live hotkeys ("Press Ctrl+F11 again to stop").
	replaySvc.SetHotkeyLabel(func(action string) string {
		if b, ok := keys.Binding(action); ok && b.Key != 0 {
			return comboLabel(b)
		}
		return ""
	})
	replaySvc.SetOnChange(func(st replay.Settings) {
		armRecordingKeys(st)
		tray.rebuildMenu()
	})
	// Screen capture failing (and recovering) shows in the tray menu.
	// (A closure: tray is assigned below, so a method value would bind nil.)
	replaySvc.SetOnCaptureTrouble(func() { tray.rebuildMenu() })
	// An update becoming ready adds "Restart to update" to the top of the tray menu.
	updateSvc.SetOnChange(func(update.Status) {
		if tray != nil {
			tray.rebuildMenu()
		}
	})

	// LAUNCH -> TRAY + SETTINGS. Toru is a tray ("menu-bar style") app: on launch
	// it installs the system-tray icon and opens the Settings/home window ONCE so
	// the user can see Toru is running, change the shortcut, and hit Capture. It
	// no longer auto-pops the fullscreen capture overlay — capture is reached via
	// Win+Shift+S, the tray menu's Capture item, or the tray's double-click.
	//
	// This MUST run on events.Common.ApplicationStarted, NOT synchronously before
	// app.Run(): Wails only builds the platform app (running==true) and populates
	// the Screen cache inside Run() via newPlatformApp. SystemTray.New early-runs
	// only once running==true (runOrDeferToAppRun); any window opened here reads a
	// populated Screen.GetAll() so DPI/scale is correct (the same EMPTY-cache
	// hazard that the overlay path guards against). The listener fires exactly
	// once per process, so New() is called exactly once (no duplicate tray icons).
	// The menu/click callbacks run on goroutines, but Window.NewWithOptions and
	// app.Quit marshal to the main thread internally, so the direct calls are safe.
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		// Build the menu-bar/tray home. Safe here: app.running==true and the
		// Screen cache is populated (newPlatformApp ran inside app.Run()).
		// A quiet test copy adds no icon to the person's tray (whiteboard#79):
		// tray stays nil, and every tray.rebuildMenu caller copes with that.
		if !testQuiet {
			systray := app.SystemTray.New()
			systray.SetIcon(trayIconPNG) // PNG bytes; Win32 decodes via CreateSmallHIconFromImage + auto-scales
			systray.SetTooltip("Toru — screen capture (⊞ Shift S)")
			tray = &trayController{
				tray:            systray,
				app:             app,
				history:         hist,
				windows:         windowsSvc,
				openOverlay:     windowsSvc.OpenOverlay,
				replay:          replaySvc,
				keys:            keys,
				openSendFiles:   windowsSvc.OpenSendFiles,
				clicker:         clickerSvc,
				openClicker:     windowsSvc.OpenClicker,
				openVideoEditor: windowsSvc.OpenVideoEditor,
				newWhiteboard: func() {
					if _, err := whiteboardsSvc.Create(""); err != nil {
						toast.Post(toast.Note{ID: "whiteboard", Kind: toast.Error, Title: "Couldn't make a whiteboard", Body: err.Error()})
					}
				},
				update: updateSvc,
			}
			tray.rebuildMenu()                                         // initial menu (includes any persisted recents)
			systray.OnClick(func() { windowsSvc.OpenSettings() })      // left-click = open home (menu-bar feel)
			systray.OnDoubleClick(func() { windowsSvc.OpenOverlay() }) // double-click = quick capture
			// Right-click opens the menu automatically (Wails smart default).
		}

		// Housekeeping, now and then every few hours for a tray app that stays
		// up for weeks: clear day-old capture leftovers out of %TEMP%\toru, and
		// apply the library's "delete after N days" (a no-op unless the user
		// turned auto-delete on). Started here, after tray and replaySvc are
		// set, because Expire fires the history onChange that reads them.
		go func() {
			for {
				capture.SweepTemp(capture.TempDir(), capture.TempMaxAge, time.Now())
				hist.Expire()
				time.Sleep(6 * time.Hour)
			}
		}()

		// Show the Settings/home window ONCE so the user sees Toru is running —
		// UNLESS this was a launch-at-login boot (--startup), where we stay silent
		// in the tray and let the user reach the home window from the tray icon.
		// Do NOT auto-pop the capture overlay on launch anymore.
		if !startedAtLogin {
			windowsSvc.OpenSettings()
		}

		// Pre-warm the reused overlay windows so their handles are ready. This only
		// creates the WebviewWindow objects (no navigation, no paint, no flicker);
		// the FIRST capture pays the one-time webview-navigation cost, and every
		// subsequent RE-engage is instant (freeze + Show only). The Screen cache is
		// populated here (we are inside app.Run()), so DPI bounds are correct.
		overlaySvc.PrewarmWindows()

		// Background update: check + download on every startup — INCLUDING a silent
		// launch-at-login boot (no window), which the frontend updater can't cover.
		// Once the installer is verified the updater announces it (native toast,
		// update:status event, "Restart to update" in the tray) and waits: the user
		// restarts when they like (RestartToUpdate), or it installs when Toru quits
		// (InstallOnExit in OnShutdown below). It never quits or installs on its own.
		// Fire-and-forget; errors are logged, not fatal. dev builds short-circuit
		// (CheckForUpdate returns nil).
		if !testQuiet {
			go updateSvc.AutoUpdate()
		}

		// Start the instant-replay buffer if the user enabled it. Off the main
		// thread: the hardware-encoder probe takes about a second. When game
		// recording is on, Init posts a notice saying so, which is how a silent
		// login launch tells the user Toru is recording.
		go replaySvc.Init()

		// Auto clicker: load settings, arm its hotkeys.
		go clickerSvc.Init()

		// Agent control: open the per-user pipe (always on).
		go func() { _ = agentSvc.Start() }()

		// Stream: rejoin the saved room so friends see we're around; then
		// LAN, which turns itself back on if it was left on in that room.
		go func() {
			streamSvc.Init()
			lanSvc.Init()
		}()
	})

	// Best-effort: close the reused overlay windows on app shutdown. Process exit
	// frees everything regardless, so this is purely cosmetic belt-and-suspenders.
	// File transfers are cancelled here too (with a short bounded wait) to give an in-flight
	// receive a chance to delete its .part file; a receive parked on a stalled
	// sender can still leave one behind, since the library only notices the
	// cancel at its next read.
	//
	// InstallOnExit goes LAST: if an update was downloaded and the user chose to
	// keep working, this launches the silent installer (/NORELAUNCH) as the process
	// exits; it waits for toru.exe to unlock, installs, and does not relaunch.
	app.OnShutdown(func() {
		overlaySvc.Teardown()
		clickerSvc.Shutdown() // stop a run and release any held button or key
		replaySvc.Shutdown()  // stop ffmpeg + delete the rolling segments
		transferSvc.Shutdown()
		lanSvc.Shutdown()    // drop the LAN pipe (the service keeps tunnels briefly)
		streamSvc.Shutdown() // end a live stream, tell the room we left
		agentSvc.Shutdown()  // remove the agent pipe
		updateSvc.InstallOnExit()
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
