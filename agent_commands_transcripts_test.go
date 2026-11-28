package main

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/StephenSHorton/toru/internal/agentctl"
	"github.com/StephenSHorton/toru/internal/stream"
	"github.com/StephenSHorton/toru/internal/transcript"
)

// transcriptFixture is a store with one call in progress: Alice turns
// transcription on, says two lines close together (joined in the compact
// form), Bob answers, Alice says one more line after a pause.
func transcriptFixture(t *testing.T) (*agentctl.Registry, *transcript.Store, string, time.Time) {
	t.Helper()
	store := transcript.NewStore(t.TempDir())
	start := time.Date(2026, 11, 28, 13, 23, 9, 0, time.Local)
	id, err := store.Begin("Alice", start)
	if err != nil {
		t.Fatal(err)
	}
	ms := start.UnixMilli()
	for _, e := range []transcript.Entry{
		{Kind: transcript.KindStarted, At: ms, Speaker: "Alice", SpeakerID: "aaaa", ID: "tx-1"},
		{Kind: transcript.KindLine, At: ms + 2000, End: ms + 4000, Speaker: "Alice", SpeakerID: "aaaa", Text: "Hello there.", ID: "a1"},
		{Kind: transcript.KindLine, At: ms + 4500, End: ms + 6000, Speaker: "Alice", SpeakerID: "aaaa", Text: "Can you hear me?", ID: "a2"},
		{Kind: transcript.KindLine, At: ms + 7000, End: ms + 8000, Speaker: "Bob", SpeakerID: "bbbb", Text: "Yes, loud and clear.", ID: "b1"},
		{Kind: transcript.KindLine, At: ms + 192000, End: ms + 194000, Speaker: "Alice", SpeakerID: "aaaa", Text: "Back again.", ID: "a3"},
	} {
		if _, ok := store.Add(e); !ok {
			t.Fatalf("add %s", e.ID)
		}
	}
	reg := agentctl.NewRegistry()
	call := stream.CallState{InCall: true, Transcribe: stream.TranscribeState{On: true, By: "Alice"}}
	registerTranscriptAgentCommands(reg, transcriptDeps{store: store, call: func() stream.CallState { return call }})
	return reg, store, id, start
}

// callText runs a command that answers in the compact form and returns its text.
func callText(t *testing.T, reg *agentctl.Registry, name, input string) string {
	t.Helper()
	res, err := reg.Call(context.Background(), name, json.RawMessage(input))
	if err != nil {
		t.Fatalf("%s %s: %v", name, input, err)
	}
	s, ok := res.(string)
	if !ok {
		t.Fatalf("%s %s: answered %T, want text", name, input, res)
	}
	return s
}

// callJSON runs a command with full: true and decodes its JSON.
func callJSON(t *testing.T, reg *agentctl.Registry, name, input string, out any) string {
	t.Helper()
	res, err := reg.Call(context.Background(), name, json.RawMessage(input))
	if err != nil {
		t.Fatalf("%s %s: %v", name, input, err)
	}
	b, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, out); err != nil {
		t.Fatalf("%s: %v in %s", name, err, b)
	}
	return string(b)
}

func wantLines(t *testing.T, what, got string, want ...string) {
	t.Helper()
	if g := strings.TrimRight(got, "\n"); g != strings.Join(want, "\n") {
		t.Errorf("%s =\n%s\nwant\n%s", what, g, strings.Join(want, "\n"))
	}
}

func TestTranscriptLiveCompact(t *testing.T) {
	reg, store, id, start := transcriptFixture(t)
	stamp := transcript.Stamp(start.UnixMilli())
	got := callText(t, reg, "transcript.live", `{}`)
	wantLines(t, "live", got,
		"Transcript "+id+", started "+stamp+", transcribing (turned on by Alice), next cursor: 5",
		"Speakers: Alice, Bob",
		"[00:00] Alice turned transcription on",
		"[00:02] Alice: Hello there. Can you hear me?",
		"[00:07] Bob: Yes, loud and clear.",
		"[03:12] Alice: Back again.",
	)
	if strings.Contains(got, "aaaa") || strings.Contains(got, "a1") {
		t.Error("compact live carries ids")
	}

	// The cursor works as before: only what came after it.
	got = callText(t, reg, "transcript.live", `{"cursor":5}`)
	wantLines(t, "live cursor 5", got,
		"Transcript "+id+", started "+stamp+", transcribing (turned on by Alice), next cursor: 5",
		"Speakers: Alice, Bob",
		"No new entries.",
	)
	ms := start.UnixMilli()
	store.Add(transcript.Entry{Kind: transcript.KindLine, At: ms + 200000, Speaker: "Bob", Text: "Welcome back.", ID: "b2"})
	got = callText(t, reg, "transcript.live", `{"cursor":5}`)
	if !strings.HasSuffix(got, "next cursor: 6\nSpeakers: Alice, Bob\n[03:20] Bob: Welcome back.\n") {
		t.Errorf("live cursor 5 after a new line =\n%s", got)
	}
}

func TestTranscriptLiveFull(t *testing.T) {
	reg, _, id, _ := transcriptFixture(t)
	var got struct {
		InCall       bool               `json:"inCall"`
		Transcribing bool               `json:"transcribing"`
		By           string             `json:"by"`
		Transcript   string             `json:"transcript"`
		Entries      []transcript.Entry `json:"entries"`
		Cursor       int                `json:"cursor"`
	}
	callJSON(t, reg, "transcript.live", `{"full":true}`, &got)
	if !got.InCall || !got.Transcribing || got.By != "Alice" || got.Transcript != id || got.Cursor != 5 || len(got.Entries) != 5 {
		t.Fatalf("full live = %+v", got)
	}
	if e := got.Entries[1]; e.ID != "a1" || e.SpeakerID != "aaaa" || e.End == 0 {
		t.Errorf("full live entry lost its ids: %+v", e)
	}
	callJSON(t, reg, "transcript.live", `{"full":true,"cursor":4}`, &got)
	if len(got.Entries) != 1 || got.Entries[0].ID != "a3" {
		t.Errorf("full live from cursor 4 = %+v", got.Entries)
	}
}

func TestTranscriptLiveNoCall(t *testing.T) {
	reg := agentctl.NewRegistry()
	registerTranscriptAgentCommands(reg, transcriptDeps{store: transcript.NewStore(t.TempDir()), call: func() stream.CallState { return stream.CallState{} }})
	wantLines(t, "live, no call", callText(t, reg, "transcript.live", `{"cursor":3}`), "Not in a call. Next cursor: 3")
}

func TestTranscriptReadCompact(t *testing.T) {
	reg, _, id, start := transcriptFixture(t)
	stamp := transcript.Stamp(start.UnixMilli())
	head := "Transcript " + id + ", started " + stamp + ", 4 spoken lines, still going on"
	wantLines(t, "read", callText(t, reg, "transcript.read", `{"id":"`+id+`"}`),
		head,
		"Speakers: Alice, Bob",
		"Entries 1-5:",
		"[00:00] Alice turned transcription on",
		"[00:02] Alice: Hello there. Can you hear me?",
		"[00:07] Bob: Yes, loud and clear.",
		"[03:12] Alice: Back again.",
	)
	// Ranges work as before, by line and by seconds.
	wantLines(t, "read lines 3-4", callText(t, reg, "transcript.read", `{"id":"`+id+`","fromLine":3,"toLine":4}`),
		head, "Speakers: Alice, Bob", "Entries 3-4:",
		"[00:04] Alice: Can you hear me?",
		"[00:07] Bob: Yes, loud and clear.",
	)
	wantLines(t, "read from 100 s", callText(t, reg, "transcript.read", `{"id":"`+id+`","fromSeconds":100}`),
		head, "Speakers: Alice, Bob", "Entries 5-5:",
		"[03:12] Alice: Back again.",
	)
	wantLines(t, "read empty range", callText(t, reg, "transcript.read", `{"id":"`+id+`","fromSeconds":500}`),
		head, "Speakers: Alice, Bob", "No entries in that range.",
	)
}

func TestTranscriptReadFull(t *testing.T) {
	reg, _, id, _ := transcriptFixture(t)
	var got struct {
		Transcript transcript.Meta   `json:"transcript"`
		Lines      []transcript.Line `json:"lines"`
	}
	callJSON(t, reg, "transcript.read", `{"id":"`+id+`","full":true}`, &got)
	if got.Transcript.ID != id || len(got.Lines) != 5 {
		t.Fatalf("full read = %+v", got)
	}
	if l := got.Lines[2]; l.Line != 3 || l.ID != "a2" || l.SpeakerID != "aaaa" || l.Time != "0:04" {
		t.Errorf("full read line 3 = %+v", l)
	}
	callJSON(t, reg, "transcript.read", `{"id":"`+id+`","full":true,"fromLine":4}`, &got)
	if len(got.Lines) != 2 || got.Lines[0].ID != "b1" {
		t.Errorf("full read from line 4 = %+v", got.Lines)
	}
}

func TestTranscriptSearchCompact(t *testing.T) {
	reg, _, id, start := transcriptFixture(t)
	stamp := transcript.Stamp(start.UnixMilli())
	// Hits are never joined: Alice's two close lines stay two lines.
	wantLines(t, "search alice", callText(t, reg, "transcript.search", `{"query":"alice"}`),
		`3 hits for "alice"`,
		"",
		"Transcript "+id+", started "+stamp,
		"Speakers: Alice, Bob",
		"[00:02] Alice: Hello there.",
		"[00:04] Alice: Can you hear me?",
		"[03:12] Alice: Back again.",
	)
	got := callText(t, reg, "transcript.search", `{"query":"alice","limit":1}`)
	if !strings.HasPrefix(got, `1 hits for "alice" (the limit of 1: pass a larger limit for more)`) || strings.Count(got, "Alice:") != 1 {
		t.Errorf("search with a limit =\n%s", got)
	}
	wantLines(t, "search nothing", callText(t, reg, "transcript.search", `{"query":"zebra"}`), `0 hits for "zebra"`)
}

func TestTranscriptSearchFull(t *testing.T) {
	reg, _, id, _ := transcriptFixture(t)
	var got struct {
		Hits []transcript.Hit `json:"hits"`
	}
	callJSON(t, reg, "transcript.search", `{"query":"clear","full":true}`, &got)
	if len(got.Hits) != 1 || got.Hits[0].Transcript != id || got.Hits[0].ID != "b1" || got.Hits[0].Line.Line != 4 {
		t.Errorf("full search = %+v", got.Hits)
	}
}

// TestTranscriptMeasureRealCall measures the bytes transcript.live sends for
// the first 30 entries of a real call saved on this PC, in both forms. It
// skips where that call isn't saved.
func TestTranscriptMeasureRealCall(t *testing.T) {
	const callID = "20261128-132309-bafa6c"
	dir, err := transcript.DefaultDir()
	if err != nil {
		t.Skip(err)
	}
	var meta struct {
		StartedAt int64  `json:"startedAt"`
		Self      string `json:"self"`
	}
	raw, err := os.ReadFile(filepath.Join(dir, callID+".json"))
	if err != nil {
		t.Skipf("call %s isn't saved on this PC", callID)
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(filepath.Join(dir, callID+".jsonl"))
	if err != nil {
		t.Skip(err)
	}
	defer func() { _ = f.Close() }()

	// Replay the first 30 entries into a call in progress, as transcript.live saw it.
	store := transcript.NewStore(t.TempDir())
	if _, err := store.Begin(meta.Self, time.UnixMilli(meta.StartedAt)); err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(f)
	for n := 0; n < 30 && sc.Scan(); n++ {
		var e transcript.Entry
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			t.Fatal(err)
		}
		store.Add(e)
	}
	reg := agentctl.NewRegistry()
	call := stream.CallState{InCall: true, Transcribe: stream.TranscribeState{On: true, By: "BLAKE"}}
	registerTranscriptAgentCommands(reg, transcriptDeps{store: store, call: func() stream.CallState { return call }})

	// What the MCP bridge sends: the JSON for full, the bare text for compact.
	res, err := reg.Call(context.Background(), "transcript.live", json.RawMessage(`{"full":true}`))
	if err != nil {
		t.Fatal(err)
	}
	full, _ := json.Marshal(res)
	compact := callText(t, reg, "transcript.live", `{}`)
	t.Logf("transcript.live, 30 entries of call %s: full JSON %d bytes, compact text %d bytes (%.0f%% smaller)",
		callID, len(full), len(compact), 100*(1-float64(len(compact))/float64(len(full))))
	t.Logf("compact text:\n%s", compact)
	if len(compact)*2 > len(full) {
		t.Errorf("compact (%d bytes) isn't under half of full (%d bytes)", len(compact), len(full))
	}
}
