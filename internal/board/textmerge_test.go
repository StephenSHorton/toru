package board

import (
	"encoding/json"
	"testing"
	"time"
)

func TestMerge3(t *testing.T) {
	cases := []struct{ name, base, cur, mine, want string }{
		{"only mine", "hello", "hello", "hello world", "hello world"},
		{"only theirs", "hello", "hello there", "hello", "hello there"},
		{"both the same", "a", "ab", "ab", "ab"},
		{"apart, mine later", "one two", "ONE! one two", "one two three", "ONE! one two three"},
		{"apart, mine earlier", "one two", "one two three", "zero one two", "zero one two three"},
		{"same place, both kept, the board's first", "ab", "aXb", "aYb", "aXYb"},
		{"typing at the end together", "Idea:", "Idea: Stephen", "Idea: Blake", "Idea: Stephen Blake"},
		{"a delete and an insert apart", "one two three", "one three", "one two three four", "one three four"},
		{"overlapping changes keep both", "the cat sat", "the dog sat", "the bird sat", "the dogbird sat"},
		{"one holds the other", "abc", "aXYZc", "aYc", "aXYZc"},
		{"emoji stay whole", "😀", "😀a", "b😀", "b😀a"},
	}
	for _, c := range cases {
		if got := Merge3(c.base, c.cur, c.mine); got != c.want {
			t.Errorf("%s: Merge3(%q, %q, %q) = %q, want %q", c.name, c.base, c.cur, c.mine, got, c.want)
		}
	}
}

// TestTypedOpsMerge: two changes typed on the same text, applied one after
// the other, keep both people's words; a typed change leaves alone a field
// it didn't change; the op as applied carries the merged text and no base.
func TestTypedOpsMerge(t *testing.T) {
	d := NewDoc(New("brd-merge", "Merge", time.Now().UTC()))
	put := func(src Source, props string, base map[string]map[string]string) Op {
		t.Helper()
		op, err := d.Apply(Op{Source: src, Blocks: []Block{{ID: "n1", Type: "card", X: 0, Y: 0, W: 200, H: 160, Props: json.RawMessage(props)}}, TextBase: base})
		if err != nil {
			t.Fatal(err)
		}
		return op
	}
	put(Person, `{"title":"Plan","body":"Ship"}`, nil)
	// Stephen and Blake both typed on "Ship" at once; Stephen's lands first.
	put(PersonNamed("Stephen"), `{"title":"Plan","body":"Ship it"}`, map[string]map[string]string{"n1": {"body": "Ship"}})
	op := put(PersonNamed("Blake"), `{"title":"Plan","body":"Ship today"}`, map[string]map[string]string{"n1": {"body": "Ship"}})
	if op.TextBase != nil {
		t.Fatal("the op as applied carries its text base")
	}
	var p struct{ Title, Body string }
	_ = json.Unmarshal(op.Blocks[0].Props, &p)
	if p.Body != "Ship it today" {
		t.Fatalf("body = %q, want both people's words, %q", p.Body, "Ship it today")
	}
	// Blake renames the card (typed on "Plan") while Stephen's change to the
	// body lands: Blake's change keeps Stephen's body.
	put(PersonNamed("Stephen"), `{"title":"Plan","body":"Ship it today!"}`, map[string]map[string]string{"n1": {"body": "Ship it today"}})
	op = put(PersonNamed("Blake"), `{"title":"Plan B","body":"Ship it today"}`, map[string]map[string]string{"n1": {"title": "Plan", "body": "Ship it today"}})
	_ = json.Unmarshal(op.Blocks[0].Props, &p)
	if p.Title != "Plan B" || p.Body != "Ship it today!" {
		t.Fatalf("got %q / %q, want %q / %q", p.Title, p.Body, "Plan B", "Ship it today!")
	}
	// Undo takes back Blake's change alone.
	inv, err := d.Undo(Person)
	if err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(inv.Blocks[0].Props, &p)
	if p.Title != "Plan" || p.Body != "Ship it today!" {
		t.Fatalf("after undo %q / %q", p.Title, p.Body)
	}
}
