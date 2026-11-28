package transcript

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// compact.go writes transcripts in the short text form agents read by
// default (transcript.live, read and search): one line per entry, with the
// time from the transcript's start, the speaker's name and the text, and no
// ids. The JSON form (full: true) stays for anything that needs the ids.

// JoinGap is how close two lines from one speaker must be to be joined
// into one compact line: the next starts at most this long after the last
// one ended.
const JoinGap = 2 * time.Second

// Stamp is a unix-ms time as the compact form writes it: local date and
// time with the UTC offset.
func Stamp(ms int64) string {
	return time.UnixMilli(ms).Format("2006-01-02 15:04:05 -07:00")
}

// Clock writes seconds as [mm:ss], or [h:mm:ss] from an hour.
func Clock(sec float64) string {
	t := int64(max(sec, 0))
	h, m, s := t/3600, t/60%60, t%60
	if h > 0 {
		return fmt.Sprintf("[%d:%02d:%02d]", h, m, s)
	}
	return fmt.Sprintf("[%02d:%02d]", m, s)
}

// WriteCompact writes entries, in time order, one per line: "[03:12] Blake:
// text", or "[00:00] Blake turned transcription on". startedAt (unix ms) is
// the transcript's start. With join, a run of lines from one speaker each
// starting within JoinGap of the last one's end becomes one line, timed at
// its first.
func WriteCompact(b *strings.Builder, startedAt int64, entries []Entry, join bool) {
	sorted := append([]Entry(nil), entries...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].At < sorted[j].At })
	off := func(e Entry) float64 { return float64(max(e.At-startedAt, 0)) / 1000 }
	for i := 0; i < len(sorted); i++ {
		e := sorted[i]
		switch e.Kind {
		case KindStarted, KindStopped:
			verb := "on"
			if e.Kind == KindStopped {
				verb = "off"
			}
			fmt.Fprintf(b, "%s %s turned transcription %s\n", Clock(off(e)), e.Speaker, verb)
			continue
		case KindLine:
		default:
			continue
		}
		text := oneLine(e.Text)
		end := max(e.End, e.At)
		for join && i+1 < len(sorted) {
			n := sorted[i+1]
			if n.Kind != KindLine || n.Speaker != e.Speaker || n.At-end > JoinGap.Milliseconds() {
				break
			}
			text += " " + oneLine(n.Text)
			end = max(end, n.End, n.At)
			i++
		}
		fmt.Fprintf(b, "%s %s: %s\n", Clock(off(e)), e.Speaker, text)
	}
}

// oneLine keeps a line's text on one line.
func oneLine(s string) string {
	if !strings.ContainsAny(s, "\r\n") {
		return s
	}
	return strings.Join(strings.Fields(s), " ")
}

// Entries returns Read's lines as plain entries, for WriteCompact.
func Entries(lines []Line) []Entry {
	out := make([]Entry, len(lines))
	for i, l := range lines {
		out[i] = l.Entry
	}
	return out
}
