// ─────────────────────────────────────────────────────────────────────────
// aiDossier — what CGPA Pilot ALREADY computed, handed to the AI in full.
//
// Why this file exists: the assistant used to receive a summary (CGPA, credit
// count, target) and nothing else — no course names, no remaining programme,
// and above all none of the arithmetic the app's own engine had already done.
// So it improvised. Real output from the field: it invented a "96.4 quality
// points needed" step, announced "wait, that calculation is incorrect", then
// read the student's 3.20 CGPA back to them as 3.00 and concluded a target was
// out of reach for the year — while the Target screen had been showing the
// required 3.80 over 160 remaining credits the whole time.
//
// The fix is not a longer prompt; it is that the model must never have a
// reason to calculate. Everything below is produced by the SAME services the
// screens use (analyzeTarget via buildDashboard, planNextSemester,
// flightTableRows, the grading bands), so the assistant cannot contradict the
// app it is speaking for — and the block says so in as many words.
// ─────────────────────────────────────────────────────────────────────────

import type { AcademicState, SemesterEntry } from '../state/studentState';
import type { CurriculumVersion, GradingSystem } from '../config/types';
import type { DashboardModel } from './dashboardService';
import type { CurriculumProgress } from './structureService';
import { curriculumSemesterCourses } from './structureService';
import { flightTableRows } from './flightPathService';
import { bandForGrade, effectiveGrade, pointsForGrade } from './gradingService';
import { currentLevelEntryKind, effectiveHistorySemesters } from './historyProgress';
import { projectNextSemester } from './projectionService';

/** The record shape the assistant is given (identical to `d.record`). */
export interface DossierRecord {
  creditHours: number;
  points: number;
  cgpa: number | null;
  pendingCreditHours: number;
  pendingIncludedInBase?: boolean;
}

export interface AiDossierInput {
  /** The dashboard model from `useDerived()` — the app's own verdict. */
  dashboard: DashboardModel;
  state: AcademicState;
  record: DossierRecord;
  grading: GradingSystem;
  curriculum?: CurriculumVersion;
  progress: CurriculumProgress;
  maxPoints: number;
  /** "Now · Level 300 · Semester 1" (from `d.position`). */
  positionLine?: string;
  /** "KNUST · Pharmacy · PharmD" (from `d.institutionLabel`). */
  institutionLine?: string;
  /**
   * Credits still ahead until graduation. The caller passes the SAME number it
   * handed `buildDashboard` (derived computes it once) — recomputing it here
   * would let the dossier's verdict and the dossier's credit count disagree
   * for any student whose typed credits differ from the curriculum's.
   */
  remainingCredits: number;
}

export interface LedgerCourse {
  code: string;
  name: string;
  credits: number;
  grade: string | null;
  /** Grade points PER CREDIT the grade carries (null when ungraded). */
  perCredit: number | null;
  /** Quality points earned = credits × perCredit (null when ungraded). */
  qualityPoints: number | null;
  score: number | null;
  pending: boolean;
}

export interface LedgerSemester {
  label: string;
  gpa: number | null;
  credits: number;
  pending: boolean;
  hasCourseDetail: boolean;
  courses: LedgerCourse[];
}

export type ProgrammeStatus = 'taken' | 'awaiting' | 'in-progress' | 'confirmed-no-detail' | 'to-take';

export interface ProgrammeRow {
  slotLabel: string;
  code: string;
  name: string;
  credits: number;
  status: ProgrammeStatus;
  grade: string | null;
}

export interface Lever {
  code: string;
  name: string;
  credits: number;
  grade: string;
  nextGrade: string;
  nextPoints: number;
  /** CGPA gained if this one grade is replaced by `nextGrade`. */
  gain: number;
}

/** Distinct per-credit grade values, highest first. */
function bandPointsDesc(grading: GradingSystem): number[] {
  return [...new Set(grading.bands.map((b) => b.points))].sort((a, z) => z - a);
}

function normCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * The semesters the engine actually counts, with course-level detail (names,
 * grades, quality points). History mode drops the un-released current entry
 * exactly as the engine does, so the assistant never sees a ghost semester.
 */
export function aiDossierLedger(input: AiDossierInput): LedgerSemester[] {
  const { state, grading } = input;
  let semesters: SemesterEntry[] = state.semesters;
  if (state.mode === 'history') {
    semesters = effectiveHistorySemesters(
      state.semesters,
      state.baseline.levelIndex,
      state.baseline.standing ?? 'released',
      state.baseline.semesterIndex
    );
    const kind = currentLevelEntryKind(
      state.baseline.standing ?? 'released',
      state.baseline.semesterIndex
    );
    semesters = semesters.map((s) =>
      s.levelIndex === state.baseline.levelIndex && kind === 'first-semester'
        ? { ...s, label: `Level ${s.levelIndex * 100} · First semester (GPA ${s.gpa === null ? '—' : s.gpa.toFixed(2)})` }
        : s
    );
  }

  return semesters
    .map((s) => {
      const courses: LedgerCourse[] = s.courses.map((c) => {
        const grade = effectiveGrade(c, grading);
        const perCredit = grade === null ? null : pointsForGrade(grade, grading);
        return {
          code: c.code || '—',
          name: c.name || '',
          credits: Number.isFinite(c.creditHours) ? c.creditHours : 0,
          grade,
          perCredit,
          qualityPoints: perCredit === null ? null : perCredit * (Number.isFinite(c.creditHours) ? c.creditHours : 0),
          score: c.score,
          pending: !!c.pending || !!s.pending,
        };
      });
      const fromCourses = courses.reduce((sum, c) => sum + c.credits, 0);
      return {
        label: s.label,
        gpa: s.gpa,
        credits: s.creditHoursOverride ?? (fromCourses || 0),
        pending: !!s.pending,
        hasCourseDetail: courses.length > 0,
        courses,
      };
    })
    .filter((s) => s.courses.length || s.gpa !== null || s.pending);
}

/**
 * Every active course in the programme, marked taken / awaiting release /
 * in progress / yet to be taken. This is what lets the assistant answer
 * "what do I have left?" — it is the curriculum, not a guess.
 */
export function aiDossierProgrammeMap(input: AiDossierInput): ProgrammeRow[] {
  const { curriculum, progress, state } = input;
  if (!curriculum) return [];

  const ledger = aiDossierLedger(input);
  const byCode = new Map<string, { grade: string | null; pending: boolean }>();
  const slotHasDetail = new Map<string, boolean>();
  for (const s of ledger) {
    slotHasDetail.set(s.label, s.hasCourseDetail);
    for (const c of s.courses) byCode.set(normCode(c.code), { grade: c.grade, pending: c.pending });
  }

  // A course that is not in the record is "not taken yet" when its semester
  // still lies ahead of the student, and merely "confirmed at semester level"
  // when the semester is behind them but was entered as a bare GPA. Anything
  // else (a gap in a detailed past semester) stays `to-take`: that is a real
  // missing course, and the assistant should be able to see it.
  const key = (levelIndex: number, semesterIndex: number) => levelIndex * 100 + semesterIndex;
  const confirmedKey = key(state.baseline.levelIndex, state.baseline.semesterIndex);
  const actedOn = key(state.baseline.levelIndex, state.baseline.semesterIndex);

  const rows: ProgrammeRow[] = [];
  for (const slot of progress.completedSlots.concat(progress.remainingSlots)) {
    const courses = curriculumSemesterCourses(curriculum, slot.levelIndex, slot.semesterIndex);
    const slotKey = key(slot.levelIndex, slot.semesterIndex);
    const detailed = slotHasDetail.get(slot.label) === true;
    for (const c of courses) {
      const hit = byCode.get(normCode(c.code));
      let status: ProgrammeStatus;
      if (hit && hit.pending) status = 'awaiting';
      else if (hit) status = 'taken';
      else if (slotKey === actedOn) status = 'in-progress';
      else if (slotKey <= confirmedKey && !detailed) status = 'confirmed-no-detail';
      else status = 'to-take';
      rows.push({
        slotLabel: slot.label,
        code: c.code,
        name: c.name,
        credits: c.creditHours,
        status,
        grade: hit?.grade ?? null,
      });
    }
  }
  return rows;
}

/**
 * The courses that lift the CGPA most per grade step — replacement maths on
 * the student's own record, framed as sensitivity, never as policy.
 */
export function aiDossierLevers(input: AiDossierInput, limit = 3): Lever[] {
  const { grading, record } = input;
  const desc = bandPointsDesc(grading);
  const base = record.creditHours || 1;
  const out: Lever[] = [];
  for (const s of aiDossierLedger(input)) {
    for (const c of s.courses) {
      if (!c.grade || c.perCredit === null || c.credits <= 0) continue;
      const idx = desc.indexOf(c.perCredit);
      if (idx <= 0) continue; // already at the top band
      const nextPoints = desc[idx - 1];
      const nextBand = grading.bands.find((b) => b.points === nextPoints);
      if (!nextBand) continue;
      out.push({
        code: c.code,
        name: c.name,
        credits: c.credits,
        grade: c.grade,
        nextGrade: nextBand.grade,
        nextPoints,
        gain: (c.credits * (nextPoints - c.perCredit)) / base,
      });
    }
  }
  return out.sort((a, z) => z.gain - a.gain).slice(0, limit);
}

/**
 * Chars of dossier per question. A full PharmD is ~200 courses; sending the
 * whole syllabus every turn would cost the student their free-tier quota, so
 * the course lists are trimmed before anything else is.
 */
const MAX_DOSSIER_CHARS = 13000;

const YES = '✓ taken';
const WAIT = '⏳ awaiting release';
const NOW = '▶ in progress (no results yet)';
const TODO = '○ not taken yet';
const SEM_LEVEL = '✓ confirmed at semester level (no course detail entered)';

/**
 * The dossier as the model should read it. Returns '' when the student has no
 * data at all — an empty dossier means "send them to Calculate first", which
 * the existing structured block already says; inventing a plan for a student
 * with no record is exactly the failure this file exists to stop.
 */
export function aiDossierText(input: AiDossierInput): string {
  const { dashboard: dash, record, grading, maxPoints, progress } = input;
  // `dash.currentCgpa` is null whenever the engine refuses to confirm a number
  // (no data, or a Level-100→now history with gaps). No confirmed CGPA, no
  // dossier — the structured block above already sends the student to the tool.
  if (!dash.hasData || dash.currentCgpa === null) return '';
  const cgpa = dash.currentCgpa;

  const L: string[] = [];
  const remainingCredits = input.remainingCredits;

  // ── the contract ───────────────────────────────────────────────────────
  L.push(
    "STUDENT DOSSIER — computed by CGPA Pilot's engine; these are the same figures every screen in the app shows.",
    'RULES that bind this answer:',
    '  1. Do NOT do your own arithmetic and do NOT re-derive anything below. The quality points, credit bases, required averages and ceilings are final — quote them. Never show a self-correction ("wait, that is incorrect", "let me re-evaluate"): if a figure is missing, say which tool holds it instead. Comparing the figures below (which is higher, how far apart) is fine — producing a NEW average, total or projection is not.',
    '  2. The VERDICT below is the app\'s verdict. Never upgrade "mathematically impossible" into "hard but doable", and never call a CGPA "low" or "heavy" without the credit base that makes it so.',
    '  3. Speak only of courses, codes, credits and grades that appear below. If the student names something absent, tell them it is not in their record.',
    '  4. For any "what if" question, read the WHAT-IF LADDER row that matches and explain what it means; do not build your own projection.\n' +
  '  5. The student is usually anxious. Lead with the one most useful fact, then the concrete next step, then one honest line of encouragement. Keep it short; do not paste these tables back at them unless a table genuinely helps.',
    '  6. University POLICY (retake rules, grade replacement, probation, class-list rounding) is not in this dossier — say the app cannot confirm it and point to the academic office, while still giving the arithmetic.'
  );

  // ── where they are ─────────────────────────────────────────────────────
  L.push('');
  L.push('◼ POSITION');
  if (input.institutionLine) L.push(`  • ${input.institutionLine}${dash.curriculumVersion ? ` · curriculum ${dash.curriculumVersion}` : ''}`);
  if (input.positionLine) L.push(`  • ${input.positionLine}`);
  const baseWord = record.pendingIncludedInBase ? 'total credits' : 'graded credits';
  L.push(
    `  • Confirmed CGPA ${cgpa.toFixed(2)} over ${record.creditHours} ${baseWord} = ${round(record.points, 2)} quality points (this is the whole credit base — never shrink or widen it yourself)` +
      `${record.pendingIncludedInBase && record.pendingCreditHours ? ` (${record.pendingCreditHours} of those credits are still awaiting release and already count at 0 points)` : ''}.`
  );
  if (dash.currentClassLabel) L.push(`  • Classification at that CGPA: ${dash.currentClassLabel}.`);
  if (record.pendingCreditHours && !record.pendingIncludedInBase) {
    L.push(
      `  • ${record.pendingCreditHours} further credit(s) are awaiting release and are NOT in the ${record.creditHours}-credit base — they can only be added on top, never assumed.`
    );
  }
  L.push(
    `  • Grading scale in force (per credit): ${bandTable(grading)}. Maximum grade point ${maxPoints.toFixed(2)}.`
  );

  // ── the target, with the app's own arithmetic ──────────────────────────
  L.push('');
  L.push('◼ TARGET');
  L.push(
    `  • Target CGPA ${dash.targetCgpa.toFixed(2)} (${dash.targetClassLabel}).`
  );
  L.push(
    `  • Still scheduled before graduation: ${remainingCredits} credit(s) (the curriculum spans ${
      progress.totalCredits || '—'
    } in total; ${progress.completedCredits} of those fall at or before the confirmed position).`
  );
  if (dash.requiredFutureGpa !== null) {
    L.push(
      `  • To finish at ${dash.targetCgpa.toFixed(2)} the student must average ${dash.requiredFutureGpa.toFixed(2)} across ALL ${remainingCredits} remaining credits — every one of them, not next semester alone.`
    );
  }
  if (dash.maxPossibleFinalCgpa !== null) {
    L.push(
      `  • Best possible final CGPA if every remaining credit is graded at the maximum (${maxPoints.toFixed(2)}): ${dash.maxPossibleFinalCgpa.toFixed(2)}.` +
        targetReachableNote(dash)
    );
  }
  L.push(`  • VERDICT: ${dash.statusEmoji} ${dash.statusLabel} (status key: ${dash.status}).`);
  for (const line of dash.brief) L.push(`    — ${line}`);

  // ── the what-if ladder ───────────────────────────────────────────────────
  // Every "what if I get Bs?" question used to send the model into arithmetic.
  // The rungs are the engine's own projection (`projectNextSemester` over the
  // whole remaining load), so the assistant only has to read a line out loud.
  if (remainingCredits > 0) {
    L.push('');
    L.push(`◼ WHAT-IF LADDER — a uniform grade across ALL ${remainingCredits} remaining credits (already computed; read a row, do not calculate)`);
    for (const p of bandPointsDesc(grading)) {
      const final = projectNextSemester(record.points, record.creditHours, remainingCredits, p);
      if (final === null) continue;
      const band = grading.bands.find((b) => b.points === p);
      L.push(
        `  • every remaining credit at ${band ? `${band.grade} (${p.toFixed(2)})` : p.toFixed(2)} → final CGPA ${final.toFixed(2)}` +
          ` (${final >= dash.targetCgpa ? 'MEETS the target' : `${(dash.targetCgpa - final).toFixed(2)} below the target`})`
      );
    }
  }

  // ── the plan, exactly as the Flight Path / print sheet read it ─────────
  const rows = flightTableRows(dash.flightPath.milestones);
  if (rows.length) {
    L.push('');
    L.push('◼ THE PLAN (identical to the student\'s Flight Path table)');
    L.push('  | Milestone | Credits | Projected CGPA | Required CGPA |');
    L.push('  | --- | --- | --- | --- |');
    for (const r of rows) L.push(`  | ${r.join(' | ')} |`);
    L.push(
      `  • Projected destination if the plan above is held: CGPA ${
        dash.projectedFinalCgpa === null ? '—' : dash.projectedFinalCgpa.toFixed(2)
      }${dash.projectedClassLabel ? ` (${dash.projectedClassLabel})` : ''}.`
    );
  }

  // ── the next semester, the only part they can act on now ───────────────
  const next = dash.next;
  if (next) {
    L.push('');
    L.push(`◼ NEXT SEMESTER — ${next.next.label} (${next.next.credits} credits)`);
    if (next.next.courses.length) {
      L.push(
        `  • Registered set from the curriculum: ${next.next.courses
          .map((c) => `${c.code} ${c.name} (${c.creditHours} cr)`)
          .join('; ')}.`
      );
    } else {
      L.push('  • No curriculum course list for this semester — the credit load is the student\'s own planning number.');
    }
    if (next.requiredNextGpa !== null && next.requiredNextPoints !== null) {
      L.push(
        `  • To stay on the uniform target path this semester needs GPA ${next.requiredNextGpa.toFixed(2)} = ${round(
          next.requiredNextPoints,
          2
        )} quality points from ${next.next.credits} credits.`
      );
    }
    L.push(`  • Ceiling this semester: ${next.maxNextGpa.toFixed(2)} (every course at the top band).`);
    if (next.projectedCgpaAfter !== null) {
      L.push(`  • CGPA right after this semester, if the required GPA is met: ${next.projectedCgpaAfter.toFixed(2)}.`);
    }
    L.push(`  • Status of this semester's mission: ${next.status}.`);
    L.push(
      `  • If this semester lands at each band instead (CGPA right afterwards): ${bandPointsDesc(grading)
        .map((p) => {
          const after = projectNextSemester(record.points, record.creditHours, next.next.credits, p);
          const band = grading.bands.find((b) => b.points === p);
          return `${band ? band.grade : p.toFixed(2)} → ${after === null ? '—' : after.toFixed(2)}`;
        })
        .join(' · ')}.`
    );
    for (const combo of next.combos.filter((c) => c.clears).slice(0, 2)) {
      L.push(
        `  • ${combo.label}: ${combo.description} → ${combo.assignments
          .map((a) => `${a.code} ${a.grade}`)
          .join(', ')} (semester GPA ${combo.semesterGpa.toFixed(2)}).`
      );
    }
    if (!next.combos.some((c) => c.clears)) {
      L.push(
        '  • No grade combination clears the target from this semester alone — that is arithmetic, not a verdict on the student; the plan spreads the requirement across the remaining semesters above.'
      );
    }
  }

  // ── the ledger ─────────────────────────────────────────────────────────
  const ledgerLines: string[] = [];
  for (const s of aiDossierLedger(input)) {
    const bits = [s.label];
    if (s.gpa !== null) bits.push(`GPA ${s.gpa.toFixed(2)}`);
    bits.push(`${s.credits} credits`);
    if (s.pending) bits.push('results not released');
    ledgerLines.push(`  ▸ ${bits.join(' · ')}`);
    if (!s.hasCourseDetail) {
      ledgerLines.push('    (entered as a semester GPA only — no course detail entered, so never invent one)');
      continue;
    }
    for (const c of s.courses) {
      ledgerLines.push(
        `    • ${c.code}${c.name ? ` ${c.name}` : ''} · ${c.credits} cr · ${
          c.grade ? `${c.grade} (${c.perCredit?.toFixed(2)}/credit)` : c.pending ? 'awaiting release' : 'no grade yet'
        }${c.qualityPoints !== null ? ` = ${round(c.qualityPoints, 2)} QP` : ''}${
          c.score !== null ? ` · score ${c.score}%` : ''
        }`
      );
    }
  }
  if (ledgerLines.length) {
    ledgerLines.unshift('◼ RECORD, COURSE BY COURSE (their actual grades — quote names, never codes alone)');
  }

  // ── the programme map ──────────────────────────────────────────────────
  // A line per course would cost more tokens than a free-tier model can spend
  // on one question, so a slot whose courses all share a fate collapses into a
  // single sentence: the names and credits survive, the vertical list does not.
  const mapLines: string[] = [];
  const map = aiDossierProgrammeMap(input);
  if (map.length) {
    mapLines.push('◼ THE WHOLE PROGRAMME (taken, pending, and everything still to come)');
    const bySlot: { label: string; rows: ProgrammeRow[] }[] = [];
    for (const r of map) {
      const last = bySlot[bySlot.length - 1];
      if (last && last.label === r.slotLabel) last.rows.push(r);
      else bySlot.push({ label: r.slotLabel, rows: [r] });
    }
    const list = (rows: ProgrammeRow[]) =>
      rows.map((r) => `${r.code}${r.name ? ` ${r.name}` : ''} (${r.credits} cr${r.grade ? `, ${r.grade}` : ''})`).join('; ');
    for (const slot of bySlot) {
      const credits = slot.rows.reduce((sum, r) => sum + r.credits, 0);
      const statuses = new Set(slot.rows.map((r) => r.status));
      if (statuses.size === 1) {
        const status = [...statuses][0] as ProgrammeStatus;
        const word =
          status === 'taken'
            ? 'completed'
            : status === 'awaiting'
              ? 'submitted, awaiting release'
              : status === 'in-progress'
                ? 'in progress, no results yet'
                : status === 'confirmed-no-detail'
                  ? 'confirmed at semester level (no course detail — never invent it)'
                  : 'not taken yet';
        mapLines.push(`  ▸ ${slot.label} · ${credits} cr · ${word}: ${list(slot.rows)}`);
      } else {
        mapLines.push(`  ▸ ${slot.label} · ${credits} cr`);
        for (const r of slot.rows) {
          const word =
            r.status === 'taken'
              ? `${YES}${r.grade ? ` (${r.grade})` : ''}`
              : r.status === 'awaiting'
                ? WAIT
                : r.status === 'in-progress'
                  ? NOW
                  : r.status === 'confirmed-no-detail'
                    ? SEM_LEVEL
                    : TODO;
          mapLines.push(`    • ${r.code}${r.name ? ` ${r.name}` : ''} · ${r.credits} cr · ${word}`);
        }
      }
    }
  }

  // ── what would move the number most, and what the dossier cannot see ────
  const tail: string[] = [];
  const levers = aiDossierLevers(input);
  if (levers.length) {
    tail.push('◼ SENSITIVITY OF THE CURRENT CGPA (arithmetic only — NOT a retake policy)');
    for (const l of levers) {
      tail.push(
        `  • ${l.code}${l.name ? ` ${l.name}` : ''}: ${l.grade} → ${l.nextGrade} on ${l.credits} cr would add +${l.gain.toFixed(3)} to the CGPA IF the improved grade replaces the old one (replace, not add). Whether the institution replaces or averages is a policy question.`
      );
    }
  }
  tail.push(
    '◼ NOT IN THIS DOSSIER — say you do not have it rather than guessing: official transcripts, carry-over/makeup status, retake and replacement policy, course-offering calendars, hostel/fees, anything about other students.'
  );

  // This block rides along with EVERY question, so the course lists get a hard
  // budget — the verdict and the plan are never sacrificed for a syllabus dump.
  const head = L.join('\n');
  const ledgerFit = fitLines(ledgerLines, Math.floor(MAX_DOSSIER_CHARS * 0.4));
  const mapBudget =
    MAX_DOSSIER_CHARS - head.length - ledgerFit.text.length - tail.join('\n').length - 320;
  const mapFit = fitLines(mapLines, Math.max(400, mapBudget));
  L.push(...ledgerFit.lines, ...mapFit.lines);

  return [...L, ...tail].join('\n');
}

/** Keep the leading lines that fit the budget, and say so rather than going quiet. */
function fitLines(lines: string[], budget: number): { lines: string[]; text: string } {
  const keep: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = lines[i].length + 1;
    if (used + next > budget && keep.length) {
      keep.push(
        `    … ${lines.length - i} further line(s) omitted for size — the credit totals above already cover what they listed.`
      );
      break;
    }
    keep.push(lines[i]);
    used += next;
  }
  return { lines: keep, text: keep.join('\n') };
}
/**
 * The clause that stops the classic "so you can still make it next semester!"
 * reassurance: when the ceiling sits below the target, no single semester
 * closes the gap, and the app already said so — the assistant must repeat that,
 * never soften it.
 */
function targetReachableNote(dash: DashboardModel): string {
  if (dash.status !== 'impossible' || dash.maxPossibleFinalCgpa === null) return '';
  return ` The target is ABOVE that ceiling, which is why the verdict is "${dash.statusLabel}" — no single semester, however perfect, closes the gap; it takes every remaining credit (see THE PLAN).`;
}

function bandTable(grading: GradingSystem): string {
  const desc = [...grading.bands].sort((a, z) => z.points - a.points);
  return desc
    .map((b) => {
      const band = bandForGrade(b.grade, grading);
      return `${b.grade}=${b.points.toFixed(2)}${band && band.minScore > 0 ? ` (${band.minScore}–${band.maxScore}%)` : ''}`;
    })
    .join(', ');
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
}
