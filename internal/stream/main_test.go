package stream

import (
	"fmt"
	"os"
	"sync"
	"testing"

	"github.com/StephenSHorton/toru/internal/testenv"
)

// realWrites are stream.json writes the guard refused: paths in the
// person's real %APPDATA%\toru.
var (
	realWritesMu sync.Mutex
	realWrites   []string
)

// TestMain runs every test on a throwaway %APPDATA% (testenv), refuses any
// stream.json write under the real %APPDATA%\toru, and fails the run if one
// was tried, even by a delayed save that outlived its test (whiteboard#77).
func TestMain(m *testing.M) {
	writeGuard = refuseRealWrite
	code := testenv.Main(m)
	realWritesMu.Lock()
	if len(realWrites) > 0 {
		fmt.Fprintf(os.Stderr, "FAIL: tests tried to write the real settings file: %v\n", realWrites)
		code = 1
	}
	realWritesMu.Unlock()
	os.Exit(code)
}

func refuseRealWrite(path string) error {
	if !testenv.UnderRealToru(path) {
		return nil
	}
	realWritesMu.Lock()
	realWrites = append(realWrites, path)
	realWritesMu.Unlock()
	return fmt.Errorf("test tried to write the real %s", path)
}
