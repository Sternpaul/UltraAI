// Golden note presets: which notes score double.  Works on syllables (a note plus its "~"
// continuation notes), keeps freestyle/rap notes as they are, and marks the same syllables in
// every repeat of a line.
import { isCont, lineText } from "./model.js";

export const PRESETS = [
  ["hard", "Hard jumps", "notes reached by a big pitch jump – the hard-to-hit spots"],
  ["held", "Big held notes", "long, strong notes in repeated lines (the chorus “whoaaa”s)"],
  ["high", "Highest notes", "the top of the song's range (e.g. the octave-up last chorus)"],
  ["mix", "Mix", "a bit of everything above"],
  ["none", "None", "no golden notes"],
];

function groups(lines) {
  const out = [];
  lines.forEach((ln, li) => {
    let g = null;
    ln.notes.forEach((n, ni) => {
      if (g && isCont(n)) { g.notes.push(n); return; }
      g = { li, ni, notes: [n] };
      out.push(g);
    });
  });
  for (const g of out) {
    g.start = g.notes[0].start;
    g.end = g.notes[g.notes.length - 1].end;
    g.dur = g.end - g.start;
    g.pitch = Math.max(...g.notes.map(n => n.pitch));
    g.free = g.notes.every(n => n.kind === "F" || n.kind === "R" || n.kind === "G");
  }
  return out;
}

const fold = (p, ref) => { while (p - ref > 6) p -= 12; while (ref - p > 6) p += 12; return p; };

function energy(editor, a, b) {
  const pk = editor?.peaks, hop = editor?.peaks_hop;
  if (!pk?.length) return 0.5;
  let s = 0, c = 0;
  for (let i = Math.floor(a / hop); i < Math.min(pk.length, Math.ceil(b / hop)); i++) { s += pk[i]; c++; }
  return c ? s / c / 255 : 0;
}

function lineKey(ln) { return lineText(ln).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim(); }

/** Re-mark golden notes for the whole song. share: fraction of notes (default 4 %). */
export function applyPreset(lines, preset, editor, share = 0.04) {
  const gs = groups(lines);
  for (const g of gs) for (const n of g.notes) if (n.kind === "*") n.kind = ":";
  if (preset === "none" || !gs.length) return 0;
  const counts = new Map();
  for (const ln of lines) { const k = lineKey(ln); counts.set(k, (counts.get(k) || 0) + 1); }
  const pitches = gs.map(g => g.pitch).sort((a, b) => a - b);
  const p90 = pitches[Math.floor(0.9 * (pitches.length - 1))];
  const byLine = new Map();
  for (const g of gs) { if (!byLine.has(g.li)) byLine.set(g.li, []); byLine.get(g.li).push(g); }
  const score = { hard: new Map(), held: new Map(), high: new Map() };
  for (const [li, row] of byLine) {
    const med = row.map(g => g.pitch).sort((a, b) => a - b)[row.length >> 1];
    const repeated = (counts.get(lineKey(lines[li])) || 0) > 1;
    row.forEach((g, k) => {
      if (g.free) return;
      let jump = 0;
      for (const j of [k - 1, k + 1]) {
        const o = row[j];
        if (!o || (j > k ? o.start - g.end : g.start - o.end) > 0.6) continue;
        let d = Math.abs(g.pitch - o.pitch);
        if (d >= 11 && d <= 13) d = Math.abs(d - 12);
        jump = Math.max(jump, d);
      }
      if (jump >= 4 && g.dur >= 0.3) score.hard.set(g, jump + 0.5 * Math.abs(fold(g.pitch, med) - med));
      if (repeated && g.dur >= 0.5) score.held.set(g, g.dur * (0.5 + energy(editor, g.start, g.end)));
      if (g.pitch >= p90 && g.dur >= 0.25) score.high.set(g, (g.pitch - p90 + 1) * Math.min(g.dur, 1.5));
    });
  }
  let final;
  if (preset === "mix") {
    final = new Map();
    for (const m of Object.values(score)) {
      const mx = Math.max(1e-9, ...m.values());
      for (const [g, v] of m) final.set(g, (final.get(g) || 0) + v / mx);
    }
  } else final = score[preset] || new Map();
  const total = gs.reduce((s, g) => s + g.notes.length, 0);
  const budget = Math.max(1, Math.round(share * total));
  const chosen = new Set();
  let used = 0;
  for (const [g] of [...final].sort((a, b) => b[1] - a[1])) {
    if (used >= budget) break;
    chosen.add(g); used += g.notes.length;
  }
  // the same syllables in every repeat of a line
  const byKey = new Map();
  lines.forEach((ln, li) => { const k = `${lineKey(ln)}|${ln.notes.length}`; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(li); });
  for (const g of [...chosen]) {
    const ln = lines[g.li];
    for (const other of byKey.get(`${lineKey(ln)}|${ln.notes.length}`) || []) {
      const h = gs.find(x => x.li === other && x.ni === g.ni);
      if (h && !h.free) chosen.add(h);
    }
  }
  for (const g of chosen) for (const n of g.notes) if (n.kind === ":") n.kind = "*";
  return chosen.size;
}

// ---------------------------------------------------------------- persisted state
// The per-song golden setting: { preset: PRESETS id | "custom" | "", share: fraction }.
// "" = nothing chosen yet, "custom" = the user toggled notes by hand (share kept).

export const DEFAULT_GOLDEN = { preset: "", share: 0.04 };
export const SHARE_MAX = 0.5;

const presetIds = () => new Set(PRESETS.map(p => p[0]));

function validPreset(p) { return p === "" || p === "custom" || presetIds().has(p); }

/** In-range share as-is, out-of-range clamped, nonsense -> null. */
function clampShare(s) { return Number.isFinite(s) && s > 0 ? Math.min(s, SHARE_MAX) : null; }

/** Only a share the server would have accepted; anything else -> null. */
function saneShare(s) { return Number.isFinite(s) && s > 0 && s <= SHARE_MAX ? s : null; }

/** Coerce anything (e.g. the server's GET /doc payload) into a well-formed golden state. */
export function normalizeGolden(g) {
  const preset = typeof g?.preset === "string" && validPreset(g.preset) ? g.preset : DEFAULT_GOLDEN.preset;
  const share = saneShare(Number(g?.share)) ?? DEFAULT_GOLDEN.share;
  return { preset, share };
}

/** Pure state transition for the golden control.
 *  action {type:"preset", preset, share} -> apply a preset (invalid preset ignored, share kept on bad share)
 *  action {type:"toggle"}                  -> a note was toggled by hand: preset becomes "custom", share kept. */
export function nextGoldenState(current, action) {
  const cur = normalizeGolden(current);
  if (!action || typeof action !== "object") return cur;
  if (action.type === "preset") {
    if (!validPreset(action.preset)) return cur;               // invalid preset ignored
    const share = clampShare(Number(action.share)) ?? cur.share;
    return { preset: action.preset, share };
  }
  if (action.type === "toggle") return { preset: "custom", share: cur.share };
  return cur;
}

/** The golden state to show on editor load: the saved one, but a song whose txt already
 *  has hand-marked golden notes and no saved preset yet is "custom", not "" — otherwise the
 *  toolbar would claim "★ –" while the song visibly has golden notes. */
export function deriveGolden(saved, lines) {
  const g = normalizeGolden(saved);
  if (g.preset === "" && (lines || []).some(ln => ln.notes.some(n => n.kind === "*"))) {
    return { preset: "custom", share: g.share };
  }
  return g;
}

/** The visible label next to the toolbar select: "★ Hard jumps · 4 %", "★ custom",
 *  or "★ None" (the share is meaningless when no notes are golden). */
export function goldenLabel(g) {
  const s = normalizeGolden(g);
  if (s.preset === "custom") return "★ custom";
  if (!s.preset) return "★ –";
  const label = PRESETS.find(p => p[0] === s.preset)?.[1] ?? s.preset;
  if (s.preset === "none") return `★ ${label}`;
  return `★ ${label} · ${(s.share * 100).toFixed(0)}%`;
}
