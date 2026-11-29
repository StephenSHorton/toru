package agentctl

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

// The pipe protocol (docs/agent-control.md): one JSON request per line, one
// JSON response per line, answered in order.
//
//	{"id":1,"method":"list"}
//	{"id":2,"method":"call","name":"editor.split","input":{"t":12.5}}
//	-> {"id":2,"result":{...}}  or  {"id":2,"error":{"message":"..."}}

// Request is one line a client sends.
type Request struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method"` // "list" | "call"
	Name   string          `json:"name,omitempty"`
	Input  json.RawMessage `json:"input,omitempty"`
	// Client names who is calling: the MCP client's name for `toru.exe
	// mcp`, "toru-ctl" for `toru.exe ctl`. Commands read it with Caller
	// (the board commands tag their changes with it).
	Client string `json:"client,omitempty"`
	// Session tells apart two clients of the same name: one id for each
	// `toru.exe mcp` process (two Claude Code sessions are both
	// "claude-code"). Never saved: it only keeps each agent's live cursor
	// on a board its own (whiteboard#69). Commands read it with Session.
	Session string `json:"session,omitempty"`
}

// Response is one line Toru sends back.
type Response struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Result any             `json:"result,omitempty"`
	Error  *ErrorBody      `json:"error,omitempty"`
}

// ErrorBody is a failed request's error.
type ErrorBody struct {
	Message string `json:"message"`
}

// MaxLine bounds one request line (a call's input can carry a project).
const MaxLine = 16 << 20

// callTimeout bounds one call so a stuck handler can't hold a client forever.
const callTimeout = 5 * time.Minute

// serveConn answers requests on conn until it closes or ctx ends.
func serveConn(ctx context.Context, reg *Registry, conn net.Conn) {
	defer func() { _ = conn.Close() }()
	go func() {
		<-ctx.Done()
		_ = conn.Close()
	}()
	sc := bufio.NewScanner(conn)
	sc.Buffer(make([]byte, 64<<10), MaxLine)
	enc := json.NewEncoder(conn)
	var wmu sync.Mutex
	write := func(r Response) error {
		wmu.Lock()
		defer wmu.Unlock()
		return enc.Encode(r)
	}
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			if write(Response{Error: &ErrorBody{Message: "bad request: " + err.Error()}}) != nil {
				return
			}
			continue
		}
		if write(handle(ctx, reg, req)) != nil {
			return
		}
	}
	if err := sc.Err(); err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
		_ = write(Response{Error: &ErrorBody{Message: "read: " + err.Error()}})
	}
}

// handle answers one request.
func handle(ctx context.Context, reg *Registry, req Request) Response {
	resp := Response{ID: req.ID}
	switch req.Method {
	case "list":
		resp.Result = reg.Infos()
	case "call":
		cctx, cancel := context.WithTimeout(ctx, callTimeout)
		defer cancel()
		res, err := reg.Call(WithSession(WithCaller(cctx, req.Client), req.Session), req.Name, req.Input)
		if err != nil {
			resp.Error = &ErrorBody{Message: err.Error()}
			break
		}
		if res == nil {
			res = struct{}{}
		}
		resp.Result = res
	default:
		resp.Error = &ErrorBody{Message: `unknown method "` + req.Method + `" (use "list" or "call")`}
	}
	return resp
}

type callerKey struct{}

type sessionKey struct{}

// WithSession is ctx carrying the calling client's session id (a
// request's "session").
func WithSession(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, sessionKey{}, id)
}

// Session is the calling client's session id, "" when it gave none.
func Session(ctx context.Context) string {
	s, _ := ctx.Value(sessionKey{}).(string)
	return s
}

// WithCaller is ctx carrying the name of who is calling (a request's
// "client").
func WithCaller(ctx context.Context, name string) context.Context {
	return context.WithValue(ctx, callerKey{}, name)
}

// Caller is the name of who is calling, as the request gave it ("" when it
// gave none).
func Caller(ctx context.Context) string {
	s, _ := ctx.Value(callerKey{}).(string)
	return s
}
