// ─────────────────────────────────────────────────────────────────────────
// The plot scale. Reported from a phone as "the below is empty and the top is
// scattered" — three scenario lines jammed into the top sixth of a 0–4 axis.
// These tests pin the two properties that make that impossible: the data must
// fill most of the plot, and the ticks must stay readable numbers.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { niceChartDomain, scaleToPlot, spreadLabels } from '../src/services/chartScale.ts';

// The reported journey: 3.10 confirmed, scenarios to 3.75, target line 3.60.
const SCENARIO = [3.1, 3.14, 3.28, 3.44, 3.6, 3.66, 3.75, 4.0];

test('the data fills the plot instead of hugging the top', () => {
  const d = niceChartDomain(SCENARIO, { floor: 0, ceiling: 4 });
  // Occupancy is (data range ÷ axis range): the old 0–4 axis gave 0.225 here.
  assert.ok(d.occupancy >= 0.5, `occupancy ${d.occupancy} — the chart would be mostly whitespace`);
  assert.ok(d.lo <= 3.1 && d.hi >= 4.0, `domain ${d.lo}–${d.hi} must contain every plotted value`);
  assert.ok(d.hi - d.lo <= 1.6, `domain ${d.lo}–${d.hi} is wider than the whole grading scale`);
});

test('every tick is a round number, printed consistently', () => {
  const d = niceChartDomain(SCENARIO, { floor: 0, ceiling: 4 });
  assert.ok(d.ticks.length >= 3 && d.ticks.length <= 9, `${d.ticks.length} gridlines`);
  for (const t of d.ticks) {
    assert.ok(t >= d.lo - 1e-9 && t <= d.hi + 1e-9, `tick ${t} outside ${d.lo}–${d.hi}`);
    assert.equal(Math.round(t * 100) % Math.round(d.step * 100), 0, `tick ${t} is off the ${d.step} step`);
  }
  // 3.1 would read as 3.10 next to 3.25 — decimals follow the step, not the value.
  assert.equal(d.decimals, d.step >= 0.5 ? 1 : 2);
});

test('a flat projection still draws a band', () => {
  // One semester left at a single assumed GPA: every series is the same number.
  const d = niceChartDomain([3.5, 3.5, 3.5], { floor: 0, ceiling: 4 });
  assert.ok(d.span > 0, 'a zero-height domain collapses the path to one line on the border');
  assert.ok(d.lo < 3.5 && d.hi > 3.5, `${d.lo}–${d.hi} should centre on the value`);
});

test('pending results (null) cannot collapse or stretch the domain', () => {
  const withNulls = niceChartDomain([3.2, null, undefined, NaN, 3.7], { floor: 0, ceiling: 4 });
  const without = niceChartDomain([3.2, 3.7], { floor: 0, ceiling: 4 });
  assert.deepEqual(withNulls, without);
});

test('no data at all still draws an axis, not an error', () => {
  const d = niceChartDomain([null, undefined], { floor: 0, ceiling: 4 });
  assert.equal(d.lo, 0);
  assert.equal(d.hi, 4);
  assert.deepEqual(d.ticks, [0, 1, 2, 3, 4]);
});

test('the axis never invents a negative CGPA', () => {
  const d = niceChartDomain([0.05, 0.2], { floor: 0, ceiling: 4 });
  assert.equal(d.lo, 0, 'padding below zero would print a -0.1 gridline');
  assert.ok(d.hi >= 0.2);
});

test('a value above the grading ceiling is not clipped away', () => {
  // A 4.5-point system, or a bonus rule: the point is the signal, the ceiling
  // is a reference — the domain must grow rather than drop the point.
  const d = niceChartDomain([3.9, 4.2, 4.4], { floor: 0, ceiling: 4 });
  assert.ok(d.hi >= 4.4, `${d.hi} would draw the graduation point off the plot`);
});

test('scaleToPlot clamps into the frame and keeps y increasing downward', () => {
  const d = niceChartDomain(SCENARIO, { floor: 0, ceiling: 4 });
  const top = 18;
  const bottom = 264;
  assert.equal(scaleToPlot(d, d.hi, top, bottom), top);
  assert.equal(scaleToPlot(d, d.lo, top, bottom), bottom);
  assert.equal(scaleToPlot(d, d.lo - 50, top, bottom), bottom, 'a stray value must not draw over the labels');
  assert.ok(scaleToPlot(d, 3.2, top, bottom) > scaleToPlot(d, 3.8, top, bottom));
});

test('spreadLabels separates stacked end chips and keeps them in the frame', () => {
  // Three scenarios finishing 0.02 CGPA apart land ~5px apart on the axis, which
  // is one unreadable smudge over the graduation point.
  const out = spreadLabels([100, 105, 110], 19, 0, 300);
  assert.deepEqual(out, [100, 119, 138]);
  for (let i = 1; i < out.length; i++) assert.ok(out[i] - out[i - 1] >= 19);
});

test('a group pushed past the bottom slides back up as a whole', () => {
  const out = spreadLabels([280, 284, 288], 19, 10, 300);
  assert.ok(Math.max(...out) <= 300, `overflowed to ${Math.max(...out)}`);
  assert.ok(Math.min(...out) >= 10, `clipped the top: ${Math.min(...out)}`);
  for (let i = 1; i < out.length; i++) assert.ok(out[i] - out[i - 1] >= 19, 'still colliding');
});

test('already-spaced labels are not moved', () => {
  assert.deepEqual(spreadLabels([20, 60, 100], 19, 0, 300), [20, 60, 100]);
});
