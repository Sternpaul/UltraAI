// node --test ultraai/studio/web/editor.test.mjs — pure logic split out of the
// editor module: the validator-issue mapping (with its dismissal persistence) and
// the static help rows of the settings dialog. api.js reads a meta tag at import
// time, so a minimal document stub goes in before the import; no other browser
// API is touched by anything tested here.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.document = { querySelector: () => null };

const { validateIssuesOf, staticHelpRows, helpKeys } = await import("./editor.js");
const { setBinding } = await import("./keys.js");

// ---- validator problems -> jump-to issues (validateIssuesOf) --------------------------

const doc = {
  bpm: 300, gap_ms: 0,
  voices: [{ voice: 1, lines: [
    { notes: [{ start: 0, end: 0.2, pitch: 0, text: "la ", kind: ":" }] },
    { notes: [{ start: 1, end: 1.2, pitch: 0, text: "la ", kind: ":" }] },
  ] }],
};
const problems = [
  { code: "MISSING_TITLE", voice: 1, line: 0, beat: 10, level: "warn", message: "no title" },
  { code: "EMPTY_LINE", voice: 1, line: 1, beat: null, level: "error", message: "line is empty" },
];

test("validator problems map to jump-to issues with stable keys", () => {
  const issues = validateIssuesOf(problems, doc);
  assert.deepEqual(issues.map(i => i.key), ["validate-MISSING_TITLE-1-0-10", "validate-EMPTY_LINE-1-1--1"]);
  assert.equal(issues[0].start, 10 * (60 / (4 * 300)));  // beats -> seconds via the song's BPM/GAP
  assert.equal(issues[0].text, "no title");
  assert.equal(issues.every(i => !i.dismissed), true);
});

test("a dismissed validator warning stays dismissed across a save/revalidate round", () => {
  const first = validateIssuesOf(problems, doc)[0];
  const dismissed = new Set([first.key]);  // what dismiss() adds and the server persists
  // the next PUT /doc response maps the same problem_details through the grown set
  const afterSave = validateIssuesOf(problems, doc, dismissed);
  assert.equal(afterSave[0].dismissed, true);   // stays in "Marked OK", not open
  assert.equal(afterSave[1].dismissed, false);  // undismissed issues are unaffected
  // GET /doc after a reload sends the persisted keys back; still dismissed
  const afterReload = validateIssuesOf(problems, doc, new Set([...dismissed]));
  assert.equal(afterReload[0].dismissed, true);
});

// ---- static help rows of the settings/help dialog ------------------------------------

test("the help dialog documents the Ctrl+wheel zoom row again", () => {
  const rows = staticHelpRows();
  const zoom = rows.find(([k]) => k.startsWith("Ctrl+wheel"));
  assert.deepEqual(zoom, ["Ctrl+wheel, {zoomIn} / {zoomOut}", "Zoom"]);
  // rows that only name bound actions are the remappable action rows, not static ones
  assert.equal(rows.some(([k]) => k === "{play}"), false);
  // plain interaction rows stay listed
  assert.equal(rows.some(([k]) => k === "Click"), true);
});

test("static help rows show the current keybinds, including remapped ones", () => {
  assert.equal(helpKeys("Ctrl+wheel, {zoomIn} / {zoomOut}"), "Ctrl+wheel, + / -");
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  try {
    assert.equal(setBinding("zoomIn", "9"), null);
    assert.equal(helpKeys("Ctrl+wheel, {zoomIn} / {zoomOut}"), "Ctrl+wheel, 9 / -");
  } finally {
    delete globalThis.localStorage;
  }
});
