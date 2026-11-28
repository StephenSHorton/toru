// What the wheel does on the board (whiteboard#63): Mouse, the default, where
// the plain wheel zooms (whiteboard#62), or Touchpad, where a two-finger
// scroll pans and a pinch zooms, as the board did before whiteboard#62.
// WebView2 sends a touchpad's two-finger scroll as plain wheel events, the
// same as a high-resolution mouse wheel's, so the board can't tell which it
// has: the person picks, in the toolbar (routes/Whiteboard.tsx), as Miro
// offers.
//
// The choice is kept in the window's localStorage, like the drawing bar's
// tool and pen (drawing.ts), so every board opens with it; a board window
// follows another one changing it (the storage event).
import { useSyncExternalStore } from "react"

export type WheelMode = "mouse" | "touchpad"

export const wheelModes: { mode: WheelMode; title: string; does: string }[] = [
  { mode: "mouse", title: "Mouse", does: "the wheel zooms" },
  { mode: "touchpad", title: "Touchpad", does: "two-finger scroll pans, pinch zooms" },
]

export const wheelModeKey = "toru.whiteboard.wheel"

export function parseWheelMode(s: unknown): WheelMode | null {
  return s === "mouse" || s === "touchpad" ? s : null
}

function load(): WheelMode {
  try {
    return parseWheelMode(globalThis.localStorage?.getItem(wheelModeKey)) ?? "mouse"
  } catch {
    return "mouse"
  }
}

let current: WheelMode | null = null
const listeners = new Set<() => void>()

/** The wheel's mode in this window. */
export function wheelMode(): WheelMode {
  return (current ??= load())
}

/** Picks the wheel's mode, and keeps it for the next session. */
export function setWheelMode(mode: WheelMode) {
  current = mode
  try {
    globalThis.localStorage?.setItem(wheelModeKey, mode)
  } catch {
    // Storage full or off: the choice lasts as long as the window.
  }
  for (const f of listeners) f()
}

function subscribe(f: () => void) {
  listeners.add(f)
  return () => listeners.delete(f)
}

// Another board window picked a mode.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== wheelModeKey) return
    current = parseWheelMode(event.newValue) ?? "mouse"
    for (const f of listeners) f()
  })
}

/** The wheel's mode, as React state. */
export function useWheelMode(): WheelMode {
  return useSyncExternalStore(subscribe, wheelMode, wheelMode)
}
