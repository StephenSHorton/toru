// Package testenv keeps a test binary away from the person's real Toru
// settings. Main points %APPDATA% (and XDG_CONFIG_HOME, which
// os.UserConfigDir reads on Linux, and HOME on macOS) at a throwaway folder for the whole
// run, before any test starts, so a settings file can't be found in, or
// written to, the real %APPDATA%\toru, even by a timer that fires after a
// test's own t.Setenv has been undone (whiteboard#77).
//
// Use it from each test package that can reach a settings file:
//
//	func TestMain(m *testing.M) { os.Exit(testenv.Main(m)) }
package testenv

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

var realToru string // the real %APPDATA%\toru, found before Main moves it

// Main moves the config folder, runs the tests and returns their exit code.
func Main(m *testing.M) int {
	if cfg, err := os.UserConfigDir(); err == nil {
		realToru = filepath.Join(cfg, "toru")
	}
	dir, err := os.MkdirTemp("", "toru-test-config-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "testenv:", err)
		return 1
	}
	defer os.RemoveAll(dir)
	os.Setenv("APPDATA", dir)
	os.Setenv("XDG_CONFIG_HOME", dir)
	if runtime.GOOS == "darwin" {
		// macOS's os.UserConfigDir is $HOME/Library/Application Support,
		// which neither variable above moves.
		os.Setenv("HOME", dir)
	}
	return m.Run()
}

// RealToruDir is the person's real %APPDATA%\toru as it was before Main
// moved the config folder ("" when it couldn't be found).
func RealToruDir() string { return realToru }

// UnderRealToru reports whether path is in the real %APPDATA%\toru.
func UnderRealToru(path string) bool {
	if realToru == "" {
		return false
	}
	rel, err := filepath.Rel(realToru, path)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
