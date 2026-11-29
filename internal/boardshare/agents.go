package boardshare

// agents.go: agents at a board, live, like people (whiteboard#69). When an
// agent changes a board through Toru's agent commands (board.add, move,
// update, draw, connect...), this Toru says where it works and what it
// changes, as a presence of the agent's own: its windows and, when the
// board is shared, everyone else's show a cursor that glides there, an
// outline on the blocks it changed, and its text typed in. That is all
// drawn in the viewers' windows (presence.ts): nothing here waits, so the
// command returns as soon as its change is saved.
//
// An agent's presence rides the room as a "here" message whose envelope
// names the agent (hereMsg.Agent: its session id and name), which Go sets
// and a window's body can't. Each agent has its own place in the send
// queue, its own count and its own peer id ("<member>/agent/<id>"), so it
// never takes its person's cursor nor another agent's. Whose agent it is
// comes from the room (the sender's name), never from the message; and its
// name is cleaned, and never a person's: a name that is one becomes
// "Agent".

import (
	"encoding/json"
	"strings"
	"sync/atomic"
)

// AgentRef is an agent working on a board through this Toru: its session
// id (agentctl.Session, one per MCP session) and the name its client gave
// (agentctl.Caller, like "claude-code").
type AgentRef struct {
	ID   string
	Name string
}

// AgentInfo says a presence is an agent's, for the window.
type AgentInfo struct {
	// Name is the agent's, cleaned (Claude Code is "Claude").
	Name string `json:"name"`
	// Owner is the name of the person whose agent it is, from the room; ""
	// with Mine for this Toru's own agents.
	Owner string `json:"owner,omitempty"`
	Mine  bool   `json:"mine,omitempty"`
}

// agentWire is an agent in a "here" message's envelope.
type agentWire struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// AgentPoint is a spot on a board, in board units.
type AgentPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// AgentAct is what an agent just did on a board: where (its cursor goes
// there) and which items it changed (they show its outline).
type AgentAct struct {
	Cursor    *AgentPoint `json:"cursor,omitempty"`
	Selection []string    `json:"selection,omitempty"`
}

// maxAgentSelection bounds the ids one act outlines.
const maxAgentSelection = 200

// localAgentSeq counts this Toru's own agents' acts, for its windows.
var localAgentSeq atomic.Int64

// AgentAt shows agent a's act on board id (this Toru's id for it): to this
// Toru's windows for the board at once, and to the room when the board is
// shared. It only queues: it never waits on the room.
//
// A function, not a ShareService method: Wails binds the service's methods
// for its windows, and a window must never speak as an agent.
func AgentAt(s *ShareService, id string, a AgentRef, act AgentAct) {
	aid := cleanAgentID(a.ID)
	if aid == "" {
		aid = cleanAgentID(a.Name)
	}
	if aid == "" {
		aid = "agent"
	}
	if len(act.Selection) > maxAgentSelection {
		act.Selection = act.Selection[:maxAgentSelection]
	}
	body, err := json.Marshal(act)
	if err != nil {
		return
	}

	s.mu.Lock()
	name := s.agentLabelLocked(a.Name)
	emit := s.emit
	// Its peer id as the others have it, when in a room, so it picks the
	// same colour here as in their windows.
	peer := "agent/" + aid
	if s.room != nil {
		if self, _, _ := s.room.RoomPeer(); self != "" {
			peer = self + "/agent/" + aid
		}
	}
	s.mu.Unlock()
	if emit != nil {
		seq := localAgentSeq.Add(1)
		emit(EventPresence, Presence{Board: id, Peer: peer, Name: name, Seq: seq, Body: body, Agent: &AgentInfo{Name: name, Mine: true}})
	}

	k, ok := s.sharedKey(id)
	if !ok {
		return
	}
	s.queuePresence(outKey{key: k, agent: aid}, hereMsg{T: tHere, Host: k.host, Board: k.board, Body: body, Agent: &agentWire{ID: aid, Name: a.Name}})
}

// agentNames maps MCP client names to how they show.
var agentNames = map[string]string{
	"claude-code":    "Claude",
	"claude-ai":      "Claude",
	"claude-desktop": "Claude",
	"claude":         "Claude",
	"toru-ctl":       "toru ctl",
}

// maxAgentName bounds an agent's shown name.
const maxAgentName = 32

// agentLabelLocked is how agent raw shows: a known client by its product
// name, any other cleaned (letters, digits, spaces, . _ -; at most 32), and
// "Agent" for none or for a name that is a person's at this Toru's boards.
// Called with s.mu held.
func (s *ShareService) agentLabelLocked(raw string) string {
	raw = strings.TrimSpace(raw)
	if n, ok := agentNames[strings.ToLower(raw)]; ok {
		return n
	}
	var b strings.Builder
	for _, r := range raw {
		if b.Len() >= maxAgentName {
			break
		}
		if r < 0x80 && (r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune(" ._-", r)) {
			b.WriteRune(r)
		}
	}
	name := strings.Join(strings.Fields(b.String()), " ")
	if name == "" || s.personNamedLocked(name) {
		return "Agent"
	}
	return name
}

// personNamedLocked reports whether name is a person's here: this Toru's
// person, or any member it has heard. Called with s.mu held.
func (s *ShareService) personNamedLocked(name string) bool {
	same := func(n string) bool { return n != "" && n != somebody && strings.EqualFold(strings.TrimSpace(n), name) }
	if s.room == nil {
		return false
	}
	if _, me, _ := s.room.RoomPeer(); same(me) {
		return true
	}
	for peer := range s.presIn.joined {
		if same(s.room.HostName(peer)) {
			return true
		}
	}
	for k := range s.mirrors {
		if same(s.room.HostName(k.host)) {
			return true
		}
	}
	return false
}

// cleanAgentID keeps an agent's id to letters, digits, - and _, at most 40.
func cleanAgentID(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if b.Len() >= 40 {
			break
		}
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	return b.String()
}
