package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// A quiet test copy builds no tray (whiteboard#79), so main.go's tray stays
// nil for the whole run. Every caller goes through rebuildMenu, which must
// then do nothing rather than dereference nil.
func TestTrayRebuildMenuWithNoTray(t *testing.T) {
	var none *trayController
	none.rebuildMenu()                // quiet copy: tray never assigned
	(&trayController{}).rebuildMenu() // no systray or app yet
}

// The callbacks in main.go (history, hotkeys, replay, clicker, updates) touch
// the tray only through rebuildMenu, the one nil-safe method. A new call to
// any other method on tray would panic in a quiet copy.
func TestMainCallsOnlyNilSafeTrayMethods(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "main.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if id, ok := sel.X.(*ast.Ident); ok && id.Name == "tray" {
			calls++
			if sel.Sel.Name != "rebuildMenu" {
				t.Errorf("main.go calls tray.%s, which isn't nil-safe for a quiet copy with no tray", sel.Sel.Name)
			}
		}
		return true
	})
	if calls == 0 {
		t.Fatal("found no tray calls in main.go; the check is looking in the wrong place")
	}
	t.Logf("%d tray calls in main.go, all rebuildMenu", calls)
}
