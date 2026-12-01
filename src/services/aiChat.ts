// ─────────────────────────────────────────────────────────────────────────
// aiChat — the student app's client for the AI assistant.
//
//   • GET  /api/ai/status (public) — is the AI on? notice? direct endpoint?
//   • POST /api/ai/chat   (public, rate-limited) — Worker proxies the call,
//     keys stay server-side.
//   • DIRECT mode (local providers such as Ollama/LM Studio): the status
//     carries {baseUrl, model, key, type} and THIS module calls that local
//     endpoint itself (the Worker cannot reach the student's machine).
//
// Privacy: the student's tool data is included ONLY in the request the
// student sends when asking a question. Nothing is stored or uploaded
// otherwise (the smoke-test privacy guard applies to this module too:
// no persistent storage APIs here).
// ─────────────────────────────────────────────────────────────────────────

import { configApiUrl } from '../config/apiBase';
import { aiChatEndpoint, type AiChatMessage, type AiPublicStatus, type AiStudentContext } from '../admin/aiSettings';

export type AiSendResult =
  | { ok: true; text: string; provider?: string; model?: string; ms?: number }
  | {
      ok: false;
      code:
        | 'offline'
        | 'service-error'
        | 'ai-unavailable'
        | 'no-provider'
        | 'no-keys'
        | 'rate-limited'
        | 'bad-request'
        | 'provider-error'
        | 'direct-error'
        | 'interrupted';
      message: string;
      retryAfterSec?: number;
    };

/** Streaming callbacks: tokens arrive via onDelta as they are generated. */
export interface AiStreamHandlers {
  onDelta: (chunk: string) => void;
  onMeta?: (meta: { streamFormat: 'openai' | 'anthropic'; provider: string; model: string }) => void;
  signal?: AbortSignal;
}

// ── Content parts (text + attached images) → provider wire formats ────────

function contentToOpenAi(m: AiChatMessage): { role: string; content: string | unknown[] } {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: m.content.map((p) =>
      p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: p.dataUrl } }
    ),
  };
}

function parseDataUrl(dataUrl: string): { mime: string; b64: string } | null {
  const m = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/is);
  return m ? { mime: m[1], b64: m[2] } : null;
}

function contentToAnthropic(m: AiChatMessage): { role: string; content: string | unknown[] } {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  const hasImage = m.content.some((p) => p.type === 'image');
  if (!hasImage) return { role: m.role, content: m.content.map((p) => (p.type === 'text' ? p.text : '')).join('') };
  return {
    role: m.role,
    content: m.content.flatMap((p): unknown[] => {
      if (p.type === 'text') return [{ type: 'text', text: p.text }];
      const d = parseDataUrl(p.dataUrl);
      return d ? [{ type: 'image', source: { type: 'base64', media_type: d.mime, data: d.b64 } }] : [];
    }),
  };
}

// Shared, lightly-cached status (both the app shell — to show/hide the AI
// tile — and the AI screen read the same value, so they never disagree).
let statusCache: { at: number; value: AiPublicStatus | null } | null = null;
const STATUS_TTL_MS = 20_000;

/** Cached fetch of the public AI status (null = backend unreachable). */
export async function getAiStatusShared(force = false): Promise<AiPublicStatus | null> {
  if (!force && statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) {
    return statusCache.value;
  }
  const v = await fetchAiStatus();
  statusCache = { at: Date.now(), value: v };
  return v;
}

/** Fetch the public AI status (null = backend unreachable / offline). */
export async function fetchAiStatus(): Promise<AiPublicStatus | null> {
  try {
    const res = await fetch(configApiUrl('/api/ai/status'), { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } });
    if (!res.ok) {
      if (res.status === 503) return { format: 'cgpa-pilot-ai-status', enabled: false, ready: false, label: '', notice: '', providers: [], direct: null, defaultProviderId: null, version: 0, updatedAt: null };
      return null;
    }
    const doc = (await res.json()) as AiPublicStatus;
    if (!doc || doc.format !== 'cgpa-pilot-ai-status') return null;
    return doc;
  } catch {
    return null;
  }
}

// ── Smart failure diagnosis ───────────────────────────────────────────────
// When the browser REJECTS the chat request (a TypeError), "offline" is an
// assumption, not a fact — the request can also die on a server-side or
// CORS problem while the student's internet is perfectly fine. We prove
// which by probing the public status endpoint:
//   • probe gets ANY HTTP answer  → connection is fine → 'service-error'
//     (the AI service is the one that failed; the admin log sees it)
//   • probe also fails            → genuinely unreachable → 'offline'
// Either outcome is reported (fire-and-forget, technical-only) to
// POST /api/ai/report so the admin error log shows student-side failures
// that never reach the worker.

/** Fire-and-forget technical report of a client-side failure (admin log). */
function reportClientError(code: string, detail: string): void {
  try {
    void fetch(configApiUrl('/api/ai/report'), {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, detail: detail.slice(0, 260) }),
    }).catch(() => {});
  } catch {
    /* reporting is best-effort — never let it break the error path */
  }
}

/** Probe the API with a short timeout: true = the worker answered at all. */
async function probeServiceAlive(): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(configApiUrl('/api/ai/status'), {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    clearTimeout(timer);
    return true; // any status code means the network + worker are reachable
  } catch {
    return false;
  }
}

/**
 * Classify a rejected chat request and build the student-facing error.
 * This is what keeps an online student from ever being told "no internet"
 * when the real problem is the AI service.
 */
export async function classifyWorkerFailure(failure: string): Promise<AiSendResult> {
  const alive = await probeServiceAlive();
  const code = alive ? 'service-error' : 'offline';
  reportClientError(code, failure);
  return alive
    ? {
        ok: false,
        code: 'service-error',
        message:
          'Your internet connection is fine — the AI service itself is currently failing (a server-side problem, not your device). It has been reported to the administrator; please try again in a moment.',
      }
    : {
        ok: false,
        code: 'offline',
        message: 'You appear to be offline — the AI needs an internet connection. Check your network and try again.',
      };
}

export interface AiSendInput {
  status: AiPublicStatus;
  messages: AiChatMessage[];
  context: AiStudentContext | null;
  /** Admin persona/system prompt travels server-side; the client only needs it for direct mode. */
  directSystemPrompt?: string;
}

const DIRECT_TIMEOUT_MS = 120_000;

/** Send a chat turn. Chooses the Worker proxy or a direct local endpoint. */
export async function sendAiMessage(input: AiSendInput): Promise<AiSendResult> {
  const { status, messages, context } = input;
  if (!status || !status.enabled) {
    return { ok: false, code: 'ai-unavailable', message: 'The AI assistant is currently turned off.' };
  }

  // DIRECT mode: call the local provider ourselves.
  if (status.direct) {
    try {
      const res = await directCall(status.direct, input.directSystemPrompt ?? '', messages, context);
      return { ok: true, text: res.text, provider: 'Local AI', model: status.direct.model, ms: res.ms };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        code: 'direct-error',
        message: /aborted|timeout|timed out|fetch|network/i.test(msg)
          ? `The local AI endpoint (${status.direct.baseUrl}) did not respond. Start it (e.g. “ollama serve”) and try again.`
          : `Local AI error: ${msg.slice(0, 200)}`,
      };
    }
  }

  // Worker-proxied mode.
  let res: Response;
  try {
    res = await fetch(configApiUrl('/api/ai/chat'), {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ messages, context: context ?? null }),
    });
  } catch (e) {
    // Browser rejected the request — prove offline vs service failure.
    return classifyWorkerFailure(e instanceof Error ? e.message : String(e));
  }
  let doc: { ok?: boolean; text?: string; provider?: string; model?: string; ms?: number; error?: string; message?: string; retryAfterSec?: number } | null = null;
  try {
    doc = await res.json();
  } catch {
    doc = null;
  }
  if (res.ok && doc?.ok && typeof doc.text === 'string') {
    return { ok: true, text: doc.text, provider: doc.provider, model: doc.model, ms: doc.ms };
  }
  const raw = doc?.error ?? 'offline';
  const code = isKnownAiError(raw) ? raw : 'provider-error';
  return {
    ok: false,
    code,
    message: doc?.message ?? `Request failed (HTTP ${res.status}).`,
    retryAfterSec: doc?.retryAfterSec,
  };
}

// ── Streaming (tokens appear live → the answer feels fast) ────────────────

interface SseFrame {
  event: string;
  data: unknown;
}

function parseSseFrame(frame: string): SseFrame | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!dataLines.length) return null;
  const raw = dataLines.join('\n');
  if (raw === '[DONE]') return { event, data: '[DONE]' };
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: null };
  }
}

/** Pull one SSE frame off the buffer (null when incomplete). */
function takeFrame(buf: { s: string }): SseFrame | null {
  const idx = buf.s.indexOf('\n\n');
  if (idx === -1) return null;
  const frame = parseSseFrame(buf.s.slice(0, idx));
  buf.s = buf.s.slice(idx + 2);
  return frame;
}

type AiSendError = Extract<AiSendResult, { ok: false }>;

/**
 * The codes the client may PASS THROUGH as `code`. Kept identical to the
 * `AiSendResult` union on purpose — claiming a code the union does not have
 * would put a value in state that no `switch` in the UI handles.
 */
const AI_ERROR_CODES = [
  'offline',
  'service-error',
  'ai-unavailable',
  'no-provider',
  'no-keys',
  'rate-limited',
  'bad-request',
  'provider-error',
  'direct-error',
  'interrupted',
] as const satisfies readonly AiSendError['code'][];

/**
 * Codes whose MESSAGE the Worker wrote for a screen. Broader than the list
 * above: `use-direct` is a real Worker answer (`worker/src/ai.ts`) that has no
 * client code of its own, and dropping it from THIS list is what threw away
 * its sentence — the code can be normalized, the text may not be.
 */
const AI_MESSAGE_CODES = [...AI_ERROR_CODES, 'use-direct'] as const;

function isKnownAiError(code: string | undefined): code is AiSendError['code'] {
  return !!code && (AI_ERROR_CODES as readonly string[]).includes(code);
}

function keepsItsMessage(code: string | undefined): boolean {
  return !!code && (AI_MESSAGE_CODES as readonly string[]).includes(code);
}

/**
 * Turn an upstream failure into the student-facing error.
 *
 * The Worker's message is ALWAYS kept: it is the one text that says what
 * actually happened ("NVIDIA retired this model — change the Model id", "the
 * key was rejected", "out of credit"). Rewriting it by code is what turned a
 * precise diagnosis into "The AI service hit a snag. Please try again in a
 * moment." — the message in the screenshot that made a configuration problem
 * look like a server outage, to the student AND to the administrator reading
 * over their shoulder. An unknown code still normalizes to `provider-error`, so
 * nothing downstream has to learn new codes; only the wording is guarded.
 */
function mapStreamError(code: string, message: string, retryAfterSec?: number, httpStatus?: number): AiSendResult {
  const text =
    (keepsItsMessage(code) ? message : '')?.trim() ||
    // An unrecognized code is still worth its sentence — the Worker only ever
    // writes sentences meant for a screen, and boilerplate is what made a
    // configuration problem look like an outage.
    (message?.trim() && `The AI provider could not answer: ${message.trim()}`) ||
    (httpStatus
      ? `The AI service answered with HTTP ${httpStatus} and no explanation — a server-side failure, not your question. The administrator's AI Monitor error log has the detail.`
      : 'The AI service could not complete the request. Please try again.');
  const out: AiSendError = {
    ok: false,
    code: isKnownAiError(code) ? code : 'provider-error',
    message: text,
  };
  if (retryAfterSec) out.retryAfterSec = retryAfterSec;
  return out;
}

/**
 * Send a chat turn STREAMING: onDelta fires with each token as it arrives.
 * Returns the final result (full text on success, a friendly error otherwise).
 */
export async function streamAiMessage(input: AiSendInput, h: AiStreamHandlers): Promise<AiSendResult> {
  const { status, messages, context } = input;
  if (!status || !status.enabled) {
    return { ok: false, code: 'ai-unavailable', message: 'The AI assistant is currently turned off.' };
  }
  if (h.signal?.aborted) return { ok: false, code: 'interrupted', message: 'Cancelled.' };

  const body = {
    messages,
    context: context ?? null,
    stream: true,
  };

  let res: Response;
  if (status.direct) {
    const direct = status.direct;
    try {
      const withContext = context?.hasAnyData
      ? `${input.directSystemPrompt ?? ''}\n\n${context.dossierText ?? JSON.stringify(context)}`
      : input.directSystemPrompt ?? '';
      res =
        direct.type === 'anthropic'
          ? await fetch(aiChatEndpoint(direct.baseUrl, 'anthropic'), {
              method: 'POST',
              cache: 'no-store',
              signal: h.signal,
              headers: { 'content-type': 'application/json', 'x-api-key': direct.key, 'anthropic-version': '2023-06-01' },
              body: JSON.stringify({ model: direct.model, max_tokens: 700, temperature: 0.4, stream: true, system: withContext, messages: messages.map(contentToAnthropic) }),
            })
          : await fetch(aiChatEndpoint(direct.baseUrl, 'openai-compatible'), {
              method: 'POST',
              cache: 'no-store',
              signal: h.signal,
              headers: { 'content-type': 'application/json', authorization: `Bearer ${direct.key}` },
              body: JSON.stringify({ model: direct.model, max_tokens: 700, temperature: 0.4, stream: true, messages: [{ role: 'system', content: withContext }, ...messages.map(contentToOpenAi)] }),
            });
    } catch {
      return h.signal?.aborted
        ? { ok: false, code: 'interrupted', message: 'Cancelled.' }
        : { ok: false, code: 'direct-error', message: `The local AI endpoint (${status.direct.baseUrl}) did not respond. Start it (e.g. “ollama serve”) and try again.` };
    }
  } else {
    try {
      res = await fetch(configApiUrl('/api/ai/chat'), {
        method: 'POST',
        cache: 'no-store',
        signal: h.signal,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (h.signal?.aborted) return { ok: false, code: 'interrupted', message: 'Cancelled.' };
      // Browser rejected the request — prove offline vs service failure.
      return classifyWorkerFailure(e instanceof Error ? e.message : String(e));
    }
  }

  // Non-2xx → an error frame (SSE) or a plain JSON error.
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    type WireError = { ok?: boolean; error?: string; message?: string; retryAfterSec?: number };
    let doc: WireError | null = null;
    for (const frame of text.split('\n\n')) {
      const p = parseSseFrame(frame);
      if (p && p.event === 'error' && p.data && typeof p.data === 'object') doc = p.data as WireError;
    }
    if (!doc) {
      try {
        doc = JSON.parse(text);
      } catch {
        doc = null;
      }
    }
    // A body we cannot parse (a crashed Worker, an HTML error page, a proxy
    // timeout) used to arrive as an empty message and be replaced by boilerplate.
    if (!doc && text.trim() && !text.trimStart().startsWith('<')) {
      return mapStreamError('provider-error', text.trim().slice(0, 300), undefined, res.status);
    }
    return mapStreamError(doc?.error ?? 'provider-error', doc?.message ?? '', doc?.retryAfterSec, res.status);
  }

  // Consume the SSE stream.
  let streamFormat: 'openai' | 'anthropic' = 'openai';
  let interrupted: string | null = null;
  let full = '';
  const decoder = new TextDecoder();
  const buf = { s: '' };
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf.s += decoder.decode(value, { stream: true });
      for (;;) {
        const frame = takeFrame(buf);
        if (!frame) break;
        if (frame.event === 'meta' && frame.data && typeof frame.data === 'object' && (frame.data as { format?: string }).format === 'cgpa-ai-stream-meta') {
          const meta = frame.data as { streamFormat?: 'openai' | 'anthropic'; provider?: string; model?: string };
          if (meta.streamFormat) streamFormat = meta.streamFormat;
          h.onMeta?.({ streamFormat, provider: meta.provider ?? '', model: meta.model ?? '' });
          continue;
        }
        if (frame.event === 'error') {
          // Keep the Worker's wording — a mid-stream provider error is the same
          // diagnosis as a pre-stream one, and it arrives AFTER tokens have
          // started, so "please try again" is the only thing the student reads.
          const data = frame.data as { message?: string; error?: string } | null;
          interrupted = data?.message?.trim() || data?.error?.trim() || 'stream error';
          continue;
        }
        if (frame.data === '[DONE]') continue;
        let delta = '';
        if (streamFormat === 'openai') {
          delta = (frame.data as { choices?: { delta?: { content?: string } }[] } | null)?.choices?.[0]?.delta?.content ?? '';
        } else if (frame.data && typeof frame.data === 'object' && (frame.data as { type?: string }).type === 'content_block_delta') {
          delta = (frame.data as { delta?: { text?: string } }).delta?.text ?? '';
        }
        if (delta) {
          full += delta;
          h.onDelta(delta);
        }
      }
    }
  } catch {
    if (h.signal?.aborted) return { ok: false, code: 'interrupted', message: 'Cancelled.' };
    return { ok: false, code: 'provider-error', message: 'The answer was interrupted before it finished — please try again.' };
  }
  if (interrupted) {
    // The generic wording is only for the two cases that genuinely have no
    // diagnosis; anything the Worker actually said is passed through.
    const generic = interrupted === 'stream error' || interrupted === 'stream-interrupted';
    return {
      ok: false,
      code: 'provider-error',
      message: generic
        ? 'The answer was interrupted before it finished — please try again.'
        : interrupted,
    };
  }
  if (!full.trim()) {
    return { ok: false, code: 'provider-error', message: 'The AI returned an empty answer — please try again.' };
  }
  return { ok: true, text: full };
}

async function directCall(
  direct: NonNullable<AiPublicStatus['direct']>,
  system: string,
  messages: AiChatMessage[],
  context: AiStudentContext | null
): Promise<{ text: string; ms: number }> {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DIRECT_TIMEOUT_MS);
  try {
    const withContext = context?.hasAnyData
    ? `${system}\n\n${context.dossierText ?? JSON.stringify(context)}`
    : system;
    if (direct.type === 'anthropic') {
      const res = await fetch(aiChatEndpoint(direct.baseUrl, 'anthropic'), {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': direct.key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: direct.model, max_tokens: 700, temperature: 0.4, system: withContext, messages: messages.map(contentToAnthropic) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = (await res.json()) as { content?: { type: string; text?: string }[] };
      const text = (doc.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n').trim();
      if (!text) throw new Error('empty answer');
      return { text, ms: Date.now() - t0 };
    }
    const res = await fetch(aiChatEndpoint(direct.baseUrl, 'openai-compatible'), {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${direct.key}` },
      body: JSON.stringify({ model: direct.model, max_tokens: 700, temperature: 0.4, messages: [{ role: 'system', content: withContext }, ...messages.map(contentToOpenAi)] }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = (doc.choices?.[0]?.message?.content ?? '').trim();
    if (!text) throw new Error('empty answer');
    return { text, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}
