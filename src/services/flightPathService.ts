// ─────────────────────────────────────────────────────────────────────────
// CGPA FLIGHT PATH service (Prompt 10)
//
// Builds the signature milestone visualization from the CONFIRMED academic
// position, the configured curriculum structure and the student's target.
// Every future point is a PROJECTION (an assumed steady future GPA over the
// curriculum's real credit loads) — never a guaranteed outcome — and the
// REQUIRED path shows the cumulative CGPA that must be held to reach the
// target. All math is credit-weighted and unrounded until display.
// ─────────────────────────────────────────────────────────────────────────

import type { ClassificationSystem } from '../config/types';
import { classifyCgpa } from './classificationService';
import { maxGradePoints } from './gradingService';
import type { SemesterSlot } from './structureService';
import type { GradingSystem } from '../config/types';

export type MilestoneKind =
  | 'current'
  | 'level-end'
  | 'graduation'
  | 'semester';

export interface FlightMilestone {
  kind: MilestoneKind;
  /** Short x label, e.g. "Now", "L200", "L300", "Grad". */
  label: string;
  /** Full description for tooltips / the table. */
  detail: string;
  levelIndex: number;
  semesterIndex: number;
  /** Cumulative credits accounted for up to and including this point. */
  cumulativeCredits: number;
  /** Projected cumulative CGPA if the assumed future GPA is held. */
  projectedCgpa: number;
  /** Cumulative CGPA that must be held from here to still reach the target. */
  requiredCgpa: number | null;
  isLevelEnd: boolean;
  isGraduation: boolean;
  /**
   * The semester the student is IN or has just written (the first leg, when the
   * standing is 'just started' / 'not released'). A table that lists only level
   * ends drops it, so the student's own current semester appears nowhere.
   */
  isActedOn: boolean;
}

export interface FlightPathModel {
  milestones: FlightMilestone[];
  currentCgpa: number | null;
  targetCgpa: number;
  currentLevel: number;
  maxPoints: number;
  requiredFutureGpa: number | null;
  targetReachable: boolean;
  /** Graduation milestone (last point). */
  graduation: FlightMilestone | null;
  /** Flat per-semester assumption only used when no curriculum credits exist. */
  fallback: boolean;
}

/** A future academic leg (one semester) with its credit load. */
export interface FlightLeg {
  credits: number;
  levelIndex: number;
  semesterIndex: number;
  label: string;
}

/**
 * Build the ordered future legs from the curriculum's remaining slots,
 * substituting a flat fallback credit load when the curriculum has no credit
 * data, or synthesizing two-semesters-per-level legs when there is no
 * curriculum at all. Shared by the flight path and milestone analyses.
 */
/**
 * The milestone table exactly as it should be printed: the confirmed "Now" row,
 * the semester the student is acting on, and every level end — as four
 * [milestone, credits, projected, required] cells.
 *
 * The print sheet and the multi-section report each used to hand-roll this same
 * list, and both filtered to level ends only, so a printed plan dropped the
 * semester the student is actually working on while the on-screen table kept it:
 * the paper contradicted the screen for mid-semester students. Both surfaces now
 * call this, and `isActedOn` belongs in the filter for the same reason it was
 * added to the views.
 */
export function flightTableRows(milestones: FlightMilestone[]): string[][] {
  return milestones
    .filter((m) => m.kind === 'current' || m.isLevelEnd || m.isGraduation || m.isActedOn)
    .map((m) => [
      // The "Now" milestone carries the full position sentence from
      // semesterModel.nowPositionText — printing a bare "Now" threw away the only
      // part that told the student WHICH level "now" is and what is confirmed.
      m.detail,
      String(m.cumulativeCredits),
      m.projectedCgpa.toFixed(2),
      m.requiredCgpa === null ? '—' : m.requiredCgpa.toFixed(2),
    ]);
}

export function buildFlightLegs(input: {
  remainingSlots: SemesterSlot[];
  currentLevelIndex: number;
  /** The confirmed semester within the level (1 or 2). */
  currentSemesterIndex?: number;
  fallbackCreditsPerSemester: number;
  fallbackSemesterCount: number;
}): { legs: FlightLeg[]; fallback: boolean } {
  const hasCreditData = input.remainingSlots.some((s) => s.credits > 0);
  if (input.remainingSlots.length > 0) {
    return {
      fallback: !hasCreditData,
      legs: input.remainingSlots.map((s) => ({
        credits: hasCreditData ? s.credits : input.fallbackCreditsPerSemester,
        levelIndex: s.levelIndex,
        semesterIndex: s.semesterIndex,
        label: s.label,
      })),
    };
  }
  const legs: FlightLeg[] = [];
  // Two semesters per level, starting from the semester AFTER the confirmed
  // one. A student confirmed through Level 300 · Semester 1 still has Level 300
  // · Semester 2 to write, so starting every fallback at Semester 1 of the next
  // level silently deletes a semester (and its credits) from the plan.
  const firstFuture = input.currentLevelIndex * 2 + (input.currentSemesterIndex === 1 ? 1 : 2);
  for (let i = 0; i < input.fallbackSemesterCount; i++) {
    const slot = firstFuture + i;
    const levelIndex = Math.floor(slot / 2);
    const semesterIndex = (slot % 2) + 1;
    legs.push({
      credits: input.fallbackCreditsPerSemester,
      levelIndex,
      semesterIndex,
      label: `${shortLevel(levelIndex)} · Semester ${semesterIndex}`,
    });
  }
  return { legs, fallback: true };
}

export interface FlightInput {
  currentPoints: number;
  currentCredits: number;
  currentCgpa: number | null;
  /** The CONFIRMED level — what the numbers are true through. */
  currentLevelIndex: number;
  /** The confirmed semester (fallback legs start from the right half-year). */
  currentSemesterIndex?: number;
  /**
   * The row heading for the "Now" point, built by `nowPositionText`. The graph
   * tooltip, the on-screen table and the printed sheet all print this string, so
   * the level it names cannot drift between them the way two hand-written
   * versions once did.
   */
  nowDetail?: string;
  /** Remaining curriculum slots (ordered) — empty/credits-less ⇒ fallback. */
  remainingSlots: SemesterSlot[];
  /** Assumed steady GPA for the PROJECTED path over future semesters. */
  assumedFutureGpa: number;
  targetCgpa: number;
  /** Fallback semester credit load when the curriculum has no credit data. */
  fallbackCreditsPerSemester: number;
  /** How many fallback future semesters to plot when no curriculum exists. */
  fallbackSemesterCount: number;
  /** Semantic role so the "Now" milestone and first stage read correctly. */
  semesterRole?: 'finish-current' | 'upon-release' | 'next-semester';
}

function shortLevel(levelIndex: number): string {
  return `L${levelIndex * 100}`;
}

export function buildFlightPath(
  input: FlightInput,
  grading: GradingSystem,
  classification: ClassificationSystem
): FlightPathModel {
  const max = maxGradePoints(grading);
  const target = input.targetCgpa;

  const { legs, fallback } = buildFlightLegs(input);

  const totalFutureCredits = legs.reduce((s, l) => s + l.credits, 0);
  const totalCredits = input.currentCredits + totalFutureCredits;

  // Required steady future GPA to reach the target (credit-weighted).
  const requiredFutureGpa =
    totalFutureCredits > 0 && input.currentCgpa !== null
      ? (target * totalCredits - input.currentPoints) / totalFutureCredits
      : null;
  const targetReachable =
    requiredFutureGpa !== null && requiredFutureGpa <= max + 1e-9;

  // Current (Now) milestone.
  const milestones: FlightMilestone[] = [];
  let cumPoints = input.currentPoints;
  let cumCredits = input.currentCredits;

  const projectedNow = input.currentCgpa;
  // The "Now" point is the CONFIRMED position (last released results). For a
  // mid-semester student that is the previous semester — the first plotted leg
  // is then the semester they are finishing / whose results are pending, and
  // `isActedOn` marks it so a table can show it as its own milestone.
  const actedOnIndex = input.semesterRole && input.semesterRole !== 'next-semester' ? 0 : -1;
  // The wording is supplied by the caller (semesterModel.nowPositionText) so the
  // screen, the graph tooltip and the printed sheet quote ONE sentence. The
  // fallbacks name the level they are true THROUGH, never the level the student
  // merely typed, because this string used to claim "Confirmed through Level 300"
  // beside a credit count that only reached Level 200.
  const nowDetail =
    input.nowDetail ??
    (input.semesterRole === 'upon-release'
      ? `Confirmed · Level ${input.currentLevelIndex * 100} (semester written, results pending)`
      : input.semesterRole === 'finish-current'
        ? // The old fallback promised the student was "finishing" the very
          // semester they had already written: not English, not a status. Say which
          // level IS complete, that its results are out, and that the current
          // semester is still being taken.
          `Confirmed through Level ${input.currentLevelIndex * 100} (all results released) · your current semester is in progress`
        : `Current position · Level ${input.currentLevelIndex * 100}`);
  // Required cumulative line starts at current CGPA at "Now" (nothing yet to
  // average in) — its slope is governed by requiredFutureGpa.
  milestones.push({
    kind: 'current',
    label: 'Now',
    detail: nowDetail,
    levelIndex: input.currentLevelIndex,
    semesterIndex: 0,
    cumulativeCredits: cumCredits,
    projectedCgpa: projectedNow ?? 0,
    requiredCgpa: projectedNow,
    isLevelEnd: false,
    isGraduation: false,
    isActedOn: false,
  });

  // Walk each future leg, accumulating the projected (assumed GPA) path and
  // the required (must-hold) path.
  legs.forEach((leg, idx) => {
    cumPoints += input.assumedFutureGpa * leg.credits;
    cumCredits += leg.credits;
    const projectedCgpa = cumCredits > 0 ? cumPoints / cumCredits : 0;

    // Required cumulative CGPA at this point = blend of confirmed points plus
    // the required future average applied to all future credits SO FAR.
    const futureCreditsSoFar = cumCredits - input.currentCredits;
    const requiredCgpa =
      requiredFutureGpa !== null && cumCredits > 0
        ? (input.currentPoints + requiredFutureGpa * futureCreditsSoFar) /
          cumCredits
        : null;

    const isLast = idx === legs.length - 1;
    const isFirst = idx === 0;
    const nextLeg = legs[idx + 1];
    // End-of-level when this leg is semester 2 OR the level changes next.
    const isLevelEnd =
      leg.semesterIndex === 2 || (nextLeg ? nextLeg.levelIndex !== leg.levelIndex : true);

    // The FIRST projected leg is exactly the semester being acted on: for a
    // Just-Started student it is the current semester to FINISH; for Not
    // Released it is the just-written semester awaiting its results; otherwise
    // it is the genuine next semester. Name it so it can't be misread.
    let detail: string;
    if (isLast) {
      detail = `Graduation · end of Level ${leg.levelIndex * 100}`;
    } else if (isFirst && input.semesterRole === 'finish-current') {
      detail = `Finish Level ${leg.levelIndex * 100} — Semester ${leg.semesterIndex}`;
    } else if (isFirst && input.semesterRole === 'upon-release') {
      detail = `Results for Level ${leg.levelIndex * 100} — Semester ${leg.semesterIndex}`;
    } else {
      detail = `${leg.label}`;
    }

    milestones.push({
      kind: isLast ? 'graduation' : isLevelEnd ? 'level-end' : 'semester',
      // Same rule as the Milestones axis: every point names its own level and
      // semester, so a plotted semester can never be mistaken for a level.
      label: isLast ? 'Graduation' : `${shortLevel(leg.levelIndex)}·S${leg.semesterIndex}`,
      detail,
      levelIndex: leg.levelIndex,
      semesterIndex: leg.semesterIndex,
      cumulativeCredits: cumCredits,
      projectedCgpa,
      requiredCgpa,
      isLevelEnd,
      isGraduation: isLast,
      isActedOn: idx === actedOnIndex,
    });
  });

  const graduation = milestones[milestones.length - 1] ?? null;

  return {
    milestones,
    currentCgpa: input.currentCgpa,
    targetCgpa: target,
    currentLevel: input.currentLevelIndex,
    maxPoints: max,
    requiredFutureGpa,
    targetReachable,
    graduation,
    fallback,
  };
}

/** Classification label for a CGPA (convenience for the view/table). */
export function classLabelAt(
  cgpa: number | null,
  classification: ClassificationSystem
): string {
  return (cgpa === null ? null : classifyCgpa(cgpa, classification))?.label ?? '—';
}
