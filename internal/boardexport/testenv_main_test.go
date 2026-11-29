package boardexport

import (
	"os"
	"testing"

	"github.com/StephenSHorton/toru/internal/testenv"
)

// TestMain gives the whole run its own %APPDATA%, so no test (or a timer
// that outlives one) can touch the person's real Toru settings (whiteboard#77).
func TestMain(m *testing.M) { os.Exit(testenv.Main(m)) }
