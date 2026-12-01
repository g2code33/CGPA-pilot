// ─────────────────────────────────────────────────────────────────────────
// worker/src/ai.ts — the AI assistant engine (runs on the Worker).
//
//   • parses + validates the admin AI settings (D1 single row)
//   • rate-limits /api/ai/chat per client IP (sliding 1-hour window)
//   • picks a provider (requested → default → first enabled)
//   • ROTATES across the provider's key pool: round-robin, skipping keys
//     that recently failed (401/403/429), so a handful of free keys can
//     serve many students
//   • calls OpenAI-compatible and Anthropic endpoints
//
// Direct-mode providers (local setups like Ollama / LM Studio) are handled
// by the STUDENT CLIENT (the Worker cannot reach the student's machine):
// the public /api/ai/status carries their endpoint + key in `direct`, and
// /api/ai/chat answers with the `use-direct` routing hint instead.
//
// The student's in-memory tool data (sent as `context`) is formatted into a
// compact block and included in the system prompt when the admin allows it.
// Keys never leave the Worker (except authenticated admin GET).
// ─────────────────────────────────────────────────────────────────────────

import type { AiContentPart, AiKey, AiProvider, AiSettings } from '../../src/admin/aiSettings';
import {
  aiChatEndpoint,
  defaultAiSettings,
  maskKeyForDisplay,
  publicAiStatus,
  validateAiSettings,
  type AiChatMessage,
  type AiPublicStatus,
  type AiStudentContext,
  type AiValidation,
} from '../../src/admin/aiSettings';

/**
 * CORS headers for EVERY /api response — including the SSE chat stream.
 * The student app is served from a different origin (Cloudflare Pages) than
 * the API (this Worker); a stream Response without these headers is blocked
 * by the browser as a CORS failure, which the student then sees as a bogus
 * "no internet" error. Single source of truth: index.ts imports this.
 */
export const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-admin-token',
  'access-control-max-age': '86400',
} as const;

export type ParsedAi =
  | { status: 'absent' }
  | { status: 'unreadable' }
  | { status: 'ok'; settings: AiSettings; valid: AiValidation };

export function parseAiSettings(rawJson: string | null | undefined): ParsedAi {
  if (!rawJson) return { status: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: 'unreadable' };
  }
  const valid = validateAiSettings(parsed);
  return { status: 'ok', settings: valid.normalized, valid };
}

/** The settings to use for serving: parsed document or a safe empty default. */
export function aiSettingsForServing(parsed: ParsedAi): AiSettings {
  return parsed.status === 'ok' ? parsed.settings : defaultAiSettings();
}

/**
 * Mask a key for logs. Delegates to the admin client's rule so the AI Monitor,
 * the admin screens and the error log can never disagree about how much of a
 * secret is shown.
 */
export function maskKey(value: string): string {
  return maskKeyForDisplay(value);
}

/** Public status for students (labels + direct config only, never keys). */
export function aiPublicStatus(parsed: ParsedAi): AiPublicStatus {
  return publicAiStatus(aiSettingsForServing(parsed));
}

// ── Per-provider key rotation + failure cooldowns (per-isolate memory) ────

const keyIndex = new Map<string, number>();
const keyFailAt = new Map<string, number>();
const KEY_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * The pool-state map is keyed `provider/key` (two providers may reuse a key
 * id like `key-1`, and presets generate short random ids), so BOTH sides of
 * the lookup must build that id — reading it by bare `key.id` made every
 * cooldown miss and the pool silently re-tested dead keys forever.
 */
function failId(providerId: string, keyId: string): string {
  return `${providerId}/${keyId}`;
}

function pickKey(provider: AiProvider, now = Date.now()): AiKey | null {
  if (!provider.keys.length) return null;
  const n = provider.keys.length;
  const start = keyIndex.get(provider.id) ?? 0;
  for (let i = 0; i < n; i++) {
    const k = provider.keys[(start + i) % n];
    const fail = keyFailAt.get(failId(provider.id, k.id)) ?? 0;
    if (now - fail > KEY_COOLDOWN_MS) return k;
  }
  // All cooling down → use the key whose cooldown EXPIRES FIRST, i.e. the
  // least-recently-failed one (a bare `f > bestFail` picked the freshest
  // failure, which is the key least likely to have recovered).
  let best = provider.keys[0];
  let bestFail = Number.POSITIVE_INFINITY;
  for (const k of provider.keys) {
    const f = keyFailAt.get(failId(provider.id, k.id)) ?? 0;
    if (f < bestFail) {
      bestFail = f;
      best = k;
    }
  }
  return best;
}

function advanceKey(provider: AiProvider): void {
  const n = provider.keys.length;
  if (n > 1) keyIndex.set(provider.id, ((keyIndex.get(provider.id) ?? 0) + 1) % n);
}

function markKeyFailed(providerId: string, keyId: string): void {
  keyFailAt.set(failId(providerId, keyId), Date.now());
}

/** True when every key of this provider is still inside its failure cooldown. */
function allKeysCooling(provider: AiProvider, now = Date.now()): boolean {
  if (!provider.keys.length) return false;
  return provider.keys.every((k) => now - (keyFailAt.get(failId(provider.id, k.id)) ?? 0) <= KEY_COOLDOWN_MS);
}

export type ProviderPool = {
  /** Providers this request may call, in the order it should try them. */
  pool: AiProvider[];
  /** What the student picked or the admin set as default, usable or not. */
  preferred?: AiProvider;
  /** Enabled providers with no keys — named in the "add a key" message. */
  keyless: AiProvider[];
};

/**
 * WHICH providers a request may use, and in what order.
 *
 * Both chat entry points used to resolve ONE provider — the student's pick,
 * else the admin default, else the first enabled — and stop there. An empty key
 * box on that single provider answered "No API keys are configured for NVIDIA
 * NIM (free) yet" while other enabled providers sat with working keys, so the
 * assistant died because one field was blank. The pool is the fix:
 *
 *   • every enabled provider with a base URL and at least one key is a candidate;
 *   • the preferred one leads (admin intent, model quality), the rest follow in
 *     configured order;
 *   • a provider whose keys are ALL cooling steps aside for one that is fresh,
 *     so a rate-limited free tier stops absorbing traffic;
 *   • `mode: 'direct'` stays honoured first (see `preferred`) — calling from the
 *     browser is the admin's instruction, not a failure.
 */
export function resolveProviderPool(
  s: AiSettings,
  providerId?: string | null,
  now = Date.now()
): ProviderPool {
  const enabled = s.providers.filter((p) => p.enabled && p.baseUrl);
  const preferred =
    (providerId ? enabled.find((p) => p.id === providerId) : undefined) ??
    (s.defaultProviderId ? enabled.find((p) => p.id === s.defaultProviderId) : undefined) ??
    enabled[0];
  const keyless = enabled.filter((p) => !p.keys.length);
  if (preferred?.mode === 'direct') {
    return { pool: [preferred], preferred, keyless };
  }
  const usable = enabled.filter((p) => p.keys.length > 0 && p.mode !== 'direct');
  const fresh = usable.filter((p) => !allKeysCooling(p, now));
  const resting = usable.filter((p) => allKeysCooling(p, now));
  // A preferred provider that CAN be called goes first; one that cannot (no
  // keys) is skipped rather than turned into the whole request's error.
  const lead = preferred && usable.includes(preferred) && fresh.includes(preferred) ? [preferred] : [];
  const alsoFresh = fresh.filter((p) => p !== preferred);
  const pool = [...lead, ...alsoFresh, ...resting];
  return { pool, preferred, keyless };
}

/**
 * Walk the pool: keys inside a provider in rotation order, providers in pool
 * order, a bounded number of calls so a hard-down account cannot hang the chat.
 *
 * The cursor advances on SUCCESS as well as failure. That is what keeps the
 * pressure off one key: with `advanceKey` only on failure, a healthy pool of
 * four keys served every student from the first one forever — the free-tier
 * quota of a single key was the whole school's quota.
 */
type PoolAttempt<T> = { ok: boolean; value?: T; error: string; status?: number; retryable: boolean; endpoint: string };

const POOL_ATTEMPT_BUDGET = 8;

async function withKeyPool<T>(
  pool: AiProvider[],
  now: number,
  call: (provider: AiProvider, key: AiKey) => Promise<PoolAttempt<T>>
): Promise<
  | { ok: true; provider: AiProvider; key: AiKey; value: T }
  | { ok: false; error: string; status: number; keyLabel: string; endpoint: string; providerLabel: string; tried: string[]; attempts: number }
> {
  let last = { error: 'The AI provider did not respond.', status: 0, keyLabel: '', endpoint: '', providerLabel: '' };
  const tried: string[] = [];
  let attempts = 0;
  for (const provider of pool) {
    tried.push(provider.label);
    for (let i = 0; i < provider.keys.length && attempts < POOL_ATTEMPT_BUDGET; i++) {
      const key = pickKey(provider, now);
      if (!key) break;
      attempts++;
      last = { ...last, providerLabel: provider.label };
      const res = await call(provider, key);
      if (res.ok && res.value !== undefined) {
        advanceKey(provider); // round-robin: the next request starts on the next key
        return { ok: true, provider, key, value: res.value };
      }
      last = {
        error: res.error,
        status: res.status ?? 0,
        keyLabel: key.label || key.id,
        endpoint: res.endpoint,
        providerLabel: provider.label,
      };
      if (res.retryable) {
        markKeyFailed(provider.id, key.id);
        advanceKey(provider);
        continue;
      }
      break; // a rejected request will be rejected by every key of THIS provider
    }
    if (attempts >= POOL_ATTEMPT_BUDGET) break;
  }
  return { ok: false, ...last, tried, attempts };
}

/** The sentence a student sees when no provider can be called for lack of keys. */
function noKeysMessage(pool: ProviderPool): string {
  const keyless = pool.keyless.map((p) => p.label);
  if (!keyless.length) return 'No AI provider is enabled yet — your administrator is still setting it up.';
  const names = keyless.length <= 2 ? keyless.join(' and ') : `${keyless.length} enabled providers`;
  return (
    `No API keys are configured for ${names} yet. ` +
    'Your administrator adds them under Admin → AI assistant.'
  );
}

// ── Rate limiting (sliding 1-hour window per client IP) ───────────────────

const ipWindow = new Map<string, number[]>();
const RATE_WINDOW_MS = 60 * 60 * 1000;

export function rateLimitAllow(
  ip: string,
  limit: number,
  now = Date.now()
): { ok: boolean; retryAfterSec: number; count: number } {
  if (ipWindow.size > 5000) ipWindow.clear(); // bounded memory
  const arr = (ipWindow.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  const count = arr.length;
  if (count >= limit) {
    const oldest = arr[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
    ipWindow.set(ip, arr);
    return { ok: false, retryAfterSec, count };
  }
  arr.push(now);
  ipWindow.set(ip, arr);
  return { ok: true, retryAfterSec: 0, count: count + 1 };
}

/**
 * Rotation internals for tests only (test/workerAi.test.mjs pins the
 * cooldown semantics, which are invisible to an HTTP-level test because a
 * successful request never advances the index).
 */
export const __aiKeyPool = { pick: pickKey, markFailed: markKeyFailed, advance: advanceKey };

export function __resetAiRuntime(): void {
  keyIndex.clear();
  keyFailAt.clear();
  ipWindow.clear();
}

// ── Student context formatting ────────────────────────────────────────────

/** Compact, deterministic text block the model can rely on. */
export function formatAiContext(ctx: AiStudentContext): string {
  if (!ctx.hasAnyData) {
    return 'STUDENT CONTEXT: (empty — the student has not filled in any tool yet; they should start with “My results”. Answer their question generally and tell them which tool to fill so you can use their real numbers.)';
  }
  const lines: string[] = [];
  if (ctx.institution) {
    const bits = [ctx.institution.university, ctx.institution.school, ctx.institution.programme].filter(Boolean);
    if (bits.length) lines.push(`INSTITUTION: ${bits.join(' › ')}`);
  }
  lines.push(
    `MODE: ${ctx.mode ?? 'current'}${ctx.levelIndex ? ` · LEVEL ${ctx.levelIndex} (Level ${ctx.levelIndex * 100})` : ''}${ctx.semesterIndex ? ` · semester ${ctx.semesterIndex}` : ''}`
  );
  if (ctx.confirmedCgpa != null) {
    const baseNote = ctx.pendingCreditsInBase
      ? ` over ${ctx.gradedCredits} total credits${ctx.pendingCredits ? ` (${ctx.pendingCredits} still awaiting release, already counted at 0)` : ''}`
      : ctx.gradedCredits
        ? ` over ${ctx.gradedCredits} graded credits`
        : '';
    lines.push(
      `CONFIRMED CGPA: ${ctx.confirmedCgpa.toFixed(2)}${baseNote}${ctx.classification ? ` · classification: ${ctx.classification}` : ''}`
    );
  }
  if (Array.isArray(ctx.semesters) && ctx.semesters.length) {
    lines.push('SEMESTERS (full course-level data — quote these tables when useful):');
    for (const s of ctx.semesters) {
      const bits = [s.label, s.gpa != null ? `GPA ${s.gpa.toFixed(2)}` : 'GPA —', `${s.credits} credits`];
      if (s.pending) bits.push('results not released yet');
      lines.push(`  ▸ ${bits.join(', ')}`);
      const courses = (s.courses ?? []).filter((c) => c.code || c.grade != null || c.pending);
      if (courses.length) {
        lines.push('    | Course | Credits | Grade | Status |');
        lines.push('    | --- | --- | --- | --- |');
        for (const c of courses) {
          lines.push(
            `    | ${c.code} | ${c.credits} | ${c.grade ?? '—'} | ${c.pending ? 'pending' : 'graded'} |`
          );
        }
      }
    }
  }
  if (ctx.mode === 'history' && Array.isArray(ctx.journey) && ctx.journey.length) {
    const missing = ctx.journey.filter((l) => l.status === 'missing');
    lines.push(
      'LEVEL JOURNEY (the student\'s progress from Level 100 to their current level — treat this as the whole trajectory, not just the latest number):'
    );
    for (const l of ctx.journey) {
      lines.push(
        `  ▸ Level ${l.level * 100}: cumulative CGPA ${l.cgpa != null ? l.cgpa.toFixed(2) : '—'}${l.status === 'missing' ? ' · NOT ENTERED YET' : l.status === 'current' ? ' · current level (in progress)' : ''}`
      );
    }
    if (missing.length) {
      lines.push(
        `  ⚠ The CGPA history is INCOMPLETE — ${missing
          .map((l) => `Level ${l.level * 100}`)
          .join(', ')} ${missing.length === 1 ? 'is' : 'are'} not entered. Do NOT compute, confirm or quote a final CGPA for this student until they are; tell them to go back and complete those levels first.`
      );
    } else {
      lines.push(
        '  ✓ The CGPA history is complete — each level value is the cumulative CGPA up to that level, so use the MOST RECENT value as the student\'s true progress and mention the direction of the journey (rising / falling / steady) when it is relevant to the question.'
      );
    }
  }
  if (ctx.pendingCredits) lines.push(`PENDING CREDITS (awaiting release): ${ctx.pendingCredits}`);
  if (ctx.targetCgpa != null) lines.push(`TARGET CGPA: ${ctx.targetCgpa.toFixed(2)}`);
  if (ctx.plannedNextCredits) lines.push(`PLANNED NEXT-SEMESTER CREDITS: ${ctx.plannedNextCredits}`);
  lines.push(
    'You may reference or reproduce the tables above in your answer (Markdown tables are rendered for the student).'
  );
  const block = `STUDENT CONTEXT (live data from the student's tools):\n${lines.join('\n')}`;
  // The client ships the engine's own dossier (services/aiDossier) — verdict,
  // programme map, no-arithmetic rules. It leads; this block stays for the
  // per-course tables and the history-completeness warning.
  return ctx.dossierText ? `${ctx.dossierText}\n\n${block}` : block;
}

// ── Chat execution ────────────────────────────────────────────────────────

export interface AiChatInput {
  settings: AiSettings;
  /** The provider the client wants (falls back to default → first enabled). */
  providerId?: string | null;
  messages: unknown;
  context?: AiStudentContext | null;
  fetchImpl?: typeof fetch;
  now?: number;
}

export type AiChatResult =
  | { ok: true; text: string; provider: string; model: string; keyLabel: string; ms: number }
  | {
      ok: false;
      // 'use-direct' is a routing hint (not a user-facing error): the client
      // must call the local provider itself with the status.direct config.
      code:
        | 'ai-unavailable'
        | 'no-provider'
        | 'no-keys'
        | 'rate-limited'
        | 'bad-request'
        | 'provider-error'
        | 'use-direct';
      message: string;
      retryAfterSec?: number;
      // Admin-log context (never sent to the student):
      detail?: string;
      provider?: string;
      model?: string;
      keyLabel?: string;
      httpStatus?: number;
    };

const AI_TIMEOUT_MS = 90_000;

/** Parse `data:(mime);base64,(data)` into mime + raw base64. */
export function parseDataUrl(dataUrl: string): { mime: string; b64: string } | null {
  const m = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/is);
  if (!m) return null;
  return { mime: m[1], b64: m[2] };
}

function sanitizeContent(content: unknown): AiChatMessage['content'] | null {
  if (typeof content === 'string') {
    const t = content.trim();
    return t ? t.slice(0, 8000) : null;
  }
  if (Array.isArray(content)) {
    const parts: AiContentPart[] = [];
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      const po = p as { type?: unknown; text?: unknown; dataUrl?: unknown };
      if (po.type === 'text' && typeof po.text === 'string' && po.text.trim()) {
        parts.push({ type: 'text', text: po.text.trim().slice(0, 4000) });
      } else if (po.type === 'image' && typeof po.dataUrl === 'string') {
        if (parseDataUrl(po.dataUrl) && po.dataUrl.length < 8_000_000) parts.push({ type: 'image', dataUrl: po.dataUrl });
      }
    }
    if (!parts.some((p) => (p.type === 'text' ? p.text.trim() : true))) return null;
    return parts.slice(0, 6);
  }
  return null;
}

function sanitizeMessages(messages: unknown): AiChatMessage[] | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const out: AiChatMessage[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') return null;
    const role = (m as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') return null;
    const content = sanitizeContent((m as { content?: unknown }).content);
    if (content === null) continue;
    out.push({ role, content });
  }
  return out.length ? out.slice(-20) : null;
}

function buildSystemPrompt(s: AiSettings, context: AiChatInput['context']): string {
  let prompt = s.systemPrompt;
  if (s.sendContext && context) {
    prompt = `${prompt}\n\n${formatAiContext(context)}`;
  }
  return prompt;
}

export async function runAiChat(input: AiChatInput, ip: string): Promise<AiChatResult> {
  const s = input.settings;
  if (!s || !s.enabled) {
    return { ok: false, code: 'ai-unavailable', message: 'The AI assistant is currently turned off.' };
  }

  const messages = sanitizeMessages(input.messages);
  if (!messages) {
    return { ok: false, code: 'bad-request', message: 'Provide a non-empty messages array of { role: user|assistant, content: string }.' };
  }

  const rl = rateLimitAllow(ip, s.maxMessagesPerHour, input.now ?? Date.now());
  if (!rl.ok) {
    return {
      ok: false,
      code: 'rate-limited',
      message: `Hourly limit reached (${s.maxMessagesPerHour} messages). Try again later.`,
      retryAfterSec: rl.retryAfterSec,
    };
  }

  // A provider with no base URL cannot be called at all — treat it as not
   // configured rather than posting a relative URL and surfacing a 404 that
   // reads like a rejected key.
  const now = input.now ?? Date.now();
  const pool = resolveProviderPool(s, input.providerId, now);
  if (!pool.preferred) {
    return {
      ok: false,
      code: 'no-provider',
      message: 'No AI provider is enabled yet — your administrator is still setting it up.',
    };
  }
  if (pool.preferred.mode === 'direct') {
    return { ok: false, code: 'use-direct', message: 'use-direct' };
  }
  if (!pool.pool.length) {
    return {
      ok: false,
      code: 'no-keys',
      message: noKeysMessage(pool),
      provider: pool.preferred.label,
      model: pool.preferred.model,
    };
  }

  const system = buildSystemPrompt(s, input.context);
  const f = input.fetchImpl ?? fetch;
  const run = await withKeyPool<{ text: string; ms: number }>(pool.pool, now, async (provider, key) => {
    const res = await callProvider(f, provider, key, system, messages, s.maxTokens, s.temperature);
    if (res.ok) {
      return {
        ok: true,
        value: { text: res.text, ms: res.ms },
        error: '',
        retryable: false,
        endpoint: aiChatEndpoint(provider.baseUrl, provider.type),
      };
    }
    return {
      ok: false,
      error: res.error,
      retryable: res.retryable,
      endpoint: res.endpoint,
      status: Number(res.error.match(/^HTTP (\d{3}):/)?.[1] ?? 0),
    };
  });
  if (run.ok) {
    return {
      ok: true,
      text: run.value.text,
      provider: run.provider.label,
      model: run.provider.model,
      keyLabel: run.key.label || run.key.id,
      ms: run.value.ms,
    };
  }

  return {
    ok: false,
    code: 'provider-error',
    message: friendlyProviderError(run.error),
    detail: `${run.error} · tried ${run.tried.join(', ')} · POST ${run.endpoint}`.slice(0, 500),
    provider: run.providerLabel || pool.preferred.label,
    model: pool.preferred.model,
    keyLabel: run.keyLabel,
    httpStatus: run.status,
  };
}

function friendlyProviderError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes('401') || m.includes('unauthorized') || m.includes('invalid api key') || m.includes('invalid_api_key')) {
    return 'The AI provider rejected the API key. An administrator should test/refresh the keys in AI Settings.';
  }
  if (m.includes('402') || m.includes('quota') || m.includes('insufficient') || m.includes('billing')) {
    return 'The AI provider quota/credits are exhausted. An administrator should add more keys in AI Settings.';
  }
  if (m.includes('429') || m.includes('rate limit') || m.includes('too many')) {
    return 'The AI provider is rate-limited right now. Please wait a moment and try again.';
  }
  if (m.includes('timeout') || m.includes('aborted') || m.includes('timed out') || m.includes('network') || m.includes('fetch failed')) {
    return 'Could not reach the AI provider (network/timeout). Check your connection and try again.';
  }
  if (/^http 410/.test(m) || m.includes('end of life') || m.includes('no longer available') || m.includes('retired')) {
    return /^http 410/.test(m) && !m.includes('model') && !m.includes('end of life')
      ? 'The AI provider removed this endpoint. Your administrator should check the base URL and model in AI Settings.'
      : 'That model has been retired by the AI provider — retrying will not help. Your administrator needs a current model id: AI Assistant → Live models lists the ones this account can use.';
  }
  if (m.includes('404')) {
    return 'The AI provider endpoint or model was not found. Check the base URL and model in AI Settings.';
  }
  // Unknown provider error → a calm, generic student message. The RAW error
  // is preserved in `detail` (admin log) — students never see provider JSON.
  return 'The AI service hit an unexpected snag. Please try again in a moment.';
}

interface CallParams {
  maxTokens: number;
  temperature: number;
}

/** Content parts → OpenAI wire format (string stays a string). */
function contentToOpenAi(m: AiChatMessage): { role: string; content: string | unknown[] } {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: m.content.map((p) =>
      p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: p.dataUrl } }
    ),
  };
}

/** Content parts → Anthropic wire format (string stays a string). */
function contentToAnthropic(m: AiChatMessage): { role: string; content: string | unknown[] } {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  const hasImage = m.content.some((p) => p.type === 'image');
  if (!hasImage) {
    return { role: m.role, content: m.content.map((p) => (p.type === 'text' ? p.text : '')).join('') };
  }
  return {
    role: m.role,
    content: m.content.flatMap((p): unknown[] => {
      if (p.type === 'text') return [{ type: 'text', text: p.text }];
      const d = parseDataUrl(p.dataUrl);
      return d ? [{ type: 'image', source: { type: 'base64', media_type: d.mime, data: d.b64 } }] : [];
    }),
  };
}

async function callProvider(
  f: typeof fetch,
  provider: AiProvider,
  key: AiKey,
  system: string,
  messages: AiChatMessage[],
  maxTokens: number,
  temperature: number
): Promise<
  | { ok: true; text: string; ms: number }
  | { ok: false; error: string; retryable: boolean; endpoint: string }
> {
  const t0 = Date.now();
  const params: CallParams = { maxTokens, temperature };
  // The URL actually tried — carried into the admin-visible `detail` so a 404
  // names the path instead of looking like a bad key.
  const url = aiChatEndpoint(provider.baseUrl, provider.type);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    if (provider.type === 'anthropic') {
      const res = await f(url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': key.value,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: provider.model,
          max_tokens: params.maxTokens,
          temperature: params.temperature,
          system,
          messages: messages.map(contentToAnthropic),
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          error: `HTTP ${res.status}: ${text.slice(0, 300)}`,
          retryable: res.status === 401 || res.status === 403 || res.status === 429,
          endpoint: url,
        };
      }
      const doc = JSON.parse(text) as { content?: { type: string; text?: string }[] };
      const out = (doc.content ?? [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('\n')
        .trim();
      if (!out) return { ok: false, error: 'The provider returned an empty answer.', retryable: false, endpoint: url };
      return { ok: true, text: out, ms: Date.now() - t0 };
    }

    // OpenAI-compatible (NVIDIA NIM, Gemini, Groq, Cerebras, Mistral,
    // OpenRouter, OpenAI, Ollama, LM Studio, vLLM, …).
    const res = await f(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.value}` },
      body: JSON.stringify({
        model: provider.model,
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        messages: [{ role: 'system', content: system }, ...messages.map(contentToOpenAi)],
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        error: `HTTP ${res.status}: ${text.slice(0, 300)}`,
        retryable: res.status === 401 || res.status === 403 || res.status === 429,
        endpoint: url,
      };
    }
    const doc = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
    const out = (doc.choices?.[0]?.message?.content ?? '').trim();
    if (!out) return { ok: false, error: 'The provider returned an empty answer.', retryable: false, endpoint: url };
    return { ok: true, text: out, ms: Date.now() - t0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg, retryable: /aborted|timeout|timed out/i.test(msg), endpoint: url };
  } finally {
    clearTimeout(timer);
  }
}

// ── Streaming chat (tokens appear as they are generated → feels fast) ─────

export type AiStreamResult =
  | { ok: true; response: Response; provider: string; model: string; keyLabel: string }
  | {
      ok: false;
      code: 'ai-unavailable' | 'no-provider' | 'no-keys' | 'rate-limited' | 'bad-request' | 'provider-error' | 'use-direct';
      message: string;
      retryAfterSec?: number;
      /** Raw upstream error — for the admin error log, never shown to students. */
      detail?: string;
      provider?: string;
      model?: string;
      keyLabel?: string;
      httpStatus?: number;
    };

const STREAM_CONNECT_TIMEOUT_MS = 30_000;

/**
 * Call the provider with `stream: true`. Resolves when the RESPONSE HEADERS
 * arrive (the connect timeout does not limit stream lifetime — generation
 * can run long). Non-2xx → structured error (same retryable rules as the
 * buffered path, so key rotation keeps working).
 */
async function callProviderStream(
  f: typeof fetch,
  provider: AiProvider,
  key: AiKey,
  system: string,
  messages: AiChatMessage[],
  maxTokens: number,
  temperature: number
): Promise<
  | { ok: true; body: ReadableStream<Uint8Array> }
  | { ok: false; error: string; status: number; retryable: boolean; endpoint: string }
> {
  const url = aiChatEndpoint(provider.baseUrl, provider.type);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), STREAM_CONNECT_TIMEOUT_MS);
  try {
    let res: Response;
    if (provider.type === 'anthropic') {
      res = await f(url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key.value, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: provider.model,
          max_tokens: maxTokens,
          temperature,
          stream: true,
          system,
          messages: messages.map(contentToAnthropic),
        }),
      });
    } else {
      res = await f(url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key.value}` },
        body: JSON.stringify({
          model: provider.model,
          temperature,
          max_tokens: maxTokens,
          stream: true,
          messages: [{ role: 'system', content: system }, ...messages.map(contentToOpenAi)],
        }),
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 300)}`, status: res.status, retryable: res.status === 401 || res.status === 403 || res.status === 429, endpoint: url };
    }
    if (!res.body) return { ok: false, error: 'The provider returned no stream body.', status: 0, retryable: false, endpoint: url };
    return { ok: true, body: res.body };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg, status: 0, retryable: /aborted|timeout|timed out/i.test(msg), endpoint: url };
  } finally {
    // Headers arrived (or failed) — the stream, if any, now has its own
    // lifetime and must not be aborted by the connect timeout.
    clearTimeout(timer);
  }
}

/** Prepend our `meta` event (stream format + provider/model) to the raw SSE. */
function wrapStream(body: ReadableStream<Uint8Array>, provider: AiProvider, label: string, model: string): Response {
  const enc = new TextEncoder();
  const meta = `event: meta\ndata: ${JSON.stringify({
    format: 'cgpa-ai-stream-meta',
    streamFormat: provider.type === 'anthropic' ? 'anthropic' : 'openai',
    provider: label,
    model,
  })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      try {
        controller.enqueue(enc.encode(meta));
      } catch {
        return;
      }
      const reader = body.getReader();
      const pump = async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch {
          // Mid-stream failure: tell the client it was interrupted, then end.
          try {
            controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ message: 'stream-interrupted' })}\n\n`));
            controller.close();
          } catch {
            /* stream already closed */
          }
        }
      };
      void pump();
    },
    cancel() {
      body.cancel().catch(() => {});
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
      ...CORS_HEADERS, // cross-origin student app — without these the stream is CORS-blocked
    },
  });
}

/** Streaming twin of runAiChat: same guards + key rotation, SSE out. */
export async function streamAiChat(input: AiChatInput, ip: string): Promise<AiStreamResult> {
  const s = input.settings;
  if (!s || !s.enabled) {
    return { ok: false, code: 'ai-unavailable', message: 'The AI assistant is currently turned off.' };
  }
  const messages = sanitizeMessages(input.messages);
  if (!messages) {
    return { ok: false, code: 'bad-request', message: 'Provide a non-empty messages array of { role: user|assistant, content }.' };
  }
  const rl = rateLimitAllow(ip, s.maxMessagesPerHour, input.now ?? Date.now());
  if (!rl.ok) {
    return {
      ok: false,
      code: 'rate-limited',
      message: `Hourly limit reached (${s.maxMessagesPerHour} messages). Try again later.`,
      retryAfterSec: rl.retryAfterSec,
    };
  }
  const now = input.now ?? Date.now();
  const pool = resolveProviderPool(s, input.providerId, now);
  if (!pool.preferred) {
    return { ok: false, code: 'no-provider', message: 'No AI provider is enabled yet — your administrator is still setting it up.' };
  }
  if (pool.preferred.mode === 'direct') {
    return { ok: false, code: 'use-direct', message: 'use-direct' };
  }
  if (!pool.pool.length) {
    return {
      ok: false,
      code: 'no-keys',
      message: noKeysMessage(pool),
      provider: pool.preferred.label,
      model: pool.preferred.model,
    };
  }
  const system = buildSystemPrompt(s, input.context);
  const f = input.fetchImpl ?? fetch;
  const run = await withKeyPool<{ body: ReadableStream<Uint8Array> }>(pool.pool, now, async (provider, key) => {
    const up = await callProviderStream(f, provider, key, system, messages, s.maxTokens, s.temperature);
    if (up.ok) {
      return { ok: true, value: { body: up.body }, error: '', retryable: false, endpoint: aiChatEndpoint(provider.baseUrl, provider.type) };
    }
    return { ok: false, error: up.error, status: up.status, retryable: up.retryable, endpoint: up.endpoint };
  });
  if (run.ok) {
    return {
      ok: true,
      response: wrapStream(run.value.body, run.provider, run.provider.label, run.provider.model),
      provider: run.provider.label,
      model: run.provider.model,
      keyLabel: run.key.label || run.key.id,
    };
  }
  return {
    ok: false,
    code: 'provider-error',
    message: friendlyProviderError(run.error),
    detail: `${run.error} · tried ${run.tried.join(', ')} · POST ${run.endpoint}`.slice(0, 500),
    provider: run.providerLabel || pool.preferred.label,
    model: pool.preferred.model,
    keyLabel: run.keyLabel,
    httpStatus: run.status,
  };
}

// ── Test endpoint (admin “Test this key”) ─────────────────────────────────

export async function testAiKey(
  f: typeof fetch,
  provider: AiProvider,
  key: AiKey,
  system: string
): Promise<{ ok: boolean; message: string; detail?: string; model?: string; ms?: number }> {
  const res = await callProvider(f, provider, key, system, [{ role: 'user', content: 'Reply with the single word: ready' }], 24, 0);
  if (res.ok) {
    return { ok: true, message: `Connected — “${res.text.slice(0, 60)}”`, model: provider.model, ms: res.ms };
  }
  // `detail` carries the provider's RAW error (HTTP status + body) so the
  // admin can see exactly what the provider said — the friendly `message`
  // is a guess, the detail is the evidence.
  return {
    ok: false,
    message: friendlyProviderError(res.error),
    detail: `${res.error}${'endpoint' in res ? ` · tried POST ${res.endpoint}` : ''}`.slice(0, 240),
  };
}

export { publicAiStatus };
