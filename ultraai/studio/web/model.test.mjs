// node --test ultraai/studio/web/model.test.mjs — pure logic of model.js (no DOM needed):
// edgeDrag (edge-drag with/without shrinking the neighbour), pasteLineText, prefs store.
import test from "node:test";
import assert from "node:assert/strict";

import {
  MIN_NOTE, edgeDrag, pasteLineText, parseEditText, lineToEditText,
  PREFS_KEY, DEFAULT_PREFS, normalizePrefs, loadPrefs, savePrefs,
} from "./model.js";

const note = (start, end, text = "la ", kind = ":", pitch = 0) => ({ start, end, pitch, text, kind });
const lineOf = (...notes) => ({ notes, break: null });

// ---- edgeDrag -----------------------------------------------------------------------

test("edgeDrag end, shrink off: stops at the next note (previous clamp behaviour)", () => {
  const o = { start: 1, end: 1.2 }, next = { start: 1.3, end: 1.5 };
  const r = edgeDrag(o, null, next, "end", 0.5, false);
  assert.equal(r.start, 1);
  assert.equal(r.end, 1.3);          // clamped at next.start
  assert.equal(r.nextStart, null);   // neighbour untouched
  assert.equal(r.prevEnd, null);
});

test("edgeDrag start, shrink off: stops at the previous note's end", () => {
  const o = { start: 1, end: 1.2 }, prev = { start: 0.8, end: 1.0 };
  const r = edgeDrag(o, prev, null, "start", -0.5, false);
  assert.equal(r.start, 1.0);        // clamped at prev.end
  assert.equal(r.end, 1.2);
  assert.equal(r.prevEnd, null);
});

test("edgeDrag end, shrink on: dragging past next.start shrinks the neighbour", () => {
  const o = { start: 1, end: 1.2 }, next = { start: 1.3, end: 2.0 };
  const r = edgeDrag(o, null, next, "end", 0.5, true);
  assert.equal(r.end, 1.7);          // o.end + dt, past next.start
  assert.equal(r.nextStart, 1.7);    // the neighbour now starts where the note ends
  assert.equal(r.start, 1);
});

test("edgeDrag start, shrink on: dragging before prev.end shrinks the neighbour", () => {
  const o = { start: 1, end: 1.2 }, prev = { start: 0.8, end: 1.0 };
  const r = edgeDrag(o, prev, null, "start", -0.5, true);
  assert.ok(Math.abs(r.start - (0.8 + MIN_NOTE)) < 1e-9);  // max(prev.start + MIN_NOTE, o.start + dt)
  assert.equal(r.prevEnd, r.start);  // the neighbour now ends where the note starts
  assert.equal(r.end, 1.2);
});

test("edgeDrag: the neighbour keeps at least MIN_NOTE when shrunk", () => {
  const o = { start: 1, end: 1.2 }, next = { start: 1.3, end: 1.5 };
  const r = edgeDrag(o, null, next, "end", 10, true);
  assert.equal(r.end, next.end - MIN_NOTE);   // 1.46, not 11
  assert.equal(r.nextStart, next.end - MIN_NOTE);
  const p = { start: 0.8, end: 1.0 };
  const r2 = edgeDrag(o, p, null, "start", -10, true);
  assert.equal(r2.start, p.start + MIN_NOTE); // 0.84
  assert.equal(r2.prevEnd, p.start + MIN_NOTE);
});

test("edgeDrag: the dragged note itself keeps MIN_NOTE", () => {
  const o = { start: 1, end: 1.2 };
  const r = edgeDrag(o, null, null, "end", -10, true);
  assert.equal(r.end, 1 + MIN_NOTE);
  const r2 = edgeDrag(o, null, null, "start", 10, true);
  assert.equal(r2.start, 1.2 - MIN_NOTE);
});

test("edgeDrag: no neighbour (song edge) — shrink has nothing to shrink", () => {
  const o = { start: 1, end: 1.2 };
  const r = edgeDrag(o, null, null, "end", 0.5, true);
  assert.deepEqual(r, { start: 1, end: 1.7, prevEnd: null, nextStart: null });
  const r2 = edgeDrag(o, null, null, "start", -2, true);
  assert.deepEqual(r2, { start: 0, end: 1.2, prevEnd: null, nextStart: null });
});

test("edgeDrag is pure: recomputing from the same originals gives the same result", () => {
  const o = { start: 1, end: 1.2 }, next = { start: 1.3, end: 1.5 };
  const a = edgeDrag(o, null, next, "end", 0.5, true);
  const b = edgeDrag(o, null, next, "end", 0.5, true);
  assert.deepEqual(a, b);
  assert.notEqual(a, o);  // no mutation of the inputs
  assert.deepEqual(o, { start: 1, end: 1.2 });
});

// ---- pasteLineText ------------------------------------------------------------------

test("pasteLineText: equal syllable count replaces only the texts", () => {
  const line = lineOf(note(0, 0.2, "old "), note(0.2, 0.4, "words ", "*", 5), note(0.4, 0.6, "~x "));
  assert.equal(pasteLineText(line, "new words here"), true);
  assert.equal(line.notes[0].text, "new ");
  assert.equal(line.notes[1].text, "words here ");  // extras joined onto the last real note
  assert.equal(line.notes[2].text, "~x ");           // continuation untouched
  // start/end/pitch/kind never touched
  assert.deepEqual(line.notes.map(n => [n.start, n.end, n.pitch, n.kind]),
    [[0, 0.2, 0, ":"], [0.2, 0.4, 5, "*"], [0.4, 0.6, 0, ":"]]);
});

test("pasteLineText: exactly as many syllables as real notes", () => {
  const line = lineOf(note(0, 0.2, "a "), note(0.2, 0.4, "b "), note(0.4, 0.6, "c "));
  assert.equal(pasteLineText(line, "x y z"), true);
  assert.deepEqual(line.notes.map(n => n.text), ["x ", "y ", "z "]);
});

test("pasteLineText: more syllables than notes — extras joined with a space onto the last note", () => {
  const line = lineOf(note(0, 0.2, "a "), note(0.2, 0.4, "b "));
  assert.equal(pasteLineText(line, "one two three four"), true);
  assert.equal(line.notes[0].text, "one ");
  assert.equal(line.notes[1].text, "two three four ");
});

test("pasteLineText: fewer syllables than notes — remaining notes keep their text", () => {
  const line = lineOf(note(0, 0.2, "keep "), note(0.2, 0.4, "me "), note(0.4, 0.6, "too "));
  assert.equal(pasteLineText(line, "only one"), true);
  assert.equal(line.notes[0].text, "only ");
  assert.equal(line.notes[1].text, "one ");
  assert.equal(line.notes[2].text, "too ");  // untouched
});

test("pasteLineText: syllables with | split inside a word", () => {
  const line = lineOf(note(0, 0.2, "x "), note(0.2, 0.4, "y "));
  assert.equal(pasteLineText(line, "Re|lease"), true);
  assert.equal(line.notes[0].text, "Re");
  assert.equal(line.notes[1].text, "lease ");
});

test("pasteLineText: empty text returns false and changes nothing", () => {
  const line = lineOf(note(0, 0.2, "a "));
  const before = JSON.stringify(line);
  assert.equal(pasteLineText(line, "   "), false);
  assert.equal(pasteLineText(line, ""), false);
  assert.equal(JSON.stringify(line), before);
});

test("parseEditText/lineToEditText roundtrip used by pasteLineText", () => {
  assert.deepEqual(parseEditText("Re|lease my bo|dy"), ["Re", "lease ", "my ", "bo", "dy "]);
  const line = lineOf(note(0, 0.2, "Re"), note(0.2, 0.4, "lease "), note(0.4, 0.6, "my "), note(0.6, 0.8, "bo"), note(0.8, 1.0, "dy "));
  assert.equal(lineToEditText(line), "Re|lease my bo|dy");
});

// ---- prefs store --------------------------------------------------------------------

function memStorage() {
  const m = new Map();
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
  };
}

test("prefs: default is shrinkNeighbor=true; roundtrip through storage", () => {
  const st = memStorage();
  assert.deepEqual(loadPrefs(st), DEFAULT_PREFS);
  assert.deepEqual(loadPrefs(st), { shrinkNeighbor: true });
  savePrefs({ shrinkNeighbor: false }, st);
  assert.deepEqual(loadPrefs(st), { shrinkNeighbor: false });
  assert.equal(JSON.parse(st.getItem(PREFS_KEY)).shrinkNeighbor, false);
  savePrefs({ shrinkNeighbor: true }, st);
  assert.deepEqual(loadPrefs(st), { shrinkNeighbor: true });
});

test("prefs: garbage in storage is repaired to the defaults", () => {
  const st = memStorage();
  st.setItem(PREFS_KEY, "not json{");
  assert.deepEqual(loadPrefs(st), DEFAULT_PREFS);
  st.setItem(PREFS_KEY, JSON.stringify([1, 2]));
  assert.deepEqual(loadPrefs(st), DEFAULT_PREFS);
  st.setItem(PREFS_KEY, JSON.stringify({ shrinkNeighbor: "yes" }));
  assert.deepEqual(loadPrefs(st), DEFAULT_PREFS);
  st.setItem(PREFS_KEY, JSON.stringify({ shrinkNeighbor: false, extra: 1 }));
  assert.deepEqual(loadPrefs(st), { shrinkNeighbor: false });
  assert.deepEqual(normalizePrefs(null), DEFAULT_PREFS);
  assert.deepEqual(normalizePrefs({ shrinkNeighbor: false }), { shrinkNeighbor: false });
});
