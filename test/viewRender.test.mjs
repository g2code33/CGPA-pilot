// ─────────────────────────────────────────────────────────────────────────
// EVERY SCREEN MUST RENDER.
//
// The user's report was a screenshot of the error card and the word "error".
// Nothing else: no message, no screen, no clue — because the boundary shows a
// friendly sentence and hides the reason, and no test had ever RENDERED a
// screen. Typecheck passes on code that throws the moment it runs (a
// `const yFor = (v) => scaleToPlot(dom, v)` declared above `const dom` is legal
// TypeScript and a ReferenceError at paint), and unit tests of the services
// never touch the view at all.
//
// So this file mounts each student screen in React's server renderer, with the
// real providers and a cold, empty store: no data yet, the seeded catalogue. It
// is not a snapshot of markup — it asserts the component body completes, which
// is precisely the class of failure that reached a phone.
// ─────────────────────────────────────────────────────────────────────────

import './helpers/browserStubs.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.browser';
import { StoreProvider } from '../src/state/store.tsx';
import { InstitutionProvider } from '../src/state/institutionSelection.tsx';
import { Dashboard } from '../src/views/Dashboard.tsx';
import { Calculate } from '../src/views/Calculate.tsx';
import { Target } from '../src/views/Target.tsx';
import { FlightPathView } from '../src/views/FlightPath.tsx';
import { Milestones } from '../src/views/Milestones.tsx';
import { NextSemester } from '../src/views/NextSemester.tsx';
import { WhatIf } from '../src/views/WhatIf.tsx';
import { Privacy } from '../src/views/Privacy.tsx';
import { PrintView } from '../src/views/Print.tsx';
import { AdminProvider } from '../src/admin/adminStore.tsx';
import { AdminApp } from '../src/admin/AdminApp.tsx';

const SCREENS = [
  ['Dashboard (My results)', h(Dashboard, { onNavigate: () => {} })],
  ['Calculate', h(Calculate, { onProceed: () => {} })],
  ['Target', h(Target)],
  ['Flight Path', h(FlightPathView)],
  ['Milestones', h(Milestones)],
  ['Next Semester', h(NextSemester)],
  ['What-If', h(WhatIf)],
  ['Print', h(PrintView)],
  ['Privacy', h(Privacy)],
];

function renderScreen(node) {
  return renderToStaticMarkup(
    h(InstitutionProvider, null, h(StoreProvider, null, node))
  );
}

test('every student screen renders on a cold boot without throwing', () => {
  for (const [name, node] of SCREENS) {
    let html = '';
    assert.doesNotThrow(() => {
      html = renderScreen(node);
    }, `${name} crashed while rendering`);
    assert.ok(html.length > 200, `${name} rendered nothing (${html.length} bytes)`);
  }
});

test('the graph views build their scale before the geometry that reads it', () => {
  // The bug this pins: `const yFor = (v) => scaleToPlot(dom, v, …)` sits above
  // `const dom = niceChartDomain(…)`. TypeScript allows it — the closure hides
  // the order — and every EAGER `const projPts = …yFor(…)` below it throws
  // `Cannot access 'dom' before initialization` the first time the screen has
  // data, i.e. for the students who matter.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const name of ['FlightPath.tsx', 'Milestones.tsx']) {
    const src = readFileSync(path.join(root, 'src', 'views', name), 'utf8');
    const domAt = src.indexOf('const dom = niceChartDomain');
    assert.ok(domAt > 0, `${name} no longer derives its axis with niceChartDomain`);
    const firstCall = src.indexOf('yFor(');
    assert.ok(firstCall === -1 || domAt < firstCall, `${name}: the scale is read before the domain exists`);
    // …and the scale helper itself is declared after the domain it closes over.
    const yForAt = src.indexOf('const yFor');
    assert.ok(yForAt === -1 || domAt < yForAt, `${name}: yFor is declared above dom`);
  }
});

test('the admin console boots too (its own provider, sign-in path)', () => {
  // The console is a separate entry (admin.html) with separate state, and last
  // release rewrote its phone chrome — the same "compiles, then dies at paint"
  // class. Unauthenticated, it must render the sign-in card, not throw.
  let html = '';
  assert.doesNotThrow(() => {
    html = renderToStaticMarkup(h(AdminProvider, null, h(AdminApp)));
  }, 'AdminApp crashed while rendering');
  assert.ok(html.length > 200, `admin rendered ${html.length} bytes`);
  assert.match(html, /Admin Console|Checking the configuration backend/);
});

