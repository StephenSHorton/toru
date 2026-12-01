package boardshare

import (
	"strings"
	"testing"
	"time"
)

// An agent at Stephen's shared board shows at Blake's Toru as a presence of
// its own, beside Stephen's cursor, named and owned from the room.
func TestAgentPresence(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, local := shareAndJoin(t, h)
	atA, atB := listen(h, a, stephenID), listen(h, b, blakeID)

	_ = a.Presence(id, `{"cursor":{"x":1,"y":2}}`)
	AgentAt(a, id, AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{Cursor: &AgentPoint{X: 100, Y: 50}, Selection: []string{"n1"}})
	AgentAt(a, id, AgentRef{ID: "s2", Name: "claude-code"}, AgentAct{Cursor: &AgentPoint{X: 300, Y: 50}, Selection: []string{"n2"}})

	// Stephen's own window hears his agents at once, as his.
	eventually(t, "Stephen's window to see both his agents", func() bool {
		n := 0
		for _, p := range atA.list() {
			if p.Agent != nil && p.Agent.Mine && p.Agent.Name == "Claude" && p.Board == id && (p.Peer == stephenID+"/agent/s1" || p.Peer == stephenID+"/agent/s2") {
				n++
			}
		}
		return n == 2
	})
	// Blake hears Stephen, and each agent apart, as Stephen's.
	eventually(t, "Blake to see Stephen and two agents", func() bool {
		peers := map[string]Presence{}
		for _, p := range atB.list() {
			peers[p.Peer] = p
		}
		s, ok := peers[stephenID]
		a1, ok1 := peers[stephenID+"/agent/s1"]
		a2, ok2 := peers[stephenID+"/agent/s2"]
		return ok && s.Agent == nil && s.Name == "Stephen" &&
			ok1 && a1.Agent != nil && a1.Agent.Name == "Claude" && a1.Agent.Owner == "Stephen" && !a1.Agent.Mine && a1.Board == local && string(a1.Body) == `{"cursor":{"x":100,"y":50},"selection":["n1"]}` &&
			ok2 && a2.Agent != nil && string(a2.Body) == `{"cursor":{"x":300,"y":50},"selection":["n2"]}`
	})
	// Stephen's cursor was not taken by his agents.
	for _, p := range atB.list() {
		if p.Peer == stephenID && p.Agent != nil {
			t.Fatalf("an agent's presence came as Stephen's own: %+v", p)
		}
	}
}

// A guest's agent: Blake's agent at Stephen's board shows in Stephen's
// window as Blake's.
func TestGuestAgentPresence(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, local := shareAndJoin(t, h)
	atA := listen(h, a, stephenID)
	listen(h, b, blakeID)
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	AgentAt(b, local, AgentRef{ID: "g1", Name: "claude-code"}, AgentAct{Cursor: &AgentPoint{X: 7, Y: 8}, Selection: []string{"n1"}})
	eventually(t, "Stephen to see Blake's agent", func() bool {
		p, ok := atA.last()
		return ok && p.Board == id && p.Peer == blakeID+"/agent/g1" && p.Agent != nil && p.Agent.Name == "Claude" && p.Agent.Owner == "Blake" && !p.Agent.Mine
	})
}

// An agent can't take a person's name, and a window's body can't make a
// person an agent.
func TestAgentNames(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, _ := shareAndJoin(t, h)
	atB := listen(h, b, blakeID)
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	for raw, want := range map[string]string{
		"claude-code":         "Claude",
		"Blake":               "Agent",
		"  stephen ":          "Agent",
		"":                    "Agent",
		"my (Blake) bot\u202e!": "my Blake bot",
		"a-very-long-agent-name-that-goes-on-and-on": "a-very-long-agent-name-that-goes",
	} {
		a.mu.Lock()
		got := a.agentLabelLocked(raw)
		a.mu.Unlock()
		if got != want {
			t.Errorf("agent %q shows as %q, want %q", raw, got, want)
		}
	}
	// Blake's Toru cleans what it hears too: Stephen's agent named "Blake" is "Agent" there.
	AgentAt(a, id, AgentRef{ID: "x", Name: "Blake"}, AgentAct{Cursor: &AgentPoint{X: 1, Y: 1}})
	eventually(t, "Blake to see the agent as Agent", func() bool {
		p, ok := atB.last()
		return ok && p.Agent != nil && p.Name == "Agent" && p.Agent.Owner == "Stephen"
	})
	// A person's body saying "agent" is still that person.
	_ = a.Presence(id, `{"agent":{"name":"Claude"},"cursor":{"x":3,"y":3}}`)
	eventually(t, "Blake to see Stephen as a person", func() bool {
		p, ok := atB.last()
		return ok && p.Peer == stephenID && p.Agent == nil && p.Name == "Stephen"
	})
}

// AgentAt never waits: a burst of acts returns at once, and the newest wins.
func TestAgentPresenceNeverWaits(t *testing.T) {
	fast(t)
	h := newHub()
	_, _, a, b, id, _ := shareAndJoin(t, h)
	atB := listen(h, b, blakeID)
	start := time.Now()
	for i := 0; i < 200; i++ {
		AgentAt(a, id, AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{Cursor: &AgentPoint{X: float64(i), Y: 0}})
	}
	// Waiting on the 30-a-second cap would take 200 × 33 ms, over 6 s.
	if d := time.Since(start); d > time.Second {
		t.Fatalf("200 acts took %v", d)
	}
	eventually(t, "Blake to see the last act", func() bool {
		p, ok := atB.last()
		return ok && p.Agent != nil && string(p.Body) == `{"cursor":{"x":199,"y":0}}`
	})
	// Unshared boards send nothing to the room, but still show in this Toru's windows.
	atA := listen(h, a, stephenID)
	sent := a.presenceSent()
	AgentAt(a, "not-shared", AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{})
	time.Sleep(60 * time.Millisecond)
	if a.presenceSent() != sent {
		t.Fatal("an unshared board's agent was sent to the room")
	}
	if p, ok := atA.last(); !ok || p.Board != "not-shared" || p.Agent == nil {
		t.Fatalf("Stephen's window didn't see his agent on an unshared board: %+v", p)
	}
}

// An agent's say (board.say, whiteboard#816) reaches Blake as that agent's,
// where it last worked; with nowhere yet, near what's on the board; and
// never as a change to the board.
func TestAgentSay(t *testing.T) {
	fast(t)
	h := newHub()
	sa, _, a, b, id, _ := shareAndJoin(t, h)
	atB := listen(h, b, blakeID)
	eventually(t, "Stephen to know Blake joined", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.presIn.joined[blakeID][key{stephenID, id}]
	})
	before, err := sa.Load(id)
	if err != nil {
		t.Fatal(err)
	}

	// Its first say on the board: near what's there (Near).
	AgentAt(a, id, AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{Say: "Grouping these by theme next", Near: &AgentPoint{X: 10, Y: 20}})
	eventually(t, "Blake to hear the say near what's on the board", func() bool {
		p, ok := atB.last()
		return ok && p.Peer == stephenID+"/agent/s1" && p.Agent != nil && p.Agent.Owner == "Stephen" && string(p.Body) == `{"cursor":{"x":10,"y":20},"say":"Grouping these by theme next"}`
	})
	// After it works somewhere, it says things there.
	AgentAt(a, id, AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{Cursor: &AgentPoint{X: 400, Y: 300}, Selection: []string{"n1"}})
	AgentAt(a, id, AgentRef{ID: "s1", Name: "claude-code"}, AgentAct{Say: "Done", Near: &AgentPoint{X: 10, Y: 20}})
	eventually(t, "Blake to hear the say where the agent last worked", func() bool {
		p, ok := atB.last()
		return ok && string(p.Body) == `{"cursor":{"x":400,"y":300},"say":"Done"}`
	})
	// Another session has its own place.
	AgentAt(a, id, AgentRef{ID: "s2", Name: "claude-code"}, AgentAct{Say: "Hi", Near: &AgentPoint{X: 5, Y: 6}})
	eventually(t, "Blake to hear the second session's say", func() bool {
		p, ok := atB.last()
		return ok && p.Peer == stephenID+"/agent/s2" && string(p.Body) == `{"cursor":{"x":5,"y":6},"say":"Hi"}`
	})
	// An empty board: no place, so no cursor (the window uses its corner).
	AgentAt(a, id, AgentRef{ID: "s3", Name: "claude-code"}, AgentAct{Say: "Starting"})
	eventually(t, "Blake to hear a say with no place", func() bool {
		p, ok := atB.last()
		return ok && p.Peer == stephenID+"/agent/s3" && string(p.Body) == `{"say":"Starting"}`
	})

	// Never a change: the board is as it was.
	after, err := sa.Load(id)
	if err != nil {
		t.Fatal(err)
	}
	if after.Rev != before.Rev {
		t.Fatalf("a say changed the board: rev %d → %d", before.Rev, after.Rev)
	}
}

func TestAgentSayText(t *testing.T) {
	for in, want := range map[string]string{
		"Hello":                       "Hello",
		"  two\nlines\tand a tab  ":   "two lines and a tab",
		"ünïcödé counts as letters ✨": "ünïcödé counts as letters ✨",
	} {
		if got, err := AgentSayText(in); err != nil || got != want {
			t.Errorf("AgentSayText(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := AgentSayText(strings.Repeat("é", MaxAgentSay)); err != nil {
		t.Errorf("%d letters: %v", MaxAgentSay, err)
	}
	for _, bad := range []string{"", "  \n ", strings.Repeat("a", MaxAgentSay+1)} {
		if _, err := AgentSayText(bad); err == nil {
			t.Errorf("AgentSayText(%q) passed", bad)
		}
	}
}
