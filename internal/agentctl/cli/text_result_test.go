package cli

import (
	"encoding/json"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A command that answers with a JSON string (the transcript commands'
// compact form) reaches the model as that text, unquoted.
func TestToolResultText(t *testing.T) {
	raw, _ := json.Marshal("Transcript x\n[00:01] Ann: hi \"there\"\n")
	res := toolResult(raw)
	if len(res.Content) != 1 {
		t.Fatalf("content = %+v", res.Content)
	}
	if got := res.Content[0].(*mcp.TextContent).Text; got != "Transcript x\n[00:01] Ann: hi \"there\"\n" {
		t.Errorf("text = %q", got)
	}
	// JSON objects still pass through as JSON.
	if got := toolResult(json.RawMessage(`{"a":"b"}`)).Content[0].(*mcp.TextContent).Text; got != `{"a":"b"}` {
		t.Errorf("object = %q", got)
	}
}
