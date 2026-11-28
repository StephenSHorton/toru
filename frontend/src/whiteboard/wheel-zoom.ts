// The board's wheel (whiteboard#62): the plain wheel zooms toward the
// cursor, as Miro's does, and the zoom glides instead of jumping a step a
// notch. Ctrl and the wheel zoom the same way, and so does a touchpad pinch,
// which browsers send as Ctrl and the wheel. Shift and the wheel pan sideways,
// and so does a sideways wheel (a tilt wheel, or a touchpad's two-finger
// scroll to the side).
//
// A touchpad's two-finger scroll up and down reaches the page as plain wheel
// events, the same as a high-resolution mouse wheel's (WebView2 sets nothing
// that tells them apart), so it zooms too, smoothly, since its small steps
// add up like the wheel's. So the board has a Touchpad mode
// (whiteboard#63, wheel-mode.ts) the person picks: there the plain wheel pans
// both ways at once, as UI SDK's viewport.wheel did, and Ctrl and the wheel
// (a pinch) still zoom. Mouse, where the plain wheel zooms, is the default.
//
// How it glides: each wheel event moves a target zoom (kept as a logarithm,
// so a notch in and a notch out cancel), and each animation frame the zoom
// eases toward it, closing the same share of the gap per millisecond. Easing
// that only ever closes the gap can't overshoot, and the target stays within
// the zoom's bounds, so spinning past them builds up nothing. Each frame
// zooms at the latest cursor point, so the board point under the cursor stays
// under it.

/** How much the zoom's logarithm moves per pixel of a plain wheel: a notch (100 px) zooms 1.22×. */
export const zoomPerPixel = 0.002
/**
 * Per pixel with Ctrl: a touchpad pinch's events are 100 × the logarithm of
 * the fingers' scale, so this follows the fingers exactly.
 */
export const pinchPerPixel = 0.01
/** The most one wheel event moves the zoom's logarithm: a Ctrl notch zooms as much as a plain one. */
export const stepLimit = 0.2
/** How far the target may run ahead of the zoom on screen (logarithm; 4×), so a frantic spin stops soon after the wheel does. */
export const leadLimit = Math.log(4)
/** The easing's time constant, ms: 95% of a notch is done within 3 of these. */
export const glideMs = 40
/** Within this (logarithm) of the target, the zoom lands on it and stops. */
const landing = 0.0005

type Point = { x: number; y: number }
type Why = { reason: "wheel"; event?: Event }

/** What it needs of UI SDK's viewport (createViewport). */
type ViewportLike = {
  get(): { x: number; y: number; zoom: number }
  zoomTo(zoom: number, at?: Point, details?: Why): boolean
  panBy(dx: number, dy: number, details?: Why): boolean
}

export type WheelZoomOptions = {
  viewport: ViewportLike
  surface: () => HTMLElement | null | undefined
  minZoom: () => number
  maxZoom: () => number
  /** Mouse (the plain wheel zooms, the default) or Touchpad (it pans). */
  mode?: () => "mouse" | "touchpad"
  /** For checks: the frame clock. The page's requestAnimationFrame by default. */
  frame?: (callback: (time: number) => void) => number
  cancelFrame?: (id: number) => void
}

const wheelUnit = (event: WheelEvent, surface: HTMLElement) =>
  event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? surface.clientHeight || 800 : 1

export function createWheelZoom(options: WheelZoomOptions) {
  const frame = options.frame ?? ((callback) => requestAnimationFrame(callback))
  const cancelFrame = options.cancelFrame ?? ((id) => cancelAnimationFrame(id))

  // The glide under way: the target and the zoom on screen as logarithms,
  // the cursor point it zooms at, and the zoom it last set (to notice when
  // something else, like Fit or a zoom key, changes the zoom meanwhile).
  let target = 0
  let shown = 0
  let at: Point = { x: 0, y: 0 }
  let set = 0
  let last = 0
  let pending = 0
  let gliding = false
  // The bound the target sits on, when it sits on one.
  let bound: number | null = null

  const stop = () => {
    if (pending) cancelFrame(pending)
    pending = 0
    gliding = false
  }

  const tick = (time: number) => {
    pending = 0
    if (!gliding) return
    // Something else changed the zoom: it wins, and the glide stops.
    if (options.viewport.get().zoom !== set) {
      gliding = false
      return
    }
    // A glide's first frame counts as one refresh at 240 Hz: its time is when
    // the frame began, which can be before the wheel event, so the gap since
    // the event would make the first frame stand still.
    const dt = last < 0 ? 1000 / 240 : Math.max(0, Math.min(100, time - last))
    last = time
    shown = target + (shown - target) * Math.exp(-dt / glideMs)
    if (Math.abs(target - shown) < landing) shown = target
    // At a bound, land on the bound itself, not on exp(log(bound)).
    const zoom = shown === target && bound !== null ? bound : Math.exp(shown)
    options.viewport.zoomTo(zoom, at, { reason: "wheel" })
    set = options.viewport.get().zoom
    if (shown === target) {
      gliding = false
    } else {
      pending = frame(tick)
    }
  }

  const zoom = (step: number, point: Point) => {
    const zoomNow = options.viewport.get().zoom
    if (!gliding || zoomNow !== set) {
      shown = target = Math.log(zoomNow)
      set = zoomNow
      last = -1
    }
    const low = Math.log(options.minZoom())
    const high = Math.log(options.maxZoom())
    target += Math.max(-stepLimit, Math.min(stepLimit, step))
    target = Math.max(shown - leadLimit, Math.min(shown + leadLimit, target))
    bound = target <= low ? options.minZoom() : target >= high ? options.maxZoom() : null
    target = Math.max(low, Math.min(high, target))
    at = point
    if (target === shown) return
    gliding = true
    if (!pending) pending = frame(tick)
  }

  return {
    /** The board root's wheel handler. */
    wheel(event: WheelEvent) {
      const surface = options.surface()
      if (!surface) return
      event.preventDefault()
      const unit = wheelUnit(event, surface)
      const dx = event.deltaX * unit
      const dy = event.deltaY * unit
      // Shift and the wheel: sideways. Chromium on Windows already turns a
      // Shift wheel's deltaY into deltaX; elsewhere it may still be deltaY.
      if (event.shiftKey && !event.ctrlKey && !event.metaKey) {
        const side = dx || dy
        if (side) options.viewport.panBy(-side, 0, { reason: "wheel", event })
        return
      }
      const point = { x: event.clientX, y: event.clientY }
      if (event.ctrlKey || event.metaKey) {
        if (dy) zoom(-dy * pinchPerPixel, point)
        return
      }
      // Touchpad: a two-finger scroll pans, both ways at once.
      if (options.mode?.() === "touchpad") {
        if (dx || dy) options.viewport.panBy(-dx, -dy, { reason: "wheel", event })
        return
      }
      // A sideways wheel, or a touchpad scrolled mostly sideways, pans.
      if (Math.abs(dx) > Math.abs(dy)) {
        options.viewport.panBy(-dx, 0, { reason: "wheel", event })
        return
      }
      if (dy) zoom(-dy * zoomPerPixel, point)
    },
    /** The zoom the glide is heading for, or null when none is under way. */
    target: () => (gliding ? Math.exp(target) : null),
    stop,
  }
}
