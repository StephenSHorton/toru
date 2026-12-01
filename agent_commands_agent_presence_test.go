package main

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/StephenSHorton/toru/internal/agentctl"
	"github.com/StephenSHorton/toru/internal/board"
	"github.com/StephenSHorton/toru/internal/boardshare"
)

// Each agent change says where the agent worked, as its session
// (whiteboard#69): add, move, update, connect, draw and delete.
func TestBoardCommandsShowTheAgent(t *testing.T) {
	dir := t.TempDir()
	old := board.Dir
	board.Dir = func() (string, error) { return dir, nil }
	t.Cleanup(func() { board.Dir = old })
	type seen struct {
		board string
		a     boardshare.AgentRef
		act   boardshare.AgentAct
	}
	var mu sync.Mutex
	var acts []seen
	reg := agentctl.NewRegistry()
	registerBoardAgentCommands(reg, boardAgentDeps{
		boards: board.NewStore(),
		agentAt: func(id string, a boardshare.AgentRef, act boardshare.AgentAct) {
			mu.Lock()
			acts = append(acts, seen{id, a, act})
			mu.Unlock()
		},
	})
	ctx := agentctl.WithSession(agentctl.WithCaller(context.Background(), "claude-code"), "sess1")
	run := func(name, input string) {
		t.Helper()
		if _, err := reg.Call(ctx, name, json.RawMessage(input)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	last := func() seen {
		mu.Lock()
		defer mu.Unlock()
		if len(acts) == 0 {
			t.Fatal("no act")
		}
		return acts[len(acts)-1]
	}
	res, err := reg.Call(ctx, "board.create", json.RawMessage(`{"name":"Acts"}`))
	if err != nil {
		t.Fatal(err)
	}
	id := res.(map[string]any)["id"].(string)

	run("board.add", `{"id":"`+id+`","blocks":[{"id":"a","type":"sticky","x":100,"y":100,"w":200,"h":100,"props":{"text":"hi"}},{"id":"b","type":"sticky","x":500,"y":100,"w":200,"h":100,"props":{"text":"there"}}]}`)
	got := last()
	if got.board != id || got.a.ID != "sess1" || got.a.Name != "claude-code" || got.act.Cursor == nil || *got.act.Cursor != (boardshare.AgentPoint{X: 200, Y: 150}) || len(got.act.Selection) != 2 {
		t.Fatalf("add: %+v %+v", got, got.act.Cursor)
	}
	run("board.move", `{"id":"`+id+`","moves":[{"id":"b","x":600,"y":300}]}`)
	if got := last(); got.act.Cursor == nil || *got.act.Cursor != (boardshare.AgentPoint{X: 700, Y: 350}) || len(got.act.Selection) != 1 || got.act.Selection[0] != "b" {
		t.Fatalf("move: %+v", got.act)
	}
	run("board.connect", `{"id":"`+id+`","links":[{"from":"a","to":"b"}]}`)
	if got := last(); got.act.Cursor == nil || *got.act.Cursor != (boardshare.AgentPoint{X: 450, Y: 250}) || len(got.act.Selection) != 2 || got.act.Selection[0] != "a" || got.act.Selection[1] != "b" {
		t.Fatalf("connect: %+v %v", got.act.Cursor, got.act.Selection)
	}
	run("board.draw", `{"id":"`+id+`","strokes":[{"points":[[10,20],[30,40]]}]}`)
	if got := last(); got.act.Cursor == nil || *got.act.Cursor != (boardshare.AgentPoint{X: 10, Y: 20}) || len(got.act.Selection) != 1 {
		t.Fatalf("draw: %+v", got.act)
	}
	run("board.delete", `{"id":"`+id+`","items":["a"],"confirm":true}`)
	if got := last(); got.act.Cursor == nil || *got.act.Cursor != (boardshare.AgentPoint{X: 200, Y: 150}) {
		t.Fatalf("delete: %+v", got.act.Cursor)
	}
}

// board.say (whiteboard#816) shows a short line as the calling agent, and
// never changes or saves anything: the board's rev and its file stay as
// they were.
func TestBoardSay(t *testing.T) {
	dir := t.TempDir()
	old := board.Dir
	board.Dir = func() (string, error) { return dir, nil }
	t.Cleanup(func() { board.Dir = old })
	type seen struct {
		board string
		a     boardshare.AgentRef
		act   boardshare.AgentAct
	}
	var mu sync.Mutex
	var acts []seen
	reg := agentctl.NewRegistry()
	store := board.NewStore()
	registerBoardAgentCommands(reg, boardAgentDeps{
		boards: store,
		agentAt: func(id string, a boardshare.AgentRef, act boardshare.AgentAct) {
			mu.Lock()
			acts = append(acts, seen{id, a, act})
			mu.Unlock()
		},
	})
	ctx := agentctl.WithSession(agentctl.WithCaller(context.Background(), "claude-code"), "sess1")
	res, err := reg.Call(ctx, "board.create", json.RawMessage(`{"name":"Say"}`))
	if err != nil {
		t.Fatal(err)
	}
	id := res.(map[string]any)["id"].(string)
	last := func() seen {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if len(acts) == 0 {
			t.Fatal("no act")
		}
		return acts[len(acts)-1]
	}

	// An empty board: nowhere near anything.
	if _, err := reg.Call(ctx, "board.say", json.RawMessage(`{"id":"`+id+`","text":"Starting on the retro"}`)); err != nil {
		t.Fatal(err)
	}
	if got := last(); got.board != id || got.a.ID != "sess1" || got.a.Name != "claude-code" || got.act.Say != "Starting on the retro" || got.act.Near != nil || got.act.Cursor != nil || len(got.act.Selection) != 0 {
		t.Fatalf("say on an empty board: %+v", got)
	}

	if _, err := reg.Call(ctx, "board.add", json.RawMessage(`{"id":"`+id+`","blocks":[{"id":"a","type":"sticky","x":300,"y":200,"w":200,"h":100,"props":{"text":"hi"}},{"id":"b","type":"sticky","x":120,"y":400,"w":200,"h":100,"props":{"text":"there"}}]}`)); err != nil {
		t.Fatal(err)
	}
	before, err := store.Load(id)
	if err != nil {
		t.Fatal(err)
	}
	files := func() map[string]string {
		out := map[string]string{}
		_ = filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
			if err == nil && !e.IsDir() {
				b, _ := os.ReadFile(p)
				out[p] = string(b)
			}
			return nil
		})
		return out
	}
	was := files()

	out, err := reg.Call(ctx, "board.say", json.RawMessage(`{"id":"`+id+`","text":"Grouping these\nby theme next"}`))
	if err != nil {
		t.Fatal(err)
	}
	if out.(map[string]any)["said"] != "Grouping these by theme next" {
		t.Fatalf("said: %+v", out)
	}
	got := last()
	if got.act.Say != "Grouping these by theme next" || got.act.Near == nil || *got.act.Near != (boardshare.AgentPoint{X: 120, Y: 200}) || got.act.Cursor != nil {
		t.Fatalf("say: %+v %+v", got.act, got.act.Near)
	}
	// What's sent never carries Near: only the say (and the cursor AgentAt fills in).
	if b, _ := json.Marshal(got.act); string(b) != `{"say":"Grouping these by theme next"}` {
		t.Fatalf("act on the wire: %s", b)
	}

	// Never saved: the same rev, the same files, byte for byte.
	after, err := store.Load(id)
	if err != nil {
		t.Fatal(err)
	}
	if after.Rev != before.Rev {
		t.Fatalf("board.say changed the board: rev %d → %d", before.Rev, after.Rev)
	}
	now := files()
	if len(now) != len(was) {
		t.Fatalf("board.say wrote files: %d → %d", len(was), len(now))
	}
	for p, b := range was {
		if now[p] != b {
			t.Fatalf("board.say changed %s", p)
		}
	}

	// Too long, empty, or no such board: an error, and nothing shown.
	n := len(acts)
	for _, in := range []string{
		`{"id":"` + id + `","text":"` + strings.Repeat("a", boardshare.MaxAgentSay+1) + `"}`,
		`{"id":"` + id + `","text":"   "}`,
		`{"id":"no-such-board","text":"hi"}`,
	} {
		if _, err := reg.Call(ctx, "board.say", json.RawMessage(in)); err == nil {
			t.Errorf("board.say %s passed", in)
		}
	}
	if len(acts) != n {
		t.Fatal("a refused say was shown")
	}
}
