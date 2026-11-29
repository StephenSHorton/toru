package boardshare

// presence.go: who else is at a shared board, live (whiteboard#65): each
// person's pointer, what they have selected, and what they're typing. It
// rides the same room messages as the board's changes, as "here" messages,
// but it is never a change: nothing here calls the store, so presence is
// never saved, never in the undo history and never in an export.
//
// The window sends its person's presence as an opaque JSON body
// (Presence); this side never reads it beyond its size, so the window can
// grow it (whiteboard#66's cursor chat adds a message) without Go changing.
// Go caps what it sends at presenceRate a second for the whole Toru, newest
// wins: a body that comes while the cap holds replaces the one waiting.
// Every body carries a count (seq), so one that arrives late from the room,
// which keeps no order, is dropped.
//
// On the way in, a "here" names the board by its host and the host's id,
// and goes to this Toru's window for that board (EventPresence) by its
// local id, with the sender's name from the room (never from the body).
// Only the board's host, or a member whose hello says it has joined the
// board, is heard.

import (
	"bytes"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

const (
	tHere = "here" // anyone at a shared board → everyone: where I am on it

	// EventPresence carries one member's presence on a board to its window
	// (Presence).
	EventPresence = "board:presence"

	// maxPresence bounds one presence body: a cursor, a selection, and a
	// splice of typed text, never a whole long text.
	maxPresence = 16 << 10

	// presenceRate is how many presence messages a second this Toru sends,
	// at most, for all its boards together.
	presenceRate = 30
)

// presenceGap is the time between two presence sends (1/presenceRate).
var presenceGap = time.Second / presenceRate

var (
	errPresenceTooBig = errors.New("presence is too big")
	errPresenceJSON   = errors.New("presence must be a JSON object")
)

// hereMsg is one presence message in the room.
type hereMsg struct {
	T     string          `json:"t"`
	Host  string          `json:"host"`
	Board string          `json:"board"`
	Seq   int64           `json:"seq"`
	Gone  bool            `json:"gone,omitempty"`
	Body  json.RawMessage `json:"body,omitempty"`
	// Agent is set when this is one of the sender's agents at the board,
	// not its person (agents.go). Go sets it, never the window's body.
	Agent *agentWire `json:"agent,omitempty"`
}

// Presence is one member's presence on a board, for the window.
type Presence struct {
	// Board is this Toru's id for the board.
	Board string `json:"board"`
	// Peer is the member's id in the room; Name their name there.
	Peer string `json:"peer"`
	Name string `json:"name"`
	// Seq counts up for each member: a window keeps the highest.
	Seq int64 `json:"seq"`
	// Gone: they closed the board, left it or left the room.
	Gone bool `json:"gone,omitempty"`
	// Body is what their window sent, as it sent it.
	Body json.RawMessage `json:"body,omitempty"`
	// Agent is set when this presence is an agent's, not a person's
	// (agents.go): Name is then the agent's, cleaned, and Agent says whose.
	Agent *AgentInfo `json:"agent,omitempty"`
}

// presenceOut is this Toru's presence waiting for the cap: newest body per
// board.
type presenceOut struct {
	mu      sync.Mutex
	waiting map[outKey]hereMsg // by the board's key in the room, and the agent
	order   []outKey
	last    time.Time // the last send
	timer   *time.Timer
	seq     int64
	sent    int // presence messages sent, for tests
	// closed: when each board's window closed (by this Toru's id for it).
	// A presence its window sent just before closing can still be on its way
	// and land after the "gone"; for a moment it's dropped (BoardClosed).
	closed map[string]time.Time
}

// closedGrace is how long after a board's window closes a late presence from
// it is dropped. A window opened again sends within its heartbeat anyway.
const closedGrace = 1500 * time.Millisecond

// outKey is whose presence is waiting: the person's (agent "") or one
// agent's, on one board.
type outKey struct {
	key
	agent string
}

// presenceIn is what was heard: the newest seq from each member on each
// board, and which boards each member says it has joined.
type presenceIn struct {
	seq    map[string]int64        // from + "/" + host + "/" + board
	joined map[string]map[key]bool // member → the boards its hello lists
	at     map[string]map[key]bool // member → boards it sent presence on, for gone
}

// Presence sends the person's presence on board id (this Toru's id for it)
// to the others who have it open. body is the window's JSON object, at most
// 16 KB; "" says the person closed the board or left the window. A board
// that isn't shared, or a copy no longer following, sends nothing.
func (s *ShareService) Presence(id string, body string) error {
	gone := body == ""
	if len(body) > maxPresence {
		return errPresenceTooBig
	}
	raw := json.RawMessage(body)
	if !gone && (!json.Valid(raw) || !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{"))) {
		return errPresenceJSON
	}
	if !gone {
		s.pres.mu.Lock()
		at, closed := s.pres.closed[id]
		s.pres.mu.Unlock()
		if closed && time.Since(at) < closedGrace {
			return nil
		}
	}
	k, ok := s.sharedKey(id)
	if !ok {
		return nil
	}
	m := hereMsg{T: tHere, Host: k.host, Board: k.board, Gone: gone}
	if !gone {
		m.Body = append(json.RawMessage(nil), raw...)
	}
	s.queuePresence(outKey{key: k}, m)
	return nil
}

// BoardClosed says board id's window closed: the person has gone from it,
// and a presence from that window still on its way is dropped for a moment
// (closedGrace), so it can't land after the "gone" and bring them back.
func (s *ShareService) BoardClosed(id string) {
	s.pres.mu.Lock()
	if s.pres.closed == nil {
		s.pres.closed = map[string]time.Time{}
	}
	now := time.Now()
	for b, at := range s.pres.closed {
		if now.Sub(at) >= closedGrace {
			delete(s.pres.closed, b)
		}
	}
	s.pres.closed[id] = now
	s.pres.mu.Unlock()
	_ = s.Presence(id, "")
}

// sharedKey is board id's key in the room: this Toru's own shared board,
// or a copy following its host.
func (s *ShareService) sharedKey(id string) (key, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.room == nil || s.code == "" {
		return key{}, false
	}
	if _, ok := s.hosting[id]; ok {
		self, _, _ := s.room.RoomPeer()
		return key{self, id}, true
	}
	for k, m := range s.mirrors {
		if m.local == id && m.live {
			return k, true
		}
	}
	return key{}, false
}

// queuePresence sends m now if the cap allows, else keeps it (newest wins)
// for the next free moment. A gone always replaces what's waiting, so it
// always goes.
func (s *ShareService) queuePresence(k outKey, m hereMsg) {
	p := &s.pres
	p.mu.Lock()
	if p.waiting == nil {
		p.waiting = map[outKey]hereMsg{}
	}
	if _, ok := p.waiting[k]; !ok {
		p.order = append(p.order, k)
	}
	p.waiting[k] = m
	p.mu.Unlock()
	s.flushPresence()
}

// flushPresence sends the oldest waiting presence if the cap allows, and
// sets a timer for the rest.
func (s *ShareService) flushPresence() {
	p := &s.pres
	p.mu.Lock()
	if len(p.order) == 0 {
		p.mu.Unlock()
		return
	}
	now := time.Now()
	if wait := presenceGap - now.Sub(p.last); wait > 0 {
		if p.timer == nil {
			p.timer = time.AfterFunc(wait, func() {
				p.mu.Lock()
				p.timer = nil
				p.mu.Unlock()
				s.flushPresence()
			})
		}
		p.mu.Unlock()
		return
	}
	k := p.order[0]
	p.order = p.order[1:]
	m := p.waiting[k]
	delete(p.waiting, k)
	// Counts up from the clock (New), so a Toru that restarts is heard again.
	m.Seq = p.nextSeqLocked()
	p.last = now
	p.sent++
	more := len(p.order) > 0
	p.mu.Unlock()

	s.mu.Lock()
	room := s.room
	s.mu.Unlock()
	if room != nil {
		if data, err := json.Marshal(m); err == nil {
			_ = room.SendBoard("", data)
		}
	}
	if more {
		s.flushPresence()
	}
}

// nextSeqLocked is the next presence count. Called with p.mu held.
func (p *presenceOut) nextSeqLocked() int64 {
	p.seq = max(p.seq+1, time.Now().UnixMicro())
	return p.seq
}

// presenceSent is how many presence messages this Toru has sent.
func (s *ShareService) presenceSent() int {
	s.pres.mu.Lock()
	defer s.pres.mu.Unlock()
	return s.pres.sent
}

// isHere reports whether body is a presence message, without decoding it:
// presence skips the queue board changes wait in, so a burst of cursors
// never pushes a change out of it.
func isHere(body json.RawMessage) bool {
	return bytes.HasPrefix(body, []byte(`{"t":"here"`))
}

// onHere hands a member's presence to this Toru's window for the board.
func (s *ShareService) onHere(from string, body json.RawMessage) {
	if len(body) > maxPresence+1024 {
		return
	}
	var m hereMsg
	if err := json.Unmarshal(body, &m); err != nil || m.T != tHere {
		return
	}
	k := key{m.Host, m.Board}
	s.mu.Lock()
	if s.room == nil || s.code == "" {
		s.mu.Unlock()
		return
	}
	self, _, _ := s.room.RoomPeer()
	local := ""
	if k.host == self {
		// My board: from someone who has joined it.
		if _, ok := s.hosting[k.board]; ok && s.presIn.joined[from][k] {
			local = k.board
		}
	} else if mi := s.mirrors[k]; mi != nil && mi.live && (from == k.host || s.presIn.joined[from][k]) {
		local = mi.local
	}
	if local == "" {
		s.mu.Unlock()
		return
	}
	if s.presIn.seq == nil {
		s.presIn.seq = map[string]int64{}
		s.presIn.at = map[string]map[key]bool{}
	}
	sk := from + "/" + k.host + "/" + k.board
	var agent *AgentInfo
	peer := from
	if m.Agent != nil {
		// One of their agents: a presence of its own, beside their person's.
		id := cleanAgentID(m.Agent.ID)
		if id == "" || m.Gone {
			s.mu.Unlock()
			return
		}
		sk += "/agent/" + id
		peer = from + "/agent/" + id
		agent = &AgentInfo{Name: s.agentLabelLocked(m.Agent.Name), Owner: s.nameLocked(from)}
	}
	if m.Seq <= s.presIn.seq[sk] {
		s.mu.Unlock()
		return // late: a newer one came first
	}
	s.presIn.seq[sk] = m.Seq
	if agent != nil {
		emit := s.emit
		s.mu.Unlock()
		if emit != nil {
			emit(EventPresence, Presence{Board: local, Peer: peer, Name: agent.Name, Seq: m.Seq, Body: m.Body, Agent: agent})
		}
		return
	}
	if m.Gone {
		delete(s.presIn.at[from], k)
	} else {
		if s.presIn.at[from] == nil {
			s.presIn.at[from] = map[key]bool{}
		}
		s.presIn.at[from][k] = true
	}
	name := s.nameLocked(from)
	emit := s.emit
	s.mu.Unlock()
	if emit != nil {
		emit(EventPresence, Presence{Board: local, Peer: from, Name: name, Seq: m.Seq, Gone: m.Gone, Body: m.Body})
	}
}

// heardJoined records the boards a member's hello lists as joined, and
// returns the presences on boards it no longer lists, which are gone.
// Called with s.mu held.
func (s *ShareService) heardJoinedLocked(from string, joined []joinRef) []Presence {
	if s.presIn.joined == nil {
		s.presIn.joined = map[string]map[key]bool{}
	}
	now := map[key]bool{}
	for _, j := range joined {
		now[key{j.Host, j.Board}] = true
	}
	s.presIn.joined[from] = now
	var gone []Presence
	for k := range s.presIn.at[from] {
		if k.host == from {
			continue // the host's own board: it says so by unsharing
		}
		if !now[k] {
			delete(s.presIn.at[from], k)
			if local := s.localOfLocked(k); local != "" {
				gone = append(gone, Presence{Board: local, Peer: from, Name: s.nameLocked(from), Gone: true})
			}
		}
	}
	return gone
}

// localOfLocked is this Toru's id for the board k names, "" if it has none.
func (s *ShareService) localOfLocked(k key) string {
	if s.room != nil {
		if self, _, _ := s.room.RoomPeer(); k.host == self {
			if _, ok := s.hosting[k.board]; ok {
				return k.board
			}
			return ""
		}
	}
	if mi := s.mirrors[k]; mi != nil {
		return mi.local
	}
	return ""
}

// emitGone tells windows these members are no longer at their boards.
func (s *ShareService) emitGone(gone []Presence) {
	if len(gone) == 0 {
		return
	}
	s.mu.Lock()
	emit := s.emit
	s.mu.Unlock()
	if emit == nil {
		return
	}
	for _, g := range gone {
		emit(EventPresence, g)
	}
}
