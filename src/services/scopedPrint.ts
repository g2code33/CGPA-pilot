// ─────────────────────────────────────────────────────────────────────────
// SCOPED PRINT ENGINE (Prompt 15)
//
// Browser-native printing of a SINGLE section (or a composed multi-section
// report) without printing the rest of the app. We render the printable
// content into a hidden #cgpa-print-root container; the print stylesheet hides
// the live app (.app-root) and shows only that container. Uses the browser's
// print dialog / Save-as-PDF — no online or paid service, fully offline.
//
// Privacy: content is cloned/rendered in memory, shown only during printing,
// and removed immediately after. Nothing is persisted; no identity fields
// (name, ID, email, phone, account) are collected or included.
// ─────────────────────────────────────────────────────────────────────────

import { resolveAssetUrl } from '../config/assets';
import { DEFAULT_TAGLINE } from '../config/branding';

export interface PrintBranding {
  title: string;
  institutionLabel?: string;
  programmeName?: string;
  curriculumVersion?: string;
  /** Small note distinguishing target vs projection. */
  disclaimer?: string;
  /** App logo image (data URL or bundled path) shown in the sheet header. */
  appLogo?: string;
  /** University / institution logo image shown in the sheet header. */
  institutionLogo?: string;
  /** Department / school logo shown in the header next to the university logo. */
  schoolLogo?: string;
  /** App tagline shown under the CGPA PILOT wordmark (defaults to the built-in). */
  tagline?: string;
  /** Default Save-as-PDF file name (browser print dialog). */
  fileName?: string;
}

/** Build the standard save name: CGPA PILOT - <position> - <document>. */
export function printFileName(positionLabel: string, docName: string): string {
  return `CGPA PILOT - ${positionLabel} - ${docName}`;
}

/** Make a string safe for use as a file name. */
function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
}

const DEFAULT_DISCLAIMER =
  'Targets are goals you set; projections and trajectories are scenarios based on assumed future results — not predicted grades or guaranteed outcomes. This sheet is anonymous: CGPA PILOT does not collect names, IDs, email, phone or account details.';

/** Escape text before it is placed into a print HTML template. All values
 *  interpolated here originate from configuration or numeric engine output,
 *  but escaping is applied unconditionally as defense in depth. */
function esc(value: string | undefined | null): string {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The two letterhead bands, as [header, footer] so the frame can repeat them. */
function brandingBands(b: PrintBranding): [string, string] {
  const date = new Date().toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  // resolveAssetUrl: logos may be asset:<key> refs (R2) or data URLs.
  const appLogoUrl = b.appLogo ? resolveAssetUrl(b.appLogo) : undefined;
  const instLogoUrl = b.institutionLogo ? resolveAssetUrl(b.institutionLogo) : undefined;
  const schoolLogoUrl = b.schoolLogo ? resolveAssetUrl(b.schoolLogo) : undefined;
  const appLogo = appLogoUrl
    ? `<img src="${esc(appLogoUrl)}" alt="" style="width:30px;height:30px;object-fit:contain;border-radius:7px;">`
    : '';
  const instLogo = instLogoUrl
    ? `<img src="${esc(instLogoUrl)}" alt="" style="width:26px;height:26px;object-fit:contain;border-radius:6px;">`
    : '';
  const schoolLogo = schoolLogoUrl
    ? `<img src="${esc(schoolLogoUrl)}" alt="" style="width:26px;height:26px;object-fit:contain;border-radius:6px;">`
    : '';
  const taglineText = b.tagline?.trim() || DEFAULT_TAGLINE;
  /* The letterhead, as two in-flow bands.
   *
   * These used to be `position: fixed`, which repeats on every printed page —
   * but Chromium paints fixed boxes at the top/bottom of the PAGE, over
   * whatever content happens to be there, so page 2 of a report had the brand
   * band printed across its first rows. Reserving @page margin for it is not a
   * fix either: it buys a dead band on EVERY page (the "free space" this sheet
   * is supposed to avoid) and the overlap returns the moment the user edits the
   * margins in the print dialog.
   *
   * The reliable mechanism is the table one: the bands go into the <thead> and
   * <tfoot> of a one-row wrapper table, and `display: table-header-group` /
   * `table-footer-group` make a browser repeat them on every page as part of
   * the layout — never on top of it. Branding on every page, no dead band, no
   * overlap, no dependence on the margin settings.
   *
   * The header says WHO (wordmark, tagline, institution, date); the document
   * title belongs to the sheet's own <h1>, and the footer repeats it on
   * page 2+ so a loose page is still identifiable. */
  const header = `
    <div class="print-header" style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:0 2px 5px;border-bottom:2px solid #0f172a;overflow:hidden;">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        ${appLogo}
        <div style="min-width:0;">
          <div style="font-size:13px;font-weight:900;letter-spacing:0.5px;line-height:1.15;">
            CGPA <span style="color:#4f46e5;">PILOT</span>
          </div>
          <div style="font-size:8.5px;font-weight:700;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(taglineText)}</div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;justify-content:flex-end;min-width:0;">
        <div style="min-width:0;text-align:right;">
          ${b.institutionLabel ? `<div style="font-size:10px;font-weight:800;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(b.institutionLabel)}</div>` : ''}
          <div style="font-size:9px;color:#64748b;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${date}</div>
        </div>
        ${schoolLogo}${instLogo}
      </div>
    </div>`;

  const footer = `
    <div class="print-footer" style="text-align:center;padding:4px 2px 0;border-top:1px solid #cbd5e1;font-size:8.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(documentTitle(b))} · Generated with CGPA PILOT</div>`;
  return [header, footer];
}

/**
 * `title` arrives as a BUTTON label ("Print Summary", "Print Scenario") — on
 * paper the verb is nonsense, so it is dropped and the document is titled by
 * what it IS. Both the <h1> and the repeating footer read this, so the two can
 * never disagree about what the sheet is called.
 */
export function documentTitle(b: PrintBranding): string {
  return b.title?.trim().replace(/^print(?:\s+the)?\s+/i, '') || 'Report';
}

/**
 * The sheet's own heading. Institution · programme · curriculum
 * version go on the right so a printed page can be identified without the app.
 */
function sheetTitleHtml(b: PrintBranding): string {
  const title = documentTitle(b);
  // What the letterhead cannot say. The fixed band already carries the
  // institution and the date on every page, so repeating them a centimetre
  // lower is clutter, not detail — this line is for the two facts unique to the
  // document: which programme, which curriculum version.
  const meta = [
    b.programmeName?.trim(),
    b.curriculumVersion ? `curriculum v${b.curriculumVersion}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return `<div class="print-title">
    <h1>${esc(title)}</h1>
    ${meta ? `<div class="print-title-meta">${esc(meta)}</div>` : ''}
  </div>`;
}

function disclaimerHtml(b?: string): string {
  return `<div class="print-disclaimer" style="margin-top:12px;padding:6px 8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:9.5px;color:#64748b;">${b ?? DEFAULT_DISCLAIMER}</div>`;
}

/**
 * The complete print document for a sheet: fixed branded letterhead, then ONE
 * flow container holding the title, the body and the disclaimer.
 *
 * Exported because the whole contract of "what ends up on paper" lives here —
 * both print paths (clone-a-section, compose-HTML) must produce the same
 * structure, and a test can assert it on the string without a DOM.
 */
/** A block of the sheet: markup, optionally starting on a fresh page. */
export type PrintFlow = string | { html: string; breakBefore?: boolean };

export function buildPrintDocument(
  branding: PrintBranding,
  contentHtml: PrintFlow | PrintFlow[]
): string {
  const [header, footer] = brandingBands(branding);
  const sections: PrintFlow[] = Array.isArray(contentHtml) ? contentHtml : [contentHtml];
  /* One <tr> per section.
   *
   * Everything could have gone into a single cell, but a FORCED break
   * (`break-before: page`, which is how the Full Report starts Flight Path, Next
   * Semester and the Pilot Brief on their own pages) is not reliable inside a
   * table cell — engines disagree, and the usual symptom is the break silently
   * vanishing, i.e. a "three-page" report printed as one long page. Between two
   * table ROWS it is well supported, so each section is a row of its own and
   * `print-page-break` moves onto the row itself.
   *
   * The title rides in the FIRST row (a heading orphaned at the foot of a page
   * is worse than a slightly long row); the disclaimer rides in the LAST, so a
   * one-line note is never pushed onto a page of its own. */
  const rows = sections
    .map((raw, i) => {
      const item = typeof raw === 'string' ? { html: raw } : raw;
      // Only honoured between rows, which is exactly where a browser honours it.
      const breaks = i > 0 && item.breakBefore ? ' print-page-break' : '';
      const cell = [
        i === 0 ? sheetTitleHtml(branding) : '',
        item.html,
        i === sections.length - 1 ? disclaimerHtml(branding.disclaimer) : '',
      ]
        .filter(Boolean)
        .join('');
      return `<tr class="print-block${breaks}"><td class="print-content">${cell}</td></tr>`;
    })
    .join('');
  return `
    <table class="print-frame">
      <thead><tr><td>${header}</td></tr></thead>
      <tfoot><tr><td>${footer}</td></tr></tfoot>
      <tbody>${rows}</tbody>
    </table>
  `;
}

/**
 * Copy live form state onto a CLONE of a section before it is serialised.
 *
 * React stores what the user typed in DOM *properties*, while `cloneNode()`
 * copies only attributes — so a cloned screen section serialises with every
 * input, textarea and select EMPTY. On paper that is a blank box exactly where
 * the student's own numbers should be: print a What-If sheet and the assumed
 * GPA is gone, print the Next-Semester plan and the credits you typed are gone.
 * The clone is a structural copy of the source, so the two lists align by
 * index. Duck-typed on purpose (no `instanceof`): it must also work on the
 * minimal DOM the tests use.
 */
export function copyFormState(source: Element, clone: Element): void {
  const from = Array.from(source.querySelectorAll('input, textarea, select'));
  const to = Array.from(clone.querySelectorAll('input, textarea, select'));
  const n = Math.min(from.length, to.length);
  for (let i = 0; i < n; i++) {
    const src = from[i] as HTMLInputElement & { type?: string; value?: string; checked?: boolean; selectedIndex?: number };
    const dst = to[i] as HTMLElement & {
      setAttribute: (n: string, v: string) => void;
      removeAttribute?: (n: string) => void;
      options?: ArrayLike<HTMLElement>;
    };
    const tag = String(dst.tagName ?? '').toLowerCase();
    if (tag === 'select') {
      const idx = typeof src.selectedIndex === 'number' ? src.selectedIndex : -1;
      const opts = Array.from(dst.options ?? []);
      opts.forEach((o, j) => {
        const el = o as HTMLElement & { setAttribute: (n: string, v: string) => void; removeAttribute?: (n: string) => void };
        if (j === idx) el.setAttribute('selected', '');
        else el.removeAttribute?.('selected');
      });
      continue;
    }
    if (tag === 'textarea') {
      (dst as unknown as { textContent: string }).textContent = String(src.value ?? '');
      continue;
    }
    const type = String(src.type ?? '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if (src.checked) dst.setAttribute('checked', '');
      else dst.removeAttribute?.('checked');
      continue;
    }
    if (typeof src.value === 'string' && src.value !== '') dst.setAttribute('value', src.value);
  }
}

function ensureRoot(): HTMLElement {
  let root = document.getElementById('cgpa-print-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'cgpa-print-root';
    document.body.appendChild(root);
  }
  return root;
}

let cleanupTimer: ReturnType<typeof setTimeout> | null = null;

function triggerPrintAndCleanup(root: HTMLElement, fileName?: string) {
  const originalTitle = document.title;
  const pretty = fileName ? sanitizeFileName(fileName) : '';
  if (pretty) document.title = pretty; // becomes the Save-as-PDF default name

  const cleanup = () => {
    root.innerHTML = '';
    document.title = originalTitle;
    // Hand the document back: without the attribute the print rules treat the
    // page as a direct print again (see `body[data-print-scope='sheet']`).
    delete document.body.dataset.printScope;
    window.removeEventListener('afterprint', cleanup);
    if (cleanupTimer) clearTimeout(cleanupTimer);
  };
  window.addEventListener('afterprint', cleanup);
  // Fallback in case afterprint doesn't fire in some environments.
  cleanupTimer = setTimeout(cleanup, 1500);

  // The stylesheet swaps the document for the sheet ONLY while this is set, so
  // a Ctrl+P with an empty print root prints the app instead of a blank page.
  document.body.dataset.printScope = 'sheet';

  // Defer one frame so the DOM is laid out before printing.
  requestAnimationFrame(() => {
    try {
      window.print();
    } catch {
      cleanup();
    }
  });
}

/** Print a single DOM element (cloned) with branding. */
export function printSection(
  element: HTMLElement | null | undefined,
  branding: PrintBranding
): void {
  if (!element) return;
  const root = ensureRoot();
  const clone = element.cloneNode(true) as HTMLElement;
  // The live fields first (a clone alone loses them), then the screen-only UI.
  copyFormState(element, clone);
  // Drop any screen-only controls that were cloned along.
  clone.querySelectorAll('.no-print').forEach((n) => n.remove());
  // The title, the cloned section and the disclaimer live in ONE flow container
  // (the fixed letterhead reserves none), so page 1 starts with content instead
  // of the gap between the header rule and the first element.
  root.innerHTML = buildPrintDocument(branding, clone.outerHTML);
  triggerPrintAndCleanup(root, branding.fileName);
}

/** Print composed HTML sections (used by the full/summary reports). */
export function printHtml(
  sections: { html: string; pageBreakBefore?: boolean }[],
  branding: PrintBranding
): void {
  const root = ensureRoot();
  // Each section becomes a ROW of the frame table (see buildPrintDocument), so
  // the page breaks the composer asks for land between rows, where a browser
  // actually honours them.
  root.innerHTML = buildPrintDocument(
    branding,
    sections.map((s) => ({ html: s.html, breakBefore: s.pageBreakBefore }))
  );
  triggerPrintAndCleanup(root, branding.fileName);
}

// ── Small HTML helpers used by the composed reports ───────────────────────

/**
 * A table with NO rows prints as a ruled header over half a page of nothing —
 * the most common source of "free space" on these sheets (no milestones yet,
 * no pending semester, no custom scenarios). Say so in one line instead: the
 * sheet stays continuous and states something true.
 */
export const NO_ROWS_YET = 'Nothing in this section yet.';

export function htmlTable(headers: string[], rows: (string | number)[][]): string {
  if (!rows.length) {
    return `<p class="print-empty" style="margin:0;padding:5px 0;font-size:10px;color:#64748b;">${NO_ROWS_YET}</p>`;
  }
  const head = headers
    .map((h) => `<th style="text-align:left;border-bottom:1px solid #0f172a;padding:4px 6px;font-size:9.5px;text-transform:uppercase;letter-spacing:0.5px;color:#64748b;">${esc(h)}</th>`)
    .join('');
  const body = rows
    .map(
      (r) =>
        `<tr>${r
          .map(
            (c, i) =>
              `<td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;${i > 0 ? 'text-align:right;' : 'font-weight:600;'}">${esc(String(c))}</td>`
          )
          .join('')}</tr>`
    )
    .join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function metricGrid(items: { label: string; value: string; tone?: string }[]): string {
  // Flex-wrap, not a 3-column grid: a grid with six slots and four metrics (or
  // seven) leaves EMPTY CELLS — visible holes on paper that mean nothing. Each
  // card wants a third of the row but the last row STRETCHES to fill it, so the
  // block is always exactly as wide and as full as its content.
  return `<div class="print-metrics" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
    ${items
      .map(
        (it) => `<div class="print-card" style="text-align:center;flex:1 1 28%;min-width:92px;">
        <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#64748b;font-weight:700;">${esc(it.label)}</div>
        <div style="font-size:18px;font-weight:900;color:${it.tone ?? '#0f172a'};">${esc(it.value)}</div>
      </div>`
      )
      .join('')}
  </div>`;
}

export function sectionHeading(icon: string, title: string): string {
  return `<h2 style="font-size:13px;font-weight:900;margin:0 0 6px 0;">${icon} ${esc(title)}</h2>`;
}

export const TONE = {
  brand: '#4f46e5',
  emerald: '#059669',
  amber: '#d97706',
  red: '#dc2626',
  slate: '#475569',
};
