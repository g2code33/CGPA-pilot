// ─────────────────────────────────────────────────────────────────────────
// Three phone-reported defects, pinned at the source level because each one was
// a rendering/wording decision rather than a computation:
//
//   1. The "Now" row said "you are finishing this semester" for EVERY role, so a
//      student whose exams were written and awaiting release read it as "still
//      studying", and one who had just started Level 300 read it as "have I
//      finished it?". The card must state completion AND results status.
//   2. The semester table printed the per-credit grade value under a column
//      headed "Grade points", so every cleared course read 4.0 whatever its
//      weight and the printed plan could not be reconciled with the 3.81 beside
//      it. The column is the product — credits × points — and it is printed.
//   3. The header's ← arrow jumped to Home from every tool screen, so the screen
//      a student had just come from (their milestones, the flight path) was
//      unreachable and the phone one-hand path back was "start over".
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.join(ROOT, ...p), 'utf8');
const milestones = read('src', 'views', 'Milestones.tsx');
const nsView = read('src', 'views', 'NextSemester.tsx');
const app = read('src', 'App.tsx');
const tips = read('src', 'infoTips.ts');
const flight = read('src', 'services', 'flightPathService.ts');
const derived = read('src', 'state', 'derived.ts');
const dash = read('src', 'views', 'Dashboard.tsx');

// ── 1. the Now row answers both questions ────────────────────────────────

test('the milestones card quotes the one position sentence instead of writing its own', () => {
  // The row under the stage heading is derived.ts's `position` object — built by
  // semesterModel.nowPositionText — so screen, print sheet and graph caption all
  // quote ONE sentence. A view that composed its own would drift again (that is
  // how "you are finishing this semester" ended up beside released results).
  assert.match(milestones, /📍 \{d\.position\.stage\}/);
  assert.match(milestones, /\{d\.position\.note\}/);
  assert.match(derived, /position: nowPositionText\(model\)/);
  for (const [name, src] of [['Milestones', milestones], ['NextSemester', nsView], ['Dashboard', dash]]) {
    assert.doesNotMatch(src, /you are finishing/, `${name} still writes its own completion claim`);
  }
});

test('the graph fallback caption states completion and results too', () => {
  // The screen normally passes its own sentence in; the fallback is what a
  // journey view and the printed sheet read, so it must not be vaguer.
  assert.doesNotMatch(flight, /finishing this semester next/);
  const branch = flight.slice(flight.indexOf('const nowDetail ='));
  assert.ok(branch.length > 300);
  assert.match(branch.slice(0, 700), /all results released/);
  assert.match(branch.slice(0, 700), /current semester is in progress/);
  // …and the awaiting-release branch still names the missing results.
  assert.match(branch.slice(0, 700), /results pending/);
});

// ── 2. quality points are the multiplied number, on screen and on paper ──

test('the column is headed Quality points and multiplies credits by the grade value', () => {
  assert.doesNotMatch(nsView, /label="Grade points"/);
  assert.match(nsView, /label="Quality points"/);
  assert.match(nsView, /a\.creditHours \* a\.points/);
  // 3 credits at A must read 12.0, not 4.0 — and the row shows the summands so
  // the number can be checked by hand.
  assert.match(nsView, /\{a\.creditHours\} × \{a\.points\.toFixed\(1\)\}/);
  const product = nsView.indexOf('{qualityPoints(a).toFixed(1)}');
  const summands = nsView.indexOf('{a.creditHours} × {a.points.toFixed(1)}');
  assert.ok(product > 0, 'the product is what the cell prints');
  assert.ok(summands > product && summands - product < 240, 'the summands sit under it, in the same cell');
});

test('the printed plan shows the same column the screen shows', () => {
  // The sheet is a clone of this DOM: `no-print` on this column silently deleted
  // it from paper, so a printed plan could never be audited against the totals.
  const th = nsView.slice(nsView.indexOf('<Th label="Quality points"'));
  assert.doesNotMatch(th.slice(0, 160), /no-print/);
  const product = nsView.indexOf('{qualityPoints(a).toFixed(1)}');
  const td = nsView.slice(nsView.lastIndexOf('<td', product), product + 200);
  assert.ok(td.startsWith('<td'), 'measured inside the one cell');
  assert.doesNotMatch(td, /no-print/);
});

test('the total is on the sheet, because the column exists to be summed', () => {
  assert.match(nsView, /const qpTotal = rows\.reduce\(\(n, a\) => n \+ qualityPoints\(a\), 0\)/);
  const foot = nsView.slice(nsView.indexOf('Quality points: <span'));
  assert.match(foot.slice(0, 200), /\{qpTotal\.toFixed\(1\)\}/);
  assert.match(foot.slice(0, 260), /÷ \{creditTotal\} credits/);
});

test('the dashboard calls the same total by the same name', () => {
  // record.points IS Σ(credits × value); it used to read "Graded points" here
  // while the semester table called a per-credit figure "Grade points" — two
  // near-identical names for two different numbers on one screen.
  assert.match(dash, /label="Quality points" value=\{fmt1\(record\.points\)\}/);
  assert.doesNotMatch(dash, /Graded points/);
});

test('the credit audit names each role its own state instead of a guess', () => {
  // "you are finishing it now" / "to be written" were both wrong for a student
  // waiting on results: the semester was written, only unreleased.
  const audit = nsView.slice(nsView.indexOf("label={role === 'next-semester'"), nsView.indexOf("info={ideaTip('next.semester')}"));
  assert.match(audit, /in progress · results not out/);
  assert.match(audit, /written · awaiting release/);
  assert.match(audit, /not taken yet/);
});

test('the tip explains the column in the units the CGPA uses', () => {
  const tip = tips.slice(tips.indexOf("'table.ns.points'"));
  const line = tip.slice(0, tip.indexOf('\n'));
  assert.ok(line.includes('Credits × the grade') && line.includes('point value'), line.slice(0, 120));
  assert.match(line, /3-credit A is 12\.0/);
  assert.doesNotMatch(line, /points that grade is worth per credit/);
});

// ── 3. ← is the previous screen, not Home ────────────────────────────────

test('setScreen keeps a trail and the arrow pops it', () => {
  assert.match(app, /const backStack = useRef<Screen\[\]>\(\[\]\)/);
  // Push happens in setScreen (the single navigation entry point), so every
  // screen change — hub card, bottom Next, deep link — is undoable.
  const push = app.slice(app.indexOf('function setScreen(s: Screen)'), app.indexOf('function goBack'));
  assert.match(push, /\[\.\.\.backStack\.current, screenRaw\]/);
  const pop = app.slice(app.indexOf('function goBack'), app.indexOf('function goBack') + 520);
  assert.match(pop, /backStack\.current\.slice\(0, -1\)/);
  assert.match(pop, /const target = prev \?\? 'home'/);
  assert.match(app, /onClick=\{goBack\}/);
  assert.doesNotMatch(app, /onClick=\{\(\) => setScreen\('home'\)\}\s*\n\s*className="grid h-8 w-8/);
});

test('the arrow and the Home button stay separate controls', () => {
  // ← now walks back; Home must remain reachable in one tap from a tool screen
  // (it is what the hub's own Home card and the bottom bar are for).
  assert.match(app, /aria-label=\{backTo \? `Back to \$\{SCREEN_TITLES\[backTo\]\?\.title/);
  assert.match(app, /setScreen\('home'\)/);
});

test('arriving at Home clears the trail so back cannot strand a stale screen', () => {
  const push = app.slice(app.indexOf('function setScreen(s: Screen)'), app.indexOf('function goBack'));
  assert.match(push, /s === 'home' \? \[\]/);
  // And a re-tap of the current screen must not push a duplicate, or the student
  // has to press ← once per tap to get anywhere.
  assert.match(push, /if \(s !== screenRaw\)/);
});

test('the live preview is told about the back navigation too', () => {
  // Admin's live-preview pane follows `preview.onScreen`; a pop that skipped it
  // would leave the preview showing the screen the student had left.
  const pop = app.slice(app.indexOf('function goBack'), app.indexOf('function goBack') + 520);
  assert.match(pop, /preview\?\.onScreen\?\.\(target\)/);
});
