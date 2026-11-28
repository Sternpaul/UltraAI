// The song editor: playback, piano roll editing, line text, tap mode, issues, autosave.
import { api, fmtTime, h, hideToast, lyricsLabel, toast } from "./api.js";
import {
  MIN_NOTE, applyLineText, curveOffset, curvePitch, flatten, isCont, lineEnd, lineStart, lineText,
  lineToEditText, normalize, lineAt, copyLineNotes, edgeDrag, pasteLineText, loadPrefs, savePrefs,
} from "./model.js";
import { PRESETS, applyPreset, deriveGolden, goldenLabel, nextGoldenState } from "./golden.js";
import { lyricIssues } from "./lyricsdiff.js";
import { pitchIssues } from "./pitchcheck.js";
import { findRepeats, propagate, retimeOnto, spanOf } from "./repeats.js";
import { drawPreview } from "./preview.js";
import { Timeline, drawOverview } from "./timeline.js";
import { ACTIONS, actionById, captureProblem, eventKey, keyFor, keyLabel, resolve, reset, setBinding } from "./keys.js";

// Help rows: [key cell, description]. "{actionId}" placeholders are filled with the
// currently bound key (keyFor), so remapped keys show up in the help immediately.
const SHORTCUTS = [
  ["{play}", "Play / pause"], ["Click", "Move the playhead (empty area) / select a note"],
  ["Drag note", "Move in time and pitch"], ["Drag note edge", "Change start / end"],
  ["Drag ▼ marker", "Move a line break"], ["Drag empty area", "Select several notes"],
  ["Shift+click", "Add to selection"],
  ["Double-click empty", "Add a note"], ["{nudgeLeft} / {nudgeRight}", "Nudge selected notes 10 ms (Shift: 100 ms), else move playhead"],
  ["{transposeUp} / {transposeDown}", "Pitch ± 1 semitone (Shift: octave)"], ["{snapPitch}", "Pitch of selection = what is sung"],
  ["{editLine}", "Edit the current line's text"], ["{startTap}", "Tap mode: re-time the current line by tapping"],
  ["{split}", "Split note"], ["{merge}", "Merge note with the next"], ["{delete}", "Delete selected notes"],
  ["{normalOrNew}", "Selected notes: make normal · nothing selected: new note at the mouse (or playhead)"],
  ["Double-click note", "Edit that note's syllable (Tab: next, Shift+Tab: previous — fixed keys, like in any other text field)"],
  ["{kindGolden} / {kindFreestyle} / {kindRap}", "Golden / freestyle / rap (press again: normal)"], ["{breakLine}", "Start a new line at the selected note"],
  ["{copyRepeats}", "Copy this line's pitches and golden notes to all its repeats"],
  ["{toggleLink}", "Link repeats on/off: edits to one repeat are applied to all of them"],
  ["{joinLine}", "Join the line with the next"], ["{loop}", "Loop selection / current issue"],
  ["{source}", "Switch mix / vocals only"], ["{speedDown} / {speedUp}", "Slower / faster"], ["{issueNext} / {issuePrev}", "Next / previous issue"],
  ["Ctrl+wheel, {zoomIn} / {zoomOut}", "Zoom"], ["Wheel", "Scroll"], ["{undo} / {redo}", "Undo / redo"], ["{save}", "Save now"],
  ["{escape}", "Clear selection / leave tap mode"], ["{help}", "Open this shortcuts & settings dialog (⚙)"],
];

/** Key cell of a help row: "{actionId}" placeholders filled with the current binding. */
export const helpKeys = keys => keys.replace(/\{(\w+)\}/g, (_, a) => keyLabel(keyFor(a)));

/** The help rows listed below the remappable keys: interactions that are not just a
 *  bound key — rows whose key cell says something beyond "{actionId}" placeholders,
 *  e.g. "Click" or "Ctrl+wheel, {zoomIn} / {zoomOut}" (which stays documented and
 *  shows the current zoom keys).  Rows that only name bound actions are covered by
 *  the remappable action rows above them. */
export const staticHelpRows = () => SHORTCUTS.filter(([k]) => k.replace(/\{\w+\}/g, "").trim());

/** Validator problems of the saved txt (GET /doc, refreshed by PUT /doc) -> jump-to
 *  issues at the top of the Issues tab.  The server sends beats; the doc works in
 *  seconds, so convert with the song's own BPM/GAP (same as beat_to_seconds) for
 *  jump-to and fmtTime.  dismissedKeys (persisted server-side via the dismiss
 *  endpoint) keeps warnings the user marked "✓ OK" dismissed across saves and
 *  reloads, exactly like the live lyrics/pitch issues. */
export function validateIssuesOf(list, doc, dismissedKeys = new Set()) {
  const spb = 60 / (4 * (doc.bpm || 300)), gapS = (doc.gap_ms || 0) / 1000;
  return (list || []).map(p => {
    const v = doc.voices.find(x => x.voice === (p.voice ?? 1)) ?? doc.voices[0];
    const ln = p.line != null && v ? v.lines[p.line] : null;
    const start = p.beat != null ? gapS + p.beat * spb : (ln ? lineStart(ln) : 0);
    const end = p.beat != null ? start + spb : (ln ? Math.max(lineEnd(ln), start + 1) : start + 1);
    const key = `validate-${p.code}-${p.voice ?? 0}-${p.line ?? -1}-${p.beat ?? -1}`;
    return {
      key,
      kind: "validate", code: p.code, level: p.level, risk: p.level === "error" ? 1 : 0.7,
      text: p.message, start, end, line: p.line ?? null, voice: p.voice ?? null,
      dismissed: dismissedKeys.has(key), dismissible: false,
    };
  });
}

export async function openEditor(root, id, crumbs) {
  let data;
  try {
    [data] = await Promise.all([api(`/api/songs/${id}/doc`)]);
  } catch (e) {
    root.append(h("div", { class: "empty" }, `Cannot open this song: ${e.message}`));
    return () => {};
  }
  const info = await api(`/api/songs/${id}`);
  crumbs.replaceChildren(h("a", { href: "#/" }, "Library"), " / ", `${info.artist} – ${info.title}`);
  const editorData = data.editor ? await api(data.editor).catch(() => null) : null;

  // ---------------------------------------------------------------- state
  const doc = data.doc;
  let baseVersion = data.doc_version ?? 0;  // optimistic concurrency: PUT /doc sends this back
  // Issues are listed in song order (by start time), so you can work through them top to bottom;
  // risk is only a tiebreaker for issues at the same timestamp.
  const byTime = (a, b) => a.start - b.start || b.risk - a.risk;
  // Keys of issues the user marked "✓ OK" (persisted by the dismiss endpoint, sent
  // back by GET /doc): validator warnings stay dismissed across saves and reloads.
  const dismissedKeys = new Set(data.dismissed || []);
  let validateIssues = validateIssuesOf(data.problem_details, doc, dismissedKeys);
  const serverIssues = data.issues.map(i => ({ ...i }));
  const ed = {
    voice: 0, lines: doc.voices[0].lines, selection: new Set(), editor: editorData,
    issues: [...validateIssues, ...serverIssues].sort(byTime), extraNotes: new Set(), missingMarks: [],
    currentIssue: null, loop: null, band: null, hoverBreak: null, duration: 0, curveOffset: 0,
    pitchSpan: { lo: 0, hi: 12 },
    golden: deriveGolden(data.golden, doc.voices.flatMap(v => v.lines)),  // per-song golden-notes setting, saved with the doc
  };
  const undo = [], redo = [];
  const lyricText = data.lyrics_info?.text || null;
  function refreshLyricIssues() {  // live checks: lyrics vs song, notes vs voice
    const cur = ed.currentIssue?.key;
    const live = [...(lyricText ? lyricIssues(ed.lines, lyricText) : []), ...pitchIssues(ed.lines, ed.editor, ed.curveOffset)];
    const li = live.map(i => ({ ...i, dismissed: dismissedKeys.has(i.key) }));
    ed.issues = [...validateIssues, ...serverIssues, ...li].sort(byTime);
    ed.extraNotes = new Set(li.filter(i => i.kind === "lyrics_extra" && !i.dismissed).flatMap(i => i.notes));
    ed.missingMarks = li.filter(i => i.kind === "lyrics_missing" && !i.dismissed);
    ed.currentIssue = cur ? ed.issues.find(i => i.key === cur) ?? null : null;
  }
  let dirty = false, saving = false, saveTimer = null, saveState = "saved", tornDown = false;

  // ---------------------------------------------------------------- audio
  const mix = new Audio(data.audio ?? "");
  const voc = data.vocals ? new Audio(data.vocals) : null;
  for (const a of [mix, voc]) if (a) { a.preload = "auto"; a.preservesPitch = true; }
  let audio = mix, speed = 1;
  mix.addEventListener("loadedmetadata", () => { ed.duration = Math.max(ed.duration, mix.duration || 0); });
  const now = () => audio.currentTime || 0;
  function seek(t) { audio.currentTime = Math.max(0, Math.min(t, ed.duration || t)); render(); }
  function playing() { return !audio.paused; }
  function play() { return audio.play().catch(e => toast(`Cannot play: ${e.message}`)); }
  function togglePlay() { playing() ? audio.pause() : play(); }
  mix.addEventListener("error", () => {
    if (voc && audio === mix) { setSource(true); toast("This audio file cannot be played here – using the vocals track"); }
    else if (!voc) toast("This audio file cannot be played here");
  });
  function setSource(useVocals) {
    if (!voc) return toast("No separated vocals for this song");
    const target = useVocals ? voc : mix;
    if (target === audio) return;
    const t = now(), was = playing();
    audio.pause(); target.currentTime = t; target.playbackRate = speed; audio = target;
    if (was) play();
    srcBtn.setAttribute("aria-pressed", String(audio === voc));
  }
  function setSpeed(s) {
    speed = Math.min(1, Math.max(0.5, s));
    for (const a of [mix, voc]) if (a) a.playbackRate = speed;
    speedSel.value = String(speed);
  }

  // ---------------------------------------------------------------- layout
  const btn = (label, title, onclick, extra = {}) => h("button", { type: "button", title, "aria-label": title, onclick, ...extra }, label);
  const setTitle = (el, t) => { el.title = t; el.setAttribute("aria-label", t); };
  const keyHint = id => keyLabel(keyFor(id));  // current binding of an action, for titles/help
  const playBtn = btn("▶", "", () => togglePlay(), { class: "primary" });
  const timeEl = h("span", { class: "time" }, "0:00.00");
  const speedSel = h("select", { "aria-label": "Speed", onchange: e => setSpeed(Number(e.target.value)) },
    ...[["1", "100 %"], ["0.75", "75 %"], ["0.5", "50 %"]].map(([v, l]) => h("option", { value: v }, l)));
  const srcBtn = btn("Vocals", "", () => setSource(audio !== voc), { "aria-pressed": "false", disabled: !voc });
  let showPreview = true;
  try { showPreview = localStorage.getItem("ultraai.preview") !== "off"; } catch { /* no storage */ }
  const previewBtn = btn("Preview", "Show / hide the game preview on top", () => setPreview(!showPreview), { "aria-pressed": String(showPreview) });
  const loopBtn = btn("Loop", "", () => toggleLoop(), { "aria-pressed": "false" });
  let linkOn = false;
  try { linkOn = localStorage.getItem("ultraai.link") === "on"; } catch { /* no storage */ }
  let prefs = loadPrefs();  // editor behaviour prefs (localStorage "ultraai.prefs.v1", e.g. shrinkNeighbor)
  const linkBtn = btn("🔗 Link repeats", "", () => setLink(!linkOn), { "aria-pressed": String(linkOn) });
  const undoBtn = btn("↶", "", () => doUndo(), { disabled: true });
  const redoBtn = btn("↷", "", () => doRedo(), { disabled: true });
  const saveEl = h("span", { class: "savestate", role: "status" }, "Saved");
  const reviewedBtn = btn(info.state === "reviewed" ? "✓ Done" : "Mark as done", "Mark this song as reviewed", () => markReviewed(),
    { class: info.state === "reviewed" ? "" : "primary" });
  const goldenSel = h("select", { "aria-label": "Golden notes preset", title: "Choose where the golden notes go (whole song, undoable). The current choice is shown next to it and saved with the song.",
      onchange: e => { if (e.target.value) goldenPreset(e.target.value); } },
    h("option", { value: "" }, "★ Golden notes…"),
    ...PRESETS.map(([v, label, why]) => h("option", { value: v, title: why }, label)));
  const goldenShare = h("select", { "aria-label": "Share of golden notes", title: "How many notes are golden",
      onchange: e => goldenShareChanged(Number(e.target.value)) },
    ...[["0.02", "2 %"], ["0.04", "4 %"], ["0.06", "6 %"], ["0.08", "8 %"]].map(([v, l]) => h("option", { value: v, selected: v === "0.04" }, l)));
  const goldenLabelEl = h("span", { class: "goldenlabel", title: "Current golden-notes setting (saved with the song)" }, "");
  function updateGoldenUi() {  // the select shows the current preset; the label shows "★ <preset> · <share>%" / "★ custom"
    goldenSel.value = ed.golden.preset === "custom" ? "" : ed.golden.preset;
    const sv = String(ed.golden.share);
    if (![...goldenShare.options].some(o => o.value === sv)) {
      goldenShare.append(h("option", { value: sv }, `${(ed.golden.share * 100).toFixed(0)} %`));
    }
    goldenShare.value = sv;
    goldenLabelEl.textContent = goldenLabel(ed.golden);
  }
  updateGoldenUi();
  const voiceSel = doc.voices.length > 1 ? h("select", { "aria-label": "Singer", onchange: e => switchVoice(Number(e.target.value)) },
    ...doc.voices.map((v, k) => h("option", { value: String(k) }, `Singer ${v.voice}`))) : null;

  const textBtn = btn("Text", "", () => editLine());
  const tapBtn = btn("Tap", "", () => startTap());
  const pitchBtn = btn("Pitch ↦ voice", "", () => snapPitch());
  const splitBtn = btn("Split", "", () => splitNote());
  const mergeBtn = btn("Merge", "", () => mergeNote());
  const delBtn = btn("Delete", "", () => deleteNotes());
  const goldenBtn = btn("★", "", () => setKind("*"));
  const freeBtn = btn("F", "", () => setKind("F"));
  const rapBtn = btn("R", "", () => setKind("R"));
  const newNoteBtn = btn("+ Note", "", () => newNote());
  const copyBtn = btn("Copy to repeats", "", () => copyRepeats());
  const newLineBtn = btn("New line", "", () => breakLine());
  const joinBtn = btn("Join", "", () => joinLine());
  const keysBtn = btn("⚙", "", () => keysDialog());

  // Every UI string that shows a key goes through keyFor, so remapped keys appear on
  // hover and in the settings dialog immediately.
  function updateKeyLabels() {
    setTitle(playBtn, `Play / pause (${keyHint("play")})`);
    setTitle(srcBtn, `Hear only the separated vocals (${keyHint("source")})`);
    setTitle(loopBtn, `Loop the selection / current issue (${keyHint("loop")})`);
    setTitle(linkBtn, `Edit all repeats of a line or chorus together (${keyHint("toggleLink")})`);
    setTitle(undoBtn, `Undo (${keyHint("undo")})`);
    setTitle(redoBtn, `Redo (${keyHint("redo")})`);
    setTitle(textBtn, `Edit the line's text and syllables (${keyHint("editLine")} / double-click)`);
    setTitle(tapBtn, `Re-time the current line by tapping along (${keyHint("startTap")})`);
    setTitle(pitchBtn, `Set the selected notes to the sung pitch (${keyHint("snapPitch")})`);
    setTitle(splitBtn, `Split the selected note (${keyHint("split")})`);
    setTitle(mergeBtn, `Merge the selected note with the next (${keyHint("merge")})`);
    setTitle(delBtn, `Delete the selected notes (${keyHint("delete")})`);
    setTitle(goldenBtn, `Golden note (${keyHint("kindGolden")})`);
    setTitle(freeBtn, `Freestyle (${keyHint("kindFreestyle")})`);
    setTitle(rapBtn, `Rap (${keyHint("kindRap")})`);
    setTitle(newNoteBtn, `New note at the playhead (${keyHint("normalOrNew")}, or double-click an empty spot)`);
    setTitle(copyBtn, `Give every repeat of this line the same pitches and golden notes (${keyHint("copyRepeats")})`);
    setTitle(newLineBtn, `Start a new line at the selected note (${keyHint("breakLine")})`);
    setTitle(joinBtn, `Join the line with the next (${keyHint("joinLine")})`);
    setTitle(keysBtn, "Editor settings & shortcuts: remap the keyboard shortcuts (stored in this browser only)");
    hint.textContent = `Red areas: the machine is unsure. Orange curve: what is sung. Grey words: what speech recognition heard. Press ${keyHint("help")} for the shortcut list (same dialog as ⚙ Editor settings).`;
  }

  const toolbar = h("div", { class: "toolbar" },
    h("div", { class: "group" }, playBtn, timeEl, speedSel, srcBtn, loopBtn, previewBtn, linkBtn),
    h("div", { class: "group" }, textBtn, tapBtn, pitchBtn, splitBtn, mergeBtn, delBtn),
    h("div", { class: "group" }, goldenBtn, freeBtn, rapBtn, newNoteBtn, copyBtn, newLineBtn, joinBtn),
    h("div", { class: "group" }, goldenSel, goldenShare, goldenLabelEl),
    h("div", { class: "group" }, undoBtn, redoBtn, voiceSel),
    h("span", { class: "spacer" }),
    h("div", { class: "group" }, saveEl, btn("USDB", "The txt ready for uploading to USDB (with the YouTube and cover links)", () => usdbDialog()),
      reviewedBtn, keysBtn));

  const pvCanvas = h("canvas", { "aria-label": "Game preview" });
  const tlCanvas = h("canvas", { role: "application", "aria-label": "Notes timeline. Use the lines list for text." });
  const ovCanvas = h("canvas", { "aria-hidden": "true" });
  const preview = h("div", { class: "preview", hidden: !showPreview }, pvCanvas);
  function setPreview(on) {
    showPreview = on;
    preview.hidden = !on;
    previewBtn.setAttribute("aria-pressed", String(on));
    try { localStorage.setItem("ultraai.preview", on ? "on" : "off"); } catch { /* no storage */ }
    render();
  }
  const timelineEl = h("div", { class: "timeline" }, tlCanvas);
  const overview = h("div", { class: "overview", title: "Whole song – click to jump" }, ovCanvas);
  const hint = h("div", { class: "hint" }, "");
  updateKeyLabels();

  const issueTab = h("button", { type: "button", role: "tab", "aria-selected": "true", onclick: () => showTab("issues") }, "Issues");
  const lineTab = h("button", { type: "button", role: "tab", "aria-selected": "false", onclick: () => showTab("lines") }, "Lines");
  const repTab = h("button", { type: "button", role: "tab", "aria-selected": "false", onclick: () => showTab("repeats") }, "Repeats");
  const repList = h("div", { class: "panel", role: "tabpanel", hidden: true });
  const issueHead = h("div", { class: "panel-head" });
  const issueList = h("div", { class: "panel", role: "tabpanel" });
  const lineList = h("div", { class: "panel", role: "tabpanel", hidden: true });
  const li = data.lyrics_info || {};
  const lyrInfo = h("div", { class: "lyrinfo" + (li.source === "yt" ? " warn" : ""), title: li.structure_text || "" },
    lyricsLabel(li, data.lyrics_source) || "lyrics: unknown",
    li.structure_text ? h("div", { class: "muted" }, li.structure_text) : null);
  const side = h("aside", { class: "side" }, lyrInfo, h("div", { class: "tabs", role: "tablist" }, issueTab, lineTab, repTab), issueHead, issueList, lineList, repList, hint);

  const shell = h("div", { class: "editor" }, toolbar, preview, timelineEl, overview, side);
  root.append(shell);
  const tl = new Timeline(tlCanvas, ed);

  // ---------------------------------------------------------------- derived data
  function refreshDerived() {
    ed.lines = doc.voices[ed.voice].lines;
    const ps = ed.lines.flatMap(l => l.notes.map(n => n.pitch));
    ed.pitchSpan = ps.length ? { lo: Math.min(...ps), hi: Math.max(...ps) } : { lo: 0, hi: 12 };
    ed.curveOffset = curveOffset(ed.editor, ed.lines);
    const last = ed.lines.reduce((m, l) => Math.max(m, lineEnd(l)), 0);
    ed.duration = Math.max(ed.duration, last + 2, mix.duration || 0);
  }
  refreshDerived();
  function switchVoice(k) { ed.voice = k; ed.selection.clear(); refreshDerived(); renderLines(); render(); }

  // ---------------------------------------------------------------- edits
  function snapshot() { return structuredClone(doc.voices); }
  function remember() {
    undo.push(snapshot()); if (undo.length > 300) undo.shift();
    redo.length = 0; updateUndo();
  }
  function restore(state) {
    const selIdx = selectedIdx();
    doc.voices = state; refreshDerived(); reselect(selIdx); changed(false);
  }
  function doUndo() { if (!undo.length) return; redo.push(snapshot()); restore(undo.pop()); updateUndo(); }
  function doRedo() { if (!redo.length) return; undo.push(snapshot()); restore(redo.pop()); updateUndo(); }
  function updateUndo() { undoBtn.disabled = !undo.length; redoBtn.disabled = !redo.length; }
  function selectedIdx() { return flatten(ed.lines).filter(x => ed.selection.has(x.n)).map(x => [x.li, x.ni]); }
  function reselect(idx) {
    ed.selection.clear();
    for (const [li, ni] of idx) { const n = ed.lines[li]?.notes[ni]; if (n) ed.selection.add(n); }
  }
  let rep = { groups: [], byLine: new Map(), sections: [] };
  function refreshRepeats() { rep = findRepeats(ed.lines); renderRepeats(); updateLinkSpans(); }
  function setLink(on) {
    linkOn = on;
    linkBtn.setAttribute("aria-pressed", String(on));
    try { localStorage.setItem("ultraai.link", on ? "on" : "off"); } catch { /* no storage */ }
    updateLinkSpans();
    toast(on ? `Repeats linked – ${rep.groups.length} repeated line${rep.groups.length === 1 ? "" : "s"}; edits apply to all copies` : "Repeats unlinked");
    render();
  }
  function updateLinkSpans() {  // the other copies of the current line, highlighted while linked
    ed.linkSpans = [];
    if (!linkOn) return;
    const g = rep.byLine.get(currentLineIndex());
    if (g) ed.linkSpans = g.lines.map(i => spanOf(ed.lines, i));
  }
  function changed(record = true) {
    if (record && linkOn && undo.length) {
      const prev = undo[undo.length - 1][ed.voice]?.lines;
      if (prev) {
        const r = propagate(prev, ed.lines, rep);
        if (r.skipped) toast(`Applied to ${r.applied} repeat${r.applied === 1 ? "" : "s"}; ${r.skipped} similar line${r.skipped === 1 ? "" : "s"} skipped (different syllables)`);
      }
    }
    normalize(ed.lines);
    refreshDerived();
    refreshLyricIssues();
    renderIssues();
    dirty = true;
    setSave("unsaved");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 1200);
    renderLines(); refreshRepeats(); render();
  }
  function selected() { return flatten(ed.lines).filter(x => ed.selection.has(x.n)); }
  function needSel() { const s = selected(); if (!s.length) toast("Select a note first (click it)"); return s; }

  function currentLineIndex() {
    const s = selected();
    if (s.length) return s[0].li;
    const t = now();
    let best = 0;
    ed.lines.forEach((ln, i) => { if (ln.notes.length && lineStart(ln) <= t + 0.3) best = i; });
    return best;
  }

  function nudge(dt) {
    const s = selected(); if (!s.length) return seek(now() + dt * 10);
    remember();
    const d = clampShift(dt);
    for (const { n } of s) { n.start += d; n.end += d; }
    changed();
  }
  function clampShift(dt) {
    const flat = flatten(ed.lines);
    let lo = -Infinity, hi = Infinity;
    flat.forEach((x, k) => {
      if (!ed.selection.has(x.n)) return;
      const prev = flat.slice(0, k).reverse().find(y => !ed.selection.has(y.n));
      const next = flat.slice(k + 1).find(y => !ed.selection.has(y.n));
      lo = Math.max(lo, (prev ? prev.n.end : 0) - x.n.start);
      if (next) hi = Math.min(hi, next.n.start - x.n.end);
    });
    return Math.min(hi, Math.max(lo, dt));
  }
  function transpose(dp) {
    const s = needSel(); if (!s.length) return;
    remember(); for (const { n } of s) n.pitch += dp; changed();
  }
  function snapPitch() {
    const s = needSel(); if (!s.length) return;
    if (!ed.editor?.pitch) return toast("No pitch curve for this song");
    remember();
    for (const { n } of s) n.pitch = curvePitch(ed.editor, n.start, n.end, n.pitch);
    changed();
  }
  function setKind(kind) {
    const s = needSel(); if (!s.length) return;
    const all = s.every(({ n }) => n.kind === kind);  // pressing again switches back to normal
    if (kind === "*" || s.some(({ n }) => n.kind === "*")) markGoldenCustom();  // hand-edit -> "custom"
    remember(); for (const { n } of s) n.kind = all ? ":" : kind; changed();
  }
  function setNormal() {
    const s = needSel(); if (!s.length) return;
    if (s.some(({ n }) => n.kind === "*")) markGoldenCustom();
    remember(); for (const { n } of s) n.kind = ":"; changed();
  }
  function deleteNotes() {
    const s = needSel(); if (!s.length) return;
    remember();
    for (const { n, li } of s) ed.lines[li].notes = ed.lines[li].notes.filter(x => x !== n);
    ed.selection.clear(); changed();
  }
  function splitNote() {
    const s = needSel(); if (s.length !== 1) return s.length && toast("Select one note to split");
    const { n, li } = s[0];
    const t = now() > n.start + MIN_NOTE && now() < n.end - MIN_NOTE ? now() : (n.start + n.end) / 2;
    if (t - n.start < MIN_NOTE || n.end - t < MIN_NOTE) return toast("Note too short to split");
    remember();
    const trail = /\s$/.test(n.text) ? " " : "";
    const second = { start: t, end: n.end, pitch: n.pitch, text: "~" + trail, kind: n.kind };
    n.end = t; n.text = trail ? n.text.replace(/\s+$/, "") : n.text;
    const notes = ed.lines[li].notes; notes.splice(notes.indexOf(n) + 1, 0, second);
    ed.selection.clear(); ed.selection.add(second); changed();
  }
  function mergeNote() {
    const s = needSel(); if (s.length !== 1) return s.length && toast("Select one note");
    const { n, li } = s[0];
    const notes = ed.lines[li].notes, k = notes.indexOf(n), nx = notes[k + 1];
    if (!nx) return toast("No next note in this line");
    remember();
    n.end = nx.end;
    n.text = isCont(nx) ? n.text.replace(/\s+$/, "") + nx.text.trim().slice(1) + (/\s$/.test(nx.text) ? " " : "")
      : n.text.replace(/\s+$/, "") + nx.text;
    notes.splice(k + 1, 1); changed();
  }
  function breakLine() {
    const s = needSel(); if (!s.length) return;
    const { li, n } = s[0];
    const line = ed.lines[li], k = line.notes.indexOf(n);
    if (k === 0) return toast("This note already starts its line");
    remember();
    const rest = line.notes.splice(k);
    const prevEnd = lineEnd(line);
    ed.lines.splice(li + 1, 0, { notes: rest, break: line.break });
    line.break = prevEnd + Math.min(0.3, (rest[0].start - prevEnd) / 2);
    changed();
  }
  function goldenPreset(preset, share = Number(goldenShare.value)) {
    remember();
    const n = applyPreset(ed.lines, preset, ed.editor, share);
    ed.golden = nextGoldenState(ed.golden, { type: "preset", preset, share });  // persisted with the next save
    updateGoldenUi();
    changed(false);
    const label = PRESETS.find(p => p[0] === preset)?.[1] ?? preset;
    toast(preset === "none" ? "Golden notes removed" : `Golden notes: ${label} – ${n} syllable${n === 1 ? "" : "s"}`);
  }
  function goldenShareChanged(share) {
    if (ed.golden.preset && ed.golden.preset !== "custom") {
      goldenPreset(ed.golden.preset, share);  // re-apply the current preset with the new share
    } else {
      ed.golden = nextGoldenState(ed.golden, { type: "preset", preset: ed.golden.preset, share });
      updateGoldenUi();
      changed();
    }
  }
  function markGoldenCustom() {  // a note was golden-toggled by hand: no preset describes the song anymore
    ed.golden = nextGoldenState(ed.golden, { type: "toggle" });  // preset = "custom", share kept
    updateGoldenUi();
  }
  /** Syllables, pitches and kinds of ``src`` onto ``dst``, keeping ``dst``'s own (sung) word timing. */
  function overwriteLine(src, dst) { dst.notes = retimeOnto(src.notes, dst.notes); }
  function copyRepeats() {
    const li = currentLineIndex(), line = ed.lines[li];
    if (!line) return;
    const g = rep.byLine.get(li);
    const others = (g?.lines ?? []).filter(i => i !== li).map(i => ed.lines[i]);
    if (!others.length) return toast("This line is not repeated in the song");
    remember();
    let done = 0;
    const differ = [];
    for (const o of others) {
      if (copyLineNotes(line, o)) done++;
      else differ.push(o);
    }
    if (differ.length && confirm(`${differ.length} repeat${differ.length === 1 ? " has" : "s have"} a different number of notes ` +
        `or other syllables.\n\nOverwrite ${differ.length === 1 ? "its" : "their"} notes and syllables with this line's? ` +
        "The timing stays the repeat's own: each word keeps where it is sung there. (Undo with Ctrl+Z.)")) {
      for (const o of differ) overwriteLine(line, o);
      done += differ.length;
      differ.length = 0;
    }
    if (!done) { undo.pop(); updateUndo(); return toast("Nothing copied"); }
    changed(false);  // already applied to every copy: no linked propagation on top
    toast(`Copied to ${done} repeat${done === 1 ? "" : "s"}` + (differ.length ? ` · ${differ.length} left as they were` : ""));
  }
  function joinLine() {
    const li = currentLineIndex(), line = ed.lines[li], nx = ed.lines[li + 1];
    if (!nx) return toast("No next line");
    remember();
    line.notes.push(...nx.notes); line.break = nx.break; ed.lines.splice(li + 1, 1); changed();
  }
  function addNoteAt(t, pitch) {
    let li = 0;
    ed.lines.forEach((ln, i) => { if (ln.notes.length && lineStart(ln) <= t) li = i; });
    const line = ed.lines[li];
    if (!line) return;
    const inside = flatten(ed.lines).find(f => f.n.start <= t && f.n.end > t);
    if (inside) t = inside.n.end + 0.01;  // clicked on a note's time: the new one goes right after it
    const after = flatten(ed.lines).map(f => f.n).filter(n => n.start >= t).sort((a, b) => a.start - b.start)[0];
    const before = [...line.notes].reverse().find(n => n.end <= t);
    const start = Math.max(t, before ? before.end : t);
    const end = Math.min(start + 0.25, after ? after.start : start + 0.25);
    if (end - start < MIN_NOTE) return toast("No room for a note here");
    remember();
    const n = { start, end, pitch, text: "~", kind: ":" };
    line.notes.push(n); ed.selection.clear(); ed.selection.add(n); changed();
    editNoteText(n);
  }
  function newNote() {
    let t, p;
    if (mouse.inside && mouse.y > 24 && mouse.y < tl.pitchBottom) { t = tl.t(mouse.x); p = tl.pitchAtY(mouse.y); }
    else {
      t = now();
      const ln = ed.lines[currentLineIndex()];
      const near = ln?.notes.length ? ln.notes[0].pitch : 0;
      p = curvePitch(ed.editor, t, t + 0.25, near);
    }
    addNoteAt(t, p);
  }

  // ---------------------------------------------------------------- note text (inline)
  let noteInput = null;
  function editNoteText(n) {
    if (noteInput) noteInput.remove();
    const flat = flatten(ed.lines);
    tl.ensureVisible(n.start); render(); tl.draw(now());
    const lead = n.text.match(/^\s*/)[0], trail = n.text.match(/\s*$/)[0];
    const input = h("input", { class: "noteinput", value: n.text.trim(), spellcheck: "false",
      "aria-label": "Syllable of this note", title: "Enter: save · Tab: next note · Esc: cancel · end with a space = end of word" });
    const x = Math.max(0, tl.x(n.start)), y = Math.max(0, tl.y(n.pitch) - 30);
    input.style.left = `${x}px`; input.style.top = `${y}px`;
    timelineEl.append(input);
    noteInput = input;
    input.focus(); input.select();
    let done = false;
    const finish = (save, move = 0) => {
      if (done) return;
      done = true;
      const v = input.value;
      input.remove(); noteInput = null;
      if (save && v.trim() && v.trim() + (/\s$/.test(v) ? " " : "") !== n.text.trim()) {
        remember();
        n.text = lead + v.trim() + (/\s$/.test(v) ? " " : trail);
        changed();
      }
      if (move) {
        const k = flat.findIndex(f => f.n === n) + move;
        if (k >= 0 && k < flat.length) { ed.selection.clear(); ed.selection.add(flat[k].n); editNoteText(flat[k].n); }
      }
      tlCanvas.focus?.();
    };
    // Tab/Shift+Tab stay fixed here (independent of issueNext/issuePrev remaps): in a
    // text field they move between fields like everywhere else, and remapped keys that
    // would type text must stay free for the syllable — the help says so explicitly.
    input.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
      else if (e.key === "Tab") { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
    });
    input.addEventListener("blur", () => finish(true));
  }

  // ---------------------------------------------------------------- line text dialog
  // Enter in the input applies the edit: the form's first submit button is "Cancel",
  // so the browser's implicit submission would silently discard the change instead.
  const lineDlg = document.getElementById("line-dialog"), lineInput = lineDlg.querySelector("input");
  const onLineEnter = e => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    lineDlg.close("save");
  };
  lineInput.addEventListener("keydown", onLineEnter);
  function editLine(li = currentLineIndex()) {
    const line = ed.lines[li]; if (!line) return;
    const dlg = lineDlg, input = lineInput;
    document.getElementById("line-title").textContent = `Edit line ${li + 1}`;
    input.value = lineToEditText(line);
    dlg.returnValue = "";
    dlg.showModal(); input.focus(); input.select();
    dlg.addEventListener("close", () => {
      const rv = dlg.returnValue;
      if ((rv !== "save" && rv !== "paste") || input.value.trim() === lineToEditText(line)) return;
      remember();
      // "save" re-times the line (pitches from the singer's curve); "paste" only replaces
      // the words and never touches start/end/pitch/kind of any note.
      const ok = rv === "paste" ? pasteLineText(line, input.value)
        : applyLineText(line, input.value, (a, b, near) => curvePitch(ed.editor, a, b, near));
      if (!ok) { undo.pop(); updateUndo(); return toast("A line needs at least one syllable"); }
      ed.selection.clear(); line.notes.forEach(n => ed.selection.add(n));
      changed();
    }, { once: true });
  }

  // ---------------------------------------------------------------- tap mode
  let tap = null;
  const banner = h("div", { class: "tapbanner", hidden: true });
  timelineEl.append(banner);
  function startTap() {
    const li = currentLineIndex(), line = ed.lines[li];
    if (!line?.notes.length) return;
    remember();
    tap = { li, k: 0, down: false, notes: line.notes };
    ed.selection.clear(); line.notes.forEach(n => ed.selection.add(n));
    banner.hidden = false;
    banner.textContent = `Tap mode – hold any letter key while each syllable is sung (${line.notes.length} notes). Esc cancels.`;
    seek(Math.max(0, lineStart(line) - 2.0));
    play();
  }
  function tapDown() {
    if (!tap || tap.down || tap.k >= tap.notes.length) return;
    const t = now(), n = tap.notes[tap.k];
    if (tap.k > 0) { const p = tap.notes[tap.k - 1]; p.end = Math.min(p.end, t); }
    const len = n.end - n.start;
    n.start = t; n.end = t + Math.max(MIN_NOTE, len);
    tap.down = true; render();
  }
  function tapUp() {
    if (!tap || !tap.down) return;
    const n = tap.notes[tap.k];
    n.end = Math.max(n.start + MIN_NOTE, now());
    tap.down = false; tap.k++;
    if (tap.k >= tap.notes.length) endTap(true);
    render();
  }
  function endTap(ok) {
    if (!tap) return;
    banner.hidden = true;
    if (ok) { changed(); toast("Line re-timed"); }
    else { const st = undo.pop(); if (st) restore(st); updateUndo(); }
    tap = null;
    setTimeout(() => audio.pause(), ok ? 700 : 0);
  }

  // ---------------------------------------------------------------- loop, issues, review
  function toggleLoop() {
    if (ed.loop) { ed.loop = null; loopBtn.setAttribute("aria-pressed", "false"); render(); return; }
    const s = selected();
    if (s.length) ed.loop = [Math.min(...s.map(x => x.n.start)) - 0.4, Math.max(...s.map(x => x.n.end)) + 0.4];
    else if (ed.currentIssue) ed.loop = [ed.currentIssue.start - 0.8, ed.currentIssue.end + 0.8];
    else { const ln = ed.lines[currentLineIndex()]; if (ln) ed.loop = [lineStart(ln) - 0.5, lineEnd(ln) + 0.5]; }
    loopBtn.setAttribute("aria-pressed", String(!!ed.loop));
    render();
  }
  function gotoIssue(is) {
    ed.currentIssue = is;
    ed.selection.clear();
    for (const ln of ed.lines) for (const n of ln.notes) if (n.end > is.start && n.start < is.end) ed.selection.add(n);
    const span = Math.max(4, (is.end - is.start) + 4);
    tl.pps = Math.min(400, Math.max(40, tl.w / span));
    tl.t0 = Math.max(-1, is.start - 1.5);
    seek(Math.max(0, is.start - 1));
    if (ed.loop) { ed.loop = [is.start - 0.8, is.end + 0.8]; }
    renderIssues(); render();
  }
  function stepIssue(dir) {
    const open = ed.issues.filter(i => !i.dismissed).sort(byTime);
    if (!open.length) return toast("No open issues");
    const cur = ed.currentIssue;
    let k = cur ? open.findIndex(i => i === cur) : -1;
    if (k < 0) k = dir > 0 ? open.findIndex(i => i.start > now()) - 1 : open.length;
    gotoIssue(open[(k + dir + open.length) % open.length]);
  }
  function makeSame(is) {
    const dst = lineAt(ed.lines, is.start), src = lineAt(ed.lines, is.template_start);
    if (!dst || !src) return toast("Could not find the lines any more");
    remember();
    if (!copyLineNotes(src, dst)) {
      if (!confirm("This repeat has a different number of notes.\n\nOverwrite its notes and syllables with the other repeat's? " +
          "Its timing stays its own: each word keeps where it is sung there. (Undo with Ctrl+Z.)")) { undo.pop(); updateUndo(); return; }
      overwriteLine(src, dst);
    }
    changed(false);
    dismiss(is);
    toast("Notes copied from the other repeat");
  }
  async function dismiss(is) {
    is.dismissed = true;
    dismissedKeys.add(is.key);
    if (is.kind?.startsWith("lyrics_") || is.kind?.startsWith("pitch_")) refreshLyricIssues();
    try { await api(`/api/songs/${id}/issues/dismiss`, { method: "POST", json: { key: is.key } }); }
    catch (e) { toast(e.message); }
    renderIssues(); render();
  }
  async function markReviewed() {
    await save();
    try {
      await api(`/api/songs/${id}/reviewed`, { method: "POST" });
      reviewedBtn.textContent = "✓ Done"; reviewedBtn.className = "";
      toast("Marked as done");
    } catch (e) { toast(e.message); }
  }

  // ---------------------------------------------------------------- saving
  function setSave(state, msg = "") {
    saveState = state;
    saveEl.textContent = { unsaved: "Unsaved…", saving: "Saving…", saved: "Saved", error: "Not saved!" }[state];
    saveEl.title = msg;
    saveEl.classList.toggle("error", state === "error");
  }
  async function save() {
    clearTimeout(saveTimer);
    if (!dirty || saving) return;
    saving = true; dirty = false; setSave("saving");
    try {
      const r = await api(`/api/songs/${id}/doc`, { method: "PUT", json: { doc, note: "edit", base_version: baseVersion, golden: ed.golden } });
      baseVersion = r.doc_version ?? baseVersion + 1;
      if (r.problem_details) {  // refresh the validator issues in the Issues tab
        validateIssues = validateIssuesOf(r.problem_details, doc, dismissedKeys);
        refreshLyricIssues(); renderIssues();
      }
      setSave(dirty ? "unsaved" : "saved", (r.problems || []).join("\n"));
      const openValidate = validateIssues.filter(i => !i.dismissed);
      if (openValidate.length && !tornDown) {  // warnings marked OK do not nag again
        const first = openValidate[0];
        toast(`Saved with ${openValidate.length} warning${openValidate.length === 1 ? "" : "s"} — first: ${fmtTime(first.start)} · ${first.text}`, {
          ms: 0,  // persistent until dismissed
          action: {
            label: "Show",
            fn: () => {
              showTab("issues");
              const target = validateIssues.find(i => !i.dismissed) ?? ed.issues.find(i => i.kind === "validate" && !i.dismissed);
              if (target) {
                // flash the issue on the timeline and in the list, so it is unmistakable.
                // ed.flash must be set *before* gotoIssue: gotoIssue re-renders the issue
                // list, which flashes and centers the row of the flashed issue.
                ed.flash = { key: target.key, start: target.start, end: target.end, until: performance.now() + 2500 };
                gotoIssue(target);
              }
            },
          },
        });
      }
    } catch (e) {
      dirty = true;
      if (e.status === 409) {  // the song changed on the server (reprocessed or saved elsewhere)
        setSave("error", "changed on the server");
        toast("This song changed on the server (reprocessed or saved in another tab).");
        if (confirm("This song changed on the server. Reload the page to get the newest version?")) location.reload();
      } else {
        setSave("error", e.message); toast(`Save failed: ${e.message}`);
      }
    } finally {
      saving = false;
      if (dirty && saveState !== "error") saveTimer = setTimeout(save, 1200);
    }
  }
  const beforeUnload = e => { if (dirty) { save(); e.preventDefault(); } };
  addEventListener("beforeunload", beforeUnload);

  // ---------------------------------------------------------------- side panels
  function showTab(which) {
    issueTab.setAttribute("aria-selected", String(which === "issues"));
    lineTab.setAttribute("aria-selected", String(which === "lines"));
    issueList.hidden = issueHead.hidden = which !== "issues";
    lineList.hidden = which !== "lines";
    repTab.setAttribute("aria-selected", String(which === "repeats"));
    repList.hidden = which !== "repeats";
  }
  function renderRepeats() {
    const jump = (i, len) => {
      ed.selection.clear();
      for (let k = i; k < i + len; k++) ed.lines[k]?.notes.forEach(n => ed.selection.add(n));
      const [a] = spanOf(ed.lines, i, len);
      tl.ensureVisible(a); seek(a - 0.3); updateLinkSpans();
    };
    const chip = (i, len) => h("button", { type: "button", class: "small ghost", onclick: e => { e.stopPropagation(); jump(i, len); } },
      fmtTime(spanOf(ed.lines, i)[0]).replace(/\.\d+$/, ""));
    const items = [];
    for (const s of rep.sections) {
      items.push(h("div", { class: "item", onclick: () => jump(s.starts[0], s.len) },
        h("div", { class: "txt" }, h("div", {}, `${s.len} lines ×${s.starts.length}: “${s.text}” …`),
          h("div", { class: "why" }, ...s.starts.map(i => chip(i, s.len))))));
    }
    for (const g of rep.groups) {
      items.push(h("div", { class: "item", onclick: () => jump(g.lines[0], 1) },
        h("div", { class: "txt" }, h("div", {}, `×${g.lines.length}: “${g.text}”${g.exact ? "" : " (similar)"}`),
          h("div", { class: "why" }, ...g.lines.map(i => chip(i, 1))))));
    }
    repList.replaceChildren(h("div", { class: "panel-head" },
      linkOn ? "Linked: edits to one copy go to all copies." : "Turn on 🔗 Link repeats to edit all copies at once."),
      ...(items.length ? items : [h("div", { class: "empty" }, "No repeated lines in this song.")]));
  }
  function compareRows(c) {
    const row = (label, toks) => h("div", { class: "cmp" }, h("span", { class: "cmp-l" }, label),
      ...toks.flatMap(t => [h("span", { class: t.mark ? `cmp-${t.mark}` : "" }, t.text), " "]));
    return h("div", { class: "cmpbox" }, row("Lyrics", c.lyric), row("Song", c.song));
  }
  function riskColor(r) { return r > 0.8 ? "var(--bad)" : r > 0.6 ? "var(--warn)" : "var(--muted)"; }
  function renderIssues() {
    const open = ed.issues.filter(i => !i.dismissed).length;
    issueHead.replaceChildren(`${open} open of ${ed.issues.length}`, h("span", { class: "spacer" }),
      h("button", { type: "button", class: "small", title: `Next issue (${keyHint("issueNext")})`, onclick: () => stepIssue(1) }, "Next ⇥"));
    // validator problems of the saved file first (with their level colour), then the rest in song order
    const rows = [...ed.issues].sort((a, b) =>
      (a.kind === "validate" ? 0 : 1) - (b.kind === "validate" ? 0 : 1) || byTime(a, b));
    let currentRow = null;
    const issueRow = is => {
      const el = h("div", { class: `item${is === ed.currentIssue ? " current" : ""}${is.dismissed ? " dismissed" : ""}`,
        onclick: () => gotoIssue(is) },
        h("span", { class: "risk",
          style: `background:${is.kind === "validate"
            ? (is.level === "error" ? "var(--bad)" : "var(--warn)") : riskColor(is.risk)}`,
          title: is.kind === "validate" ? `${is.level} (${is.code})` : `risk ${Math.round(is.risk * 100)} %` }),
        h("span", { class: "t" }, is.kind === "validate" ? fmtTime(is.start) : fmtTime(is.start).replace(/\.\d+$/, "")),
        h("div", { class: "txt" },
          is.compare ? compareRows(is.compare) : null,
          h("div", {}, is.kind === "validate" ? `${is.code} · ${is.text}`
            : is.kind === "missing_lyrics" ? `Heard but not in lyrics: “${is.text}”`
            : is.kind === "lyrics_missing" ? `Missing word${/\s/.test(is.text) ? "s" : ""}: “${is.text}”`
            : is.kind === "lyrics_extra" ? `Not in the lyrics: “${is.text}”` : is.text),
          h("div", { class: "why" }, (is.reasons || []).join(" · "))),
        h("button", { type: "button", class: "small ghost", title: "Jump to this (⇥)",
          onclick: e => { e.stopPropagation(); gotoIssue(is); } }, "⇥"),
        is.dismissed || is.kind !== "repeat" ? null : h("button", { type: "button", class: "small primary",
          title: "Use the notes of the other repeats here", onclick: e => { e.stopPropagation(); makeSame(is); } }, "Make same"),
        is.dismissed ? null : h("button", { type: "button", class: "small ghost", title: "This is fine",
          onclick: e => { e.stopPropagation(); dismiss(is); } }, "✓ OK"));
      if (is === ed.currentIssue) currentRow = el;
      return el;
    };
    const openRows = rows.filter(i => !i.dismissed).map(issueRow);
    const doneRows = rows.filter(i => i.dismissed).map(issueRow);
    // keep the "Marked OK" section as it was (expanded/collapsed) across re-renders
    const markedOkOpen = issueList.querySelector("details.marked-ok")?.open ?? false;
    issueList.replaceChildren(...(rows.length ? [
      ...(openRows.length ? openRows : [h("div", { class: "empty" }, "No open issues.")]),
      // dismissed issues are display-only (the dismiss endpoint only sets), collapsed by default
      ...(doneRows.length ? [h("details", { class: "marked-ok", open: markedOkOpen },
        h("summary", {}, `Marked OK (${doneRows.length})`), ...doneRows)] : []),
    ] : [h("div", { class: "empty" }, "No issues found. Play it through once to be sure.")]));
    // flash the current issue row (save-warning "Show") and bring it into view
    if (currentRow && ed.flash && ed.currentIssue && ed.flash.key === ed.currentIssue.key && performance.now() < ed.flash.until) {
      if (!currentRow.classList.contains("flash")) currentRow.classList.add("flash");
      currentRow.scrollIntoView({ block: "center" });
    }
  }
  let lineEls = [];
  function renderLines() {
    const flagged = ln => ed.issues.some(i => !i.dismissed && i.kind === "timing" && i.end > lineStart(ln) && i.start < lineEnd(ln));
    lineEls = ed.lines.map((ln, li) => h("div", {
      class: `item${flagged(ln) ? " flagged" : ""}`,
      onclick: () => { ed.selection.clear(); ln.notes.forEach(n => ed.selection.add(n)); tl.ensureVisible(lineStart(ln)); seek(lineStart(ln) - 0.3); },
      ondblclick: () => editLine(li),
    }, h("span", { class: "t" }, fmtTime(lineStart(ln)).replace(/\.\d+$/, "")), h("div", { class: "txt" }, lineText(ln))));
    lineList.replaceChildren(...lineEls);
  }
  let lastCurLine = -1;
  function markCurrentLine() {
    const t = now();
    let k = -1;
    ed.lines.forEach((ln, i) => { if (ln.notes.length && lineStart(ln) <= t) k = i; });
    if (k === lastCurLine) return;
    lineEls[lastCurLine]?.classList.remove("current");
    lineEls[k]?.classList.add("current");
    if (!lineList.hidden && playing()) lineEls[k]?.scrollIntoView({ block: "nearest" });
    lastCurLine = k;
  }

  // ---------------------------------------------------------------- pointer interaction
  let drag = null;
  const mouse = { x: 0, y: 0, inside: false };
  tlCanvas.addEventListener("pointerenter", () => { mouse.inside = true; });
  tlCanvas.addEventListener("pointerleave", () => { mouse.inside = false; });
  const pos = e => { const r = tlCanvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  tlCanvas.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    tlCanvas.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    const hit = tl.hit(x, y);
    if (hit.kind === "break") {
      drag = { kind: "break", li: hit.li, x0: x, orig: ed.lines[hit.li].break, moved: false, snap: snapshot() };
    } else if (hit.kind === "empty") {
      drag = { kind: "band", x0: x, y0: y, moved: false, add: e.shiftKey || e.ctrlKey };
    } else {
      if (e.shiftKey || e.ctrlKey) {
        ed.selection.has(hit.n) ? ed.selection.delete(hit.n) : ed.selection.add(hit.n);
      } else if (!ed.selection.has(hit.n)) { ed.selection.clear(); ed.selection.add(hit.n); }
      const orig = new Map([...ed.selection].map(n => [n, { start: n.start, end: n.end, pitch: n.pitch }]));
      // for edge drags: the neighbours' originals, so every move recomputes from them
      // (and can shrink them, see the "shrinkNeighbor" pref)
      const flat0 = flatten(ed.lines), k0 = flat0.findIndex(f => f.n === hit.n);
      drag = { kind: hit.kind === "note" ? "move" : hit.kind, n: hit.n, x0: x, y0: y, orig, moved: false, snap: snapshot(),
        prevN: k0 > 0 ? flat0[k0 - 1].n : null, nextN: k0 + 1 < flat0.length ? flat0[k0 + 1].n : null,
        prev: k0 > 0 ? { start: flat0[k0 - 1].n.start, end: flat0[k0 - 1].n.end } : null,
        next: k0 + 1 < flat0.length ? { start: flat0[k0 + 1].n.start, end: flat0[k0 + 1].n.end } : null };
    }
    render();
  });
  tlCanvas.addEventListener("pointermove", e => {
    const [x, y] = pos(e);
    mouse.x = x; mouse.y = y;
    if (!drag) {
      const hit = tl.hit(x, y);
      tlCanvas.style.cursor = hit.kind === "start" || hit.kind === "end" || hit.kind === "break" ? "ew-resize"
        : hit.kind === "note" ? "grab" : "crosshair";
      const hb = hit.kind === "break" ? hit.li : null;
      if (hb !== ed.hoverBreak) { ed.hoverBreak = hb; render(); }
      return;
    }
    const dx = x - drag.x0, dy = y - (drag.y0 ?? y);
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const dt = dx / tl.pps;
    if (drag.kind === "band") { ed.band = [drag.x0, drag.y0, x, y]; }
    else if (drag.kind === "break") {
      const ln = ed.lines[drag.li], nx = ed.lines[drag.li + 1];
      ed.lines[drag.li].break = Math.min(nx ? lineStart(nx) : Infinity, Math.max(lineEnd(ln), drag.orig + dt));
    } else if (drag.kind === "move") {
      for (const [n, o] of drag.orig) { n.start = o.start; n.end = o.end; }
      const d = clampShift(dt);
      const dp = Math.round(-dy / Math.max(4, tl.rowH()));
      for (const [n, o] of drag.orig) { n.start = o.start + d; n.end = o.end + d; n.pitch = o.pitch + dp; }
    } else if (drag.kind === "start" || drag.kind === "end") {
      const n = drag.n, o = drag.orig.get(n);
      // pure math in model.js: with shrinkNeighbor on, the edge may push into (and shrink)
      // the neighbour; off = stop at the neighbour. Recomputed from drag.orig every move.
      const r = edgeDrag(o, drag.prev, drag.next, drag.kind, dt, prefs.shrinkNeighbor);
      n.start = r.start; n.end = r.end;
      if (r.prevEnd !== null && drag.prevN) drag.prevN.end = r.prevEnd;
      if (r.nextStart !== null && drag.nextN) drag.nextN.start = r.nextStart;
    }
    render();
  });
  tlCanvas.addEventListener("pointerup", e => {
    if (!drag) return;
    const [x] = pos(e);
    if (drag.kind === "band") {
      if (drag.moved && ed.band) {
        const [x0, y0, x1, y1] = ed.band;
        if (!drag.add) ed.selection.clear();
        for (const n of tl.notesIn(Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1))) ed.selection.add(n);
      } else {
        if (!drag.add) ed.selection.clear();
        seek(tl.t(x));
      }
      ed.band = null;
    } else if (drag.moved) {
      if (drag.snap) { undo.push(drag.snap); redo.length = 0; updateUndo(); } else remember();
      changed();
    } else if (drag.kind === "move" && !e.shiftKey && !e.ctrlKey) {
      seek(drag.n.start);
    }
    drag = null;
    render();
  });
  tlCanvas.addEventListener("dblclick", e => {
    const [x, y] = pos(e);
    const hit = tl.hit(x, y);
    if (hit.kind === "note" || hit.kind === "start" || hit.kind === "end") editNoteText(hit.n);
    else if (y > 24 && y < tl.pitchBottom) addNoteAt(tl.t(x), tl.pitchAtY(y));
  });
  tlCanvas.addEventListener("wheel", e => {
    e.preventDefault();
    const [x] = pos(e);
    if (e.ctrlKey || e.metaKey) tl.zoomAt(x, Math.exp(-e.deltaY * 0.0015));
    else tl.t0 = Math.max(-1, tl.t0 + (e.deltaY + e.deltaX) / tl.pps * 0.8);
    render();
  }, { passive: false });
  const ovJump = e => {
    const r = ovCanvas.getBoundingClientRect();
    const t = (e.clientX - r.left) / r.width * (ed.duration || 1);
    const [a, b] = tl.visible();
    tl.t0 = Math.max(-1, t - (b - a) / 2);
    if (!playing()) seek(t);
    render();
  };
  ovCanvas.addEventListener("pointerdown", e => { ovCanvas.setPointerCapture(e.pointerId); ovJump(e); });
  ovCanvas.addEventListener("pointermove", e => { if (e.buttons) ovJump(e); });
  pvCanvas.addEventListener("click", () => togglePlay());

  // ---------------------------------------------------------------- keyboard
  // The key handler no longer maps e.key directly: keys.resolve() maps the event to an
  // action id using the remappable keymap (web/keys.js), then we run the same handler
  // as before. With the default keybinds the behavior is identical.
  const onKey = e => {
    if (document.querySelector("dialog[open]")) return;
    if (e.target.closest?.("input, textarea, select")) return;
    if (tap) {
      // tap-mode letter keys stay global (not rebindable); Esc leaves tap mode
      if (resolve(e) === "escape") { e.preventDefault(); endTap(false); }
      else if (/^[a-z]$/i.test(e.key) && !(e.ctrlKey || e.metaKey)) { e.preventDefault(); tapDown(); }
      return;
    }
    const act = resolve(e);
    if (!act) return;
    e.preventDefault();
    switch (act) {
      case "play": togglePlay(); break;
      case "nudgeLeft": nudge(e.shiftKey ? -0.1 : -0.01); break;
      case "nudgeRight": nudge(e.shiftKey ? 0.1 : 0.01); break;
      case "transposeUp": transpose(e.shiftKey ? 12 : 1); break;
      case "transposeDown": transpose(e.shiftKey ? -12 : -1); break;
      case "delete": deleteNotes(); break;
      case "editLine": editLine(); break;
      case "escape": ed.selection.clear(); render(); break;
      case "issueNext": stepIssue(1); break;
      case "issuePrev": stepIssue(-1); break;
      case "help": keysDialog(); break;  // the settings dialog doubles as the shortcut help
      case "zoomIn": tl.zoomAt(tl.x(now()), 1.25); render(); break;
      case "zoomOut": tl.zoomAt(tl.x(now()), 0.8); render(); break;
      case "speedDown": setSpeed(speed - 0.25); break;
      case "speedUp": setSpeed(speed + 0.25); break;
      case "home": seek(0); break;
      case "split": splitNote(); break;
      case "merge": mergeNote(); break;
      case "kindGolden": setKind("*"); break;
      case "kindFreestyle": setKind("F"); break;
      case "kindRap": setKind("R"); break;
      case "normalOrNew": ed.selection.size ? setNormal() : newNote(); break;
      case "snapPitch": snapPitch(); break;
      case "startTap": startTap(); break;
      case "loop": toggleLoop(); break;
      case "copyRepeats": copyRepeats(); break;
      case "toggleLink": setLink(!linkOn); break;
      case "source": setSource(audio !== voc); break;
      case "breakLine": breakLine(); break;
      case "joinLine": joinLine(); break;
      case "undo": doUndo(); break;
      case "redo": doRedo(); break;
      case "save": dirty = true; save(); break;
    }
  };
  const onKeyUp = e => { if (tap && /^[a-z]$/i.test(e.key)) { e.preventDefault(); tapUp(); } };
  addEventListener("keydown", onKey);
  addEventListener("keyup", onKeyUp);

  async function usdbDialog() {
    await save();
    const dlg = document.getElementById("usdb-dialog"), ta = dlg.querySelector("textarea");
    try { ta.value = await api(`/api/songs/${id}/usdb`); } catch (e) { return toast(e.message); }
    document.getElementById("usdb-copy").onclick = async () => {
      try { await navigator.clipboard.writeText(ta.value); toast("Copied"); } catch { ta.select(); toast("Press Ctrl+C to copy"); }
    };
    document.getElementById("usdb-save").onclick = () => {
      const a = h("a", { href: URL.createObjectURL(new Blob([ta.value], { type: "text/plain" })), download: `${info.artist} - ${info.title}.txt` });
      document.body.append(a); a.click(); a.remove();
    };
    if (!/#VIDEO:v=/.test(ta.value)) toast("No YouTube link for this song – add it from a link to include the video and cover links");
    dlg.showModal();
  }
  // ---------------------------------------------------------------- editor settings (remappable keys)
  // Per-browser keybinds in localStorage ("ultraai.keybinds.v1"); the server Settings page is
  // untouched. The dialog doubles as the shortcut help: each key row shows the action's
  // description (from the SHORTCUTS list above), and the non-keyboard interactions are
  // listed as plain rows below the keys.
  const SHORTCUT_DESC = {};  // action id -> description, from the "{actionId}" cells of SHORTCUTS
  for (const [keys, desc] of SHORTCUTS) for (const m of keys.matchAll(/\{(\w+)\}/g)) SHORTCUT_DESC[m[1]] = desc;
  let listeningFor = null;  // action id currently waiting for a key press
  const keysDlg = document.getElementById("keys-dialog");
  const keysList = document.getElementById("keys-list");
  const keysReset = document.getElementById("keys-reset");
  const shrinkPrefEl = document.getElementById("pref-shrink-neighbor");
  shrinkPrefEl.checked = prefs.shrinkNeighbor;
  shrinkPrefEl.addEventListener("change", () => {
    prefs = { ...prefs, shrinkNeighbor: shrinkPrefEl.checked };
    savePrefs(prefs);
    toast(prefs.shrinkNeighbor ? "Dragging a note's edge shrinks the neighbouring note"
      : "Dragging a note's edge stops at the neighbouring note");
  });
  function renderKeyRows() {
    keysList.replaceChildren(
      ...ACTIONS.map(a => h("button", {
        type: "button", class: "keyrow" + (listeningFor === a.id ? " listening" : ""), dataset: { action: a.id },
        title: "Click, then press the key to bind (Esc cancels, Backspace/Delete restores the default)",
        onclick: () => startCapture(a.id),
      }, h("span", { class: "keyrow-label" }, SHORTCUT_DESC[a.id] ?? a.label), h("kbd", { class: "keyrow-key" }, keyLabel(keyFor(a.id))))),
      // mouse interactions etc., as plain rows (the dialog doubles as help); rows with
      // static key text, their "{action}" placeholders filled with the current binding
      ...staticHelpRows().map(([k, d]) =>
        h("div", { class: "keyrow static" }, h("kbd", { class: "keyrow-key" }, helpKeys(k)), h("span", { class: "keyrow-label" }, d))),
    );
  }
  function stopCapture() {
    if (!listeningFor) return;
    listeningFor = null;
    removeEventListener("keydown", onCapture, true);
  }
  function startCapture(actionId) {
    stopCapture();
    listeningFor = actionId;
    renderKeyRows();
    addEventListener("keydown", onCapture, true);
  }
  function onCapture(e) {
    e.preventDefault(); e.stopPropagation();
    // Keys that can never work as a binding get a toast and capture stays active.
    const problem = captureProblem(e);
    if (problem === "modifier") return toast("A modifier alone is not a shortcut – hold Shift/Ctrl and press a key");
    if (problem === "none") return toast("That key cannot be a shortcut (Alt and most Ctrl combos belong to the browser)");
    if (problem === "reserved") return toast(`“${keyLabel(eventKey(e))}” is reserved by the browser – the page can never see it`);
    const id = listeningFor;
    stopCapture();
    const k = eventKey(e);
    if (k === "Escape") { renderKeyRows(); return; }  // cancel
    if (k === "Backspace" || k === "Delete") {        // restore the default
      setBinding(id, null);
      toast(`“${actionById(id).label}” is back to its default key ${keyLabel(keyFor(id))}`);
    } else {
      const err = setBinding(id, k);
      if (err?.conflict) toast(`“${keyLabel(k)}” is already bound to “${actionById(err.conflict).label}” – choose another key`);
      else if (err) toast(`“${keyLabel(k)}” cannot be used as a shortcut`);
      else toast(`“${actionById(id).label}” is now ${keyLabel(k)}`);
    }
    renderKeyRows();
    updateKeyLabels();  // tooltips + hint show the new key immediately
  }
  function keysDialog() {
    renderKeyRows();
    keysDlg.showModal();
  }
  const onKeysClose = () => stopCapture();
  const onKeysReset = () => {
    reset();
    renderKeyRows();
    updateKeyLabels();
    toast("All shortcuts reset to their defaults");
  };
  keysDlg.addEventListener("close", onKeysClose);
  keysReset.addEventListener("click", onKeysReset);

  // ---------------------------------------------------------------- render loop
  let raf = 0, need = true;
  function render() { need = true; }
  function frame() {
    raf = requestAnimationFrame(frame);
    const t = now();
    if (ed.loop && playing() && t > ed.loop[1]) seek(ed.loop[0]);
    if (playing()) { tl.ensureVisible(t, 0.1); need = true; }
    if (ed.flash) need = true;  // keep redrawing while the issue flash fades out
    if (!need) return;
    need = false;
    playBtn.textContent = playing() ? "❚❚" : "▶";
    timeEl.textContent = fmtTime(t);
    tl.draw(t);
    if (ed.flash) {  // translucent red rounded rect over the flashed issue, fading out
      const left = ed.flash.until - performance.now();
      if (left > 0) {
        const g = tl.ctx, x0 = tl.x(ed.flash.start), x1 = tl.x(ed.flash.end);
        const y0 = tl.pitchTop - 4, hh = tl.pitchBottom - tl.pitchTop + 8;
        g.save();
        g.globalAlpha = Math.min(0.35, 0.35 * left / 2500);
        g.fillStyle = tl.colors.bad;
        g.beginPath();
        if (g.roundRect) g.roundRect(x0, y0, Math.max(4, x1 - x0), hh, 6);
        else g.rect(x0, y0, Math.max(4, x1 - x0), hh);
        g.fill();
        g.restore();
      } else { ed.flash = null; need = true; }  // one clean redraw once the flash is over
    }
    if (showPreview) drawPreview(pvCanvas, ed.lines, t);
    drawOverview(ovCanvas, ed, tl, t);
    markCurrentLine();
    if (linkOn) updateLinkSpans();
  }
  for (const a of [mix, voc]) if (a) for (const ev of ["play", "pause", "seeked", "loadedmetadata"]) a.addEventListener(ev, render);
  const ro = new ResizeObserver(() => { tl.resize(); render(); });
  ro.observe(timelineEl); ro.observe(preview); ro.observe(overview);
  const themeMq = matchMedia("(prefers-color-scheme: dark)");
  const onTheme = () => { tl.resize(); render(); };
  themeMq.addEventListener("change", onTheme);

  // initial view: first issue, else start
  refreshLyricIssues();
  renderIssues(); renderLines(); refreshRepeats(); updateUndo();
  tl.pps = 140;
  const first = ed.issues.find(i => !i.dismissed);
  tl.t0 = Math.max(-1, (ed.lines[0] ? lineStart(ed.lines[0]) : 0) - 1);
  if (first && info.state === "needs_review") setTimeout(() => gotoIssue(first), 50);
  frame();

  return () => {
    tornDown = true;  // a save finishing now must not show the warning toast ("Show" would poke a torn-down editor)
    hideToast();      // clear a persistent save-warning toast from this editor
    cancelAnimationFrame(raf);
    ro.disconnect();
    themeMq.removeEventListener("change", onTheme);
    removeEventListener("keydown", onKey);
    removeEventListener("keyup", onKeyUp);
    removeEventListener("beforeunload", beforeUnload);
    stopCapture();
    keysDlg.removeEventListener("close", onKeysClose);
    keysReset.removeEventListener("click", onKeysReset);
    lineInput.removeEventListener("keydown", onLineEnter);
    for (const a of [mix, voc]) if (a) { a.pause(); a.src = ""; }
    if (dirty) save();
  };
}
