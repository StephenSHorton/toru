// Foundation-owned re-export of the Go->JS bindings. ALL editor backend calls
// import from "@/lib/api" — never from the raw bindings path — so there is one
// stable seam if the generated layout shifts.
//
// Shapes (from the generated bindings + service.go):
//   ExportService.CopyToClipboard(path: string, mediaType: "image"|"video"): Promise<void>
//   ExportService.SaveAs(srcPath: string, suggestedName: string): Promise<string>  ("" === cancelled)
//   ExportService.ReadClipboardImage(): Promise<string>   (data URL, or "" if none)
//   ScreenshotService.SavePNG(pngBase64: string): Promise<string>  (accepts full data: URL, returns temp path)
//   OverlayService.* (capture/recording coordination — exposed for completeness)
//   UpdateService.GetVersion(): Promise<string>
//   UpdateService.CheckForUpdate(): Promise<UpdateInfo | null>  (null === up to date)
//   UpdateService.GetStatus(): Promise<UpdateStatus>  (phase idle|checking|downloading|ready|installing|error; "update:status" events)
//   UpdateService.CheckAndDownload(): Promise<UpdateStatus>  (manual check: downloads + verifies, never installs)
//   UpdateService.RestartToUpdate(): Promise<void>  (phase ready only: launches the installer and quits)
//   HotkeyService.GetShortcuts(): Promise<Shortcut[]>
//   HotkeyService.SetShortcut(action: string, sc: Shortcut): Promise<void>  (rejects on validation error)
//   HotkeyService.ResetShortcut(action: string): Promise<void>
//   HotkeyService.RecordShortcut(): Promise<Shortcut>  (next combo pressed; key "" = cancelled)
//   HotkeyService.CancelRecording(): Promise<void>
//   WindowsService.OpenOverlay(): Promise<void>   (capture overlay session)
//   WindowsService.OpenSettings(): Promise<void>  (Settings/home window)
//   WindowsService.OpenTrim(videoPath): Promise<void>  (Dev 2 trim editor)
//   VideoService.Trim(req: TrimRequest): Promise<string>  (returns outPath)
//   VideoService.ProbeMedia(path): Promise<MediaInfo>  (size, fps, duration, audio tracks + titles, mix flag)
//   VideoService.Export(req: EditRequest) / CancelExport / PickExportPath(firstSourcePath)  ("edit:progress" {pct})
//   VideoService.PreviewTrack(path, index): Promise<string>  (served URL of one audio track) / ReleasePreviewTracks(urls)
//   VideoService.SaveProject(json) / LoadProject(id) / ListProjects() / DeleteProject(id)  (v2 editor projects in %AppData%/toru/projects)
//   WindowsService.OpenEditProject(id)  (reopen a saved project in an editor window)
//   MediaService.Register(paths) / PickMedia(): Promise<BinMedia[]>  (editor media bin; served at /__media/<id>/<name>, "media:dropped" from the edit window)
//   AgentService.GetConnectInfo(): {exe, claudeCommand, mcpConfig}  (Settings > Connect your agent; the per-user pipe is open whenever Toru runs)
//   AgentService.RegisterWindowCommands(window, cmds) / UnregisterWindowCommands / TouchWindow / Respond(id, result, err)  (use @/lib/agent)
//   VoiceoverService.Begin(project, sampleRate) / Append(id, base64 s16le mono) / Finish(id) -> wav path / Cancel(id)  (editor mic voiceover takes, %LOCALAPPDATA%/toru/voice/<project>)
//   MediaService.Thumbnail(id): Promise<string>  (JPEG URL for video, the image itself, "" for audio)
//   PresetService.List / Get / Save(json) / Rename / Delete / Import(path) / Export(id, path) / PickImport / PickExport(id)  (saved filters, %AppData%/toru/presets; "presets:changed")
//   PresetService.ListTextStyles / ImportTextStyle(path) / PickImportTextStyle  (saved text styles: presets of kind "text"; Save/Rename/Delete/PickExport work on them too)
//   VoiceService.Presets() / Render(req) / Audition(req)  (voice clean-up presets, internal/voice; renders cached FLACs in %LOCALAPPDATA%/toru/voice/renders)
//   PresetService.ListLuts / ImportLut(path) / PickLut / ReadLut(id) / DeleteLut(id)  (imported .cube LUTs, %AppData%/toru/luts)
//   WhiteboardsService.List / Create(name) / Open(id) / PickImport / SendScreenshot(boardId, libraryId)  (Whiteboards page, Send to whiteboard; "boards:changed", "board:op")
//   SettingsService.GetLaunchAtLogin(): Promise<boolean>
//   SettingsService.SetLaunchAtLogin(enabled: boolean): Promise<void>  (registry Run key; --startup => silent-to-tray)
//   SettingsService.GetNotifications / SetNotifications(o) -> NotificationOptions  (enabled, sound, volume 0..1, corner)
//   SettingsService.TestNotification / PreviewNotificationSound(): Promise<void>
//   HistoryService.Add(srcPath, kind): Promise<Item>  (archive file into library)
//   HistoryService.Delete(id): Promise<void>  (one item + file; Library bulk-delete loops this)
//   HistoryService.GetDir / SetDir / PickDir / ResetDir / IsDefaultDir
//   ReplayService.GetSettings / SetSettings(s) -> ReplayStatus  (instant replay; SetSettings rejects if the buffer can't start)
//   ReplayService.GetStatus / SaveReplay / ListMonitors / ListMicrophones / DiscordRunning / EncoderSupport
//   ReplayService.GetSaveDir / PickSaveDir / ResetSaveDir / OpenSaveDir
//   ReplayService.ListClips / OpenClip(path) / RevealClip(path) / DeleteClip(path)  (Library "Clips")
//   UploadService.ShareLink(path, startMs, endMs) -> public catbox link; "upload:progress" events; CancelShare / LinkFor(path)
//   TransferService.StartSend(path) / StopSend() / SendStatus(): Promise<SendState>   (progress on "transfer:send")
//   TransferService.StartReceive(code) / CancelReceive() / ReceiveStatus(): Promise<ReceiveState>  ("transfer:receive")
//   TransferService.PickSendFile / PickSendFolder(): Promise<string>  ("" === cancelled; does NOT start the send)
//   TransferService.GetReceiveDir / IsDefaultReceiveDir / PickReceiveDir / ResetReceiveDir / OpenReceiveDir / RevealReceived
//   TransferService.CodeQR(code): Promise<string>  (base64 PNG, no data: prefix)
//   ClickerService.GetSettings / SetSettings(s) -> normalized ClickerSettings / ResetSettings  ("clicker:settings" when Go changes them)
//   ClickerService.Status / Start (page countdown) / Stop / Toggle / SetPaused / SetArmed  ("clicker:status")
//   ClickerService.StartPointPick / StartZonePick(id|"") / CancelPick / PreviewSafety / CursorPosition  ("clicker:pick")
//   ClickerService.ListProcesses / SavePreset / ApplyPreset / UpdatePreset / RenamePreset / DuplicatePreset / DeletePreset / ExportPreset / ImportPreset / Stats / ResetStats
//   Errors read "clicker: <CODE>: message" (codes in internal/clicker/types.go).
//   StreamService.GetState / GetSettings / SetSettings(s) -> normalized StreamSettings  ("stream:state" on any change)
//   StreamService.CreateRoom / JoinRoom(code) / LeaveRoom / GoLive / StopLive / OpenWatch(host) / ListMonitors / EncoderSupport
//   StreamService.WatchStart(host, session) / WatchAnswer(host, session, sdp) / WatchStop  (watch window; "stream:offer", "stream:host")
//   StreamService.ICEServers(): Promise<StreamICEServer[]>  (STUN + TURN with fresh credentials; ask before each RTCPeerConnection)
//   StreamService.SetPeerVolume(peer, pct 0..200) -> StreamState  (per-person call volume; call.volumes)
//   StreamService.SetTranscribe(on) / DownloadSpeechModel -> StreamState  (call.transcribe; "transcript:entry" per new line)
//   StreamService.SetTranscribeLanguage(code) -> StreamState / SpeechLanguages() -> SpeechLanguage[]  (our own mic's language; call.transcribe.language)
//   StreamService.TranscribeSegment(at, end, pcm16 base64)  (call window: one stretch of our own speech, 16 kHz mono)
//   TranscriptService.List / Open(id) / Rename(id, title) / Delete(id) / Copy(id) / Export(id, "md"|"txt")
//   LanService.GetState / Enable / Disable / SetPolicy(allowServices, mdns) / Setup / Uninstall -> LanState  ("lan:state")
import * as ExportService from "../../bindings/github.com/StephenSHorton/toru/internal/export/exportservice.js";
import * as ScreenshotService from "../../bindings/github.com/StephenSHorton/toru/internal/shot/screenshotservice.js";
import * as OverlayService from "../../bindings/github.com/StephenSHorton/toru/internal/overlay/overlayservice.js";
import * as UpdateService from "../../bindings/github.com/StephenSHorton/toru/internal/update/updateservice.js";
import {
  UpdateInfo,
  Status as UpdateStatus,
} from "../../bindings/github.com/StephenSHorton/toru/internal/update/models.js";
import * as HotkeyService from "../../bindings/github.com/StephenSHorton/toru/internal/hotkey/hotkeyservice.js";
import { Shortcut } from "../../bindings/github.com/StephenSHorton/toru/internal/hotkey/models.js";
import * as WindowsService from "../../bindings/github.com/StephenSHorton/toru/windowsservice.js";
import * as VideoService from "../../bindings/github.com/StephenSHorton/toru/internal/vid/videoservice.js";
import * as AgentService from "../../bindings/github.com/StephenSHorton/toru/internal/agentctl/service.js";
import { WindowCommand as AgentWindowCommand } from "../../bindings/github.com/StephenSHorton/toru/internal/agentctl/models.js";
import * as MediaService from "../../bindings/github.com/StephenSHorton/toru/internal/media/service.js";
import * as VoiceoverService from "../../bindings/github.com/StephenSHorton/toru/internal/voiceover/voiceoverservice.js";
import * as PresetService from "../../bindings/github.com/StephenSHorton/toru/internal/presets/service.js";
import * as VoiceService from "../../bindings/github.com/StephenSHorton/toru/internal/voice/voicesvc/service.js";
import { RenderRequest as VoiceRenderRequest } from "../../bindings/github.com/StephenSHorton/toru/internal/voice/voicesvc/models.js";
import { Preset as VoicePreset } from "../../bindings/github.com/StephenSHorton/toru/internal/voice/models.js";
import { Preset, Lut } from "../../bindings/github.com/StephenSHorton/toru/internal/presets/models.js";
import { Media as BinMedia } from "../../bindings/github.com/StephenSHorton/toru/internal/media/models.js";
import {
  MediaInfo,
  AudioTrack,
  TrackLevel,
  ProjectSummary,
} from "../../bindings/github.com/StephenSHorton/toru/internal/vid/models.js";
import {
  TrimRequest,
  AudioConfig,
  AudioSession,
  ReplayStatus,
} from "../../bindings/github.com/StephenSHorton/toru/internal/capture/models.js";
import * as SettingsService from "../../bindings/github.com/StephenSHorton/toru/settingsservice.js";
import * as TranscriptService from "../../bindings/github.com/StephenSHorton/toru/transcriptservice.js";
import { TranscriptView } from "../../bindings/github.com/StephenSHorton/toru/models.js";
import {
  Meta as TranscriptMeta,
  Line as TranscriptLine,
  Entry as TranscriptEntryLine,
  EngineStatus as SpeechEngineStatus,
  Language as SpeechLanguage,
} from "../../bindings/github.com/StephenSHorton/toru/internal/transcript/models.js";
import * as WhiteboardsService from "../../bindings/github.com/StephenSHorton/toru/whiteboardsservice.js";
import { Summary as BoardSummary } from "../../bindings/github.com/StephenSHorton/toru/internal/board/models.js";
import { Options as NotificationOptions } from "../../bindings/github.com/StephenSHorton/go-toast/models.js";
import * as HistoryService from "../../bindings/github.com/StephenSHorton/toru/internal/history/historyservice.js";
import {
  Item as CaptureItem,
  Retention as LibraryRetention,
} from "../../bindings/github.com/StephenSHorton/toru/internal/history/models.js";
import * as UploadService from "../../bindings/github.com/StephenSHorton/toru/internal/upload/uploadservice.js";
import * as ReplayService from "../../bindings/github.com/StephenSHorton/toru/internal/replay/replayservice.js";
import {
  Settings as ReplaySettings,
  Monitor as ReplayMonitor,
  Clip as ReplayClip,
  Session as RecordingSession,
  SessionMarker as RecordingMarker,
  RecorderState,
  RecordingPreset,
  FFmpegState,
} from "../../bindings/github.com/StephenSHorton/toru/internal/replay/models.js";
import * as TransferService from "../../bindings/github.com/StephenSHorton/toru/internal/transfer/transferservice.js";
import {
  SendState,
  ReceiveState,
} from "../../bindings/github.com/StephenSHorton/toru/internal/transfer/models.js";
import * as StreamService from "../../bindings/github.com/StephenSHorton/toru/internal/stream/streamservice.js";
import * as LanService from "../../bindings/github.com/StephenSHorton/toru/internal/stream/lanservice.js";
import {
  LanState,
  LanPeer,
  LanInfo,
  ICEServer as StreamICEServer,
} from "../../bindings/github.com/StephenSHorton/toru/internal/stream/models.js";
import {
  Settings as StreamSettings,
  State as StreamState,
  Member as StreamMember,
  Monitor as StreamMonitor,
  LiveInfo as StreamLiveInfo,
  Offer as StreamOffer,
  HostEvent as StreamHostEvent,
  TranscribeState,
  TranscriptEntry,
} from "../../bindings/github.com/StephenSHorton/toru/internal/stream/models.js";
import * as ClickerService from "../../bindings/github.com/StephenSHorton/toru/internal/clicker/clickerservice.js";
import {
  Settings as ClickerSettings,
  Status as ClickerStatus,
  Profile as ClickerProfile,
  ClickPoint,
  StopZone,
  Preset as ClickerPreset,
  ProcessInfo,
  ProcessEntry,
  Stats as ClickerStats,
  PickEvent,
  Point as ClickerPoint,
} from "../../bindings/github.com/StephenSHorton/toru/internal/clicker/models.js";

export {
  ExportService,
  ScreenshotService,
  OverlayService,
  UpdateService,
  UpdateInfo,
  UpdateStatus,
  HotkeyService,
  Shortcut,
  WindowsService,
  VideoService,
  AgentService,
  AgentWindowCommand,
  MediaService,
  VoiceoverService,
  BinMedia,
  PresetService,
  Preset,
  VoiceService,
  VoiceRenderRequest,
  VoicePreset,
  Lut,
  MediaInfo,
  AudioTrack,
  TrackLevel,
  ProjectSummary,
  TrimRequest,
  AudioConfig,
  AudioSession,
  SettingsService,
  NotificationOptions,
  WhiteboardsService,
  BoardSummary,
  HistoryService,
  LibraryRetention,
  ReplayService,
  UploadService,
  ReplaySettings,
  ReplayMonitor,
  ReplayClip,
  RecordingSession,
  RecordingMarker,
  RecorderState,
  RecordingPreset,
  FFmpegState,
  ReplayStatus,
  TransferService,
  SendState,
  ReceiveState,
  ClickerService,
  ClickerSettings,
  ClickerStatus,
  ClickerProfile,
  ClickPoint,
  StopZone,
  ClickerPreset,
  ProcessInfo,
  ProcessEntry,
  ClickerStats,
  PickEvent,
  ClickerPoint,
  StreamService,
  StreamSettings,
  StreamState,
  StreamMember,
  StreamMonitor,
  StreamLiveInfo,
  StreamOffer,
  StreamHostEvent,
  StreamICEServer,
  LanService,
  LanState,
  LanPeer,
  LanInfo,
  TranscribeState,
  TranscriptEntry,
  TranscriptService,
  TranscriptView,
  TranscriptMeta,
  TranscriptLine,
  TranscriptEntryLine,
  SpeechEngineStatus,
  SpeechLanguage,
};
export type { CaptureItem };
