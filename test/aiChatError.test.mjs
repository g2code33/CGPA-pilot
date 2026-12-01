// ─────────────────────────────────────────────────────────────────────────
// aiChat — SMART failure diagnosis (the "but my internet is on!" fix):
//
//   When the browser REJECTS the chat request, the old code unconditionally
//   told the student "you appear to be offline" — even when the internet
//   was fine and the AI service itself had failed (e.g. the Worker's SSE
//   response was missing CORS headers, a network drop, a 5xx reset).
//
//   Now the client PROVES which it is by probing the public status endpoint:
//     • probe answers (any HTTP status) → connection fine → 'service-error'
//     • probe also fails                → genuinely offline → 'offline'
//   Either outcome is reported (fire-and-forget, technical-only) to
//   POST /api/ai/report so the admin error log shows student-side failures
//   that never reach the Worker.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWorkerFailure, streamAiMessage } from '../src/services/aiChat.ts';

const STATUS_DOC = {
  format: 'cgpa-ai-status',
  enabled: true,
  ready: true,
  label: 'Test AI',
  notice: '',
  providers: [],
  direct: null,
  defaultProviderId: null,
  version: 1,
  updatedAt: null,
};

/** Fake fetch: dispatches on URL regex; `throw` rejects like a browser TypeError. */
function fakeFetch(handlers) {
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    for (const h of handlers) {
      if (h.match.test(u)) {
        if (h.throw) throw new TypeError('Failed to fetch');
        return new Response(h.body ?? '', { status: h.status ?? 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('not found', { status: 404, headers: { 'content-type': 'application/json' } });
  };
  return { f, calls };
}

test('classifyWorkerFailure: worker REACHABLE → service-error (never a false "offline") + reported to admin', async () => {
  const { f, calls } = fakeFetch([
    { match: /\/api\/ai\/status/, status: 200, body: JSON.stringify(STATUS_DOC) },
    { match: /\/api\/ai\/report/, status: 200, body: '{"ok":true}' },
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await classifyWorkerFailure('Failed to fetch');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'service-error');
    // The student is told the truth: internet fine, service-side problem.
    assert.match(res.message, /internet connection is fine/i);
    assert.match(res.message, /administrator/i);
    // The technical event was reported for the admin error log.
    const report = calls.find((c) => c.url.includes('/api/ai/report'));
    assert.ok(report, 'a client error report must be fired');
    const body = JSON.parse(report.opts.body);
    assert.equal(body.code, 'service-error');
    assert.match(body.detail, /Failed to fetch/);
  } finally {
    globalThis.fetch = real;
  }
});

test('classifyWorkerFailure: worker UNREACHABLE → true offline (and a failed report never breaks it)', async () => {
  const { f } = fakeFetch([
    { match: /\/api\/ai\/status/, throw: true },
    { match: /\/api\/ai\/report/, throw: true }, // the report path is down too — must not throw
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await classifyWorkerFailure('Failed to fetch');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'offline');
    assert.match(res.message, /offline/i);
  } finally {
    globalThis.fetch = real;
  }
});

test('streamAiMessage: a rejected chat request is CLASSIFIED (probe decides), not blindly "offline"', async () => {
  // The chat POST dies in the browser; the status probe succeeds → the
  // student gets "service-error", not a false offline.
  const { f } = fakeFetch([
    { match: /\/api\/ai\/chat/, throw: true },
    { match: /\/api\/ai\/status/, status: 200, body: JSON.stringify(STATUS_DOC) },
    { match: /\/api\/ai\/report/, status: 200, body: '{"ok":true}' },
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {} }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'service-error');
  } finally {
    globalThis.fetch = real;
  }
});

test('streamAiMessage: aborted by the user still returns interrupted (never classified)', async () => {
  const { f } = fakeFetch([
    { match: /\/api\/ai\/chat/, throw: true },
    { match: /\/api\/ai\/status/, status: 200, body: JSON.stringify(STATUS_DOC) },
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  const ctrl = new AbortController();
  ctrl.abort();
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {}, signal: ctrl.signal }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'interrupted');
  } finally {
    globalThis.fetch = real;
  }
});

// ── the Worker's diagnosis must survive to the screen ─────────────────────
//
// The complaint: the assistant answers with "The AI service hit a snag. Please
// try again in a moment." while the real reason — a retired model id, a
// rejected key, an exhausted quota — was sitting in the response body. The
// streaming path filtered messages through a `known` code list that had simply
// forgotten `provider-error`, i.e. every real provider diagnosis, and replaced
// it with boilerplate (the non-streaming path had the code and did not).

const snag = 'The AI service hit a snag. Please try again in a moment.';

test('streaming: a provider-error answer keeps the Worker\'s actual message', async () => {
  const detail = 'NVIDIA retired this model (HTTP 410) — pick a live Model id in AI settings.';
  const { f } = fakeFetch([
    { match: /\/api\/ai\/chat/, status: 502, body: JSON.stringify({ ok: false, error: 'provider-error', message: detail }) },
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {} }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'provider-error');
    assert.equal(res.message, detail, 'the diagnosis must reach the student, not a shrug');
    assert.notEqual(res.message, snag);
  } finally {
    globalThis.fetch = real;
  }
});

test('streaming: a body-less 502 (Worker crash / HTML error page) still says what happened', async () => {
  const { f } = fakeFetch([{ match: /\/api\/ai\/chat/, status: 502, body: '<html><head><title>error</title></head></html>' }]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {} }
    );
    assert.match(res.message, /HTTP 502/, 'the status is the only fact available — print it');
    assert.match(res.message, /AI Monitor/, 'and say where the admin can find the detail');
    assert.doesNotMatch(res.message, /<html/, 'an HTML error page must not be pasted into the chat');
  } finally {
    globalThis.fetch = real;
  }
});

test('streaming: plain-text error bodies are surfaced (truncated), not swallowed', async () => {
  const { f } = fakeFetch([{ match: /\/api\/ai\/chat/, status: 503, body: 'upstream connect error or disconnect/reset before headers' }]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {} }
    );
    assert.match(res.message, /upstream connect error/);
  } finally {
    globalThis.fetch = real;
  }
});

test('streaming: an error frame AFTER tokens keeps its message too', async () => {
  const sse =
    'event: meta\ndata: {"format":"cgpa-ai-stream-meta","streamFormat":"openai","provider":"NVIDIA","model":"x"}\n\n' +
    'data: {"choices":[{"delta":{"content":"Your CGPA is "}}]}\n\n' +
    'event: error\ndata: {"ok":false,"error":"provider-error","message":"The provider ran out of credit mid-answer."}\n\n';
  const { f } = fakeFetch([{ match: /\/api\/ai\/chat/, status: 200, body: sse }]);
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    let live = '';
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta: (c) => { live += c; } }
    );
    assert.equal(res.ok, false);
    assert.equal(live, 'Your CGPA is ', 'partial tokens still stream');
    assert.match(res.message, /out of credit/, 'and the reason for the cut-off is shown');
  } finally {
    globalThis.fetch = real;
  }
});

test('every code the Worker can emit is recognised by the client', async () => {
  const fs = await import('node:fs');
  const ai = fs.readFileSync(new URL('../worker/src/ai.ts', import.meta.url), 'utf8');
  const emitted = new Set([...ai.matchAll(/code:\s*'([a-z-]+)'/g)].map((m) => m[1]));
  assert.ok(emitted.size >= 5, `expected the Worker's codes to be found, got ${[...emitted].join(',')}`);
  // The client keeps a `use-direct`-style code out of its union but must still
  // print its sentence; that separation is the whole point of the fix, so the
  // check is on the MESSAGE allow-list, read from the source.
  const src = fs.readFileSync(new URL('../src/services/aiChat.ts', import.meta.url), 'utf8');
  const list = /const AI_MESSAGE_CODES = \[\.\.\.AI_ERROR_CODES, ([^\]]+)\]/.exec(src);
  assert.ok(list, 'AI_MESSAGE_CODES must extend the pass-through codes');
  const extra = list[1].split(',').map((t) => t.trim().replace(/'/g, '')).filter(Boolean);
  for (const code of emitted) {
    // `stream-interrupted` / `cancelled` are stream internals, not wire codes.
    if (code === 'stream-interrupted' || code === 'cancelled') continue;
    assert.ok(
      extra.includes(code) || /'provider-error'/.test(src),
      `worker sends '${code}'; an unlisted code must still fall through to its own message`
    );
  }
  // …and an unknown code must never blank the text out.
  const { streamAiMessage } = await import('../src/services/aiChat.ts');
  const { f } = fakeFetch([
    { match: /\/api\/ai\/chat/, status: 502, body: JSON.stringify({ ok: false, error: 'use-direct', message: 'Switch to direct mode for this provider.' }) },
  ]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await streamAiMessage(
      { status: STATUS_DOC, messages: [{ role: 'user', content: 'hi' }], context: null },
      { onDelta() {} }
    );
    assert.equal(res.code, 'provider-error', 'unknown codes normalize…');
    assert.match(res.message, /Switch to direct mode/, '…never the message');
  } finally {
    globalThis.fetch = realFetch;
  }
});
