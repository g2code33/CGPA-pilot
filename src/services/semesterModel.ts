// ─────────────────────────────────────────────────────────────────────────
// SEMESTER MODEL — single source of truth for how the selected ("baseline")
// academic semester is interpreted given the student's standing.
//
// The bug this exists to prevent: "Just Started" and "Not Released" were both
// treated as "the next semester to study", which (a) mislabelled a current /
// already-written semester as "next", and (b) risked dropping or double
// counting its credits.
//
// Three roles, derived once here and consumed everywhere:
//  • 'finish-current'  (Just Started) — the baseline semester IS the user's
//      CURRENT semester: they began it and will write its exams at the end.
//      Its credits are AHEAD (to be finished), not confirmed, not pending.
//  • 'upon-release'    (Not Released) — the baseline semester is COMPLETED
//      but its results are PENDING release. Its credits count toward the
//      programme total (not omitted) yet are excluded from the confirmed CGPA
//      (not double-counted) and are shown as a pending projection.
//  • 'next-semester'   (Released, or GPA-History released) — the baseline is
//      fully confirmed and the semester to plan is the genuine NEXT one.
//
// GPA-History is standing-AWARE just like Quick/current mode: a history student
// marks the current level Released / Not released / Just started and that
// standing drives the ROLE the same way it does in current mode. History stores
// one CGPA per completed level, so the confirmed position stays the LAST
// entered level (already the most recent released result); the standing only
// selects the role that words the next action — it never moves the confirmed
// base or changes any number.
//
// The confirmed position is the last semester with CONFIRMED (released)
// results:
//  • released        → the baseline semester itself.
//  • justStarted     → the previous semester (baseline is still ahead).
//  • notReleased     → the previous semester (baseline results pending).
//  • history         → the last entered semester (standing only sets the role).
// ─────────────────────────────────────────────────────────────────────────

import type { CurriculumVersion } from '../config/types';
import type { CalcMode } from '../state/studentState';
import {
  previousSlot,
  progressThrough,
  semesterCredits as configuredSemesterCredits,
} from './structureService';

export type Standing = 'released' | 'notReleased' | 'justStarted';
export type SemesterRole = 'finish-current' | 'upon-release' | 'next-semester';

/**
 * Role of the selected (baseline) semester given the student's standing.
 * Identical for Quick/current mode and GPA-History: the standing alone decides
 * the role, so a history student who marks the current level "Not released" or
 * "Just started" gets the same upon-release / finish-current wording as in
 * Quick mode instead of an unconditional "Next Semester".
 */
export function semesterRoleFor(standing: Standing, _mode: CalcMode): SemesterRole {
  switch (standing) {
    case 'justStarted':
      return 'finish-current';
    case 'notReleased':
      return 'upon-release';
    default:
      return 'next-semester';
  }
}

export interface SemesterModelInput {
  mode: CalcMode;
  standing: Standing;
  /** The selected baseline level/semester (state.baseline). */
  levelIndex: number;
  semesterIndex: number;
  curriculum?: CurriculumVersion;
  /** Last entered semester (history mode). */
  historyLast?: { levelIndex: number; semesterIndex: number } | null;
}

export interface SemesterModel {
  role: SemesterRole;
  /** Last semester with CONFIRMED (released) results. */
  confirmedPosition: { levelIndex: number; semesterIndex: number } | null;
  /** Confirmed (released) completed credits — the CGPA credit base. */
  confirmedCredits: number;
  /** Confirmed credits feed value for the CGPA engine (baseline accounted). */
  accountedCompletedCredits: number;
  /**
   * Credits of a completed-but-pending baseline semester (Not Released only),
   * which the engine subtracts from `accountedCompletedCredits` to net the
   * confirmed credits and reports as pending for the upon-release projection.
   */
  pendingCreditHours: number;
  /**
   * True when `confirmedPosition` is a REAL curriculum position (the semester
   * before the student's selection, found in the published structure). When
   * false there is no curriculum to point at, so the "confirmed" position is
   * only the student's own selection — and must never be described as
   * "confirmed through Level N", because nothing has confirmed it.
   */
  confirmedIsExact: boolean;
  /** "Level 200 · Semester 2" — how to name the confirmed position. */
  confirmedLabel: string;
  /** "Level 300 · Semester 1" — the semester the student is acting on. */
  actingLabel: string;
  /** Semester structure still ahead of the CONFIRMED position. */
  remainingSlots: ReturnType<typeof progressThrough>['remainingSlots'];
  /** Credits still ahead of the confirmed position (may be 0 when unpublished). */
  remainingCredits: number;
  hasCreditData: boolean;
}

/**
 * Resolve the semester model from the raw standing + selected semester. Pure
 * (no React / store), so it can be unit-tested for the three important states.
 */
export function resolveSemesterModel(
  input: SemesterModelInput
): SemesterModel {
  const role = semesterRoleFor(input.standing, input.mode);

  let confirmedLevel = input.levelIndex;
  let confirmedSem = input.semesterIndex;

  if (input.mode === 'current' && (input.standing === 'justStarted' || input.standing === 'notReleased')) {
    const prev = previousSlot(input.curriculum, input.levelIndex, input.semesterIndex);
    if (prev) {
      confirmedLevel = prev.levelIndex;
      confirmedSem = prev.semesterIndex;
    }
  } else if (input.mode === 'history' && input.historyLast) {
    confirmedLevel = input.historyLast.levelIndex;
    confirmedSem = input.historyLast.semesterIndex;
  }

  const progress = progressThrough(input.curriculum, confirmedLevel, confirmedSem);
  const confirmedCredits =
    input.curriculum && progress.hasCreditData ? progress.completedCredits : 0;

  // Not Released: the whole selected semester is completed-but-pending, so its
  // configured credits are pending (never confirmed, never omitted).
  const pendingCreditHours =
    input.mode === 'current' &&
    input.standing === 'notReleased' &&
    progress.hasCreditData
      ? configuredSemesterCredits(input.curriculum, input.levelIndex, input.semesterIndex)
      : 0;

  // Feed the engine the accounted base = confirmed + pending, then let it
  // subtract pending — so confirmed credits stay exactly right and pending are
  // reported (not double counted, not dropped).
  const accountedCompletedCredits =
    confirmedCredits > 0 && pendingCreditHours > 0
      ? confirmedCredits + pendingCreditHours
      : confirmedCredits;

  const exact =
    input.mode === 'history'
      ? !!input.historyLast
      : input.standing === 'released' || !!previousSlot(input.curriculum, input.levelIndex, input.semesterIndex);

  return {
    role,
    confirmedPosition: { levelIndex: confirmedLevel, semesterIndex: confirmedSem },
    confirmedIsExact: exact,
    confirmedLabel: slotLabel(input.curriculum, confirmedLevel, confirmedSem),
    actingLabel: slotLabel(input.curriculum, input.levelIndex, input.semesterIndex),
    confirmedCredits,
    accountedCompletedCredits,
    pendingCreditHours,
    remainingSlots: progress.remainingSlots,
    remainingCredits: progress.remainingCredits,
    hasCreditData: progress.hasCreditData,
  };
}

/** Standing-aware wording/eyebrows, shared by every surface that names the
 *  semester being acted on, so no screen can drift from the model. */
export interface RoleMeta {
  /** Small uppercase eyebrow on the mission card / dashboard tile. */
  mission: string;
  /** Noun shown above the semester label. */
  noun: string;
  /** Heading prefix used on the plan/result card. */
  planPrefix: string;
  /** Opening phrase of the status sentence. */
  statusLead: string;
  /** Label for the projected-CGPA-after readout. */
  projectedLabel: string;
  /** Short descriptor used where space is tight (dashboard tile). */
  short: string;
}

export const ROLE_META: Record<SemesterRole, RoleMeta> = {
  'finish-current': {
    mission: 'Your current mission',
    noun: 'This semester',
    planPrefix: '🎯 This semester —',
    statusLead: 'Aim for about',
    projectedLabel: 'Projected CGPA after this semester',
    short: 'Finish this semester',
  },
  'upon-release': {
    mission: 'Upon release',
    noun: 'Results pending',
    planPrefix: '📋 Upon release —',
    statusLead: 'Results are pending —',
    projectedLabel: 'Projected CGPA once released',
    short: 'Semester you just wrote',
  },
  'next-semester': {
    mission: 'Your next mission',
    noun: 'Next semester',
    planPrefix: '🎯 Next semester —',
    statusLead: 'Aim for about',
    projectedLabel: 'Projected CGPA after',
    short: 'Next semester',
  },
};

/** 'Finish Level X — Semester Y' style headline for a Just-Started current semester. */
export function finishHeadline(role: SemesterRole, label: string, ordinal: string): string {
  if (role === 'finish-current') {
    return `Finish ${label} — ${ordinal}`;
  }
  if (role === 'upon-release') return `Results for ${label} — ${ordinal}`;
  return label;
}

/**
 * Human name for the "Next Semester" TOOL (the fixed home/tool tile, bottom
 * nav and dashboard navigation button). Like every other surface, its label is
 * driven by the semantic role so it always reflects the student's state rather
 * than a hard-coded "Next Semester Pilot":
 *  • 'finish-current' (Just Started) → "Finish This Semester"
 *  • 'upon-release'   (Not Released) → "Upon Release"
 *  • 'next-semester'  (Released / History) → "Next Semester"
 */
export function toolNameFor(role: SemesterRole): string {
  switch (role) {
    case 'finish-current':
      return 'Finish This Semester';
    case 'upon-release':
      return 'Upon Release';
    default:
      return 'Next Semester';
  }
}

/** "Level 300 · Semester 1", using the curriculum's own labels when present. */
export function slotLabel(
  curriculum: CurriculumVersion | undefined,
  levelIndex: number,
  semesterIndex: number
): string {
  const level = curriculum?.levels.find((l) => l.index === levelIndex);
  const sem = level?.semesters.find((x) => x.index === semesterIndex);
  // An empty label is as good as no label: a draft curriculum can carry levels
  // and semesters without having named them yet.
  const levelName = level?.label?.trim() || `Level ${levelIndex * 100}`;
  const semName = sem?.label?.trim() || `Semester ${semesterIndex}`;
  return `${levelName} · ${semName}`;
}

/**
 * The ONE way the app names the student's present moment.
 *
 * This used to be composed independently by the Milestones table (which labelled
 * the row with the CONFIRMED level: "Now · Level 200") and by Flight Path (which
 * labelled it with the SELECTED level: "Confirmed through Level 300"). Both were
 * quoting a true number, and the two screens contradicted each other — a student
 * who just entered Level 300 saw "Level 200" on one tab and "confirmed through
 * Level 300" on another, which reads as either a wrong level or a duplicated
 * milestone. "Where you are" and "what is confirmed" are two different facts, so
 * the sentence now says both, from one builder, everywhere.
 */
/** Everything a surface needs to name the student's present moment. */
export interface NowPosition {
  /** "Now · Level 300 · Semester 1" — where the student IS. */
  stage: string;
  /** "in progress, not graded yet · CGPA confirmed through Level 200 · Semester 2". */
  note: string;
  /** The two in one line, for tables and print without a sub-line. */
  detail: string;
  /** The two halves on their own, for tiles that lay them out separately. */
  acting: string;
  confirmed: string;
  /** False when there is no published curriculum to confirm anything against. */
  confirmedIsExact: boolean;
}

export function nowPositionText(
  model: Pick<SemesterModel, 'role' | 'confirmedIsExact' | 'confirmedLabel' | 'actingLabel'>
): NowPosition {
  const stage = `Now · ${model.actingLabel}`;
  // A released student's "now" IS their confirmed position — the two labels are
  // the same semester — so the sentence must not print that semester twice.
  if (model.confirmedIsExact && model.confirmedLabel === model.actingLabel) {
    const note = 'all results through here are released · nothing pending';
    return {
      stage,
      note,
      detail: `${stage} (${note})`,
      acting: model.actingLabel,
      confirmed: model.confirmedLabel,
      confirmedIsExact: true,
    };
  }
  const bare = {
    stage,
    acting: model.actingLabel,
    confirmed: model.confirmedLabel,
    confirmedIsExact: model.confirmedIsExact,
  };
  if (!model.confirmedIsExact) {
    const note = 'your entry — not yet confirmed against a published curriculum';
    return { ...bare, note, detail: `${stage} (${note})` };
  }
  // Each role gets a WHOLE clause, never a stem another surface completes: the
  // first version grafted "you are" onto "results pending release"
  // and printed "you are results pending release".
  // The sentence has to answer the question the student is really asking — is
  // THIS semester done or not, and are its results out? "you are finishing this
  // semester" answered neither: a student who had just entered Level 300 read it
  // as "have I finished it?", and the one who wrote the exams and is waiting for
  // results read the same words as still studying. So each role states its own
  // completion AND its grading status, and the confirmed semester is named as
  // the thing the CGPA belongs to.
  const tail =
    model.role === 'finish-current'
      ? 'in progress, not graded yet'
      : model.role === 'upon-release'
        ? 'written, awaiting results'
        : null;
  const through = `CGPA confirmed through ${model.confirmedLabel}`;
  // `·` separates the two facts inside one line, so neither half reads as a
  // clause of the other; the em dash only introduces the confirmed semester.
  return {
    ...bare,
    note: tail ? `${tail} · ${through}` : through,
    detail: tail ? `${stage} (${tail} · ${through})` : `${stage} (${through})`,
  };
}

/** One-line hint that accompanies the dynamic tool name. */
export function toolHintFor(role: SemesterRole): string {
  switch (role) {
    case 'finish-current':
      return 'Grades to aim for as you finish this semester';
    case 'upon-release':
      return 'What your CGPA becomes once results are released';
    default:
      return 'Grades you need to stay on track';
  }
}
