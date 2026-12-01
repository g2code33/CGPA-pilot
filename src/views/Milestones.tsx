import { useMemo, useRef, useState } from 'react';
import { useDerived } from '../state/derived';
import { Card, SectionTitle, Note, Badge, Info, TipIcon, Th, tableStyles, PrintButton } from '../components/ui';
import { ideaTip } from '../infoTips';
import { permissionOn } from '../permissions';
import { analyzeMilestones, classAt } from '../services/milestoneService';
import { progressThrough } from '../services/structureService';
import { printFileName, printSection } from '../services/scopedPrint';
import { printAppLogo, tagline } from '../config/branding';
import { getRuntimeCatalog } from '../config/runtime';
import { fmt2, clamp } from '../util/format';
import { niceChartDomain, scaleToPlot, spreadLabels } from '../services/chartScale';

const COLORS = {
  best: '#10b981', // emerald
  target: '#f59e0b', // amber
  user: '#4f46e5', // indigo
  targetLine: '#ef4444', // red target line
  ink: '#0f172a',
  grid: '#e2e8f0',
  axis: '#94a3b8',
};

const STATUS_TONE: Record<string, string> = {
  met: 'green',
  achievable: 'green',
  'very-demanding': 'amber',
  'extremely-demanding': 'orange',
  impossible: 'red',
  unknown: 'gray',
};

export function Milestones() {
  const d = useDerived();
  const { record, grading, classification, state, progress } = d;
  const target = state.targetCgpa ?? 3.6;

  const [userGpa, setUserGpa] = useState<number>(3.2);
  const [fallbackCredits, setFallbackCredits] = useState(18);
  const [fallbackSemesters, setFallbackSemesters] = useState(6);
  const sheetRef = useRef<HTMLDivElement>(null);
  const stageTableRef = useRef<HTMLDivElement>(null);
  const positionLabel = `Level ${d.confirmedPosition.levelIndex * 100} - Sem ${d.confirmedPosition.semesterIndex}`;
  const printSheet = () =>
    printSection(sheetRef.current, {
      title: 'Print Semester Projection — Milestones',
      institutionLabel: d.institutionLabel,
      programmeName: d.programme?.name ?? '',
      curriculumVersion: d.curriculum?.versionName,
      appLogo: printAppLogo(getRuntimeCatalog().appearance),
      institutionLogo: d.university?.logo,
      schoolLogo: d.school?.logo,
      tagline: tagline(getRuntimeCatalog().appearance),
      fileName: printFileName(positionLabel, 'Milestones'),
    });

  /** Print ONLY the stage-by-stage table (single sheet). */
  const printStageTable = () =>
    printSection(stageTableRef.current, {
      title: 'Stage-by-Stage Milestones',
      institutionLabel: d.institutionLabel,
      programmeName: d.programme?.name ?? '',
      curriculumVersion: d.curriculum?.versionName,
      appLogo: printAppLogo(getRuntimeCatalog().appearance),
      institutionLogo: d.university?.logo,
      schoolLogo: d.school?.logo,
      tagline: tagline(getRuntimeCatalog().appearance),
      fileName: printFileName(positionLabel, 'Milestones Table'),
    });

  const currentLevel =
    state.mode === 'current'
      ? d.confirmedPosition.levelIndex
      : Math.max(1, Math.ceil(state.semesters.length / 2));

  const remainingSlots = useMemo(() => {
    if (state.mode === 'current') return progress.remainingSlots;
    const last = state.semesters[state.semesters.length - 1];
    if (!last) return d.curriculum ? progressThrough(d.curriculum, 1, 1).remainingSlots : [];
    return progressThrough(d.curriculum, last.levelIndex, last.semesterIndex).remainingSlots;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.mode, state.baseline.levelIndex, state.baseline.semesterIndex, state.semesters, d.curriculum]);

  const analysis = useMemo(
    () =>
      analyzeMilestones(
        {
          currentPoints: record.points,
          currentCredits: record.creditHours,
          currentCgpa: record.cgpa,
          currentLevelIndex: currentLevel,
          currentSemesterIndex: d.confirmedPosition.semesterIndex,
          semesterRole: d.semesterRole,
          remainingSlots,
          targetCgpa: target,
          userGpa: clamp(userGpa, 0, d.maxPoints),
          fallbackCreditsPerSemester: fallbackCredits,
          fallbackSemesterCount: fallbackSemesters,
        },
        grading,
        classification
      ),
    [
      record.points, record.creditHours, record.cgpa, currentLevel,
      d.confirmedPosition.semesterIndex, d.semesterRole, remainingSlots,
      target, userGpa, fallbackCredits, fallbackSemesters, d.maxPoints, grading, classification,
    ]
  );

  const noData = record.cgpa === null;

  // ── Mini 3-scenario flight path ─────────────────────────────────────
  const stages = analysis.stages;
  const totalFutureCredits = stages.reduce(
    (s, st) => Math.max(s, st.cumulativeCredits + st.creditsRemainingAfter),
    record.creditHours
  ) - record.creditHours;
  const W = 720, H = 330, PAD_L = 48, PAD_R = 54, PAD_T = 26, PAD_B = 42;
  const plotBottom = H - PAD_B;
  const points = [{ label: 'Now', projected: record.cgpa ?? 0 }, ...stages.map((s) => ({ label: s.label, projected: s.projected.user }))];
  const n = points.length;
  // The first and last axis labels are centred ON the axis ends, so half of each
  // one used to fall outside the viewBox — the screenshot proof is "Graduali".
  // Edge labels now align inward, and long journeys shrink the tick text instead
  // of overlapping it.
  const axisAnchor = (i: number) => (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle');
  const axisSize = n > 11 ? 8.5 : 10;
  const xFor = (i: number) => PAD_L + (n <= 1 ? 0 : (i / (n - 1)) * (W - PAD_L - PAD_R));
  // The axis fits the numbers actually drawn — never the 0–4 grading ceiling.
  // With the ceiling as the top of the domain, a student holding a 3.10 CGPA
  // watched three lines pressed into the top sixth of the plot with the whole
  // bottom half empty, which is exactly what was reported from a phone.
  const dom = niceChartDomain(
    [
      record.cgpa,
      target,
      ...stages.flatMap((s) => [s.projected.best, s.projected.target, s.projected.user]),
    ],
    { floor: 0, ceiling: d.maxPoints }
  );
  const yFor = (v: number) => scaleToPlot(dom, v, PAD_T, plotBottom);
  const pathFor = (key: 'best' | 'target' | 'user') => {
    const start = `${xFor(0).toFixed(1)} ${yFor(record.cgpa ?? 0).toFixed(1)}`;
    const rest = stages.map((s, i) => `${xFor(i + 1).toFixed(1)} ${yFor(s.projected[key]).toFixed(1)}`).join(' L ');
    return `M ${start}${rest ? ' L ' + rest : ''}`;
  };
  /** The filled wedge under a scenario, so the eye reads a path, not a wire. */
  const areaFor = (key: 'best' | 'target' | 'user') =>
    `${pathFor(key)} L ${xFor(n - 1).toFixed(1)} ${plotBottom} L ${xFor(0).toFixed(1)} ${plotBottom} Z`;
  // Where each series finishes, reused for the chip on the plot AND the value in
  // the legend, so the two can never disagree.
  const lastStage = stages[stages.length - 1];
  const seriesEndsRaw = [
    { key: 'best' as const, color: COLORS.best, label: `Best case · all ${d.maxPoints.toFixed(2)}`, dashed: false, value: lastStage?.projected.best ?? d.maxPoints },
    { key: 'target' as const, color: COLORS.target, label: 'Target case · steady required average', dashed: true, value: lastStage?.projected.target ?? target },
    { key: 'user' as const, color: COLORS.user, label: `Your scenario · ${userGpa.toFixed(2)}`, dashed: false, value: lastStage?.projected.user ?? record.cgpa ?? 0 },
  ];
  // Chips are placed by the value each series ends at — and on this chart those
  // values are deliberately CLOSE, so the labels are separated afterwards or
  // they stack into one smudge over the graduation point.
  const seriesEnds = (() => {
    const ys = spreadLabels(
      seriesEndsRaw.map((se) => yFor(se.value)),
      19,
      PAD_T + 8,
      plotBottom - 8
    );
    return seriesEndsRaw.map((se, i) => ({ ...se, y: ys[i] }));
  })();

  const verdict = analysis.dropVerdict;

  return (
    <div className="space-y-4">
      <Card>
        <SectionTitle
          icon="🏁"
          title="Milestones & affordable drop"
          subtitle="Stage-by-stage targets to graduation."
          info={ideaTip('milestones.intro')}
        />

        {noData && (
          <Note>Enter your current CGPA on the Calculate tab first — milestones are projected from your confirmed position.</Note>
        )}

        <div className="no-print grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="label">Your scenario GPA: {userGpa.toFixed(2)}</span>
            <input
              type="range"
              min={0}
              max={d.maxPoints}
              step={0.05}
              value={clamp(userGpa, 0, d.maxPoints)}
              onChange={(e) => setUserGpa(Number(e.target.value))}
              className="mt-3 w-full accent-indigo-600"
            />
          </label>
          <div className="flex flex-wrap items-end gap-1.5">
            <span className="w-full text-[10px] font-bold uppercase text-slate-400">Quick: “if I get…”</span>
            {[2.5, 3.0, 3.2, 3.5].map((v) => (
              <button
                key={v}
                onClick={() => setUserGpa(v)}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-bold ring-1 transition ${
                  Math.abs(userGpa - v) < 1e-9 ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50'
                }`}
              >
                {v.toFixed(2)}
              </button>
            ))}
          </div>
          {analysis.fallback && (
            <div className="flex items-end gap-2">
              <label className="block">
                <span className="label">Credits/sem</span>
                {permissionOn('allowCreditEditing') ? (
                  <input type="number" min={1} max={30} className="input w-20 text-center font-black" value={fallbackCredits}
                    onChange={(e) => setFallbackCredits(clamp(Math.round(Number(e.target.value) || 1), 1, 30))} />
                ) : (
                  <p className="w-20 rounded-xl bg-slate-50 px-2 py-2 text-center font-black text-slate-700 ring-1 ring-slate-200">
                    {fallbackCredits} <span className="text-[8px] font-bold text-brand-600">🔒</span>
                  </p>
                )}
              </label>
              <label className="block">
                <span className="label">Semesters</span>
                <input type="number" min={1} max={12} className="input w-20 text-center font-black" value={fallbackSemesters}
                  onChange={(e) => setFallbackSemesters(clamp(Math.round(Number(e.target.value) || 1), 1, 12))} />
              </label>
            </div>
          )}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          <strong className="text-indigo-700">
            “If I get {userGpa.toFixed(2)}{' '}
            {d.semesterRole === 'finish-current'
              ? 'this semester (finishing it)'
              : d.semesterRole === 'upon-release'
                ? 'in the semester I just wrote'
                : 'next semester'}
            , can I still reach {target.toFixed(2)}?”
          </strong>
        </p>
      </Card>

      {/* ── Affordable drop verdict ─────────────────────────────────── */}
      {!noData && verdict && (
        <Card className={`print-sheet ring-2 ${
          verdict.status === 'impossible' ? 'bg-red-50 ring-red-200'
            : verdict.status === 'achievable' ? 'bg-emerald-50 ring-emerald-200'
            : 'bg-amber-50 ring-amber-200'
        }`}>
          <div className="flex flex-wrap items-center gap-3">
            <Badge tone={STATUS_TONE[verdict.status] ?? 'gray'}>
              {verdict.status === 'impossible' ? '🔴' : '🟢'} {verdict.statusLabel}
            </Badge>
            <p className="flex-1 text-sm font-bold text-slate-800">{verdict.answer}</p>
          </div>
          <div className="no-print mt-3 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
            <Mini
              label="Projected CGPA after"
              value={fmt2(verdict.projectedCgpaAfter)}
              info={ideaTip('milestones.projectedAfter')}
            />
            <Mini
              label="Required future GPA"
              value={verdict.requiredFutureGpaAfter === null ? '—' : fmt2(verdict.requiredFutureGpaAfter)}
              info={ideaTip('milestones.requiredAfter')}
            />
            <Mini
              label="Best possible after"
              value={fmt2(verdict.maxPossibleFinal)}
              info={ideaTip('milestones.bestAfter')}
            />
            <Mini
              label="Credits still ahead"
              value={String(verdict.remainingCreditsAfter)}
              info={ideaTip('milestones.creditsAhead')}
            />
          </div>
        </Card>
      )}

      {!noData && permissionOn('allowPrinting') && (
        <div className="no-print flex justify-end">
          <button onClick={printSheet} className="rounded-lg bg-brand-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-brand-700">
            🖨️ Print semester projection
          </button>
        </div>
      )}

      <div ref={sheetRef}>
      {!noData && (
        <Card className="print-sheet">
          <div className="mb-1 flex items-center justify-between">
            <h3 className="text-sm font-extrabold text-slate-800">Updated flight path</h3>
          </div>
          <p className="mb-1 text-[11px] text-slate-600">
            Best case = maximum configured grade point; Target case = the steady average needed;
            Your scenario = the GPA you set (a possible drop). These are planning projections.
            One point per semester ahead — the table below lists each level end plus the semester
            you are acting on, so a point named “L300·S1” is a semester, never a second Level 300.
          </p>
          <p className="mt-1.5 mb-1 text-[10px] font-bold uppercase tracking-[0.14em] text-slate-400">
            CGPA {dom.lo.toFixed(dom.decimals)} – {dom.hi.toFixed(dom.decimals)} · one point = one semester
          </p>
          <div className="rounded-2xl bg-gradient-to-b from-slate-50/90 to-white p-1 ring-1 ring-slate-100">
            <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Milestone scenarios graph">
              <defs>
                <linearGradient id="ms-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={COLORS.user} stopOpacity="0.26" />
                  <stop offset="70%" stopColor={COLORS.user} stopOpacity="0.05" />
                  <stop offset="100%" stopColor={COLORS.user} stopOpacity="0" />
                </linearGradient>
                <filter id="ms-glow" x="-40%" y="-40%" width="180%" height="180%">
                  <feDropShadow dx="0" dy="1.5" stdDeviation="2.2" floodColor={COLORS.user} floodOpacity="0.3" />
                </filter>
              </defs>

              {/* Gridlines first: they are the ruler, not the story. */}
              {dom.ticks.map((t) => (
                <g key={`g${t}`}>
                  <line x1={PAD_L} x2={W - PAD_R} y1={yFor(t)} y2={yFor(t)} stroke={COLORS.grid} strokeWidth={1} strokeDasharray={t === dom.lo ? undefined : '2 5'} />
                  <text x={PAD_L - 9} y={yFor(t) + 3.5} fontSize={10} textAnchor="end" fill={COLORS.axis} fontWeight={700}>
                    {t.toFixed(dom.decimals)}
                  </text>
                </g>
              ))}
              {/* Each remaining level gets its own column, so a label can be read
                  against the segment it names. */}
              {stages.map((s, i) =>
                s.isLevelEnd ? (
                  <line key={`c${i}`} x1={xFor(i + 1)} x2={xFor(i + 1)} y1={PAD_T - 6} y2={plotBottom} stroke={COLORS.grid} strokeWidth={1} />
                ) : null
              )}

              {/* The goal, drawn as a real line with a chip — it used to sit at the
                  top of a 0–4 axis where nothing else reached. */}
              <line x1={PAD_L} x2={W - PAD_R} y1={yFor(target)} y2={yFor(target)} stroke={COLORS.targetLine} strokeWidth={1.6} strokeDasharray="1 5" strokeLinecap="round" opacity={0.95} />
              <g>
                <rect x={PAD_L + 2} y={yFor(target) - 17} width={76} height={15} rx={7.5} fill={COLORS.targetLine} opacity={0.12} />
                <text x={PAD_L + 8} y={yFor(target) - 6} fontSize={10} fill={COLORS.targetLine} fontWeight={900}>
                  Target {target.toFixed(2)}
                </text>
              </g>

              <path d={areaFor('user')} fill="url(#ms-area)" stroke="none" />
              <path d={pathFor('best')} fill="none" stroke={COLORS.best} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" opacity={0.95} />
              <path d={pathFor('target')} fill="none" stroke={COLORS.target} strokeWidth={2.6} strokeDasharray="7 5" strokeLinecap="round" />
              <path d={pathFor('user')} fill="none" stroke={COLORS.user} strokeWidth={3.2} strokeLinejoin="round" strokeLinecap="round" filter="url(#ms-glow)" />

              {stages.map((s, i) => (
                <g key={i}>
                  {/* the semester being acted on gets a ring, so the graph points
                      at the same milestone the table row below is named after */}
                  {s.isActedOn && (
                    <>
                      <circle cx={xFor(i + 1)} cy={yFor(s.projected.user)} r={10} fill="none" stroke={COLORS.user} strokeWidth={1.4} opacity={0.35} />
                      <circle cx={xFor(i + 1)} cy={yFor(s.projected.user)} r={7} fill="none" stroke={COLORS.user} strokeWidth={1.8} opacity={0.75} />
                    </>
                  )}
                  <circle cx={xFor(i + 1)} cy={yFor(s.projected.user)} r={s.isActedOn ? 4.6 : 3.4} fill={COLORS.user} stroke="#fff" strokeWidth={1.4} />
                  <text x={xFor(i + 1)} y={plotBottom + 16} fontSize={axisSize} fontWeight={s.isLevelEnd || s.isGraduation || s.isActedOn ? 800 : 600} textAnchor={axisAnchor(i + 1)} fill="#475569">{s.label}</text>
                </g>
              ))}
              {seriesEnds.map((se) => (
                <EndChip key={se.key} x={xFor(n - 1)} y={se.y} color={se.color} text={se.value.toFixed(2)} last={lastStage?.isGraduation} />
              ))}
              <circle cx={xFor(0)} cy={yFor(record.cgpa ?? 0)} r={9} fill={COLORS.ink} opacity={0.1} />
              <circle cx={xFor(0)} cy={yFor(record.cgpa ?? 0)} r={5.4} fill={COLORS.ink} stroke="#fff" strokeWidth={1.8} />
              <text x={xFor(0)} y={plotBottom + 16} fontSize={axisSize} fontWeight={900} textAnchor={axisAnchor(0)} fill={COLORS.ink}>Now</text>
            </svg>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {seriesEnds.map((l) => (
              <span
                key={l.label}
                className="inline-flex items-center gap-1.5 rounded-full bg-slate-50 px-2.5 py-1 text-[10.5px] font-bold text-slate-600 ring-1 ring-slate-200/70"
              >
                <Legend color={l.color} label="" dashed={l.dashed} />
                {l.label}
                <b className="tabular-nums" style={{ color: l.color }}>
                  {l.value.toFixed(2)}
                </b>
              </span>
            ))}
          </div>
        </Card>
      )}

      {/* ── Per-stage milestone table ───────────────────────────────── */}
      {!noData && (
        <div ref={stageTableRef}>
        <Card className="print-sheet">
          <SectionTitle icon="📍" title="Stage-by-stage milestones" subtitle="End of each remaining level through graduation." />
          {permissionOn('allowPrinting') && <PrintButton onClick={printStageTable} />}
          <div className={tableStyles.wrap}>
            <table className={`${tableStyles.table} min-w-[600px]`}>
              <thead>
                <tr className={tableStyles.headRow}>
                  <Th label="Stage" tip={ideaTip('table.ms.stage')} />
                  <Th label="Required GPA" tip={ideaTip('table.ms.requiredGpa')} right />
                  <Th label="Projected CGPA" tip={ideaTip('table.ms.projected')} right />
                  <Th label="Your scenario" tip={ideaTip('table.ms.scenario')} right />
                  <Th label="Target" tip={ideaTip('table.ms.target')} right />
                  <Th label="Max possible by then" tip={ideaTip('table.ms.max')} right />
                  <Th label="Credits left" tip={ideaTip('table.ms.credits')} right />
                </tr>
              </thead>
              <tbody>
                <tr className={`${tableStyles.row} bg-slate-100/60 hover:bg-slate-100`}>
                  <td className={`${tableStyles.cell} font-bold text-slate-700`}>
                    📍 {d.position.stage}
                    <span className="block text-[10px] font-semibold text-slate-400">
                      {d.position.note}
                    </span>
                  </td>
                  <td className={`${tableStyles.cell} text-right text-slate-300`}>—</td>
                  <td className={`${tableStyles.cell} text-right font-black tabular-nums text-slate-800`}>{fmt2(record.cgpa)}</td>
                  <td className={`${tableStyles.cell} text-right text-slate-300`}>—</td>
                  <td className={`${tableStyles.cell} text-right font-bold tabular-nums text-red-500`}>{fmt2(target)}</td>
                  <td className={`${tableStyles.cell} text-right text-slate-300`}>—</td>
                  <td className={`${tableStyles.cell} text-right tabular-nums text-slate-500`}>{stages.length ? totalFutureCredits : '—'}</td>
                </tr>
                {stages
                  .filter((s) => s.isLevelEnd || s.isGraduation || s.isActedOn)
                  .map((s, i) => (
                  <tr key={i} className={tableStyles.row}>
                    <td className={`${tableStyles.cell} font-bold text-slate-700`}>
                      {s.isGraduation ? '🎓 ' : '🏁 '}{s.detail}
                    </td>
                    <td className={`${tableStyles.cell} text-right font-bold tabular-nums text-amber-600`}>
                      {s.requiredGpaAfter.target === null ? '—' : fmt2(s.requiredGpaAfter.target)}
                    </td>
                    <td className={`${tableStyles.cell} text-right font-black tabular-nums text-amber-700`}>{fmt2(s.projected.target)}</td>
                    <td className={`${tableStyles.cell} text-right font-bold tabular-nums ${s.reachable.user ? 'text-indigo-700' : 'text-red-600'}`}>
                      {fmt2(s.projected.user)}
                      <span className="block text-[9px] font-semibold text-slate-400">
                        {s.requiredGpaAfter.user === null ? (s.reachable.user ? 'target met' : 'short') : `then need ${fmt2(s.requiredGpaAfter.user)}`}
                      </span>
                    </td>
                    <td className={`${tableStyles.cell} text-right font-bold tabular-nums text-red-500`}>{fmt2(target)}</td>
                    <td className={`${tableStyles.cell} text-right font-bold tabular-nums text-emerald-600`}>{fmt2(s.maxPossibleCgpa)}</td>
                    <td className={`${tableStyles.cell} text-right tabular-nums text-slate-500`}>{s.creditsRemainingAfter}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
            Projected CGPA uses each scenario’s steady future GPA credit-weighted; “required GPA” is the average still needed after that stage; “max possible by then” is the CGPA you would hold at that moment if every course up to it earned the top grade (the Graduation row’s value is your final ceiling). These are planning scenarios — not guaranteed outcomes, and no real-world grade data is assumed.
          </p>
        </Card>
        </div>
      )}
      </div>

      {/* ── Scenario definitions ─────────────────────────────────────── */}
      {!noData && (
        <Card className="no-print">
          <SectionTitle icon="🧭" title="The three scenarios" />
          <div className="grid gap-2 sm:grid-cols-3">
            {(['best', 'target', 'user'] as const).map((id) => (
              <div key={id} className="rounded-xl bg-slate-50 p-3 ring-1 ring-slate-100">
                <p className="flex items-center gap-1 text-xs font-black uppercase tracking-wide" style={{ color: COLORS[id] }}>
                  {id === 'best' ? 'Best case' : id === 'target' ? 'Target case' : 'User scenario'}
                  <TipIcon
                    tip={ideaTip(id === 'best' ? 'milestones.best' : id === 'target' ? 'milestones.target' : 'milestones.user')}
                    label="About this scenario"
                  />
                </p>
                <p className="mt-1 text-lg font-black tabular-nums text-slate-800">{analysis.scenarios[id].futureGpa.toFixed(2)}</p>
                <p className="mt-1 text-[10px] leading-relaxed text-slate-500">{analysis.scenarios[id].description}</p>
                <p className="mt-1 text-[10px] font-semibold text-slate-400">
                  {classAt(stages[stages.length - 1]?.projected[id] ?? null, classification)} at graduation
                </p>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Note>All three scenarios are computed locally and temporarily. Nothing is saved or sent, and no individual course grades or real-world pass rates are inferred.</Note>
    </div>
  );
}

/** The value a series finishes at, printed on the plot. A chip with a white
 * stroke because it lands on top of gridlines and the graduation label. */
function EndChip({ x, y, color, text, last }: { x: number; y: number; color: string; text: string; last?: boolean }) {
  const w = text.length * 6.6 + 10;
  const anchorX = last ? x - w : x + 8;
  return (
    <g>
      <rect x={anchorX} y={y - 8} width={w} height={16} rx={8} fill={color} opacity={0.14} />
      <rect x={anchorX} y={y - 8} width={w} height={16} rx={8} fill="none" stroke={color} strokeOpacity={0.5} strokeWidth={1} />
      <text x={anchorX + w / 2} y={y + 3.8} fontSize={10} fontWeight={900} textAnchor="middle" fill={color}>
        {text}
      </text>
    </g>
  );
}

function Legend({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="26" height="8">
        <line x1="0" y1="4" x2="26" y2="4" stroke={color} strokeWidth="3" strokeLinecap="round" strokeDasharray={dashed ? '6 4' : undefined} />
      </svg>
      {label}
    </span>
  );
}

function Mini({ label, value, info }: { label: string; value: string; info?: string }) {
  return (
    <div className="rounded-xl bg-white/80 p-2.5 ring-1 ring-slate-200">
      <p className="flex items-center justify-center gap-1 text-[9px] font-bold uppercase tracking-wide text-slate-400">
        <span className="truncate">{label}</span>
        {info && <Info compact label={`About: ${label}`}>{info}</Info>}
      </p>
      <p className="text-lg font-black tabular-nums text-slate-800">{value}</p>
    </div>
  );
}
