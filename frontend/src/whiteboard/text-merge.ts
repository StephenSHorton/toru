// Two people typing in one text both keep what they typed (whiteboard#65):
// the same merge as Go's board.Merge3 (internal/board/textmerge.go). The
// window uses it to lay a change that lands under the person's typing over
// what they typed, so their letters stay and the other's appear; Go uses it
// when the change reaches the board's owner, so the board keeps both.

/** The change from a to b as one splice: a's [start, end) became ins. By code points, as Go's runes. */
function splice(a: string[], b: string[]): { start: number; end: number; ins: string[] } {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let q = 0
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++
  return { start: p, end: a.length - q, ins: b.slice(p, b.length - q) }
}

const contains = (hay: string[], needle: string[]) => hay.join("").includes(needle.join(""))

/** Merges two texts made from base: cur (the board's now) and mine (typed on base). Each side's change is kept. */
function merge3(base: string, cur: string, mine: string): string {
  if (mine === base || cur === mine) return cur
  if (cur === base) return mine
  const b = [...base]
  const c = [...cur]
  const m = [...mine]
  const C = splice(b, c)
  const M = splice(b, m)
  const join = (...parts: string[][]) => parts.map((p) => p.join("")).join("")
  if (C.start === C.end && M.start === M.end && C.start === M.start) return join(b.slice(0, C.start), C.ins, M.ins, b.slice(C.start))
  if (C.end <= M.start) return join(b.slice(0, C.start), C.ins, b.slice(C.end, M.start), M.ins, b.slice(M.end))
  if (M.end <= C.start) return join(b.slice(0, M.start), M.ins, b.slice(M.end, C.start), C.ins, b.slice(C.end))
  const lo = Math.min(C.start, M.start)
  const hi = Math.max(C.end, M.end)
  const cU = c.slice(lo, c.length - (b.length - hi))
  const mU = m.slice(lo, m.length - (b.length - hi))
  const mid = contains(cU, mU) ? cU : contains(mU, cU) ? mU : [...cU, ...mU]
  return join(b.slice(0, lo), mid, b.slice(hi))
}

/** The change from a to b as one splice, in UTF-16 units (a text field's caret and selection). */
function textSplice(a: string, b: string): { at: number; del: number; ins: string } {
  let p = 0
  while (p < a.length && p < b.length && a.charCodeAt(p) === b.charCodeAt(p)) p++
  let q = 0
  while (q < a.length - p && q < b.length - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++
  return { at: p, del: a.length - q - p, ins: b.slice(p, b.length - q) }
}

/** Where a caret at `at` in a goes once a became b. */
function mapCaret(a: string, b: string, at: number): number {
  const s = textSplice(a, b)
  if (at <= s.at) return at
  if (at >= s.at + s.del) return at + s.ins.length - s.del
  return s.at + s.ins.length
}

export { mapCaret, merge3, textSplice }
