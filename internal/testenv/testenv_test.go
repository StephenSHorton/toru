package testenv

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) { os.Exit(Main(m)) }

// TestConfigMoved: inside Main the config folder is a throwaway one, not the
// real %APPDATA%\toru, and UnderRealToru tells the two apart.
func TestConfigMoved(t *testing.T) {
	cfg, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	here := filepath.Join(cfg, "toru", "stream.json")
	if RealToruDir() == "" {
		t.Skip("no real config folder on this machine")
	}
	if UnderRealToru(here) {
		t.Fatalf("config folder still the real one: %s", here)
	}
	real := RealToruDir()
	for _, c := range []struct {
		path string
		want bool
	}{
		{real, true},
		{filepath.Join(real, "stream.json"), true},
		{filepath.Join(real, "boards", "a.json"), true},
		{real + "-other", false},
		{filepath.Dir(real), false},
	} {
		if got := UnderRealToru(c.path); got != c.want {
			t.Errorf("UnderRealToru(%s) = %v, want %v", c.path, got, c.want)
		}
	}
}
