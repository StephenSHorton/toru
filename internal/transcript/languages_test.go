package transcript

import "testing"

func TestLanguages(t *testing.T) {
	l := Languages()
	if len(l) != len(whisperLanguages)+1 || l[0].Code != "en" || l[1].Code != LanguageAuto {
		t.Fatalf("got %d, first %v %v", len(l), l[0], l[1])
	}
	seen := map[string]bool{}
	for i, x := range l {
		if seen[x.Code] || NormalizeLanguage(x.Code) != x.Code {
			t.Errorf("%d: %v", i, x)
		}
		seen[x.Code] = true
		if i > 2 && l[i-1].Name > x.Name {
			t.Errorf("not by name at %d: %q before %q", i, l[i-1].Name, x.Name)
		}
	}
	for _, in := range []string{"", "EN", "english", "xx"} {
		if got := NormalizeLanguage(in); got != DefaultLanguage {
			t.Errorf("NormalizeLanguage(%q) = %q", in, got)
		}
	}
}
