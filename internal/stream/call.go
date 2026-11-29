package stream

import (
	"errors"
	"maps"
)

// call.go is the voice call: everyone in a room can join one call, and the
// call is where screen sharing happens (you share and watch from inside it).
// Audio runs in a hidden call window (WebView2's WebRTC: echo cancellation,
// noise suppression or DeepFilterNet3, Opus, jitter buffer), one peer connection per other
// person in the call; this file is its state and its signaling relay.

// Call events.
const (
	EventCallSignal = "call:signal" // CallSignal, to the call window
	EventCallEnd    = "call:end"    // the call window should hang up and close
)

// msgCall carries one call-window signaling message between peers.
const msgCall = "call"

type callBody struct {
	Kind string `json:"kind"` // "offer" | "answer" | "hello"
	SDP  string `json:"sdp,omitempty"`
}

// CallSignal is a signaling message for the call window.
type CallSignal struct {
	From string `json:"from"`
	Kind string `json:"kind"`
	SDP  string `json:"sdp"`
}

// CallState is this app's side of the call.
type CallState struct {
	InCall        bool   `json:"inCall"`
	Muted         bool   `json:"muted"`
	Deafened      bool   `json:"deafened"` // also mutes the mic
	Speaking      bool   `json:"speaking"`
	NoiseMode     string `json:"noiseMode"`     // NoiseOff | NoiseStandard | NoiseAI
	MicDevice     string `json:"micDevice"`     // WebView deviceId; "" = system default
	SpeakerDevice string `json:"speakerDevice"` // WebView sinkId; "" = system default
	// Peers is each other call member's connection state as the call window
	// sees it ("connecting", "connected", "failed"...).
	Peers map[string]string `json:"peers"`
	// Volumes is how loud each other person plays here, in percent (0..
	// MaxPeerVolume) by peer id; anyone missing is at 100.
	Volumes map[string]int `json:"volumes"`
	// Transcribe is the call's transcription (transcribe.go).
	Transcribe TranscribeState `json:"transcribe"`
	// Audio is how each other person's audio is arriving (see PeerAudio).
	Audio map[string]PeerAudio `json:"audio"`
}

// CallReport is what the call window reports a few times a second.
type CallReport struct {
	Speaking []string          `json:"speaking"` // peer ids talking now; may include our own id
	Peers    map[string]string `json:"peers"`
	// Audio is each peer's incoming audio so far (WebRTC inbound-rtp
	// stats), refreshed every few seconds; nil = unchanged.
	Audio map[string]PeerAudio `json:"audio,omitempty"`
}

// PeerAudio is how one person's audio has been arriving since the
// connection started: packets received and lost, the jitter now (seconds),
// and how many samples had to be concealed (made up to cover gaps) out of
// all played.
type PeerAudio struct {
	PacketsReceived  int64   `json:"packetsReceived"`
	PacketsLost      int64   `json:"packetsLost"`
	Jitter           float64 `json:"jitter"`
	ConcealedSamples int64   `json:"concealedSamples"`
	TotalSamples     int64   `json:"totalSamples"`
}

// SetCallOpener installs the function that opens the hidden call window.
//
//wails:ignore
func (s *StreamService) SetCallOpener(fn func()) {
	s.mu.Lock()
	s.openCall = fn
	s.mu.Unlock()
}

// JoinCall joins the room's voice call.
func (s *StreamService) JoinCall() (State, error) {
	s.mu.Lock()
	if s.room == nil {
		s.mu.Unlock()
		return s.GetState(), errors.New("join or create a room first")
	}
	if s.inCall {
		st := s.stateLocked()
		s.mu.Unlock()
		return st, nil
	}
	s.inCall = true
	s.speaking = map[string]bool{}
	s.callPeers = map[string]string{}
	s.callAudio = nil
	open := s.openCall
	s.mu.Unlock()
	s.txJoined()
	if open != nil {
		open()
	}
	s.announce()
	s.emitState()
	return s.GetState(), nil
}

// LeaveCall hangs up: stops sharing, closes streams being watched, and
// closes the call window.
func (s *StreamService) LeaveCall() State {
	s.StopLive()
	s.mu.Lock()
	was := s.inCall
	s.inCall = false
	s.speaking = map[string]bool{}
	s.callPeers = map[string]string{}
	s.callAudio = nil
	var watching []HostEvent
	for session, host := range s.sessions {
		watching = append(watching, HostEvent{Host: host, Session: session, Kind: "close"})
	}
	s.mu.Unlock()
	if was {
		s.txLeft()
		for _, ev := range watching {
			s.emit(EventHost, ev)
		}
		s.emit(EventCallEnd, nil)
		s.announce()
	}
	s.emitState()
	return s.GetState()
}

// SetMuted mutes or unmutes the mic. Unmuting also undeafens.
func (s *StreamService) SetMuted(on bool) State {
	s.mu.Lock()
	s.muted = on
	if !on {
		s.deafened = false
	}
	s.mu.Unlock()
	s.announce()
	s.emitState()
	return s.GetState()
}

// SetDeafened silences everyone else (and mutes the mic while on).
func (s *StreamService) SetDeafened(on bool) State {
	s.mu.Lock()
	s.deafened = on
	s.mu.Unlock()
	s.announce()
	s.emitState()
	return s.GetState()
}

// SetVoice saves the voice preferences: the noise suppression mode
// (NoiseOff, NoiseStandard or NoiseAI) and devices. The call window applies
// them at once.
func (s *StreamService) SetVoice(noiseMode, micDevice, speakerDevice string) State {
	s.mu.Lock()
	next := s.settings
	next.NoiseMode = noiseMode
	next.MicDevice = micDevice
	next.SpeakerDevice = speakerDevice
	s.settings = Normalize(next)
	settings := s.settings
	s.mu.Unlock()
	if err := s.saveSettings(settings); err != nil {
		logf("save settings: %v", err)
	}
	s.emitState()
	return s.GetState()
}

// CallSend (call window) relays one signaling message to peer to.
func (s *StreamService) CallSend(to, kind, sdp string) error {
	s.mu.Lock()
	in := s.inCall
	s.mu.Unlock()
	if !in {
		return errors.New("not in the call")
	}
	return s.send(to, msgCall, callBody{Kind: kind, SDP: sdp})
}

// CallReport (call window) reports who is speaking and how each peer
// connection is doing.
func (s *StreamService) CallReport(r CallReport) {
	s.mu.Lock()
	if !s.inCall {
		s.mu.Unlock()
		return
	}
	speaking := map[string]bool{}
	for _, id := range r.Speaking {
		speaking[id] = true
	}
	changed := len(speaking) != len(s.speaking) || len(r.Peers) != len(s.callPeers)
	for id := range speaking {
		if !s.speaking[id] {
			changed = true
		}
	}
	for id, st := range r.Peers {
		if s.callPeers[id] != st {
			changed = true
		}
	}
	s.speaking = speaking
	s.callPeers = r.Peers
	if r.Audio != nil {
		s.callAudio = r.Audio
	}
	s.mu.Unlock()
	if changed {
		s.emitState()
	}
}

func (s *StreamService) onCallMessage(env Envelope) {
	b, err := decodeBody[callBody](env)
	if err != nil {
		return
	}
	s.mu.Lock()
	in := s.inCall
	s.mu.Unlock()
	if in {
		s.emit(EventCallSignal, CallSignal{From: env.From, Kind: b.Kind, SDP: b.SDP})
	}
}

// callStateLocked builds CallState; s.mu held.
func (s *StreamService) callStateLocked() CallState {
	peers := map[string]string{}
	for id, st := range s.callPeers {
		peers[id] = st
	}
	volumes := maps.Clone(s.settings.PeerVolumes)
	if volumes == nil {
		volumes = map[string]int{}
	}
	audio := maps.Clone(s.callAudio)
	if audio == nil || !s.inCall {
		audio = map[string]PeerAudio{}
	}
	return CallState{
		InCall:        s.inCall,
		Muted:         s.muted || s.deafened,
		Deafened:      s.deafened,
		Speaking:      s.inCall && s.speaking[s.self] && !s.muted && !s.deafened,
		NoiseMode:     s.settings.NoiseMode,
		MicDevice:     s.settings.MicDevice,
		SpeakerDevice: s.settings.SpeakerDevice,
		Peers:         peers,
		Volumes:       volumes,
		Transcribe:    s.transcribeStateLocked(),
		Audio:         audio,
	}
}

// SetPeerVolume sets how loud peer plays in our call, in percent: 0 mutes
// them for us only, 100 is as sent, up to MaxPeerVolume. It is kept per
// person (by their peer id) and the call window applies it at once.
func (s *StreamService) SetPeerVolume(peer string, pct int) (State, error) {
	if !validPeerID(peer) || peer == s.self {
		return s.GetState(), errors.New("unknown person")
	}
	pct = clamp(pct, 0, MaxPeerVolume)
	s.mu.Lock()
	vols := maps.Clone(s.settings.PeerVolumes) // the old map may be mid-save
	if vols == nil {
		vols = map[string]int{}
	}
	if pct == 100 {
		delete(vols, peer)
	} else {
		vols[peer] = pct
	}
	s.settings.PeerVolumes = vols
	s.mu.Unlock()
	s.saveSoon()
	s.emitState()
	return s.GetState(), nil
}
