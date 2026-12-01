// ─────────────────────────────────────────────────────────────────────────
// Tests for the CGPA FLIGHT PATH service (Prompt 10).
//
// Verifies milestone structure (current → level ends → graduation), the
// credit-weighted PROJECTED path, the REQUIRED path to the target, required
// future GPA and reachability, the graduation projection, and that future
// points are scenarios rather than guaranteed outcomes (no mutation).
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import * as flight from '../src/services/flightPathService.ts';

const grading = {
  id: 'ucc',
  name: 'UCC',
  bands: [
    { grade: 'A', minScore: 80, maxScore: 100, points: 4.0 },
    { grade: 'B+', minScore: 75, maxScore: 79, points: 3.5 },
    { grade: 'B', minScore: 70, maxScore: 74, points: 3.0 },
    { grade: 'C', minScore: 60, maxScore: 64, points: 2.0 },
    { grade: 'D', minScore: 50, maxScore: 54, points: 1.0 },
    { grade: 'E', minScore: 0, maxScore: 49, points: 0.0 },
  ],
};
const classification = {
  id: 'c',
  name: 'UCC',
  bands: [
    { id: 'first', label: 'First Class', minCgpa: 3.6, maxCgpa: 4.0, tone: 'gold' },
    { id: '2u', label: 'Second Upper', minCgpa: 3.0, maxCgpa: 3.59, tone: 'green' },
    { id: 'pass', label: 'Pass', minCgpa: 1.0, maxCgpa: 1.99, tone: 'gray' },
    { id: 'fail', label: 'Fail', minCgpa: 0, maxCgpa: 0.99, tone: 'red' },
  ],
};

// Slots: through L100 completed; remaining L200S1(18), L200S2(18), L300S1(18).
const remainingSlots = [
  { levelIndex: 2, levelLabel: 'Level 200', semesterIndex: 1, label: 'L200 S1', credits: 18, courseCount: 5 },
  { levelIndex: 2, levelLabel: 'Level 200', semesterIndex: 2, label: 'L200 S2', credits: 18, courseCount: 5 },
  { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 1, label: 'L300 S1', credits: 18, courseCount: 5 },
];

function build(over = {}) {
  return flight.buildFlightPath(
    {
      currentPoints: 3.0 * 36, // 108
      currentCredits: 36,
      currentCgpa: 3.0,
      currentLevelIndex: 1,
      remainingSlots,
      assumedFutureGpa: over.assumed ?? 4.0,
      targetCgpa: over.target ?? 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
    },
    grading,
    classification
  );
}

test('milestones: current position, level ends, and graduation', () => {
  const m = build();
  assert.equal(m.milestones[0].kind, 'current');
  assert.equal(m.milestones[0].label, 'Now');
  // Last leg L300 S1 is graduation.
  const grad = m.graduation;
  assert.ok(grad);
  assert.equal(grad.isGraduation, true);
  assert.equal(grad.kind, 'graduation');
  // End-of-level markers exist for L200 (semester 2). A level end is identified
  // by isLevelEnd, NOT by a level-only label: the axis now names the semester
  // too, so "L200·S2" is the end of Level 200 and "L200·S1" is its first half.
  const l200end = m.milestones.find((x) => x.label === 'L200·S2');
  assert.ok(l200end?.isLevelEnd);
  assert.equal(m.milestones.find((x) => x.label === 'L200·S1')?.isLevelEnd, false);
});

test('cumulative credits accumulate over the real curriculum loads', () => {
  const m = build();
  assert.equal(m.milestones[0].cumulativeCredits, 36);
  assert.equal(m.milestones[1].cumulativeCredits, 54);
  assert.equal(m.milestones[2].cumulativeCredits, 72);
  assert.equal(m.graduation.cumulativeCredits, 90);
});

test('projected path is credit-weighted at the assumed future GPA', () => {
  const m = build({ assumed: 4.0 });
  // After 18 cr at 4.0: (108 + 72)/54 = 180/54 = 3.3333…
  assert.ok(Math.abs(m.milestones[1].projectedCgpa - 180 / 54) < 1e-9);
  // Graduation: (108 + 4.0*54)/90 = 324/90 = 3.6
  assert.ok(Math.abs(m.graduation.projectedCgpa - 3.6) < 1e-9);
});

test('required future GPA is solved by the credit-weighted equation', () => {
  // target 3.6, total 90, current 108 → req = (324 − 108)/54 = 4.0
  const m = build({ target: 3.6 });
  assert.ok(Math.abs(m.requiredFutureGpa - 4.0) < 1e-9);
  assert.equal(m.targetReachable, true);
});

test('required cumulative line ends on the target at graduation when reachable', () => {
  const m = build({ target: 3.6 });
  // The required path's graduation CGPA equals the target.
  assert.ok(Math.abs(m.graduation.requiredCgpa - 3.6) < 1e-9);
  // It starts from the current CGPA at "Now".
  assert.ok(Math.abs(m.milestones[0].requiredCgpa - 3.0) < 1e-9);
});

test('target is unreachable when the required average exceeds the ceiling', () => {
  // 60 current credits at 3.0 (180), 6 future credits, target 3.8:
  // req = (3.8*66 − 180)/6 = (250.8 − 180)/6 = 11.8 > 4.0
  const m = flight.buildFlightPath(
    {
      currentPoints: 180,
      currentCredits: 60,
      currentCgpa: 3.0,
      currentLevelIndex: 3,
      remainingSlots: [
        { levelIndex: 4, levelLabel: 'L400', semesterIndex: 1, label: 'L400 S1', credits: 6, courseCount: 2 },
      ],
      assumedFutureGpa: 4.0,
      targetCgpa: 3.8,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
    },
    grading,
    classification
  );
  assert.equal(m.targetReachable, false);
  assert.ok(m.requiredFutureGpa > 4.0);
});

test('graduation projection reports the projected class', () => {
  const m = build({ assumed: 4.0, target: 3.6 });
  assert.equal(flight.classLabelAt(m.graduation.projectedCgpa, classification), 'First Class');
});

test('fallback mode synthesizes legs when the curriculum has no credit data', () => {
  const m = flight.buildFlightPath(
    {
      currentPoints: 90,
      currentCredits: 30,
      currentCgpa: 3.0,
      currentLevelIndex: 1,
      remainingSlots: [], // no curriculum
      assumedFutureGpa: 3.5,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 2,
    },
    grading,
    classification
  );
  assert.equal(m.fallback, true);
  // Now + 2 legs = 3 milestones; 30 → 48 → 66 credits.
  assert.equal(m.milestones.length, 3);
  assert.equal(m.graduation.cumulativeCredits, 66);
});

test('structure with zero-credit slots falls back to flat credits but keeps labels', () => {
  const m = flight.buildFlightPath(
    {
      currentPoints: 90,
      currentCredits: 30,
      currentCgpa: 3.0,
      currentLevelIndex: 1,
      remainingSlots: [
        { levelIndex: 2, levelLabel: 'L200', semesterIndex: 1, label: 'L200 S1', credits: 0, courseCount: 0 },
      ],
      assumedFutureGpa: 4.0,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
    },
    grading,
    classification
  );
  assert.equal(m.fallback, true);
  assert.equal(m.graduation.cumulativeCredits, 48); // 30 + 18
});

// ── The semester being acted on is a milestone, not an invisible gap ───────
// A student confirmed through Level 200 · Semester 2 who has just entered Level
// 300 · Semester 1 has BOTH facts to see: where they stand and the semester
// they are finishing. The table used to keep only level ends, so Level 300's
// Semester 1 leg appeared nowhere while its credits were already inside the
// "Level 300 · Semester 2" row — the two semesters of a level on one row that
// names the other one. `isActedOn` is what lets a view show it.
test('acted-on semester: the first leg carries isActedOn when the student is mid-level', () => {
  const finishing = flight.buildFlightPath(
    {
      currentPoints: 3.2 * 79,
      currentCredits: 79,
      currentCgpa: 3.2,
      currentLevelIndex: 2,
      currentSemesterIndex: 2,
      semesterRole: 'finish-current',
      remainingSlots: [
        { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 1, label: 'L300 S1', credits: 17, courseCount: 5 },
        { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 2, label: 'L300 S2', credits: 17, courseCount: 5 },
      ],
      assumedFutureGpa: 3.2,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
    },
    grading,
    classification
  );
  const legs = finishing.milestones.filter((m) => m.kind !== 'current');
  assert.equal(legs[0].isActedOn, true, 'the semester the student is finishing must be flagged');
  assert.equal(legs[0].isLevelEnd, false);
  assert.match(legs[0].detail, /Finish Level 300 — Semester 1/);
  // Its credits are its own, and the level end adds ONLY the second semester —
  // so the two rows together still equal the level.
  assert.equal(legs[0].cumulativeCredits, 79 + 17);
  assert.equal(legs[1].cumulativeCredits, 79 + 34);
  assert.equal(legs.filter((m) => m.isActedOn).length, 1, 'exactly one acted-on leg');
});

test('acted-on semester: a released student has no acted-on leg', () => {
  const m = build({});
  assert.equal(m.milestones.filter((x) => x.isActedOn).length, 0);
});

test('nowDetail: the caller\'s position sentence is quoted verbatim', () => {
  const m = flight.buildFlightPath(
    {
      currentPoints: 252.8,
      currentCredits: 79,
      currentCgpa: 3.2,
      currentLevelIndex: 2,
      remainingSlots,
      assumedFutureGpa: 3.2,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
      nowDetail: 'Now · Level 300 · Semester 1 — confirmed through Level 200 · Semester 2',
    },
    grading,
    classification
  );
  assert.equal(m.milestones[0].kind, 'current');
  assert.equal(m.milestones[0].detail, 'Now · Level 300 · Semester 1 — confirmed through Level 200 · Semester 2');
});

// ── Fallback legs without a published curriculum ──────────────────────────
// With no structure to walk, the plan invents 6 semesters of 18 credits. Those
// legs used to always start at Semester 1 of the NEXT level, which silently
// deleted a half-year from a student confirmed in the middle of a level: their
// remaining credit total came out one semester (18 credits) short, and every
// "required GPA" derived from it was wrong.
function fallbackFirstLeg(over) {
  const m = flight.buildFlightPath(
    {
      currentPoints: 100,
      currentCredits: 50,
      currentCgpa: 2.0,
      currentLevelIndex: 3,
      remainingSlots: [],
      assumedFutureGpa: 3.0,
      targetCgpa: 3.6,
      fallbackCreditsPerSemester: 18,
      fallbackSemesterCount: 6,
      ...over,
    },
    grading,
    classification
  );
  return m.milestones
    .filter((x) => x.kind !== 'current')
    .map((x) => `L${x.levelIndex}S${x.semesterIndex}`)
    .join(' ');
}

test('fallback legs start after the CONFIRMED semester, whichever half-year it was', () => {
  assert.equal(fallbackFirstLeg({ currentSemesterIndex: 1 }), 'L3S2 L4S1 L4S2 L5S1 L5S2 L6S1');
  assert.equal(fallbackFirstLeg({ currentSemesterIndex: 2 }), 'L4S1 L4S2 L5S1 L5S2 L6S1 L6S2');
  // No semester supplied (callers that only know the level) keeps the old,
  // conservative "whole next level" reading.
  assert.equal(fallbackFirstLeg({}), 'L4S1 L4S2 L5S1 L5S2 L6S1 L6S2');
});

// The graph axis is where the "why is there a second Level 300?" confusion was
// actually born: the plotted points were labelled "Now, S1, L300, S1, L400 …",
// so a bare "S1" named no level and the bold "L300" (a LEVEL END, i.e. that
// level's last semester) sat next to it like a duplicate milestone. Every point
// now names its own level and semester, exactly like the row beside it.
test('axis labels: every plotted point names its level AND semester', () => {
  const m = build({});
  const legs = m.milestones.filter((x) => x.kind !== 'current');
  assert.ok(legs.length > 2, 'fixture must span more than one level');
  for (const l of legs.filter((x) => !x.isGraduation)) {
    assert.match(l.label, /^L\d+·S\d$/, `axis label “${l.label}” must carry its level`);
    assert.equal(l.label, `L${l.levelIndex * 100}·S${l.semesterIndex}`);
  }
  const grad = legs[legs.length - 1];
  assert.equal(grad.label, 'Graduation', 'the axis must spell the end of the journey out');
  // No label may be repeated: two points with the same name read as two milestones.
  const names = m.milestones.map((x) => x.label);
  assert.equal(new Set(names).size, names.length, `duplicate axis labels: ${names.join(', ')}`);
});
