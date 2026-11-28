// Song document operations (times in seconds; pitch = txt value, semitones relative to C4).

export const MIN_NOTE = 0.04;

export function flatten(lines) {
  const out = [];
  lines.forEach((ln, li) => ln.notes.forEach((n, ni) => out.push({ n, li, ni })));
  return out;
}

export function isCont(n) { return n.text.trim().startsWith("~"); }

/** Display text of a note (a "~" continuation shows nothing but its spacing). */
export function shown(n) {
  if (!isCont(n)) return n.text;
  const lead = n.text.match(/^\s*/)[0], trail = n.text.match(/\s*$/)[0];
  return lead + n.text.trim().slice(1) + trail;
}

export function lineText(line) { return line.notes.map(shown).join("").replace(/\s+/g, " ").trim(); }

export function lineStart(line) { return line.notes.length ? line.notes[0].start : 0; }
export function lineEnd(line) { return line.notes.reduce((m, n) => Math.max(m, n.end), 0); }

/** "Re|lease my bo|dy" for the line editor ("~" notes are melisma, not syllables). */
export function lineToEditText(line) {
  let out = "";
  line.notes.forEach((n, k) => {
    if (isCont(n)) { out += n.text.trim().slice(1) ? n.text.trim().slice(1) : ""; if (/\s$/.test(n.text)) out += " "; return; }
    const t = n.text;
    const startsWord = k === 0 || /^\s/.test(t) || /\s$/.test(line.notes[k - 1].text);
    if (!startsWord && out && !/\s$/.test(out)) out += "|";
    out += t.trim();
    if (/\s$/.test(t)) out += " ";
  });
  return out.replace(/\s+/g, " ").trim();
}

/** Parse "Re|lease my bo|dy" -> ["Re", "lease ", "my ", "bo", "dy "] (trailing space ends a word). */
export function parseEditText(text) {
  const out = [];
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    const parts = word.split("|").filter(Boolean);
    parts.forEach((p, k) => out.push(p + (k === parts.length - 1 ? " " : "")));
  }
  return out;
}

/**
 * Apply edited text to a line.  Same number of syllables: only the texts change.
 * Otherwise the syllables are re-timed over the sung parts of the old notes (weighted by
 * length) and their pitch taken from the singer's curve where possible.
 */
export function applyLineText(line, text, pitchAt) {
  const syl = parseEditText(text);
  if (!syl.length) return false;
  const real = line.notes.filter(n => !isCont(n));
  if (syl.length === real.length) {
    real.forEach((n, k) => { n.text = syl[k]; });
    return true;
  }
  const spans = line.notes.map(n => [n.start, n.end]);
  const total = spans.reduce((s, [a, b]) => s + (b - a), 0);
  const weights = syl.map(s => Math.max(1, s.trim().replace(/[^\p{L}\p{N}]/gu, "").length));
  const wsum = weights.reduce((a, b) => a + b, 0);
  const at = x => { // sung-time offset -> absolute time
    for (const [a, b] of spans) { if (x <= b - a) return a + x; x -= b - a; }
    return spans[spans.length - 1][1];
  };
  const notes = [];
  let acc = 0;
  syl.forEach((s, k) => {
    const a = at(acc), b = at(acc + total * weights[k] / wsum);
    acc += total * weights[k] / wsum;
    const old = line.notes.find(n => n.start <= (a + b) / 2 && n.end >= (a + b) / 2) || line.notes[0];
    const p = pitchAt ? pitchAt(a, Math.max(a + MIN_NOTE, b), old.pitch) : old.pitch;
    notes.push({ start: a, end: Math.max(a + MIN_NOTE, b - 0.01), pitch: p, text: s, kind: old.kind === "*" ? ":" : old.kind });
  });
  line.notes = notes;
  return true;
}

/**
 * Replace only the syllable texts of a line; start/end/pitch/kind of every note stay as
 * they are.  Syllables are assigned to the non-continuation notes in order; when there
 * are more syllables than notes, the extras are joined with a space onto the last note;
 * when there are fewer, the remaining notes keep their text.  Returns false on empty text.
 */
export function pasteLineText(line, text) {
  const syl = parseEditText(text);
  if (!syl.length) return false;
  const real = line.notes.filter(n => !isCont(n));
  if (!real.length) return false;
  const m = Math.min(syl.length, real.length);
  for (let k = 0; k < m; k++) real[k].text = syl[k];
  if (syl.length > real.length) {
    real[real.length - 1].text = (real[real.length - 1].text + " " + syl.slice(real.length).join(" ")).replace(/\s+/g, " ");
  }
  return true;
}

/**
 * Pure edge-drag math.  ``o`` is the dragged note's original {start, end}, ``prev``/``next``
 * the neighbouring notes' originals (or null at the song edges), ``kind`` "start" | "end",
 * ``dt`` the pointer movement in seconds.  With ``shrink`` on, dragging an edge past the
 * neighbour shrinks that neighbour (it keeps at least MIN_NOTE) and the returned
 * prevEnd/nextStart is the neighbour's new boundary; with ``shrink`` off the edge stops
 * at the neighbour.  Always recompute from the originals, never from the last move.
 */
export function edgeDrag(o, prev, next, kind, dt, shrink) {
  if (kind === "start") {
    let start = o.start + dt, prevEnd = null;
    if (shrink && prev && start < prev.end) {
      start = Math.max(prev.start + MIN_NOTE, start);   // the neighbour keeps MIN_NOTE
      prevEnd = start;
    } else {
      start = Math.max(prev ? prev.end : 0, start);     // stop at the neighbour
    }
    start = Math.min(o.end - MIN_NOTE, start);
    if (prevEnd !== null) prevEnd = start;
    return { start, end: o.end, prevEnd, nextStart: null };
  }
  let end = o.end + dt, nextStart = null;
  if (shrink && next && end > next.start) {
    end = Math.min(next.end - MIN_NOTE, end);           // the neighbour keeps MIN_NOTE
    nextStart = end;
  } else {
    end = Math.min(next ? next.start : Infinity, end);  // stop at the neighbour
  }
  end = Math.max(o.start + MIN_NOTE, end);
  if (nextStart !== null) nextStart = end;
  return { start: o.start, end, prevEnd: null, nextStart };
}

// ---------------------------------------------------------------- editor prefs (localStorage)
// Small per-browser prefs of the editor, stored as JSON under "ultraai.prefs.v1".
// Storage is injectable so the module stays unit-testable under node.

export const PREFS_KEY = "ultraai.prefs.v1"; // gitleaks:allow (a localStorage key name, not a secret)

export const DEFAULT_PREFS = { shrinkNeighbor: true };

export function normalizePrefs(p) {
  const out = { ...DEFAULT_PREFS };
  if (p && typeof p === "object" && !Array.isArray(p)) {
    if (typeof p.shrinkNeighbor === "boolean") out.shrinkNeighbor = p.shrinkNeighbor;
  }
  return out;
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadPrefs(storage = defaultStorage()) {
  let raw = null;
  try { raw = storage?.getItem(PREFS_KEY); } catch { return { ...DEFAULT_PREFS }; }
  if (!raw) return { ...DEFAULT_PREFS };
  try { return normalizePrefs(JSON.parse(raw)); } catch { return { ...DEFAULT_PREFS }; }
}

export function savePrefs(prefs, storage = defaultStorage()) {
  try { storage?.setItem(PREFS_KEY, JSON.stringify(normalizePrefs(prefs))); } catch { /* no storage */ }
}

/** Lines with the same words (case/punctuation ignored) as ``line``, except itself. */
export function repeatsOf(lines, line) {
  const key = l => lineText(l).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
  const k = key(line);
  return k ? lines.filter(l => l !== line && key(l) === k) : [];
}

/** Copy pitches and note kinds (golden, freestyle...) to the repeats; timing stays.
 *  Returns [updated, skipped] (skipped: different number of notes). */
export function lineAt(lines, t) {
  return lines.find(l => l.notes.length && lineStart(l) <= t + 0.05 && lineEnd(l) >= t - 0.05) ?? null;
}

/** Pitch and kind of every note of ``src`` onto ``dst`` (same number of notes; timing stays). */
export function copyLineNotes(src, dst) {
  if (src.notes.length === dst.notes.length) {
    dst.notes.forEach((n, k) => { n.pitch = src.notes[k].pitch; n.kind = src.notes[k].kind; });
    return true;
  }
  return false;
}

export function copyToRepeats(lines, line) {
  let done = 0, skipped = 0;
  for (const other of repeatsOf(lines, line)) {
    if (other.notes.length !== line.notes.length) { skipped++; continue; }
    other.notes.forEach((n, k) => { n.pitch = line.notes[k].pitch; n.kind = line.notes[k].kind; });
    done++;
  }
  return [done, skipped];
}

/** Keep notes sorted, non-overlapping where they were, breaks between lines. */
export function normalize(lines) {
  for (const ln of lines) ln.notes.sort((a, b) => a.start - b.start);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i], nxt = lines[i + 1];
    if (!ln.notes.length) continue;
    if (!nxt || !nxt.notes.length) { if (ln.break !== null && ln.break !== undefined) ln.break = Math.max(ln.break, lineEnd(ln)); continue; }
    const end = lineEnd(ln), ns = lineStart(nxt);
    if (ln.break === null || ln.break === undefined || ln.break < end - 1e-6 || ln.break > ns + 1e-6) {
      ln.break = ns >= end ? end + Math.min(0.5, (ns - end) / 2) : end;
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) if (!lines[i].notes.length) lines.splice(i, 1);
}

/** Median sung pitch (txt units) in [a, b], moved to the octave nearest ``near``. */
export function curvePitch(editor, a, b, near) {
  if (!editor?.pitch?.length) return near;
  const hop = editor.pitch_hop;
  const vals = [];
  for (let i = Math.max(0, Math.floor(a / hop)); i <= Math.min(editor.pitch.length - 1, Math.ceil(b / hop)); i++) {
    const v = editor.pitch[i];
    if (v !== null && v !== undefined) vals.push(v);
  }
  if (vals.length < 2) return near;
  vals.sort((x, y) => x - y);
  let p = Math.round(vals[vals.length >> 1]) - 60;
  while (p - near > 6) p -= 12;
  while (near - p > 6) p += 12;
  return p;
}

/** Octave shift (multiple of 12) between the singer's curve and the notes, for drawing. */
export function curveOffset(editor, lines) {
  if (!editor?.pitch?.length) return 0;
  const d = [];
  for (const ln of lines) for (const n of ln.notes) {
    const i = Math.round((n.start + n.end) / 2 / editor.pitch_hop);
    const v = editor.pitch[i];
    if (v !== null && v !== undefined) d.push(v - 60 - n.pitch);
  }
  if (!d.length) return 0;
  d.sort((x, y) => x - y);
  return -12 * Math.round(d[d.length >> 1] / 12);
}
