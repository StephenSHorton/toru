package stream

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// whiteboard#77: the person's call name kept going back to "Steve" (and the
// room went blank) after updates. Cause: TestInstallIDMigration moved a
// volume slider (SetPeerVolume), whose save waits 400ms (saveSoon), then
// named itself "Steve". The test ended and t.Setenv put the real %APPDATA%
// back before the timer fired; the save looked the folder up again and
// wrote the test's settings over the real stream.json. Every `go test` run
// on the PC (each card's check, before each update) did it again.

// TestLateSaveStaysInItsFolder is that sequence: a delayed save that fires
// after %APPDATA% has changed must still go to the file the service loaded.
func TestLateSaveStaysInItsFolder(t *testing.T) {
	own, other := t.TempDir(), t.TempDir()
	t.Setenv("APPDATA", own)
	t.Setenv("XDG_CONFIG_HOME", own)
	s := NewService()
	defer s.Shutdown()
	if _, err := s.SetPeerVolume("friend", 150); err != nil { // saves 400ms later
		t.Fatal(err)
	}
	// What t.Setenv's cleanup does when the test ends: the folder moves.
	t.Setenv("APPDATA", other)
	t.Setenv("XDG_CONFIG_HOME", other)
	time.Sleep(900 * time.Millisecond)

	if _, err := os.Stat(filepath.Join(other, "toru", "stream.json")); !os.IsNotExist(err) {
		t.Fatalf("the late save wrote into the folder %%APPDATA%% moved to (err %v)", err)
	}
	got := loadSettingsFrom(filepath.Join(own, "toru", "stream.json"))
	if got.PeerVolumes["friend"] != 150 {
		t.Fatalf("the late save didn't reach the service's own file: %+v", got.PeerVolumes)
	}
}

// writeStreamJSON writes a stream.json as an older Toru left it.
func writeStreamJSON(t *testing.T, dir, body string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "toru"), 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "toru", "stream.json")
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// TestSavedNameSurvivesUpdate runs what a new version does on its first
// start after an update (NewService over the old file, the volume save,
// Shutdown, start again) and checks the name and room the person set stay.
func TestSavedNameSurvivesUpdate(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("USERNAME", "Steve") // the default must not win over a saved name
	code, ok := NormalizeCode(strings.Repeat(codeAlphabet[:1], codeLen))
	if !ok {
		t.Fatal("test room code isn't valid")
	}
	// A file from before InstallID, as an older version wrote it.
	path := writeStreamJSON(t, dir, `{"name":"Stephen","roomCode":"`+code+`","fps":120}`)

	s := NewService() // first start of the new version
	if got := s.GetSettings(); got.Name != "Stephen" || got.RoomCode != code {
		t.Fatalf("first start after update: name %q room %q", got.Name, got.RoomCode)
	}
	if _, err := s.SetPeerVolume("friend", 80); err != nil {
		t.Fatal(err)
	}
	s.Shutdown() // flushes the pending volume save

	onDisk := loadSettingsFrom(path)
	if onDisk.Name != "Stephen" || onDisk.RoomCode != code || onDisk.InstallID == "" {
		t.Fatalf("file after first start: name %q room %q id %q", onDisk.Name, onDisk.RoomCode, onDisk.InstallID)
	}
	again := NewService() // the next start
	defer again.Shutdown()
	if got := again.GetSettings(); got.Name != "Stephen" || got.RoomCode != code {
		t.Fatalf("second start: name %q room %q", got.Name, got.RoomCode)
	}
}

// TestDefaultNameOnlyWhenNoneSaved: the default name is the Windows account
// name (%USERNAME%), and it only fills in when no name was ever saved.
func TestDefaultNameOnlyWhenNoneSaved(t *testing.T) {
	t.Setenv("USERNAME", "Account Name")
	for _, c := range []struct{ desc, file, want string }{
		{"no file yet", "", "Account Name"},
		{"a file with no name", `{"fps":60}`, "Account Name"},
		{"an empty name", `{"name":"  "}`, "Account Name"},
		{"a saved name", `{"name":"Stephen"}`, "Stephen"},
	} {
		t.Run(c.desc, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("APPDATA", dir)
			t.Setenv("XDG_CONFIG_HOME", dir)
			if c.file != "" {
				writeStreamJSON(t, dir, c.file)
			}
			s := NewService()
			defer s.Shutdown()
			if got := s.GetSettings().Name; got != c.want {
				t.Fatalf("name %q, want %q", got, c.want)
			}
		})
	}
}
