// ─────────────────────────────────────────────────────────────────────────
// Admin console ergonomics + the graphs' y-axis, pinned at the source level
// because all three defects were layout/wording decisions the type system
// cannot see:
//
//   • Secrets were typed blind, twice over (sign-in AND the passcode change),
//     with only a server-side "wrong passcode" as feedback.
//   • The console was capped at 1024px and its Overview cards were a single
//     queue, so a desktop showed one card at a time in a wide empty column.
//   • Both graphs scaled 0 → the grading ceiling, which pushed a 3.1–3.8
//     journey into the top sixth of the plot ("the below is empty and the top
//     is scattered", from a phone screenshot).
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.join(ROOT, ...p), 'utf8');
const field = read('src', 'admin', 'components', 'PasswordField.tsx');
const login = read('src', 'admin', 'views', 'Login.tsx');
const overview = read('src', 'admin', 'views', 'Overview.tsx');
const shell = read('src', 'admin', 'AdminApp.tsx');
const storage = read('src', 'admin', 'views', 'StorageMonitor.tsx');
const milestones = read('src', 'views', 'Milestones.tsx');
const flight = read('src', 'views', 'FlightPath.tsx');

// ── the eye on every admin secret ─────────────────────────────────────────

test('the reveal control is one shared field, not a per-screen copy', () => {
  assert.match(field, /export function PasswordField/);
  assert.match(field, /type=\{shown \? 'text' : 'password'\}/);
  // type=button or the eye submits the half-typed sign-in form.
  assert.match(field, /<button\s+type="button"/);
  assert.match(field, /aria-pressed=\{shown\}/);
  assert.match(field, /aria-label=\{shown \? `Hide \$\{label\.toLowerCase\(\)\}` : `Show \$\{label\.toLowerCase\(\)\}`\}/);
  // 36px was untappable on the phone this was reported from.
  assert.match(field, /h-9 w-9/);
});

test('no admin screen types a secret in a bare password input any more', () => {
  for (const [name, src] of [['Login', login], ['StorageMonitor', storage]]) {
    assert.doesNotMatch(src, /type="password"/, `${name} still has a raw blind field`);
    assert.match(src, /from '\.\.\/components\/PasswordField'/);
  }
  // The passcode form on the Overview screen is the same credential, typed
  // again — it must not be the one place that stayed blind. (The operator-token
  // box in the publish card is pasted, and sits on a dark gradient where the
  // light field styling would not survive; it is deliberately left alone.)
  const passAt = overview.indexOf('Change admin passcode');
  const passcode = overview.slice(passAt, overview.indexOf('Manage universities', passAt));
  assert.match(passcode, /PasswordField/);
  assert.doesNotMatch(passcode, /type="password"/);
  // Each keeps its own visibility: revealing "Confirm" with the new passcode
  // would defeat the confirmation.
  assert.match(login, /autoComplete="current-password"/);
  assert.equal((login.match(/autoComplete="new-password"/g) ?? []).length, 2);
});

// ── the console takes the whole desk ───────────────────────────────────────

test('wide screens get the room; phones keep the tight column', () => {
  assert.match(shell, /w-full max-w-5xl[\s\S]{0,80}xl:max-w-\[1560px\]/);
  assert.match(shell, /xl:w-72/);
  assert.match(shell, /sm:px-6[\s\S]{0,30}xl:px-8/);
  // The phone chrome from the last release must not be lost while widening.
  assert.match(shell, /pb-\[calc\(8\.5rem_\+_var\(--safe-bottom\)\)\]/);
});

test('the overview pairs its cards and puts publishing first, full width', () => {
  assert.match(overview, /<div className="grid items-start gap-4 xl:grid-cols-2">/);
  const publish = overview.indexOf('Publish / backend (the permanent store)');
  const permissions = overview.indexOf('Student permissions — now its own section');
  assert.ok(publish > 0 && permissions > 0);
  assert.ok(publish < permissions, 'the publish workflow is what an admin opens the console for');
  assert.match(overview, /to-indigo-800[\s\S]{0,120}xl:col-span-2/);
  // A two-column grid of items-start, or a short card stretches to its taller
  // neighbour and every card grows to the same height.
  assert.match(overview, /grid items-start gap-4/);
});

test('the passcode change keeps its busy state and its floor', () => {
  assert.match(overview, /<button type="submit" className="btn-primary" disabled=\{passBusy\}>/);
  assert.match(overview, /MIN_PASSCODE_LENGTH/);
});

// ── both graphs plot the data, not the ceiling ────────────────────────────

test('the y-axis fits the drawn numbers in both graphs', () => {
  for (const [name, src] of [['Milestones', milestones], ['FlightPath', flight]]) {
    assert.match(src, /niceChartDomain/, `${name} does not derive a domain`);
    assert.match(src, /scaleToPlot\(dom/, `${name} does not scale to it`);
    // The old shape divided by the grading ceiling — the whole defect.
    assert.doesNotMatch(src, /1 - (?:clamp\([^)]*\)|[^)]*)\/(?:d\.)?maxPoints/, `${name} still scales to maxPoints`);
    assert.match(src, /dom\.ticks|gridTicks = dom\.ticks/, `${name} still labels whole grade points`);
  }
});

test('reference lines are part of the domain, so a tight axis cannot crop them', () => {
  // Class bands and the target line are the read-off values on this chart; if
  // the domain only covered the projections they would fall outside the frame.
  const at = flight.indexOf('const dom = niceChartDomain');
  assert.ok(at > 0);
  const block = flight.slice(at, at + 520);
  assert.match(block, /target,/);
  assert.match(block, /\.\.\.classLines\.map\(\(c\) => c\.min\)/);
  assert.match(block, /maxPoints,/);
  const msAt = milestones.indexOf('const dom = niceChartDomain');
  const ms = milestones.slice(msAt, msAt + 400);
  assert.match(ms, /target,/);
  assert.match(ms, /s\.projected\.best, s\.projected\.target, s\.projected\.user/);
});

test('the axis says what it spans, on both charts', () => {
  assert.match(milestones, /CGPA \{dom\.lo\.toFixed\(dom\.decimals\)\} – \{dom\.hi\.toFixed\(dom\.decimals\)\}/);
  assert.match(flight, /CGPA \{dom\.lo\.toFixed\(dom\.decimals\)\}–\{dom\.hi\.toFixed\(dom\.decimals\)\}/);
});

test('the scenario series are distinguishable without a colour-blind guess', () => {
  // Colour alone was the only channel; dash patterns and the end chip carry the
  // same information, which is what survived the print of a screenshot.
  assert.match(milestones, /id="ms-glow"/);
  assert.match(milestones, /id="ms-area"/);
  assert.match(milestones, /strokeDasharray="7 5"/);
  assert.match(milestones, /<EndChip/);
  assert.match(flight, /id="fp-glow"/);
  assert.match(flight, /filter="url\(#fp-glow\)"/);
});
