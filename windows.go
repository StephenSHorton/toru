package main

import (
	"context"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/StephenSHorton/toru/internal/capture"
	"github.com/StephenSHorton/toru/internal/clicker"
	"github.com/StephenSHorton/toru/internal/media"
	"github.com/StephenSHorton/toru/internal/overlay"
	"github.com/StephenSHorton/toru/internal/transfer"
	"github.com/StephenSHorton/toru/internal/vid"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// servedFileURL turns an absolute temp-file path (a committed screenshot crop or
// recording, always under %TEMP%/toru) into the /__file/<basename> URL the
// ShotMiddleware serves, so the webview can actually fetch it. The raw path stays
// the contract value in CaptureResult; only the window's media src is rewritten.
func servedFileURL(absPath string) string {
	return "/__file/" + url.PathEscape(filepath.Base(absPath))
}

// WindowsService opens Toru's separate windows (overlay, screenshot editor,
// trim editor). Each window loads a distinct frontend route. This is the
// multi-window backbone that lets Developer 1 and Developer 2 own independent
// windows. (JS binding name: WindowsService.*)
type WindowsService struct {
	app *application.App
	// quiet: a test copy whose board windows open hidden (agentctl.TestQuiet).
	quiet bool
	// boardClosed hears a whiteboard window closing, by its board's id.
	boardClosed func(id string)
	cap         capture.Capturer
	overlay     *overlay.OverlayService

	// transfer is the file-transfer service; the hub window's file-drop handler hands
	// dropped paths to it. Injected from main (nil-guarded).
	transfer *transfer.TransferService

	// settingsWin is the single live Settings/home window. Toru is a tray app that
	// lives forever, so the tray left-click + tray "Settings…" + editor gear all
	// route through OpenSettings repeatedly; without a singleton each call would
	// stack ANOTHER frameless window (and DisableQuitOnLastWindowClosed keeps the
	// orphans alive). Held here so OpenSettings can Show().Focus() the existing one
	// instead. Cleared on the window's WindowClosing event. Only ever touched from
	// the main thread (ApplicationStarted listener, tray callbacks marshal to it,
	// the editor gear's JS call lands on the main thread), so no extra locking.
	settingsWin *application.WebviewWindow

	// recFrameWin is the single live recorded-region border window (click-through,
	// transparent). Held so StopRecording can close it via CloseRecordingFrame.
	//
	// Open (StartRecording's bound-call goroutine) and Close (StopRecording's
	// bound-call goroutine) run on DIFFERENT goroutines, but never concurrently: the
	// StartRecording call fully returns and JS renders the pill before any Stop can
	// be issued, so the Start→…→Stop lifecycle serializes the field access (a
	// happens-before through the call round-trip). The window ops themselves
	// (NewWithOptions/Close) marshal to the main thread internally and Close no-ops
	// on an already-destroyed window, so no extra locking is needed here.
	recFrameWin *application.WebviewWindow

	// shareWin is the link + QR card for a live share. Closing it stops the
	// stream (see the WindowClosing hook in OpenShareControls).
	shareWin *application.WebviewWindow

	// clipURL maps a saved instant-replay clip to the URL the replay service
	// streams it from ("" when the path isn't in the clips folder). Injected
	// from main as ReplayService.ClipURL (nil-guarded).
	clipURL func(path string) string
}

// recFrameMargin is the DIP gap between the recorded region's edge and the
// indicator window's edge. The glowing outline is drawn within this band, OUTSIDE
// the recorded rect, so ffmpeg never captures it (even after DIP->physical
// rounding, margin*scale leaves several px of clearance).
const recFrameMargin = 10

// dark is Toru's window background (matches the dark theme; sharp, no chrome rounding).
var dark = application.NewRGB(10, 10, 12)

// OpenOverlay opens the shared dim/crop capture overlay session: one frameless,
// always-on-top, opaque window per monitor showing a FROZEN still dimmed with a
// crop hole. Delegates to OverlayService.BeginSession, which freezes every
// monitor BEFORE any window is shown. This is the launch + hotkey + tray
// entrypoint.
func (w *WindowsService) OpenOverlay() {
	if w.overlay == nil {
		return
	}
	_, _ = w.overlay.BeginSession()
}

// OpenSettings opens Toru's Settings/home window: the tray-driven hub that hosts
// the Shortcuts panel, the updater/about, and a Capture button. Reached from the
// tray menu, the tray left-click, the ApplicationStarted launch, and the editor's
// floating gear button.
//
// SINGLETON: the Settings window is the app's persistent home, hit repeatedly from
// the tray. If one is already open this Show().Focus()es it (restoring it first if
// minimised) instead of spawning a duplicate frameless window — without this, every
// tray click would stack another window that DisableQuitOnLastWindowClosed then
// keeps alive forever, reintroducing the exact multi-window confusion this redesign
// removed. The handle is cleared when the window closes.
func (w *WindowsService) OpenSettings() {
	w.openSettingsURL("/?view=settings")
}

// OpenSendFiles surfaces the Send Files page of the hub. Reached from the
// tray's "Send files…" item. If the hub window already exists it is raised and
// told to switch pages via the payload-less transfer:open event (the page can't be
// changed through the URL of a live window without a reload, which would drop
// any in-flight transfer UI); otherwise the window is opened straight onto the
// page via ?page=send.
func (w *WindowsService) OpenSendFiles() {
	if w.app == nil {
		return
	}
	if w.settingsWin != nil {
		w.openSettingsURL("") // raise the existing window
		w.app.Event.Emit(transfer.EventOpen, nil)
		return
	}
	w.openSettingsURL("/?view=settings&page=send")
}

// OpenClicker surfaces the Auto Clicker page of the hub, the same way
// OpenSendFiles does (clicker:open for a live hub, ?page=clicker otherwise).
func (w *WindowsService) OpenClicker() {
	if w.app == nil {
		return
	}
	if w.settingsWin != nil {
		w.openSettingsURL("")
		w.app.Event.Emit(clicker.EventOpen, nil)
		return
	}
	w.openSettingsURL("/?view=settings&page=clicker")
}

// eventEditorOpen asks a live hub to switch to its Video Editor page (no
// payload, like clicker:open).
const eventEditorOpen = "editor:open"

// OpenVideoEditor surfaces the hub's Video Editor page, the same way
// OpenClicker does (editor:open for a live hub, ?page=editor otherwise).
func (w *WindowsService) OpenVideoEditor() {
	if w.app == nil {
		return
	}
	if w.settingsWin != nil {
		w.openSettingsURL("")
		w.app.Event.Emit(eventEditorOpen, nil)
		return
	}
	w.openSettingsURL("/?view=settings&page=editor")
}

// openSettingsURL is the shared body of OpenSettings/OpenSendFiles: raise the
// singleton hub window if it exists, else create it at url. url is ignored when
// the window already exists (singleton: never navigate a live hub).
func (w *WindowsService) openSettingsURL(url string) {
	if w.app == nil {
		return
	}
	// Summoned from the editor's ⚙ while the always-on-top capture/edit overlay
	// is up, Settings must be topmost too or Show().Focus() lands it behind the
	// overlay. Otherwise it's a normal window: other apps can cover it. The
	// topmost bit is dropped as soon as it loses focus (see below).
	overlayUp := w.overlayVisible()
	if w.settingsWin != nil {
		w.settingsWin.Restore() // no-op if normal; un-minimises if minimised
		if overlayUp {
			w.settingsWin.SetAlwaysOnTop(true)
		}
		w.settingsWin.Show().Focus()
		return
	}
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Toru",
		URL:              url,
		Width:            920,
		Height:           640,
		BackgroundColour: dark,
		AlwaysOnTop:      overlayUp,
		// File drops feed the Send Files drop zone. On Windows WebView2 drag-and-drop is
		// always on (AllowExternalDrop also governs HTML5 DnD), so this flag only
		// makes the runtime forward drops to Go — and it does that ONLY for drops
		// landing on an element carrying data-file-drop-target (the Send Files page's
		// zone). Every other page keeps the "no drop" cursor.
		EnableFileDrop: true,
	})
	w.settingsWin = win
	win.OnWindowEvent(events.Common.WindowLostFocus, func(*application.WindowEvent) {
		dropTopmostBehindForeground(win)
	})
	// Drop the handle when this window closes so the next OpenSettings creates a
	// fresh one (a closed WebviewWindow's Show/Focus are no-ops, which would
	// otherwise leave the tray's "open home" silently dead).
	win.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
		w.settingsWin = nil
	})
	// Dropped files start a send. The event fires on the main thread; the
	// send itself runs on its own goroutine, so this returns immediately.
	win.OnWindowEvent(events.Common.WindowFilesDropped, func(e *application.WindowEvent) {
		if w.transfer == nil {
			return
		}
		files := e.Context().DroppedFiles()
		if len(files) == 0 {
			return
		}
		w.transfer.HandleDrop(files)
	})
}

// overlayVisible reports whether a capture/edit overlay window is showing.
func (w *WindowsService) overlayVisible() bool {
	for _, win := range w.app.Window.GetAll() {
		if win != nil && win.IsVisible() && strings.HasPrefix(win.Name(), "toru-overlay-") {
			return true
		}
	}
	return false
}

// OpenEditor opens Developer 1's screenshot annotation editor for imagePath.
//
// The SPA routes on the ?view= query param (App.tsx) and the embedded asset
// server has no /editor path, so the window URL MUST be /?view=editor (a bare
// /editor 404s). The webview also can't load a raw C:\ path as <img src>, so the
// committed PNG is handed over as the /__file/<basename> served URL.
//
// TEMP vs HISTORY lifecycle: the straddle-screenshot path (EnterEditMulti) hands
// over a stitched %TEMP%/toru PNG that is NOT tracked by the overlay's session
// cleanup, so THIS window removes it on close (otherwise every straddle capture
// leaks one PNG for the process lifetime). History re-opens under
// %AppData%/toru/captures MUST NOT be deleted — those files power the tray
// Recent menu. isToruTempPath gates the removal.
func (w *WindowsService) OpenEditor(imagePath string) {
	w.openEditorWindow(imagePath, "", false)
}

// OpenLibraryEditor re-opens a library capture in the annotation editor. The
// item id rides along so Done replaces that item instead of adding a copy.
//
//wails:ignore
func (w *WindowsService) OpenLibraryEditor(imagePath, libraryID string) {
	w.openEditorWindow(imagePath, libraryID, false)
}

// OpenEditorAfterCapture opens the annotation editor after a screenshot.
// Copy waits until Done or empty-selection Esc (if the Copy-on-Done pref is
// on); the window does not flash Copied on open. Used by the overlay when it
// cannot morph in place.
//
//wails:ignore
func (w *WindowsService) OpenEditorAfterCapture(imagePath string) {
	w.openEditorWindow(imagePath, "", false)
}

func (w *WindowsService) openEditorWindow(imagePath, libraryID string, flashCopied bool) {
	if w.app == nil {
		return
	}
	q := "/?view=editor&img=" + url.QueryEscape(servedFileURL(imagePath))
	if libraryID != "" {
		q += "&lib=" + url.QueryEscape(libraryID)
	}
	if flashCopied {
		q += "&copied=1"
	}
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Toru — Edit Screenshot",
		URL:              q,
		Width:            1000,
		Height:           720,
		BackgroundColour: dark,
	})
	// Always open centered so captures from a corner/window aren't stuck off-side.
	win.Center()
	if imagePath != "" && isToruTempPath(imagePath) {
		path := imagePath
		win.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
			_ = os.Remove(path)
		})
	}
}

// isToruTempPath reports whether p lives under %TEMP%/toru (session-only
// artifacts). History captures live under %AppData%/toru/captures and must be
// retained across editor close.
func isToruTempPath(p string) bool {
	if p == "" {
		return false
	}
	tmp, err := filepath.Abs(filepath.Join(os.TempDir(), "toru"))
	if err != nil {
		return false
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return false
	}
	// Case-insensitive prefix match (Windows paths); require a path separator
	// after the temp root so we don't match e.g. %TEMP%/toru-other/file.
	absLower := strings.ToLower(abs)
	tmpLower := strings.ToLower(tmp)
	if absLower == tmpLower {
		return true
	}
	prefix := tmpLower + string(os.PathSeparator)
	return strings.HasPrefix(absLower, prefix)
}

// OpenTrim opens Developer 2's trim editor for videoPath. Same routing + served-
// file rules as OpenEditor (/?view=trim, /__file/<basename> for the media src).
// The raw absolute path rides along as ?path= — the webview needs the served
// URL to PLAY the file, but Copy/Save-As/Trim are Go-side operations on the
// real path, which cannot be reconstructed from the served URL.
func (w *WindowsService) OpenTrim(videoPath string) {
	w.openTrimWindow("Toru — Trim Recording", videoPath, servedFileURL(videoPath))
}

// OpenCall opens the hidden window that runs the voice call (mic, peer
// connections, playback). It closes itself when the call ends; the call keeps
// going while every visible window is closed.
//
//wails:ignore
func (w *WindowsService) OpenCall() {
	if w.app == nil {
		return
	}
	for _, win := range w.app.Window.GetAll() {
		if win.Name() == "toru-call" {
			return // already in a call
		}
	}
	w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:             "toru-call",
		Title:            "Toru — Call",
		URL:              "/?view=call",
		Width:            320,
		Height:           200,
		Hidden:           true,
		BackgroundColour: dark,
	})
}

// OpenWatch opens a window watching a room member's live stream, sized to a
// 16:9 picture at most 1280 wide inside the primary work area.
//
//wails:ignore
func (w *WindowsService) OpenWatch(host, name string) {
	if w.app == nil {
		return
	}
	width, height := 1280, 720
	if screen := w.app.Screen.GetPrimary(); screen != nil && screen.WorkArea.Width > 0 {
		width = min(width, screen.WorkArea.Width*9/10)
		height = min(width*9/16, screen.WorkArea.Height*9/10)
	}
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Toru — " + name,
		URL:              "/?view=watch&host=" + url.QueryEscape(host) + "&name=" + url.QueryEscape(name),
		Width:            width,
		Height:           height,
		BackgroundColour: application.NewRGB(0, 0, 0),
	})
	win.Center()
}

// OpenTimeline opens a session recording in the timeline viewer.
//
//wails:ignore
func (w *WindowsService) OpenTimeline(id int) {
	if w.app == nil {
		return
	}
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Toru — Recording",
		URL:              "/?view=timeline&id=" + strconv.Itoa(id),
		Width:            1180,
		Height:           800,
		BackgroundColour: dark,
	})
	win.Center()
}

// OpenWhiteboard opens the whiteboard window for board id, one window per
// open board: a second call for the same board brings its window forward.
func (w *WindowsService) OpenWhiteboard(id string) {
	if w.app == nil || id == "" {
		return
	}
	name := "toru-whiteboard-" + id
	for _, win := range w.app.Window.GetAll() {
		if win.Name() == name {
			if !w.quiet {
				win.Show()
				win.Focus()
			}
			return
		}
	}
	width, height := 1280, 860
	if screen := w.app.Screen.GetPrimary(); screen != nil && screen.WorkArea.Width > 0 {
		width = min(1600, screen.WorkArea.Width*9/10)
		height = min(1000, screen.WorkArea.Height*9/10)
	}
	// The theme goes in the address so the board's first paint is in it.
	theme := loadWhiteboardTheme()
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:             name,
		Title:            "Toru — Whiteboard",
		URL:              "/?view=whiteboard&id=" + url.QueryEscape(id) + "&theme=" + theme,
		Width:            width,
		Height:           height,
		BackgroundColour: whiteboardBackground(theme),
		// A quiet test copy's board windows never show (agentctl.TestQuiet).
		Hidden: w.quiet,
	})
	// Closing it says so to the others at a shared board, from Go: the
	// page's own goodbye may not get out as its window goes.
	win.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
		if w.boardClosed != nil {
			w.boardClosed(id)
		}
	})
	if !w.quiet {
		win.Center()
	}
}

// CloseWhiteboard closes board id's window if it is open (the board was
// deleted).
//
//wails:ignore
func (w *WindowsService) CloseWhiteboard(id string) {
	if w.app == nil || id == "" {
		return
	}
	name := "toru-whiteboard-" + id
	for _, win := range w.app.Window.GetAll() {
		if win.Name() == name {
			win.Close()
		}
	}
}

// OpenClipEditor opens a saved instant-replay clip in the same editor
// (play, trim, save, share). Clips live outside the /__file dirs, so the
// player gets the replay service's served URL instead.
//
//wails:ignore
func (w *WindowsService) OpenClipEditor(videoPath, servedURL string) {
	w.openTrimWindow("Toru — "+strings.TrimSuffix(filepath.Base(videoPath), filepath.Ext(videoPath)), videoPath, servedURL)
}

// ServedURL returns the URL a Toru window's player can load videoPath from:
// the replay service's URL for a saved clip, else the /__file/<basename> URL
// for a recording or capture. The Edit video window uses it for clips added
// from the Library.
func (w *WindowsService) ServedURL(videoPath string) string {
	if w.clipURL != nil {
		if u := w.clipURL(videoPath); u != "" {
			return u
		}
	}
	return servedFileURL(videoPath)
}

// OpenEditVideo opens the video editor (cut, join, text, audio levels, crop,
// export) for videoPath in its own window. Same ?vid= / ?path= params as the
// trim window, which stays as it is for quick trims.
func (w *WindowsService) OpenEditVideo(videoPath string) {
	w.openEditWindow("vid=" + url.QueryEscape(w.ServedURL(videoPath)) + "&path=" + url.QueryEscape(videoPath))
}

// OpenEditProject reopens a saved editor project (VideoService.ListProjects)
// in its own editor window.
func (w *WindowsService) OpenEditProject(projectID string) {
	w.openEditWindow("project=" + url.QueryEscape(projectID))
}

// OpenNewEditProject opens the video editor on a new, empty project: media
// come in through its media bin (import or drop) and it autosaves once the
// first file is added.
func (w *WindowsService) OpenNewEditProject() {
	w.openEditWindow("new=1")
}

// openEditWindow opens an editor window with the given query (after
// view=edit).
func (w *WindowsService) openEditWindow(query string) {
	if w.app == nil {
		return
	}
	// The editor has a timeline and audio rows under the player, so it opens
	// big rather than fitted to the clip.
	width, height := 1280, 900
	if screen := w.app.Screen.GetPrimary(); screen != nil && screen.WorkArea.Width > 0 {
		width = min(1440, screen.WorkArea.Width*95/100)
		height = min(1000, screen.WorkArea.Height*92/100)
	}
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		// A unique name: dropped-file events go to every window, and the page
		// keeps only the ones its own window sent (media:dropped's sender).
		Name:             "toru-edit-" + strconv.FormatInt(time.Now().UnixNano(), 36),
		Title:            "Toru — Edit video",
		URL:              "/?view=edit&" + query,
		Width:            width,
		Height:           height,
		BackgroundColour: dark,
		// Files dropped from Explorer go to the media bin. The runtime only
		// forwards drops that land on an element with data-file-drop-target.
		EnableFileDrop: true,
	})
	win.OnWindowEvent(events.Common.WindowFilesDropped, func(e *application.WindowEvent) {
		if files := e.Context().DroppedFiles(); len(files) > 0 {
			win.EmitEvent(media.EventDropped, files)
		}
	})
	// The page can't reliably release its per-track preview audio as it
	// closes, so Go clears them once no editor window is left.
	win.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
		for _, other := range w.app.Window.GetAll() {
			if other != nil && other.Name() != win.Name() && strings.HasPrefix(other.Name(), "toru-edit-") {
				return
			}
		}
		go vid.ReleaseAllPreviewTracks()
	})
	win.Center()
}

func (w *WindowsService) openTrimWindow(title, videoPath, servedURL string) {
	if w.app == nil {
		return
	}
	// Open at the size the editor would resize itself to once the video's
	// metadata loads (a big clip can take a moment), so the window doesn't
	// jump. A quick ffprobe gives the dimensions up front.
	width, height := 900, 620
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	if vw, vh, err := capture.ProbeVideoSize(ctx, videoPath); err == nil {
		width, height = trimWindowSize(vw, vh, w.app.Screen.GetPrimary())
	}
	cancel()
	win := w.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title: title,
		URL: "/?view=trim&vid=" + url.QueryEscape(servedURL) +
			"&path=" + url.QueryEscape(videoPath),
		Width:            width,
		Height:           height,
		BackgroundColour: dark,
	})
	win.Center()
}

// trimWindowSize mirrors Trim.tsx fitWindowToVideo: the video at up to its
// native size inside 95% x 92% of the work area (max 1280 x 960, min 820 wide
// so the action row fits), plus the
// editor chrome below it.
func trimWindowSize(vw, vh int, screen *application.Screen) (int, int) {
	const chromeH, sidePad = 196, 32
	screenW, screenH := 1600.0, 1000.0
	if screen != nil && screen.WorkArea.Width > 0 {
		screenW, screenH = float64(screen.WorkArea.Width), float64(screen.WorkArea.Height)
	}
	maxW := math.Min(1280, math.Round(screenW*0.95))
	maxH := math.Min(960, math.Round(screenH*0.92))
	minW := math.Min(maxW, 820) // fits the action row on one line
	aspect := float64(vw) / float64(vh)
	dispW := math.Min(float64(vw), maxW-sidePad)
	dispH := dispW / aspect
	if dispH > maxH-chromeH {
		dispH = maxH - chromeH
		dispW = dispH * aspect
	}
	return int(math.Round(math.Max(minW, math.Min(maxW, dispW+sidePad)))),
		int(math.Round(math.Min(maxH, dispH+chromeH)))
}

// OpenRecordingControls opens the small frameless always-on-top "recording
// pill" (timer + Stop) for an in-flight recording. The overlay service calls
// this from Go right after StartRecording — without it a recording has NO
// stop affordance (the tray Stop square is still a Phase-0 stub).
//
// Placement: for a REGION recording the pill anchors just BELOW the recorded
// region (centred on it, flipped ABOVE when there's no room below), on the
// recorded monitor and clamped to its work area — so it appears right where the
// user drew the crop. The old behaviour put it top-centre of a monitor that was
// NOT being recorded, which on multi-monitor setups stranded the only Stop control
// on a different screen ("I don't see the time box anywhere"). For a FULLSCREEN
// recording there is no off-region space on the recorded monitor, so it falls back
// to top-centre of an idle monitor (pillScreen) when one exists. regionX/Y/W/H are
// the recorded region's DIP bounds (ignored when fullscreen).
func (w *WindowsService) OpenRecordingControls(handleID string, monitorID, regionX, regionY, regionW, regionH int, fullscreen bool) {
	const pillW, pillH = 240, 64
	opts := application.WebviewWindowOptions{
		Name:             "toru-recording-pill",
		Title:            "Toru — Recording",
		URL:              "/?view=recording&handle=" + url.QueryEscape(handleID),
		Width:            pillW,
		Height:           pillH,
		Frameless:        true,
		AlwaysOnTop:      true,
		DisableResize:    true,
		BackgroundColour: dark,
		Windows: application.WindowsWindow{
			DisableFramelessWindowDecorations: true,
			HiddenOnTaskbar:                   true,
		},
	}
	if x, y, ok := pillPlacement(w.app, monitorID, regionX, regionY, regionW, regionH, fullscreen, pillW, pillH); ok {
		opts.X = x
		opts.Y = y
		opts.InitialPosition = application.WindowXY
	}
	w.app.Window.NewWithOptions(opts)
}

// OpenShareControls opens the card that shows the LAN link and QR code for a
// live share. Placement matches the recording pill: outside the shared region
// when there is room, otherwise on an idle monitor, so the card is not baked
// into the stream.
func (w *WindowsService) OpenShareControls(monitorID, regionX, regionY, regionW, regionH int, fullscreen bool) {
	if w.app == nil {
		return
	}
	const cardW, cardH = 400, 560
	opts := application.WebviewWindowOptions{
		Name:             "toru-share-card",
		Title:            "Toru — Sharing",
		URL:              "/?view=share",
		Width:            cardW,
		Height:           cardH,
		Frameless:        true,
		AlwaysOnTop:      true,
		DisableResize:    true,
		BackgroundColour: dark,
		Windows: application.WindowsWindow{
			DisableFramelessWindowDecorations: true,
			HiddenOnTaskbar:                   true,
		},
	}
	if x, y, ok := pillPlacement(w.app, monitorID, regionX, regionY, regionW, regionH, fullscreen, cardW, cardH); ok {
		opts.X = x
		opts.Y = y
		opts.InitialPosition = application.WindowXY
	}
	win := w.app.Window.NewWithOptions(opts)
	w.shareWin = win
	win.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
		if w.shareWin == win {
			w.shareWin = nil
		}
		// Stop off this callback. Closing the outline window from inside a
		// window event deadlocks: that Close has to hop back to the same
		// thread that is delivering this event.
		overlay := w.overlay
		if overlay != nil {
			go func() { _ = overlay.StopShare() }()
		}
	})
}

// pillPlacement computes the recording pill's top-left DIP position. For a region
// recording it sits just OUTSIDE the recorded region on the recorded monitor —
// below it, or above when there's no room below — centred and clamped to the work
// area so it is always fully on-screen and never overlaps the captured pixels. For
// a fullscreen recording (or when the region/monitor can't be resolved) it uses
// pillScreen's top-centre-of-an-idle-monitor fallback. ok is false only when no
// screen at all could be found (the caller then lets Wails default-place it).
func pillPlacement(app *application.App, monitorID, rx, ry, rw, rh int, fullscreen bool, pillW, pillH int) (int, int, bool) {
	if !fullscreen && rw > 0 && rh > 0 {
		if scr := screenForMonitor(app, monitorID); scr != nil {
			wa := scr.WorkArea
			const gap = recFrameMargin + 8 // clear the glowing border band
			// Centred on the region horizontally; the Y we pick below is always a band
			// that is fully off the region (>= gap+pillH tall), so this X can never put
			// the pill over the captured pixels.
			x := clampInt(rx+(rw-pillW)/2, wa.X, wa.X+wa.Width-pillW)
			roomBelow := (wa.Y + wa.Height) - (ry + rh)
			roomAbove := ry - wa.Y
			switch {
			case roomBelow >= gap+pillH:
				return x, ry + rh + gap, true // just below the region
			case roomAbove >= gap+pillH:
				return x, ry - gap - pillH, true // no room below -> just above
			}
			// The region fills the monitor vertically: no off-region band fits. Fall
			// through to the idle-monitor top-centre rather than CLAMPING the pill back
			// onto the captured pixels — a clamped pill would bake into the video, the
			// very bug this indicator exists to avoid.
		}
	}
	if scr := pillScreen(app, monitorID); scr != nil {
		return scr.WorkArea.X + (scr.WorkArea.Width-pillW)/2, scr.WorkArea.Y + 16, true
	}
	return 0, 0, false
}

// screenForMonitor returns the Wails screen that OVERLAPS the recorded monitor
// (contract MonitorID == kbinani EnumDisplays index) — i.e. the monitor being
// recorded, the inverse of pillScreen. Falls back to the primary.
func screenForMonitor(app *application.App, monitorID int) *application.Screen {
	if app == nil {
		return nil
	}
	for _, d := range capture.EnumDisplays() {
		if d.Index != monitorID {
			continue
		}
		for _, scr := range app.Screen.GetAll() {
			b := scr.PhysicalBounds
			overlapsX := b.X < d.X+d.W && d.X < b.X+b.Width
			overlapsY := b.Y < d.Y+d.H && d.Y < b.Y+b.Height
			if overlapsX && overlapsY {
				return scr
			}
		}
		break
	}
	return app.Screen.GetPrimary()
}

// clampInt clamps v into [lo, hi]; if the range is empty (hi < lo, e.g. a window
// wider than the work area) it returns lo so the window stays anchored to X/Y.
func clampInt(v, lo, hi int) int {
	if hi < lo || v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// OpenRecordingError surfaces a FAILED StartRecording as a small dismissible pill.
// The overlay is already hidden by the time ffmpeg reports it can't capture, so
// without this the user is left with a blank screen and no idea why nothing
// recorded. Same frameless placement as the live pill; the recording route renders
// the error state off the ?startError= param.
func (w *WindowsService) OpenRecordingError(message string, monitorID int) {
	if w.app == nil {
		return
	}
	const pillW, pillH = 360, 64
	opts := application.WebviewWindowOptions{
		Name:             "toru-recording-error",
		Title:            "Toru — Recording failed",
		URL:              "/?view=recording&startError=" + url.QueryEscape(message),
		Width:            pillW,
		Height:           pillH,
		Frameless:        true,
		AlwaysOnTop:      true,
		DisableResize:    true,
		BackgroundColour: dark,
		Windows: application.WindowsWindow{
			DisableFramelessWindowDecorations: true,
			HiddenOnTaskbar:                   true,
		},
	}
	if scr := pillScreen(w.app, monitorID); scr != nil {
		opts.X = scr.WorkArea.X + (scr.WorkArea.Width-pillW)/2
		opts.Y = scr.WorkArea.Y + 16
		opts.InitialPosition = application.WindowXY
	}
	w.app.Window.NewWithOptions(opts)
}

// OpenRecordingFrame opens the "glowing border" window that outlines the recorded
// region while recording. The overlay passes the EXACT region DIP bounds; we
// expand by recFrameMargin on every side and hand the margin to React, which draws
// the animated outline within that band — OUTSIDE the recorded rect, so ffmpeg
// never captures it.
//
// The window is TRANSPARENT (DirectComposition) + click-through: every pixel,
// including the outline band, passes mouse input through to whatever is being
// recorded, so the indicator never steals a click. The click-through is applied
// via makeWindowClickThrough (WS_EX_TRANSPARENT only) rather than Wails'
// IgnoreMouseEvents, which on a transparent window ALSO adds WS_EX_LAYERED and
// composites it opaquely — whiting out the see-through region with a solid
// rectangle. Singleton: a stale frame from a previous recording is closed first.
func (w *WindowsService) OpenRecordingFrame(dipX, dipY, dipW, dipH, monitorID int) {
	if w.app == nil {
		return
	}
	w.CloseRecordingFrame() // never stack two outlines
	opts := application.WebviewWindowOptions{
		Name:            "toru-recording-frame",
		Title:           "Toru — Recording region",
		URL:             "/?view=recframe&m=" + url.QueryEscape(itoa(recFrameMargin)),
		X:               dipX - recFrameMargin,
		Y:               dipY - recFrameMargin,
		Width:           dipW + 2*recFrameMargin,
		Height:          dipH + 2*recFrameMargin,
		InitialPosition: application.WindowXY,
		Frameless:       true,
		AlwaysOnTop:     true,
		DisableResize:   true,
		// Transparent (DirectComposition) so only the outline paints and the recorded
		// region shows through. We deliberately do NOT set Wails' IgnoreMouseEvents:
		// on a transparent window it also adds WS_EX_LAYERED, which composites the
		// window OPAQUELY and whites out the see-through region (a solid white
		// rectangle over what you're recording). makeWindowClickThrough adds
		// WS_EX_TRANSPARENT alone for the click-through, leaving transparency intact.
		BackgroundType:   application.BackgroundTypeTransparent,
		BackgroundColour: application.NewRGBA(0, 0, 0, 0),
		Windows: application.WindowsWindow{
			DisableFramelessWindowDecorations: true,
			HiddenOnTaskbar:                   true,
		},
	}
	w.recFrameWin = w.app.Window.NewWithOptions(opts)
	makeWindowClickThrough(w.recFrameWin)
}

// CloseRecordingFrame tears down the recorded-region border window if one is up.
func (w *WindowsService) CloseRecordingFrame() {
	if w.recFrameWin != nil {
		w.recFrameWin.Close()
		w.recFrameWin = nil
	}
}

// itoa is a tiny strconv.Itoa shim kept local so windows.go's imports stay lean.
func itoa(n int) string { return strconv.Itoa(n) }

// pillScreen picks the Wails screen for the recording pill: prefer one whose
// PHYSICAL bounds do not overlap the recorded monitor (contract MonitorID ==
// kbinani EnumDisplays index), fall back to the primary. Matching is by
// rectangle overlap, same as the overlay's screen enrichment.
func pillScreen(app *application.App, monitorID int) *application.Screen {
	if app == nil {
		return nil
	}
	screens := app.Screen.GetAll()
	if len(screens) == 0 {
		return nil
	}
	var rec *capture.DisplayBounds
	for _, d := range capture.EnumDisplays() {
		if d.Index == monitorID {
			d := d
			rec = &d
			break
		}
	}
	if rec != nil {
		for _, scr := range screens {
			b := scr.PhysicalBounds
			overlapsX := b.X < rec.X+rec.W && rec.X < b.X+b.Width
			overlapsY := b.Y < rec.Y+rec.H && rec.Y < b.Y+b.Height
			if !overlapsX || !overlapsY {
				return scr
			}
		}
	}
	return app.Screen.GetPrimary()
}

// SimulateCapture runs the capture seam for the given mode and opens the matching
// editor window. It exercises the whole path — capture -> CaptureResult ->
// route-by-mode -> editor window — without going through the overlay/hotkey.
//
// Go-only test/dev hook: the dev hub that used to call it is gone and the frontend
// no longer references it, so it is marked //wails:ignore to drop it from the JS
// binding rather than widen the bound surface with an unused method.
//
//wails:ignore
func (w *WindowsService) SimulateCapture(mode string) (capture.CaptureResult, error) {
	req := capture.CaptureRequest{
		Mode:      mode,
		Sub:       capture.SubRegion,
		MonitorID: 0,
		Rect:      capture.Rect{X: 0, Y: 0, W: 1280, H: 800},
	}
	res, err := w.cap.Capture(req)
	if err != nil {
		return capture.CaptureResult{}, err
	}
	if mode == capture.ModeVideo {
		w.OpenTrim(res.VideoPath)
	} else {
		w.OpenEditor(res.ImagePath)
	}
	return res, nil
}
