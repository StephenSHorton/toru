package boardshare

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/StephenSHorton/toru/internal/board"
)

// heard collects what a Toru's windows would hear about presence.
type heard struct {
	mu  sync.Mutex
	all []Presence
}

func (h *heard) emit(name string, data any) {
	if name != EventPresence {
		return
	}
	h.mu.Lock()
	h.all = append(h.all, data.(Presence))
	h.mu.Unlock()
}

func (h *heard) list() []Presence {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]Presence(nil), h.all...)
}

func (h *heard) last() (Presence, bool) {
	l := h.list()
	if len(l) == 0 {
		return Presence{}, false
	}
	return l[len(l)-1], true
}

func listen(h *hub, svc *ShareService, id string) *heard {
	out := &heard{}
	h.mu.Lock()
	p := h.peers[id]
	h.mu.Unlock()
	svc.Attach(p, out.emit)
	return out
}

const (
	stephenID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	blakeID   = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func TestPresenceBothWays(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, local := shareAndJoin(t, h)
	atA, atB := listen(h, a, stephenID), listen(h, b, blakeID)
	// Stephen's hello lists nothing joined; Blake's must reach Stephen first.
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})

	if err := a.Presence(id, `{"cursor":{"x":10,"y":20}}`); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Blake to see Stephen's cursor", func() bool {
		p, ok := atB.last()
		return ok && p.Board == local && p.Name == "Stephen" && p.Peer == stephenID && string(p.Body) == `{"cursor":{"x":10,"y":20}}`
	})
	if err := b.Presence(local, `{"cursor":{"x":5,"y":6},"selection":["n1"]}`); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Stephen to see Blake's cursor and selection", func() bool {
		p, ok := atA.last()
		return ok && p.Board == id && p.Name == "Blake" && string(p.Body) == `{"cursor":{"x":5,"y":6},"selection":["n1"]}`
	})

	// Blake closes the board window: Stephen hears he's gone.
	if err := b.Presence(local, ""); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Stephen to hear Blake is gone", func() bool {
		p, ok := atA.last()
		return ok && p.Gone && p.Name == "Blake" && p.Board == id
	})

	// Blake stops following: Stephen hears he's gone from his hello too.
	_ = b.Presence(local, `{"cursor":{"x":1,"y":1}}`)
	eventually(t, "Stephen to see Blake again", func() bool { p, ok := atA.last(); return ok && !p.Gone })
	b.Leave(local)
	eventually(t, "Stephen to hear Blake left", func() bool { p, ok := atA.last(); return ok && p.Gone && p.Board == id })
	// And a copy no longer following sends nothing.
	before := b.presenceSent()
	_ = b.Presence(local, `{"cursor":{"x":2,"y":2}}`)
	time.Sleep(100 * time.Millisecond)
	if b.presenceSent() != before {
		t.Fatalf("a copy that stopped following still sent presence")
	}
}

func TestPresenceKeepsTheNewest(t *testing.T) {
	fast(t)
	h := newHub() // delivers out of order: up to 30 ms late each
	_, _, a, b, id, local := shareAndJoin(t, h)
	atB := listen(h, b, blakeID)
	for i := 0; i < 60; i++ {
		_ = a.Presence(id, fmt.Sprintf(`{"cursor":{"x":%d,"y":0}}`, i))
		time.Sleep(5 * time.Millisecond)
	}
	eventually(t, "Blake to see the last cursor", func() bool {
		p, ok := atB.last()
		return ok && string(p.Body) == `{"cursor":{"x":59,"y":0}}`
	})
	// What the window hears counts up: a late one never comes after a newer one.
	l := atB.list()
	if !sort.SliceIsSorted(l, func(i, j int) bool { return l[i].Seq < l[j].Seq }) {
		t.Fatalf("seqs not in order: %v", seqs(l))
	}
	for _, p := range l {
		if p.Board != local {
			t.Fatalf("presence for %q, want Blake's copy %q", p.Board, local)
		}
	}
}

func seqs(l []Presence) []int64 {
	out := []int64{}
	for _, p := range l {
		out = append(out, p.Seq)
	}
	return out
}

// TestPresenceCap: a window sending as fast as it can goes out at about 30
// a second, newest first, and none of it is saved: the board's file and rev
// don't change.
func TestPresenceCap(t *testing.T) {
	fast(t)
	h := newHub()
	dir := t.TempDir()
	aStore := board.NewStoreIn(dir)
	a := New(aStore)
	aStore.OnOp(a.OnOp)
	pa := &peer{h: h, id: stephenID, name: "Stephen", svc: a, in: true}
	h.mu.Lock()
	h.peers[stephenID] = pa
	h.mu.Unlock()
	a.Attach(pa, nil)
	t.Cleanup(a.Stop)
	_, b, _ := h.install(t, blakeID, "Blake")
	atB := listen(h, b, blakeID)

	brd, err := aStore.Create("Cap")
	if err != nil {
		t.Fatal(err)
	}
	id := brd.ID
	if _, err := aStore.Apply(id, board.Op{Source: board.Person, Blocks: []board.Block{sticky("hello", 0)}}); err != nil {
		t.Fatal(err)
	}
	aStore.Close(id) // written out
	if _, err := a.Share(id); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Blake to see it", func() bool { return len(b.GetState().Offered) == 1 })
	local, err := b.Join("", id)
	if err != nil {
		t.Fatal(err)
	}
	files := func() map[string]string {
		out := map[string]string{}
		_ = filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() {
				data, _ := os.ReadFile(path)
				out[path] = string(data)
			}
			return nil
		})
		return out
	}
	revA, revB := aStore.Rev(id), b.store.Rev(local)
	before := files()
	sentBefore := a.presenceSent()

	// Two seconds of a window sending every millisecond, from two goroutines.
	start := time.Now()
	var wg sync.WaitGroup
	n := 0
	var nmu sync.Mutex
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for time.Since(start) < 2*time.Second {
				nmu.Lock()
				n++
				i := n
				nmu.Unlock()
				_ = a.Presence(id, fmt.Sprintf(`{"cursor":{"x":%d,"y":%d},"typing":{"block":"n1","at":0,"del":0,"ins":"x"}}`, i, i))
				time.Sleep(time.Millisecond)
			}
		}()
	}
	wg.Wait()
	elapsed := time.Since(start)
	_ = a.Presence(id, `{"cursor":{"x":-1,"y":-1}}`)
	time.Sleep(200 * time.Millisecond)
	sent := a.presenceSent() - sentBefore
	perSecond := float64(sent) / (elapsed + 200*time.Millisecond).Seconds()
	t.Logf("window calls: %d in %v; sent to the room: %d (%.1f a second)", n, elapsed.Round(time.Millisecond), sent, perSecond)
	if perSecond > presenceRate+1 {
		t.Fatalf("sent %.1f presence messages a second, want at most about %d", perSecond, presenceRate)
	}
	if sent < 40 {
		t.Fatalf("sent only %d in 2 s: the cap is starving presence", sent)
	}
	eventually(t, "Blake to get the newest", func() bool {
		p, ok := atB.last()
		return ok && string(p.Body) == `{"cursor":{"x":-1,"y":-1}}`
	})

	// Never saved: same files, byte for byte, and the same revs on both Torus.
	aStore.Close(id)
	after := files()
	if len(after) != len(before) {
		t.Fatalf("files changed: %d before, %d after", len(before), len(after))
	}
	for path, data := range before {
		if after[path] != data {
			t.Fatalf("presence changed %s", path)
		}
	}
	if aStore.Rev(id) != revA || b.store.Rev(local) != revB {
		t.Fatalf("revs moved: Stephen %d → %d, Blake %d → %d", revA, aStore.Rev(id), revB, b.store.Rev(local))
	}
	t.Logf("board file %d bytes unchanged; revs Stephen %d, Blake %d unchanged", len(firstVal(before)), revA, revB)
}

// TestPresenceOnlyFromThoseAtTheBoard: a member who hasn't joined the board
// isn't heard on it, nor is anyone on a board that isn't shared.
func TestPresenceOnlyFromThoseAtTheBoard(t *testing.T) {
	fast(t)
	h := newHub()
	aStore, _, a, _, id, _ := shareAndJoin(t, h)
	atA := listen(h, a, stephenID)
	_, c, _ := h.install(t, "cccccccccccccccccccccccccccccccc", "Mallory")
	time.Sleep(300 * time.Millisecond) // Mallory's hellos: she joined nothing

	forged, _ := json.Marshal(hereMsg{T: tHere, Host: stephenID, Board: id, Seq: 99, Body: json.RawMessage(`{"cursor":{"x":1,"y":1}}`)})
	a.Receive("cccccccccccccccccccccccccccccccc", forged)
	time.Sleep(50 * time.Millisecond)
	for _, p := range atA.list() {
		if p.Name == "Mallory" {
			t.Fatalf("heard presence from someone who never joined: %+v", p)
		}
	}
	// A board Stephen doesn't share sends nothing.
	other, _ := aStore.Create("Private")
	before := a.presenceSent()
	if err := a.Presence(other.ID, `{"cursor":{"x":1,"y":1}}`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if a.presenceSent() != before {
		t.Fatal("sent presence for a board that isn't shared")
	}
	// Not JSON, or too big, is refused.
	if err := a.Presence(id, "not json"); err == nil {
		t.Fatal("took presence that isn't JSON")
	}
	if err := a.Presence(id, `{"x":"`+string(make([]byte, maxPresence))+`"}`); err == nil {
		t.Fatal("took presence over 16 KB")
	}
	_ = c
}

// TestPresenceAfterReopen: a window that closes and opens again is seen again.
func TestPresenceAfterReopen(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, _ := shareAndJoin(t, h)
	atB := listen(h, b, blakeID)
	_ = a.Presence(id, `{"selection":[]}`)
	time.Sleep(50 * time.Millisecond)
	_ = a.Presence(id, `{"selection":[],"cursor":{"x":1,"y":1}}`)
	eventually(t, "cursor 1", func() bool {
		p, ok := atB.last()
		return ok && string(p.Body) == `{"selection":[],"cursor":{"x":1,"y":1}}`
	})
	_ = a.Presence(id, "")
	eventually(t, "gone", func() bool { p, ok := atB.last(); return ok && p.Gone })
	_ = a.Presence(id, `{"selection":[]}`)
	time.Sleep(10 * time.Millisecond)
	_ = a.Presence(id, `{"selection":[],"cursor":{"x":2,"y":2}}`)
	eventually(t, "cursor 2", func() bool {
		p, ok := atB.last()
		return ok && string(p.Body) == `{"selection":[],"cursor":{"x":2,"y":2}}`
	})
}

// TestPresenceAfterRestart: someone whose Toru restarts (a new service, the
// same id in the room) is heard again, though their count started over.
func TestPresenceAfterRestart(t *testing.T) {
	fast(t)
	h := newHub()
	_, bStore, a, b, id, local := shareAndJoin(t, h)
	atA := listen(h, a, stephenID)
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	for i := 0; i < 5; i++ {
		_ = b.Presence(local, fmt.Sprintf(`{"cursor":{"x":%d,"y":1}}`, i))
		time.Sleep(50 * time.Millisecond)
	}
	eventually(t, "Blake's cursor", func() bool { p, ok := atA.last(); return ok && string(p.Body) == `{"cursor":{"x":4,"y":1}}` })

	// Blake's Toru restarts: a new service on the same store and room id.
	b.Stop()
	b2 := New(bStore)
	bStore.OnOp(b2.OnOp)
	h.mu.Lock()
	p := h.peers[blakeID]
	p.svc = b2
	h.mu.Unlock()
	b2.Attach(p, nil)
	t.Cleanup(b2.Stop)
	eventually(t, "Blake to see the board again", func() bool { return len(b2.GetState().Offered) == 1 })
	local2, err := b2.Join("", id)
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "Stephen to hear Blake joined again", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	_ = b2.Presence(local2, `{"cursor":{"x":2,"y":2}}`)
	eventually(t, "Blake's cursor after his restart", func() bool { p, ok := atA.last(); return ok && string(p.Body) == `{"cursor":{"x":2,"y":2}}` })
}

// A presence the window sent just before it closed can land after the "gone"
// (whiteboard#66): for a moment after BoardClosed it's dropped, so the person
// stays gone; after that the board's window, opened again, is heard again.
func TestPresenceAfterWindowClosed(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, local := shareAndJoin(t, h)
	atA := listen(h, a, stephenID)
	_ = listen(h, b, blakeID)
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	_ = b.Presence(local, `{"cursor":{"x":5,"y":6}}`)
	eventually(t, "Stephen to see Blake", func() bool { p, ok := atA.last(); return ok && !p.Gone })

	b.BoardClosed(local)
	eventually(t, "Stephen to hear Blake is gone", func() bool { p, ok := atA.last(); return ok && p.Gone })
	before := b.presenceSent()
	_ = b.Presence(local, `{"cursor":{"x":7,"y":8}}`) // late, from the closed window
	time.Sleep(200 * time.Millisecond)
	if b.presenceSent() != before {
		t.Fatalf("a presence that came just after the window closed was sent")
	}
	if p, _ := atA.last(); !p.Gone {
		t.Fatalf("Blake came back from a late presence: %+v", p)
	}

	time.Sleep(closedGrace)
	_ = b.Presence(local, `{"cursor":{"x":9,"y":9}}`)
	eventually(t, "Stephen to see Blake again after the window opens again", func() bool { p, ok := atA.last(); return ok && !p.Gone })
}
