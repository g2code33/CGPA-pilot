// ─────────────────────────────────────────────────────────────────────────
// PRINT — what actually reaches the paper.
//
// The report: "fix the printing, there must not be free spaces, and the
// appearance is not nice" — with a screenshot of a Print preview whose FIRST
// page was a full sheet of the app's brand gradient and whose content sat on
// page 2. Cause: the print stylesheet hid `.app-root`, but `.app-root` is not
// the whole document — `#root` is `height:100%` (so on paper it is one empty
// full-height box, because Chrome resolves percentage heights against the page
// box in print), and full-screen surfaces mount BESIDE it (the Sky Dash splash
// returns its own root element; dialogs and portals attach to document.body).
// Every print surface inherited that ghost page.
//
// Layout is not measurable without a browser, so these assertions pin the two
// things that ARE checkable: the invariants of the print stylesheet, and the
// exact HTML the print engine composes.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
const print = await import('../src/services/scopedPrint.ts');

/** The @media print block, in isolation, so screen rules can't satisfy a test. */
function printBlock(source) {
  const start = source.indexOf('@media print {');
  assert.ok(start >= 0, 'index.css must have an @media print block');
  let depth = 0;
  for (let i = start + '@media print'.length; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced @media print block');
}

const block = printBlock(css);
const rule = (selector) => {
  const at = block.indexOf(selector);
  if (at === -1) return null;
  const open = block.indexOf('{', at);
  const close = block.indexOf('}', open);
  return block.slice(open + 1, close).replace(/\s+/g, ' ').trim();
};

test('the WHOLE document is hidden while printing, not just .app-root', () => {
  const hidden = rule("body[data-print-scope='sheet'] > :not(#cgpa-print-root)");
  assert.ok(hidden, 'print must hide every body-level child of the print root');
  assert.match(hidden, /display:\s*none\s*!important/);
  // …and the print root must be the thing that IS shown.
  const shown = rule('#cgpa-print-root {\n    display: block');
  assert.ok(shown && /display:\s*block\s*!important/.test(shown), 'print root must be displayed');
});

test('the root chain gives up its 100% height in print (no ghost first page)', () => {
  const html = rule('html,\n  body {\n    height: auto');
  assert.ok(html, 'html/body must be height:auto inside @media print');
  assert.match(html, /height:\s*auto\s*!important/);
  // Belt and braces: the old rule survived as a red herring — .app-root alone
  // is NOT enough, so it must not be the mechanism the sheet relies on.
  assert.doesNotMatch(
    block,
    /\.app-root\s*\{[^}]*display:\s*none[^}]*\}\s*\n\s*#cgpa-print-root\s*\{\s*\n?\s*display:\s*block/,
    'hiding only .app-root is the bug; it must be subsumed by the body-level rule'
  );
});

test('screen layout utilities are neutralised inside the print root', () => {
  const sizing = rule("[class*='min-h-'],");
  assert.ok(sizing, 'min-h/h-screen/flex-1 clones must be reset');
  for (const prop of ['min-height: 0 !important', 'height: auto !important']) {
    assert.ok(sizing.includes(prop), `sizing reset must include ${prop}`);
  }
  assert.match(block, /\[class\*='sticky'\][\s\S]{0,120}position:\s*static\s*!important/);
  assert.match(block, /\[class\*='overflow-'\][\s\S]{0,160}overflow:\s*visible\s*!important/);
  assert.match(block, /\[class\*='bg-gradient'\][\s\S]{0,200}background-image:\s*none\s*!important/);
  assert.match(block, /box-shadow:\s*none\s*!important/);
});

/**
 * Every (selector, declarations) pair inside @media print. Comments are
 * stripped first: they sit directly before a rule, so the naive parse folds
 * them into that rule's selector and a word inside a comment would then read
 * as if it were a selector (which is how this helper once "found" a rule that
 * was really the one above it).
 */
function printRules(source) {
  const bare = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return [...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1].replace(/\s+/g, ' ').trim(),
    body: m[2].replace(/\s+/g, ' ').trim(),
  }));
}

test('a cloned gradient panel cannot paint a page of indigo (or vanish its text)', () => {
  // Next-Semester's plan card is `bg-gradient-to-br … text-white`: cloned onto
  // paper that is a full page of solid colour with WHITE writing on it. Both
  // halves of that must be answered in one rule.
  const rules = printRules(block);
  const wash = rules.find((r) => /bg-gradient/.test(r.sel) && /background-color:\s*transparent/.test(r.body));
  assert.ok(wash, 'a rule must flatten the gradient wash (background-color: transparent)');
  assert.match(wash.body, /background-image:\s*none\s*!important/);
  // `[class*='bg-gradient'] *` — the DESCENDANTS, which is where the text lives.
  assert.match(wash.sel, /bg-gradient'\]\s*\*\s*$/, 'the wash rule must cover the panel CHILDREN, not only the panel');
  // …and the text that was white must be told to become ink, or the sheet ends
  // up with an invisible paragraph where the hero band used to be.
  const ink = rules.find((r) => /bg-gradient/.test(r.sel) && /text-white/.test(r.sel));
  assert.ok(ink, 'white text inside a stripped panel must be turned to ink');
  assert.match(ink.body, /color:\s*#0f172a\s*!important/);
});

test('a report section may break across pages, but its parts may not', () => {
  // `page-break-inside: avoid` on a BLOCK taller than the space left moves the
  // whole block to the next page — the half-empty sheet people reported.
  const b = rule('.print-block');
  assert.ok(b, '.print-block must still be styled');
  assert.doesNotMatch(b, /page-break-inside:\s*avoid/, '.print-block must be breakable');
  assert.doesNotMatch(b, /break-inside:\s*avoid/, '.print-block must be breakable');
  // The units that must stay whole are the small ones — and NOT .print-card,
  // which wraps whole tables: making it atomic is how a sheet ends up with a
  // half-empty page while the card jumps to the next one.
  assert.doesNotMatch(rule('.print-card'), /break-inside:\s*avoid/, '.print-card may wrap a multi-page table');
  assert.match(rule('#cgpa-print-root tr'), /break-inside:\s*avoid/);
  assert.match(rule('.print-metrics'), /break-inside:\s*avoid/, 'a 3-up metric row must not split');
});

test('the letterhead repeats on every page WITHOUT fixed positioning', () => {
  // `position: fixed` is the trap: Chromium prints a fixed box at the top of
  // EVERY page — on top of whatever content is there. Page 2 of a report used
  // to have the brand band overprinted across its first rows, and the only way
  // to dodge it is a fat @page margin, which buys a dead band on every page
  // (the "free space" complaint) and breaks the moment the user edits margins
  // in the print dialog. The frame table repeats the bands as LAYOUT instead.
  const doc = print.buildPrintDocument({ title: 'T' }, '<p>x</p>');
  assert.doesNotMatch(doc, /print-header[^>]*position:fixed/, 'the header must never be an overlay');
  assert.doesNotMatch(doc, /print-footer[^>]*position:fixed/, 'the footer must never be an overlay');
  assert.ok(doc.indexOf('class="print-header"') < doc.indexOf('class="print-content"'));
  assert.ok(doc.indexOf('class="print-footer"') < doc.indexOf('class="print-content"'),
    'the footer row must be declared before the body row so it can sit at the page foot');
  // The repeating mechanism itself.
  assert.match(rule('.print-frame > thead'), /display:\s*table-header-group/);
  assert.match(rule('.print-frame > tfoot'), /display:\s*table-footer-group/);
  // …and the body row must be allowed to break, or a long report is clipped to
  // one page inside a single unbreakable table cell.
  assert.match(rule('.print-frame > tbody > tr > td'), /break-inside:\s*auto/);
  // Margins are then just the printable area: tight, but not below what an A4
  // printer reliably handles.
  const page = rule('@page');
  assert.ok(page && /size:\s*A4/.test(page), 'A4 must stay declared');
  const m = /margin:\s*(\d+(?:\.\d+)?)mm/.exec(page ?? '');
  assert.ok(m, '@page must declare a margin');
  const top = Number(m[1]);
  assert.ok(top >= 9 && top <= 14, `top margin ${top}mm must be printer-safe without wasting paper`);
});

test('the composed sheet is titled like a document, not like a button', () => {
  const doc = print.buildPrintDocument(
    {
      title: 'Print Summary',
      institutionLabel: 'UCC',
      programmeName: 'Pharmacy',
      curriculumVersion: '2024.2',
    },
    '<table><tr><td>CGPA</td><td>3.94</td></tr></table>'
  );
  // "Print Summary" is a button label; the sheet must be titled "Summary".
  assert.match(doc, /<h1>Summary<\/h1>/);
  assert.doesNotMatch(doc, /<h1>Print /, 'the verb must not reach the paper');
  // The band owns the institution (it repeats on every page); the sheet's own
  // meta line carries only what is unique to THIS document.
  assert.match(doc, /class="print-title-meta">Pharmacy · curriculum v2024\.2<\/div>/);
  assert.doesNotMatch(doc, /class="print-title-meta">[^<]*UCC/, 'institution must not be printed twice per page');
  const band = doc.slice(doc.indexOf('class="print-header"'), doc.indexOf('class="print-footer"'));
  assert.ok(band.includes('UCC'), 'the header band carries the institution');
  // Title first, content, disclaimer last — all inside ONE flow container so
  // page 1 begins with content rather than the gap under the fixed header.
  const order = ['class="print-content"', 'class="print-title"', '<table>', 'class="print-disclaimer"'].map(
    (needle) => doc.indexOf(needle)
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    `structure must be content > title > body > disclaimer, got indexes ${order.join(',')}`
  );
});

test('sheet values are escaped — print HTML is built by string interpolation', () => {
  const doc = print.buildPrintDocument(
    { title: '</h1><img src=x onerror=alert(1)>', institutionLabel: 'A & B' },
    '<p>body</p>'
  );
  // Escaping is about the MARKUP, not the words: the payload may survive as
  // inert text, but the element must not exist. Check inside the tags.
  const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(doc)?.[1] ?? '<MISSING>';
  assert.doesNotMatch(h1, /[<>]/, 'the title must be text, never markup');
  assert.match(h1, /&lt;/, 'angle brackets must arrive escaped');
  const meta = /class="print-title-meta">([\s\S]*?)<\/div>/.exec(doc);
  assert.equal(meta, null, 'no programme/version means no meta line, not an empty one');
  // The institution now shows in the header band — escaped there too.
  const band = /class="print-header"[\s\S]*?A &amp; B/.exec(doc);
  assert.ok(band, 'the institution label must arrive escaped in the band');
  const payload = print.buildPrintDocument(
    { institutionLabel: '</div><img src=x onerror=alert(1)>' },
    '<p>b</p>'
  );
  assert.doesNotMatch(payload, /<img src=x/, 'a label must never open a tag of its own');
});

test('the logo on the sheet is the admin logo, resolved like everywhere else', () => {
  const doc = print.buildPrintDocument(
    { title: 'Sheet', appLogo: 'asset:catalog/appearance/logo-1.png', institutionLogo: 'data:image/png;base64,AAA' },
    '<p>x</p>'
  );
  assert.match(doc, /src="[^"]*\/api\/assets\/catalog\/appearance\/logo-1\.png"/, 'asset refs must resolve to the API URL');
  assert.match(doc, /src="data:image\/png;base64,AAA"/);
});

// ── cloned form state ────────────────────────────────────────────────────
// A DOM-free stand-in: copyFormState is duck-typed on purpose, so the contract
// (live values must reach the serialised clone) is testable without a browser.

function field(init) {
  const attrs = { ...(init.attrs ?? {}) };
  return {
    tagName: init.tag,
    type: init.type,
    value: init.value,
    checked: init.checked,
    selectedIndex: init.selectedIndex,
    options: (init.options ?? []).map((o) => field({ tag: 'option', attrs: { selected: o ? '' : undefined } })),
    textContent: init.text,
    attrs,
    setAttribute(n, v) {
      this.attrs[n] = v;
    },
    removeAttribute(n) {
      delete this.attrs[n];
    },
    getAttribute(n) {
      return this.attrs[n];
    },
  };
}

test('cloned inputs keep what the user typed (a print must not be blank)', () => {
  const fields = [
    field({ tag: 'INPUT', type: 'text', value: '4.00' }),
    field({ tag: 'INPUT', type: 'checkbox', checked: true }),
    field({ tag: 'TEXTAREA', value: 'finish sem 2 at 4.0' }),
    field({ tag: 'SELECT', selectedIndex: 1, options: [false, true, false] }),
  ];
  // The live side carries React's properties; the clone is a fresh copy with
  // only the ORIGINAL attributes (that is exactly what cloneNode produces).
  const live = { querySelectorAll: () => fields };
  const cloned = fields.map((f) => ({ ...f, attrs: {}, value: undefined, checked: undefined, textContent: '' }));
  // Re-point the clone's own list at the clone fields (structural copy).
  const cloneRoot = { querySelectorAll: () => cloned };

  print.copyFormState(live, cloneRoot);

  assert.equal(cloned[0].attrs.value, '4.00', 'a text input must serialise its live value');
  assert.equal(cloned[1].attrs.checked, '', 'a checked box must print checked');
  assert.equal(cloned[2].textContent, 'finish sem 2 at 4.0', 'textarea content is not an attribute');
  assert.equal(cloned[3].options[1].attrs.selected, '', 'the chosen option keeps `selected`');
  assert.equal(cloned[3].options[0].attrs.selected, undefined, 'and the others must not');
});

test('an empty field is left alone rather than printed as a stray attribute', () => {
  const live = { querySelectorAll: () => [field({ tag: 'INPUT', type: 'text', value: '' })] };
  const cloneField = { ...field({ tag: 'INPUT', type: 'text' }), attrs: {} };
  print.copyFormState(live, { querySelectorAll: () => [cloneField] });
  assert.equal(cloneField.attrs.value, undefined, 'no value → no attribute (an empty box is still a blank box)');
});

test('a length mismatch cannot throw (the clone is not guaranteed identical)', () => {
  const live = { querySelectorAll: () => [field({ tag: 'INPUT', type: 'text', value: 'x' }), field({ tag: 'INPUT', type: 'text', value: 'y' })] };
  const only = [{ tagName: 'INPUT', attrs: {}, setAttribute(n, v) { this.attrs[n] = v; } }];
  print.copyFormState(live, { querySelectorAll: () => only });
  assert.equal(only[0].attrs.value, 'x');
});

test('the swap is GATED — a direct Ctrl+P must not print a blank page', () => {
  // The engine hides the app to print its own sheet. Applied unconditionally,
  // printing with Ctrl+P (no sheet composed) yielded a BLANK document: the app
  // hidden, the print root empty, nothing to say why.
  assert.match(block, /body\[data-print-scope='sheet'\] > :not\(#cgpa-print-root\)/);
  assert.match(block, /body\[data-print-scope='sheet'\] #cgpa-print-root/);
  assert.doesNotMatch(
    block,
    /^\s*body > :not\(#cgpa-print-root\)/m,
    'an ungated rule would hide the live app for a direct print too'
  );
  // The engine must set and clear the attribute around the print call.
  const src = readFileSync(new URL('../src/services/scopedPrint.ts', import.meta.url), 'utf8');
  assert.match(src, /document\.body\.dataset\.printScope = 'sheet';/);
  assert.match(src, /delete document\.body\.dataset\.printScope;/);
  const set = src.indexOf("document.body.dataset.printScope = 'sheet';");
  const trigger = src.indexOf('window.print();');
  assert.ok(set < trigger, 'the scope must be applied BEFORE printing, not after');
});

test('screen-layout neutralisers cover the live app too, not only the sheet', () => {
  // Cloned sections and a direct Ctrl+P have the SAME failure modes (full-page
  // gradient hero, clipped scroll box, sticky bar), so the rules hang off
  // `body`, not off `#cgpa-print-root`.
  assert.match(block, /body \[class\*='min-h-'\]/);
  assert.match(block, /body \[class\*='bg-gradient'\] \*/);
  assert.match(block, /body \[class\*='overflow-'\]/);
  assert.doesNotMatch(block, /#cgpa-print-root \[class\*='min-h-'\]/, 'the print-root-scoped form left direct prints broken');
});

test('the letterhead says who, the footer says what, and neither repeats the title', () => {
  const doc = print.buildPrintDocument(
    { title: 'What-If · Scenario 3.50', institutionLabel: 'UCC · School of Pharmacy', tagline: 'Navigate your future' },
    '<p>x</p>'
  );
  const header = /class="print-header"([\s\S]*?)class="print-footer"/.exec(doc)?.[1] ?? '';
  const footer = /class="print-footer"([\s\S]*?)<\/div>/.exec(doc)?.[1] ?? '';
  assert.match(header, /UCC · School of Pharmacy/, 'every page must still identify the institution');
  assert.doesNotMatch(header, /What-If · Scenario 3\.50/, '…but the document title belongs to the sheet, not the band');
  assert.match(footer, /What-If · Scenario 3\.50/, 'the footer carries the title, so page 2+ is still identifiable');
  assert.match(footer, /Generated with CGPA PILOT/);
});

test('one ROW per section, and a page break only where the document asks for one', () => {
  const doc = print.buildPrintDocument(
    { title: 'Full Report' },
    [{ html: '<p>A</p>' }, { html: '<p>B</p>' }, { html: '<p>C</p>', breakBefore: true }]
  );
  const rows = doc.match(/<tr class="print-block[^"]*">/g) ?? [];
  assert.equal(rows.length, 3, 'each section must be a row of the frame table');
  assert.equal(
    rows.filter((r) => r.includes('print-page-break')).length,
    1,
    'only the section marked breakBefore may start a page'
  );
  // A forced break inside a table CELL is unreliable; between rows it is not.
  assert.match(rule('.print-page-break'), /page-break-before:\s*always/);
  // The heading must not be orphaned, and the one-line disclaimer must not be
  // pushed onto a page of its own: they ride in the first and last rows.
  const body = doc.slice(doc.indexOf('<tbody>'));
  const first = body.slice(0, body.indexOf('</tr>'));
  assert.match(first, /class="print-title"/, 'the title shares row 1');
  const last = doc.slice(doc.lastIndexOf('<tr'));
  assert.match(last, /class="print-disclaimer"/, 'the disclaimer shares the last row');
  // A plain string (printSection) is still exactly one row.
  const solo = print.buildPrintDocument({ title: 'Summary' }, '<p>only</p>');
  assert.equal((solo.match(/<tr class="print-block/g) ?? []).length, 1);
  assert.doesNotMatch(solo, /print-page-break/, 'a single section can never break before itself');
  // printHtml must forward the composer's intent, not invent its own.
  const src = readFileSync(new URL('../src/services/scopedPrint.ts', import.meta.url), 'utf8');
  assert.match(src, /breakBefore: s\.pageBreakBefore/);
});

// ── The milestone table on paper == the milestone table on screen ─────────
// The print sheet and the multi-section report each hand-rolled their own copy
// of the flight-path table, both filtered to level ends, and both printed a bare
// "Now" instead of the position sentence. On paper a mid-semester student got a
// shorter plan than the one on their screen, with a "Now" row that named no level
// — the one line on the sheet that has to say which level it is talking about.
// One shared row builder now feeds both.
test('flightTableRows keeps the acted-on semester and the full position sentence', async () => {
  const fp = await import('../src/services/flightPathService.ts');
  const grading = { id: 'g', name: 'g', bands: [{ grade: 'A', minScore: 0, maxScore: 100, points: 4.0 }] };
  const model = fp.buildFlightPath(
    {
      currentPoints: 252.8,
      currentCredits: 79,
      currentCgpa: 3.2,
      currentLevelIndex: 2,
      currentSemesterIndex: 2,
      semesterRole: 'finish-current',
      nowDetail: 'Now · Level 300 · Semester 1 — confirmed through Level 200 · Semester 2 (you are finishing this semester)',
      remainingSlots: [
        { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 1, label: 'Level 300 · Semester 1', credits: 17, courseCount: 5 },
        { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 2, label: 'Level 300 · Semester 2', credits: 17, courseCount: 5 },
        { levelIndex: 4, levelLabel: 'Level 400', semesterIndex: 1, label: 'Level 400 · Semester 1', credits: 18, courseCount: 5 },
      ],
      assumedFutureGpa: 3.2,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
    },
    grading,
    { id: 'c', name: 'c', bands: [{ label: 'Pass', minCgpa: 0, maxCgpa: 4 }].map((b) => ({ id: 'p', tone: 'gray', ...b })) }
  );
  const rows = fp.flightTableRows(model.milestones);
  const names = rows.map((r) => r[0]);
  assert.ok(names[0].startsWith('Now ·'), 'the Now row must carry the position sentence, not a bare "Now"');
  assert.match(names[0], /confirmed through Level 200 · Semester 2/);
  assert.ok(
    names.some((n) => /Finish Level 300 — Semester 1/.test(n)),
    'the semester the student is finishing must be on the paper too'
  );
  // Four cells per row, exactly the columns the sheet and the report declare.
  assert.ok(rows.every((r) => r.length === 4));
  // Nothing printed is a superset/subset of the on-screen list: same filter.
  const shown = model.milestones.filter((m) => m.kind === 'current' || m.isLevelEnd || m.isGraduation || m.isActedOn);
  assert.equal(rows.length, shown.length);
});
