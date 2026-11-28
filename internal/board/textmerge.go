package board

// textmerge.go: two people typing in the same text both keep what they
// typed (whiteboard#65). Ops replace whole items, so without this the later
// of two changes to a sticky's text wins and the earlier one's words are
// lost. A change that was typed says which text it was typed on
// (Op.TextBase); applying it, the board merges what changed from that text
// with what changed since, both ways, instead of replacing it.
//
// Merging is by splices: each side's change from the base is the part
// between their common start and their common end. Splices that don't
// overlap are both made; ones that do keep the text both sides put there,
// the board's first, so nothing anyone typed is dropped.

import (
	"encoding/json"
)

// mergeTexts rewrites op's typed fields in place from the board before it:
// each field op.TextBase names is merged with what the board has now. A
// field the change left as its base keeps what the board has now, so a
// typed change never takes back someone else's words in another field.
func mergeTexts(before Board, op *Op) {
	if len(op.TextBase) == 0 {
		return
	}
	// The caller's op keeps its own items.
	op.Blocks = append([]Block(nil), op.Blocks...)
	op.Frames = append([]Frame(nil), op.Frames...)
	op.Ink = append([]Stroke(nil), op.Ink...)
	op.Links = append([]Link(nil), op.Links...)
	for i := range op.Blocks {
		b := &op.Blocks[i]
		base := op.TextBase[b.ID]
		if base == nil {
			continue
		}
		for _, cur := range before.Blocks {
			if cur.ID == b.ID {
				b.Props = mergeProps(base, cur.Props, b.Props)
				break
			}
		}
	}
	for i := range op.Frames {
		f := &op.Frames[i]
		if base, ok := op.TextBase[f.ID]["name"]; ok {
			for _, cur := range before.Frames {
				if cur.ID == f.ID {
					f.Name = Merge3(base, cur.Name, f.Name)
					break
				}
			}
		}
	}
	for i := range op.Ink {
		s := &op.Ink[i]
		if base, ok := op.TextBase[s.ID]["text"]; ok {
			for _, cur := range before.Ink {
				if cur.ID == s.ID {
					s.Text = Merge3(base, cur.Text, s.Text)
					break
				}
			}
		}
	}
	for i := range op.Links {
		l := &op.Links[i]
		if base, ok := op.TextBase[l.ID]["label"]; ok {
			for _, cur := range before.Links {
				if cur.ID == l.ID {
					l.Label = Merge3(base, cur.Label, l.Label)
					break
				}
			}
		}
	}
	op.TextBase = nil
}

// mergeProps merges the string props base names; the rest of mine stays.
func mergeProps(base map[string]string, cur, mine json.RawMessage) json.RawMessage {
	var c, m map[string]json.RawMessage
	if json.Unmarshal(cur, &c) != nil || json.Unmarshal(mine, &m) != nil || m == nil {
		return mine
	}
	changed := false
	for field, b := range base {
		var cs, ms string
		if json.Unmarshal(c[field], &cs) != nil {
			continue // not a text on the board now
		}
		if raw, ok := m[field]; !ok || json.Unmarshal(raw, &ms) != nil {
			continue
		}
		merged := Merge3(b, cs, ms)
		if merged == ms {
			continue
		}
		data, err := json.Marshal(merged)
		if err != nil {
			continue
		}
		m[field] = data
		changed = true
	}
	if !changed {
		return mine
	}
	out, err := json.Marshal(m)
	if err != nil {
		return mine
	}
	return out
}

// Merge3 merges two texts made from base: cur (the board's now) and mine
// (a change typed on base). Each side's change is kept.
func Merge3(base, cur, mine string) string {
	if mine == base || cur == mine {
		return cur
	}
	if cur == base {
		return mine
	}
	b, c, m := []rune(base), []rune(cur), []rune(mine)
	cs, ce, cins := splice(b, c)
	ms, me, mins := splice(b, m)
	join := func(parts ...[]rune) string {
		n := 0
		for _, p := range parts {
			n += len(p)
		}
		out := make([]rune, 0, n)
		for _, p := range parts {
			out = append(out, p...)
		}
		return string(out)
	}
	// Apart: both splices are made. Two insertions at the same place keep
	// the board's first.
	switch {
	case cs == ce && ms == me && cs == ms:
		return join(b[:cs], cins, mins, b[cs:])
	case ce <= ms:
		return join(b[:cs], cins, b[ce:ms], mins, b[me:])
	case me <= cs:
		return join(b[:ms], mins, b[me:cs], cins, b[ce:])
	}
	// They overlap: the region either touches, as each side has it, both
	// kept (one alone when it holds the other).
	lo, hi := min(cs, ms), max(ce, me)
	cU := c[lo : len(c)-(len(b)-hi)]
	mU := m[lo : len(m)-(len(b)-hi)]
	var mid []rune
	switch {
	case contains(cU, mU):
		mid = cU
	case contains(mU, cU):
		mid = mU
	default:
		mid = append(append([]rune(nil), cU...), mU...)
	}
	return join(b[:lo], mid, b[hi:])
}

// splice is the change from a to b as one splice: a[s:e] became ins.
func splice(a, b []rune) (s, e int, ins []rune) {
	p := 0
	for p < len(a) && p < len(b) && a[p] == b[p] {
		p++
	}
	q := 0
	for q < len(a)-p && q < len(b)-p && a[len(a)-1-q] == b[len(b)-1-q] {
		q++
	}
	return p, len(a) - q, b[p : len(b)-q]
}

func contains(hay, needle []rune) bool {
	if len(needle) == 0 {
		return true
	}
	for i := 0; i+len(needle) <= len(hay); i++ {
		match := true
		for j := range needle {
			if hay[i+j] != needle[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
