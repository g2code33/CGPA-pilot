// ─────────────────────────────────────────────────────────────────────────
// THE AI MUST NOT THINK IT CAN DO MATHS.
//
// Field evidence: the assistant was handed "CGPA 3.20 over 79 credits, target
// 3.60" and nothing else, so it invented a required-credits figure, announced
// "wait, that calculation is incorrect", read the CGPA back as 3.00, and told
// the student their target was out of reach — while the Target screen had been
// printing the real answer (3.80 across all 160 remaining credits) the whole
// time. The app KNOWS the answer; the model was never shown it.
//
// These tests pin the fix: the dossier carries the engine's own verdict, the
// course ledger WITH names, the whole programme including courses not yet
// taken, and the instruction to quote rather than compute — and the numbers it
// prints are exactly the numbers the services computed.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { aiDossierText, aiDossierLedger, aiDossierProgrammeMap, aiDossierLevers } from '../src/services/aiDossier.ts';
import { buildDashboard } from '../src/services/dashboardService.ts';
import { progressThrough } from '../src/services/structureService.ts';
import { formatAiContext } from '../worker/src/ai.ts';
import { DEFAULT_AI_SYSTEM_PROMPT } from '../src/admin/aiSettings.ts';

const grading = {
  id: 'ucc',
  name: 'UCC',
  bands: [
    { grade: 'A', points: 4.0, minScore: 80, maxScore: 100 },
    { grade: 'B+', points: 3.5, minScore: 75, maxScore: 79 },
    { grade: 'B', points: 3.0, minScore: 70, maxScore: 74 },
    { grade: 'C', points: 2.0, minScore: 60, maxScore: 64 },
    { grade: 'D', points: 1.0, minScore: 50, maxScore: 54 },
    { grade: 'E', points: 0.0, minScore: 0, maxScore: 49 },
  ],
};
const classification = {
  id: 'c',
  name: 'UCC',
  bands: [
    { id: 'first', label: 'First Class', minCgpa: 3.6, maxCgpa: 4.0, tone: 'gold' },
    { id: '2u', label: 'Second Upper', minCgpa: 3.0, maxCgpa: 3.59, tone: 'green' },
    { id: 'pass', label: 'Pass', minCgpa: 1.0, maxCgpa: 1.99, tone: 'gray' },
  ],
};

function curCourse(code, name, cr, level, sem) {
  return {
    id: code, code, name, creditHours: cr, level, semester: sem,
    programmeId: 'p', curriculumId: 'c', status: 'active', core: true,
  };
}

// Three levels, six semesters; the student sits in Level 200 · Sem 1.
const curriculum = {
  id: 'cur',
  versionName: 'PharmD 2026/27',
  programmeId: 'p',
  effectiveAcademicYear: '2026/27',
  effectiveDate: '2026-08-31',
  status: 'published',
  levels: [
    {
      index: 1,
      label: 'Level 100',
      semesters: [
        { index: 1, label: 'Semester 1', courses: [curCourse('PHA101', 'Pharmaceutical Chemistry I', 4, 1, 1)] },
        { index: 2, label: 'Semester 2', courses: [curCourse('PHA102', 'Human Anatomy I', 3, 1, 2)] },
      ],
    },
    {
      index: 2,
      label: 'Level 200',
      semesters: [
        {
          index: 1,
          label: 'Semester 1',
          courses: [
            curCourse('PHA211', 'Pharmacology I', 4, 2, 1),
            curCourse('PHA212', 'Pharmaceutics I', 3, 2, 1),
            curCourse('PHA213', 'Medicinal Chemistry', 3, 2, 1),
          ],
        },
        { index: 2, label: 'Semester 2', courses: [curCourse('PHA221', 'Pathophysiology', 4, 2, 2)] },
      ],
    },
    {
      index: 3,
      label: 'Level 300',
      semesters: [
        { index: 1, label: 'Semester 1', courses: [curCourse('PHA311', 'Clinical Therapeutics I', 5, 3, 1)] },
        { index: 2, label: 'Semester 2', courses: [] },
      ],
    },
  ],
};

function entry(id, code, name, cr, grade, pending = false) {
  return {
    id, code, name, creditHours: cr, score: null, grade, pending,
    levelIndex: 2, semesterIndex: 1, gpa: null, creditHoursOverride: null, courses: [],
  };
}

const state = {
  inputMode: 'quick',
  mode: 'current',
  baseline: { levelIndex: 2, semesterIndex: 1, cgpa: 3.2, creditHours: 79, pendingCreditHours: 0 },
  targetCgpa: 3.6,
  plannedNextCreditHours: 18,
  semesters: [
    {
      id: 's2',
      label: 'Level 200 · Semester 1',
      levelIndex: 2,
      semesterIndex: 1,
      gpa: 3.1,
      creditHoursOverride: null,
      pending: false,
      courses: [
        { id: 'c1', code: 'PHA211', name: 'Pharmacology I', creditHours: 4, score: null, grade: 'B+', pending: false },
        { id: 'c2', code: 'PHA212', name: 'Pharmaceutics I', creditHours: 3, score: null, grade: 'B', pending: false },
        { id: 'c3', code: 'PHA213', name: 'Medicinal Chemistry', creditHours: 3, score: null, grade: null, pending: true },
      ],
    },
  ],
};

const remainingSlots = [
  { levelIndex: 2, levelLabel: 'Level 200', semesterIndex: 2, label: 'Level 200 · Semester 2', credits: 4, courseCount: 1 },
  { levelIndex: 3, levelLabel: 'Level 300', semesterIndex: 1, label: 'Level 300 · Semester 1', credits: 5, courseCount: 1 },
];

function input(over = {}) {
  const record = { creditHours: 79, points: 252.8, cgpa: 3.2, pendingCreditHours: 0, ...(over.record ?? {}) };
  const targetCgpa = over.targetCgpa ?? state.targetCgpa;
  const remainingCredits = over.remainingCredits ?? 160;
  const dashboard = buildDashboard({
    currentPoints: record.points,
    currentCredits: record.creditHours,
    currentCgpa: record.cgpa,
    currentLevelIndex: state.baseline.levelIndex,
    currentSemesterIndex: state.baseline.semesterIndex,
    targetCgpa,
    remainingSlots,
    remainingCredits,
    curriculum,
    curriculumPublished: true,
    grading,
    classification,
    institutionLabel: 'UCC · Pharmacy · PharmD',
    semesterRole: 'next-semester',
    standing: 'released',
  });
  return {
    dashboard,
    state: { ...state, targetCgpa },
    record,
    grading,
    curriculum,
    progress: progressThrough(curriculum, 2, 1),
    maxPoints: 4,
    remainingCredits,
    positionLine: 'Now · Level 200 · Semester 1 (confirmed through Level 200 · Semester 1)',
    institutionLine: 'UCC › Pharmacy › PharmD',
  };
}

test('the dossier quotes the engine instead of letting the model derive', () => {
  const text = aiDossierText(input());
  // The figures the model previously got wrong, stated as the app states them.
  assert.match(text, /Confirmed CGPA 3\.20 over 79 graded credits = 252\.8 quality points/);
  assert.match(text, /must average 3\.80 across ALL 160 remaining credits/);
  assert.match(text, /Best possible final CGPA if every remaining credit is graded at the maximum \(4\.00\): 3\.74/);
  assert.match(text, /VERDICT:/);
  // Names, not just codes — and the grading scale, so no invented band values.
  assert.match(text, /PHA211 Pharmacology I · 4 cr · B\+ \(3\.50\/credit\) = 14 QP/);
  assert.match(text, /Grading scale in force \(per credit\): A=4\.00 \(80–100%\), B\+=3\.50/);
  // The rule that prevents the "wait, let me re-evaluate" answer.
  assert.match(text, /Do NOT do your own arithmetic/);
  assert.match(text, /Never show a self-correction/);
});

test('a "what if" question has an answer to read, not one to invent', () => {
  // The ladder is the engine's own projection (projectNextSemester over the
  // whole remaining load), so its top rung IS the app's ceiling figure.
  const inp = input();
  const text = aiDossierText(inp);
  const top = inp.dashboard.maxPossibleFinalCgpa;
  assert.ok(top !== null);
  assert.ok(
    text.includes(`every remaining credit at A (4.00) → final CGPA ${top.toFixed(2)}`),
    'the A rung matches the app\'s maximum final CGPA'
  );
  assert.match(text, /read a row, do not calculate/);
  // The acting semester gets the same treatment, so "if I get a B+ next term"
  // is a lookup rather than a fresh derivation.
  assert.match(text, /If this semester lands at each band instead \(CGPA right afterwards\): A → 3\.24/);
});

test('the programme map knows every course, taken or not', () => {
  const map = aiDossierProgrammeMap(input());
  const byCode = new Map(map.map((r) => [r.code, r]));
  assert.equal(byCode.get('PHA211').status, 'taken', 'a graded course is taken');
  assert.equal(byCode.get('PHA211').grade, 'B+');
  assert.equal(byCode.get('PHA213').status, 'awaiting', 'a pending course is awaiting release');
  assert.equal(byCode.get('PHA311').status, 'to-take', 'a future course is still to be taken');
  assert.ok(byCode.get('PHA311').name.includes('Therapeutics'), 'with its real name');
  const text = aiDossierText(input());
  // A slot whose courses all share a fate is one sentence, not five lines.
  assert.match(text, /Level 300 · Semester 1 · 5 cr · not taken yet: PHA311 Clinical Therapeutics I \(5 cr\)/);
});

test('the next-semester section states the mission, not a mood', () => {
  const text = aiDossierText(input());
  assert.match(text, /NEXT SEMESTER/);
  assert.match(text, /Ceiling this semester: 4\.00/);
  assert.match(text, /Registered set from the curriculum: PHA221 Pathophysiology \(4 cr\)/);
});

test('the target line counts the credits the verdict was computed over', () => {
  const text = aiDossierText(input());
  assert.match(text, /Still scheduled before graduation: 160 credit\(s\)/);
});

test('an unreachable target is reported as unreachable, in the app\'s words', () => {
  // 79 credits at 3.20 with only 18 left can never reach 3.90 — the exact
  // situation where the model invented "you will need two more semesters".
  const text = aiDossierText(input({ targetCgpa: 3.9, remainingCredits: 18 }));
  assert.match(text, /status key: impossible/);
  assert.match(text, /no single semester, however perfect, closes the gap/);
});

test('sensitivity lines are replacement maths on the student\'s own record', () => {
  const levers = aiDossierLevers(input());
  const pharm = levers.find((l) => l.code === 'PHA212');
  assert.ok(pharm, 'the B course offers a step up');
  assert.equal(pharm.nextGrade, 'B+');
  // 3 credits × (3.5 − 3.0) over the 79-credit base.
  assert.ok(Math.abs(pharm.gain - (3 * 0.5) / 79) < 1e-9);
  // Highest-leverage course first.
  assert.ok(levers[0].gain >= levers[levers.length - 1].gain);
});

test('the ledger keeps course detail but never invents it', () => {
  const [sem] = aiDossierLedger(input());
  assert.equal(sem.courses.length, 3);
  assert.equal(sem.courses[2].pending, true, 'pending is inherited from the course');
  assert.equal(sem.courses[0].qualityPoints, 14);
  const bare = input();
  bare.state = { ...bare.state, semesters: [{ ...state.semesters[0], courses: [] }] };
  const [sem2] = aiDossierLedger(bare);
  assert.equal(sem2.hasCourseDetail, false);
  assert.match(aiDossierText(bare), /never invent one/);
});

test('no confirmed CGPA, no dossier — the tools send the student back first', () => {
  const empty = input({ record: { cgpa: null, creditHours: 0, points: 0, pendingCreditHours: 0 } });
  assert.equal(aiDossierText(empty), '');
});

test('the worker leads with the dossier and the direct path gets the same text', () => {
  const text = aiDossierText(input());
  const block = formatAiContext({
    hasAnyData: true,
    mode: 'current',
    confirmedCgpa: 3.2,
    gradedCredits: 79,
    dossierText: text,
  });
  assert.ok(block.startsWith('STUDENT DOSSIER'), 'the dossier precedes the summary');
  assert.match(block, /STUDENT CONTEXT \(live data from the student's tools\)/);
  // …and the default prompt tells the model what to do with it.
  assert.match(DEFAULT_AI_SYSTEM_PROMPT, /never do your own arithmetic/);
  assert.match(DEFAULT_AI_SYSTEM_PROMPT, /never soften the dossier/i);
});

test('a full programme still fits the per-question budget', () => {
  // A real PharmD is hundreds of courses. The dossier rides on EVERY question,
  // so the course lists must trim themselves rather than eat the student's
  // free-tier quota — and say so, instead of quietly dropping the rest.
  const big = input();
  const levels = [];
  for (let l = 1; l <= 8; l++) {
    const semesters = [];
    for (let sm = 1; sm <= 2; sm++) {
      const courses = [];
      for (let n = 1; n <= 12; n++) {
        courses.push({
          id: `c${l}${sm}${n}`, code: `PHA${l}0${sm}${n}`, name: `Large Programme Course ${l}-${sm}-${n}`,
          creditHours: 3, level: l, semester: sm, programmeId: 'p', curriculumId: 'c', status: 'active', core: true,
        });
      }
      semesters.push({ index: sm, label: `Semester ${sm}`, courses });
    }
    levels.push({ index: l, label: `Level ${l}00`, semesters });
  }
  big.curriculum = { ...big.curriculum, levels };
  big.progress = progressThrough(big.curriculum, 2, 1);
  const text = aiDossierText(big);
  assert.ok(text.length < 14000, `dossier is ${text.length} chars`);
  assert.match(text, /omitted for size/);
  // …but the parts that answer the question are never trimmed away.
  assert.match(text, /VERDICT:/);
  assert.match(text, /must average 3\.80 across ALL 160 remaining credits/);
  assert.match(text, /NEXT SEMESTER/);
});

import { readFileSync } from 'node:fs';

test('the student is told what the assistant can see', () => {
  // Pointing at the empty state is part of the fix: the assistant now knows the
  // whole record, so the example questions ask about courses, not definitions.
  const src = readFileSync(new URL('../src/views/AiAssistant.tsx', import.meta.url), 'utf8');
  assert.match(src, /Which courses do I still have left\?/);
  assert.match(src, /every course, grade and the plan for the credits you still have/);
});
