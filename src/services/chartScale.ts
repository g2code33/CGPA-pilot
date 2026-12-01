// ─────────────────────────────────────────────────────────────────────────
// THE PLOT SCALE BOTH GRAPHS USE.
//
// A CGPA never leaves a narrow band: a student holding 3.14 projected against a
// 3.75 ceiling has data spanning 0.6 of a 0–4 axis. Scaled to the grading
// ceiling (what both graphs used to do), that band is ~15% of the plot — every
// line jammed against the top edge, the bottom half empty, and the differences a
// student came to read (3.14 vs 3.31 vs 3.75) compressed into a few pixels. The
// reported symptom was exactly that: "the below is empty and the top is
// scattered".
//
// So the domain is derived from the numbers actually drawn, padded to a tick
// step the eye can read, with a minimum span so a flat projection still draws a
// legible band instead of a single line on the top border.
// ─────────────────────────────────────────────────────────────────────────

export type ChartDomain = {
  lo: number;
  hi: number;
  /** hi - lo, after padding and snapping. */
  span: number;
  /** Gridline values, lo → hi inclusive, snapped to `step`. */
  ticks: number[];
  step: number;
  /** Decimal places to print these ticks with (3.10, not 3.1). */
  decimals: number;
  /**
   * How much of the plot height the DATA occupies (0–1). 1 would mean the lines
   * touch both edges; the padding keeps it under 1. Below ~0.5 the chart is
   * mostly whitespace, which is what this module exists to prevent.
   */
  occupancy: number;
};

/** Tick ladder — steps a human reads as "nice" on a GPA axis. */
const STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5];

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * @param values every number the chart will draw (series points, reference
 *        lines, thresholds). Non-finite/null entries are ignored, so a pending
 *        semester with no CGPA cannot collapse the domain.
 * @param opts.floor/ceiling  clamp the domain to the grading range (default 0
 *        and no ceiling) — a CGPA axis should not invent negative ticks.
 * @param opts.minSpan        minimum axis span, so identical values still plot.
 * @param opts.padRatio       headroom as a fraction of the data range.
 * @param opts.targetTicks    how many gridlines to aim for.
 */
export function niceChartDomain(
  values: Iterable<number | null | undefined>,
  opts: {
    floor?: number;
    ceiling?: number;
    minSpan?: number;
    padRatio?: number;
    targetTicks?: number;
  } = {}
): ChartDomain {
  const floor = opts.floor ?? 0;
  const ceiling = opts.ceiling;
  const minSpan = opts.minSpan ?? 0.3;
  const padRatio = opts.padRatio ?? 0.2;
  const targetTicks = opts.targetTicks ?? 6;

  const seen: number[] = [];
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) seen.push(v);
  }
  if (!seen.length) {
    const hi = Math.max(floor, ceiling ?? floor + 1);
    const step = 1;
    return {
      lo: floor,
      hi,
      span: round4(hi - floor),
      ticks: ticksFrom(floor, hi, step),
      step,
      decimals: 1,
      occupancy: 0,
    };
  }

  let lo = Math.min(...seen);
  let hi = Math.max(...seen);

  // A flat projection (every scenario the same number) would plot as a line on
  // an edge; give it a band to breathe in.
  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }

  const pad = (hi - lo) * padRatio;
  lo -= pad;
  hi += pad;
  if (lo < floor) lo = floor;
  // Never hide a point that sits above the grading ceiling (an over-ceiling
  // projection is a real signal), so the clamp only applies when the ceiling is
  // itself within reach of the data.
  if (ceiling !== undefined && hi > ceiling && Math.max(...seen) <= ceiling) hi = ceiling;

  let step = STEPS[STEPS.length - 1];
  for (const s of STEPS) {
    if ((hi - lo) / s <= targetTicks) {
      step = s;
      break;
    }
  }
  // Snap the ends OUT to the step so the outermost gridlines sit exactly on the
  // plot edges and every label lands on a round number.
  const snappedLo = Math.max(floor, Math.floor(round4(lo / step)) * step);
  const snappedHi = Math.ceil(round4(hi / step)) * step;
  lo = round4(snappedLo);
  hi = round4(snappedHi);

  const span = round4(hi - lo);
  const data = round4(Math.max(...seen) - Math.min(...seen));
  return {
    lo,
    hi,
    span,
    step,
    ticks: ticksFrom(lo, hi, step),
    decimals: step >= 0.5 ? 1 : 2,
    occupancy: span > 0 ? round4(data / span) : 0,
  };
}

function ticksFrom(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  const n = Math.round((hi - lo) / step);
  for (let i = 0; i <= n; i++) out.push(round4(lo + i * step));
  return out;
}

/**
 * Push a column of label positions apart to a minimum gap, keeping the group
 * inside [lo, hi].
 *
 * The end-of-line value chips on a scenario chart routinely sit within 0.02
 * CGPA of each other — the whole point of the chart is that the scenarios are
 * CLOSE — so three 16px chips stack into one unreadable smudge at the right
 * edge. This resolves them the way a map does: sort, separate downward, then
 * slide the whole group back up if it runs past the frame.
 */
export function spreadLabels(
  positions: number[],
  minGap: number,
  lo = -Infinity,
  hi = Infinity
): number[] {
  if (!positions.length) return [];
  const order = positions
    .map((y, i) => ({ y, i }))
    .sort((a, b) => a.y - b.y);
  const out = new Array<number>(positions.length);
  let prev = -Infinity;
  for (const { y, i } of order) {
    const placed = Math.max(y, prev + minGap);
    out[i] = placed;
    prev = placed;
  }
  const overflow = prev - hi;
  if (overflow > 0) {
    for (const { i } of order) out[i] -= overflow;
    // Sliding up can push the top one under the frame; clamp the group as a
    // whole rather than re-colliding individual labels.
    const under = lo - out[order[0].i];
    if (under > 0) for (let k = 0; k < out.length; k++) out[k] += under;
  }
  return out;
}

/**
 * A pixel y-coordinate for a value, in a plot whose top is PAD_T and whose
 * bottom is H - PAD_B. Values outside the domain are clamped to the frame, so a
 * stray projection cannot draw over the axis labels.
 */
export function scaleToPlot(
  dom: ChartDomain,
  value: number,
  plotTop: number,
  plotBottom: number
): number {
  const t = (value - dom.lo) / (dom.span || 1);
  const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
  return plotBottom - clamped * (plotBottom - plotTop);
}
