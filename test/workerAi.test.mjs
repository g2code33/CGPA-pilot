// ─────────────────────────────────────────────────────────────────────────
// worker — AI assistant + drafts:
//
//   AI settings:  absent → status disabled · save (validated) → version 1
//                 invalid settings → 400 + issues, nothing stored
//   Public status: labels + flags, NEVER worker-mode keys; direct mode
//                 intentionally carries endpoint+key in `direct`
//   Chat:         disabled → 404 · valid → provider text (mocked fetch)
//                 key rotation: first key 401 → second key succeeds + a dead
//                 key rests in its cooldown; url normalization (…/v1 + /v1/…)
//                 rate limit: N/hour → 429 + retryAfterSec
//                 context: full per-semester course tables in the system prompt
//   Streaming:    SSE meta event + raw provider deltas · failure before the
//                 first token → SSE error frame + admin error-log row
//   Admin tools:  error log (list newest-first / clear / 401) + diagnostics
//                 (quick: every section + student view + endpoint probe +
//                  24-h error summary · deep: REAL key probes per provider)
//   Drafts:       save → list → fetch → delete (text ids, newest first)
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { __resetAi } from '../worker/src/index.ts';
import { validateAiSettings } from '../src/admin/aiSettings.ts';
import { __aiKeyPool } from '../worker/src/ai.ts';
import { createD1Stub } from './helpers/d1Stub.mjs';
import { makeValidCatalog } from './helpers/fixtures.mjs';

const TOKEN = 'test-admin-token';
const BASE = 'https://cfg.example.test';

function env() {
  return { CONFIG_DB: createD1Stub(), ADMIN_TOKEN: TOKEN, ASSETS: undefined };
}

function req(path, { method = 'GET', token, body } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function j(res) {
  return res.json();
}

function aiSettingsDoc(over = {}) {
  return {
    format: 'cgpa-pilot-ai-settings',
    version: 0,
    enabled: true,
    label: 'Test AI',
    notice: 'notice',
    systemPrompt: 'You are a test assistant.',
    temperature: 0.4,
    maxTokens: 100,
    maxMessagesPerHour: 100,
    sendContext: true,
    defaultProviderId: 'prov-1',
    providers: [
      {
        id: 'prov-1',
        preset: 'nvidia',
        label: 'NVIDIA NIM (free)',
        type: 'openai-compatible',
        mode: 'worker',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        model: 'meta/llama-3.3-70b-instruct',
        keys: [
          { id: 'key-1', label: 'k1', value: 'nvapi-11112222' },
          { id: 'key-2', label: 'k2', value: 'nvapi-33334444' },
        ],
        enabled: true,
      },
    ],
    updatedAt: null,
    ...over,
  };
}

/** OpenAI-compatible streaming mock provider (SSE out). */
function mockStreamProvider(script) {
  const calls = [];
  const enc = new TextEncoder();
  const f = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, headers: opts?.headers, body: JSON.parse(opts?.body ?? '{}') });
    const next = script(calls.length - 1);
    if (next.errorStatus) {
      return new Response(JSON.stringify({ error: { message: next.errorMessage ?? 'err' } }), {
        status: next.errorStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = new ReadableStream({
      start(controller) {
        for (const frame of next.frames ?? []) controller.enqueue(enc.encode(frame));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { f, calls };
}

/** OpenAI-compatible mock provider. */
function mockProvider(responses) {
  const calls = [];
  const f = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, headers: opts?.headers, body: JSON.parse(opts?.body ?? '{}') });
    const next = responses[calls.length - 1] ?? responses[responses.length - 1];
    if (next.errorStatus) {
      return new Response(JSON.stringify({ error: { message: next.errorMessage ?? 'err' } }), {
        status: next.errorStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: next.text ?? 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f, calls };
}

test('public AI status is disabled (and 503-safe) when nothing is stored', async () => {
  const res = await worker.fetch(req('/api/ai/status'), env());
  assert.equal(res.status, 200);
  const doc = await j(res);
  assert.equal(doc.format, 'cgpa-pilot-ai-status');
  assert.equal(doc.enabled, false);
  assert.equal(doc.ready, false);
});

test('admin can save AI settings (validated) and read them back', async () => {
  const e = env();
  // save without auth → 401
  let res = await worker.fetch(req('/api/admin/ai', { method: 'POST', body: aiSettingsDoc() }), e);
  assert.equal(res.status, 401);

  res = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  let doc = await j(res);
  assert.equal(doc.ok, true);
  assert.equal(doc.version, 1);

  res = await worker.fetch(req('/api/admin/ai', { method: 'GET', token: TOKEN }), e);
  doc = await j(res);
  assert.equal(doc.format, 'cgpa-pilot-ai-settings-admin');
  assert.equal(doc.hasStored, true);
  assert.equal(doc.settings.providers[0].keys.length, 2);
  assert.equal(doc.settings.providers[0].keys[0].value, 'nvapi-11112222'); // keys only to authenticated admin

  // second save bumps the version
  res = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  doc = await j(res);
  assert.equal(doc.version, 2);
});

test('invalid AI settings are rejected with issues and nothing is stored', async () => {
  const e = env();
  const res = await worker.fetch(
    req('/api/admin/ai', {
      method: 'POST',
      token: TOKEN,
      body: { ...aiSettingsDoc(), providers: 'nope' },
    }),
    e
  );
  assert.equal(res.status, 400);
  const doc = await j(res);
  assert.equal(doc.error, 'validation');
  assert.ok(Array.isArray(doc.issues) && doc.issues.length > 0);
});

test('public status exposes labels + direct config but never worker keys', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  let res = await worker.fetch(req('/api/ai/status'), e);
  let doc = await j(res);
  assert.equal(doc.enabled, true);
  assert.equal(doc.ready, true);
  assert.equal(doc.label, 'Test AI');
  assert.equal(doc.direct, null);
  // The raw key must NOT appear anywhere in the public document.
  assert.ok(!JSON.stringify(doc).includes('nvapi-11112222'));

  // direct mode → endpoint + key ARE in the public status (client calls locally)
  const directDoc = aiSettingsDoc();
  directDoc.providers[0].mode = 'direct';
  directDoc.providers[0].baseUrl = 'http://localhost:11434/v1';
  directDoc.providers[0].model = 'llama3.1';
  directDoc.providers[0].keys = [{ id: 'key-l', label: 'local', value: 'ollama' }];
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: directDoc }), e);
  res = await worker.fetch(req('/api/ai/status'), e);
  doc = await j(res);
  assert.equal(doc.direct.baseUrl, 'http://localhost:11434/v1');
  assert.equal(doc.direct.key, 'ollama');
});

test('chat is 404 (ai-unavailable) while the feature is disabled', async () => {
  const e = env();
  const doc = aiSettingsDoc();
  doc.enabled = false;
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const res = await worker.fetch(
    req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
    e
  );
  assert.equal(res.status, 404);
  const out = await j(res);
  assert.equal(out.error, 'ai-unavailable');
});

test('chat: no provider configured → no-provider', async () => {
  const e = env();
  const doc = aiSettingsDoc();
  doc.providers = [];
  const save = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  assert.equal(save.status, 200, JSON.stringify(await save.clone().json()));
  const res = await worker.fetch(
    req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
    e
  );
  assert.equal(res.status, 502);
  const out = await j(res);
  assert.equal(out.error, 'no-provider');
});

test('chat: worker proxy returns the provider answer (mocked fetch)', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockProvider([{ text: 'Your CGPA is 3.42.' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', {
        method: 'POST',
        body: {
          messages: [{ role: 'user', content: 'What is my CGPA?' }],
          context: { hasAnyData: true, confirmedCgpa: 3.42, mode: 'current' },
        },
      }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const out = await j(res);
    assert.equal(out.ok, true);
    assert.equal(out.text, 'Your CGPA is 3.42.');
    assert.equal(out.model, 'meta/llama-3.3-70b-instruct');
    // The system prompt carried the student context.
    const sys = calls[0].body.messages[0];
    assert.equal(sys.role, 'system');
    assert.match(sys.content, /CONFIRMED CGPA: 3\.42/);
    assert.equal(calls[0].headers.authorization, 'Bearer nvapi-11112222');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('chat: system prompt carries full per-semester course tables (rich context)', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockProvider([{ text: 'ok' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', {
        method: 'POST',
        body: {
          messages: [{ role: 'user', content: 'Which course dragged my GPA down?' }],
          context: {
            hasAnyData: true,
            mode: 'history',
            institution: { university: 'KNUST', school: 'Engineering', programme: 'CSE' },
            confirmedCgpa: 3.21,
            gradedCredits: 96,
            classification: 'Second Class Upper',
            semesters: [
              {
                label: 'Semester 1',
                gpa: 3.5,
                credits: 24,
                pending: false,
                courses: [
                  { code: 'MATH151', grade: 'A', credits: 4, pending: false },
                  { code: 'CSE101', grade: 'B', credits: 3, pending: false },
                ],
              },
              {
                label: 'Semester 2',
                gpa: 2.9,
                credits: 20,
                pending: true,
                courses: [{ code: 'CSE202', grade: null, credits: 4, pending: true }],
              },
            ],
            targetCgpa: 3.6,
          },
        },
      }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const sys = calls[0].body.messages[0];
    assert.equal(sys.role, 'system');
    // Institution + confirmed numbers
    assert.match(sys.content, /INSTITUTION: KNUST/);
    assert.match(sys.content, /CONFIRMED CGPA: 3\.21/);
    // Per-semester course TABLE (Markdown) with each course code present.
    assert.match(sys.content, /Course \| Credits \| Grade \| Status/);
    assert.match(sys.content, /\| MATH151 \| 4 \| A \| graded \|/);
    assert.match(sys.content, /\| CSE101 \| 3 \| B \| graded \|/);
    assert.match(sys.content, /\| CSE202 \| 4 \| — \| pending \|/);
    assert.match(sys.content, /TARGET CGPA: 3\.60/);
    // It tells the model it may reproduce the tables.
    assert.match(sys.content, /Markdown tables are rendered for the student/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('chat: first key 401 → the pool ROTATES to the second key', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockProvider([
    { errorStatus: 401, errorMessage: 'invalid api key' },
    { text: 'recovered' },
  ]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const out = await j(res);
    assert.equal(out.ok, true);
    assert.equal(out.text, 'recovered');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.authorization, 'Bearer nvapi-11112222');
    assert.equal(calls[1].headers.authorization, 'Bearer nvapi-33334444');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('chat: all keys failing → provider-error (no infinite loop)', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockProvider([{ errorStatus: 401, errorMessage: 'invalid api key' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    assert.equal(res.status, 502);
    const out = await j(res);
    assert.equal(out.error, 'provider-error');
    assert.match(out.message, /key/i);
    assert.equal(calls.length, 2); // tried both keys, stopped
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('chat: hourly rate limit → 429 with retryAfterSec', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc();
  doc.maxMessagesPerHour = 2;
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const { f } = mockProvider([{ text: 'ok' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const chat = () =>
      worker.fetch(req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }), e);
    assert.equal((await chat()).status, 200);
    assert.equal((await chat()).status, 200);
    const third = await chat();
    assert.equal(third.status, 429);
    const out = await j(third);
    assert.equal(out.error, 'rate-limited');
    assert.ok(out.retryAfterSec > 0);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('test endpoint: works with a provider/key NOT yet saved (the on-screen edit)', async () => {
  const e = env();
  // Nothing saved yet — only the admin's unsaved on-screen state.
  const provider = {
    id: 'prov-local',
    preset: 'nvidia',
    label: 'NVIDIA NIM (free)',
    type: 'openai-compatible',
    mode: 'worker',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'meta/llama-3.3-70b-instruct',
    keys: [{ id: 'key-new', label: 'new key', value: 'nvapi-99990000' }],
    enabled: true,
  };
  const { f, calls } = mockProvider([{ text: 'ready' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/test', {
        method: 'POST',
        token: TOKEN,
        body: { provider, keyValue: 'nvapi-99990000' },
      }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const out = await j(res);
    assert.equal(out.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, 'Bearer nvapi-99990000');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('test endpoint: direct/local endpoints cannot be tested from the server', async () => {
  const e = env();
  const provider = {
    id: 'prov-ollama',
    preset: 'ollama-local',
    label: 'Ollama (local)',
    type: 'openai-compatible',
    mode: 'direct',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.1',
    keys: [{ id: 'k', label: 'local', value: 'ollama' }],
    enabled: true,
  };
  const res = await worker.fetch(
    req('/api/admin/ai/test', { method: 'POST', token: TOKEN, body: { provider, keyValue: 'ollama' } }),
    e
  );
  assert.equal(res.status, 200);
  const out = await j(res);
  assert.equal(out.ok, false);
  assert.match(out.message, /STUDENT device/i);
});

test('test endpoint: invalid provider shape → 400 (no fetch attempt)', async () => {
  const e = env();
  const { f, calls } = mockProvider([{ text: 'ready' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/test', {
        method: 'POST',
        token: TOKEN,
        body: { provider: { id: 'x', baseUrl: 'not-a-url' }, keyValue: 'abc' },
      }),
      e
    );
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('test endpoint: legacy saved provider/key ids still work', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockProvider([{ text: 'ready' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/test', { method: 'POST', token: TOKEN, body: { providerId: 'prov-1', keyId: 'key-2' } }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    assert.equal(calls[0].headers.authorization, 'Bearer nvapi-33334444');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('chat: invalid messages → 400 bad-request', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const res = await worker.fetch(
    req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'robot', content: 'hi' }] } }),
    e
  );
  assert.equal(res.status, 400);
  const out = await j(res);
  assert.equal(out.error, 'bad-request');
});

test('drafts: save → list → fetch → delete', async () => {
  const e = env();
  const cat = makeValidCatalog();

  // unauthorized
  let res = await worker.fetch(req('/api/admin/drafts', { method: 'POST', body: { id: 'd1', name: 'X', catalog: cat } }), e);
  assert.equal(res.status, 401);

  // save
  res = await worker.fetch(
    req('/api/admin/drafts', { method: 'POST', token: TOKEN, body: { id: 'd1', name: 'Big revamp', note: 'wip', catalog: cat } }),
    e
  );
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  let doc = await j(res);
  assert.equal(doc.ok, true);
  assert.equal(doc.id, 'd1');

  // list (metadata only)
  res = await worker.fetch(req('/api/admin/drafts', { method: 'GET', token: TOKEN }), e);
  doc = await j(res);
  assert.equal(doc.format, 'cgpa-pilot-admin-drafts');
  assert.equal(doc.drafts.length, 1);
  assert.equal(doc.drafts[0].name, 'Big revamp');
  assert.equal(doc.drafts[0].catalog, undefined);

  // fetch full
  res = await worker.fetch(req('/api/admin/drafts/d1', { method: 'GET', token: TOKEN }), e);
  doc = await j(res);
  assert.equal(doc.format, 'cgpa-pilot-admin-draft');
  assert.ok(Array.isArray(doc.catalog.universities));

  // invalid catalog rejected
  res = await worker.fetch(
    req('/api/admin/drafts', { method: 'POST', token: TOKEN, body: { id: 'bad', name: 'X', catalog: { nope: true } } }),
    e
  );
  assert.equal(res.status, 400);

  // delete
  res = await worker.fetch(req('/api/admin/drafts/d1', { method: 'DELETE', token: TOKEN }), e);
  assert.equal(res.status, 200);
  res = await worker.fetch(req('/api/admin/drafts/d1', { method: 'GET', token: TOKEN }), e);
  assert.equal(res.status, 404);
});

test('test endpoint: rejected key → 200 with ok:false + the provider raw error (detail)', async () => {
  const e = env();
  __resetAi();
  const provider = {
    id: 'prov-test',
    preset: 'nvidia-nim',
    label: 'NVIDIA NIM (free)',
    type: 'openai-compatible',
    mode: 'worker',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'meta/llama-3.3-70b-instruct',
    keys: [],
    enabled: true,
  };
  const { f } = mockProvider([{ errorStatus: 401, errorMessage: 'Invalid API key provided' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/test', {
        method: 'POST',
        token: TOKEN,
        body: { provider, keyValue: 'nvapi-12345678' },
      }),
      e
    );
    // A failed KEY TEST is a normal, successful HTTP response — the result
    // is in the body. No more 502 noise in the admin console.
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const out = await j(res);
    assert.equal(out.ok, false);
    assert.match(out.message, /rejected the API key/i);
    // The provider's RAW error is surfaced for diagnosis.
    assert.match(out.detail ?? '', /HTTP 401/);
    assert.match(out.detail ?? '', /Invalid API key provided/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

// ── Streaming (SSE) ─────────────────────────────────────────────────────────

test('stream: returns SSE with meta event + provider deltas', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f } = mockStreamProvider(() => ({
    frames: [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" there"}}]}\n\n',
      'data: [DONE]\n\n',
    ],
  }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', {
        method: 'POST',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
      }),
      e
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    // First event is our meta frame.
    assert.match(text, /event: meta/);
    assert.match(text, /"format":"cgpa-ai-stream-meta"/);
    assert.match(text, /"streamFormat":"openai"/);
    // Then the provider's raw deltas pass through.
    assert.match(text, /"content":"Hi"/);
    assert.match(text, /"content":" there"/);
    assert.match(text, /\[DONE\]/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('stream: provider failure before first token → SSE error frame + logged for admin', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc();
  doc.providers[0].keys = [{ id: 'key-1', label: 'k1', value: 'nvapi-11112222' }]; // single key
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const { f } = mockStreamProvider(() => ({ errorStatus: 401, errorMessage: 'invalid api key' }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }], stream: true } }),
      e
    );
    assert.equal(res.status, 502, JSON.stringify(await res.clone().text()));
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    // A friendly, non-raw message for the student …
    assert.match(text, /event: error/);
    assert.match(text, /"error":"provider-error"/);
    // … and the technical detail is recorded for the admin.
    const log = await worker.fetch(req('/api/admin/errors?limit=10', { token: TOKEN }), e);
    const ldoc = await j(log);
    assert.equal(ldoc.format, 'cgpa-pilot-admin-errors');
    assert.equal(ldoc.total, 1);
    assert.equal(ldoc.errors[0].kind, 'stream');
    assert.equal(ldoc.errors[0].code, 'provider-error');
    assert.equal(ldoc.errors[0].status, 401);
    assert.match(ldoc.errors[0].detail, /invalid api key/);
    assert.equal(ldoc.errors[0].provider, 'NVIDIA NIM (free)');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('admin errors: list (newest first) → clear empties it', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f } = mockStreamProvider(() => ({ errorStatus: 401, errorMessage: 'boom' }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    // two failures → two log rows
    for (let i = 0; i < 2; i++) {
      await worker.fetch(
        req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }], stream: true } }),
        e
      );
    }
    let res = await worker.fetch(req('/api/admin/errors', { token: TOKEN }), e);
    let doc = await j(res);
    assert.equal(doc.total, 2);
    assert.equal(doc.errors.length, 2);
    assert.ok(doc.errors[0].id > doc.errors[1].id, 'newest first');

    // unauthorized → 401
    res = await worker.fetch(req('/api/admin/errors'), e);
    assert.equal(res.status, 401);

    // clear → empty
    res = await worker.fetch(req('/api/admin/errors/clear', { method: 'POST', token: TOKEN }), e);
    doc = await j(res);
    assert.equal(doc.ok, true);
    res = await worker.fetch(req('/api/admin/errors', { token: TOKEN }), e);
    doc = await j(res);
    assert.equal(doc.total, 0);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

/** Mock provider for diagnostics: GET /models + POST /chat/completions. */
function mockDiagnosticsProvider(over = {}) {
  const { modelsStatus = 200, modelsBody = { data: [{ id: 'm1' }, { id: 'm2' }] }, chatStatus = 200, chatError = 'Invalid API key provided' } = over;
  const calls = [];
  const f = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, method: opts?.method ?? 'GET', headers: opts?.headers });
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify(modelsBody), { status: modelsStatus, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/chat/completions')) {
      if (chatStatus !== 200) {
        return new Response(JSON.stringify({ error: { message: chatError } }), { status: chatStatus, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ready' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404, headers: { 'content-type': 'application/json' } });
  };
  return { f, calls };
}

test('admin diagnostics: quick checks cover every section incl. student view, endpoint + 24h errors', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  let res = await worker.fetch(req('/api/admin/diagnostics'), e);
  assert.equal(res.status, 401); // unauthorized

  const { f } = mockDiagnosticsProvider();
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    res = await worker.fetch(req('/api/admin/diagnostics', { token: TOKEN }), e);
    assert.equal(res.status, 200);
    const doc = await j(res);
    assert.equal(doc.format, 'cgpa-pilot-admin-diagnostics');
    assert.ok(doc.at);
    assert.equal(doc.deep, false);
    const byId = Object.fromEntries(doc.checks.map((c) => [c.id, c]));
    assert.equal(byId.worker.ok, true);
    assert.equal(byId.d1.ok, true);
    assert.equal(byId.tables.ok, true);
    // No catalog / published config saved in this test env → those report not-ok.
    assert.equal(byId.catalog.ok, false);
    assert.equal(byId.published.ok, false);
    // AI is enabled + has keys → ok, and so is the STUDENT view.
    assert.equal(byId.ai.ok, true);
    assert.equal(byId.students.ok, true);
    assert.match(byId.students.detail, /ready to answer/);
    // The provider endpoint was probed (reachability + latency).
    assert.equal(byId['endpoint-prov-1'].ok, true);
    assert.match(byId['endpoint-prov-1'].detail, /Reachable in \d+ ms/);
    assert.match(byId['endpoint-prov-1'].detail, /lists 2 model\(s\)/);
    assert.equal(typeof byId['endpoint-prov-1'].ms, 'number');
    // No student errors recorded → clean.
    assert.equal(byId['errors-24h'].ok, true);
    assert.match(byId['errors-24h'].detail, /No student errors/);
    // Quick mode must NOT run key probes.
    assert.ok(!doc.checks.some((c) => c.id.startsWith('key-')));
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('admin diagnostics: endpoint probe reports a rejected key as a key problem', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f, calls } = mockDiagnosticsProvider({ modelsStatus: 401 });
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(req('/api/admin/diagnostics', { token: TOKEN }), e);
    const doc = await j(res);
    const byId = Object.fromEntries(doc.checks.map((c) => [c.id, c]));
    assert.equal(byId['endpoint-prov-1'].ok, false);
    assert.match(byId['endpoint-prov-1'].detail, /key was REJECTED \(HTTP 401\)/);
    // It probed with the first key of the pool.
    assert.equal(calls[0].headers.authorization, 'Bearer nvapi-11112222');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('admin diagnostics deep: a REAL request proves which key works (and which does not)', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  // 1) healthy key → the probe passes with a latency.
  let { f } = mockDiagnosticsProvider({ chatStatus: 200 });
  let realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    let res = await worker.fetch(req('/api/admin/diagnostics?deep=1', { token: TOKEN }), e);
    let doc = await j(res);
    assert.equal(doc.deep, true);
    let byId = Object.fromEntries(doc.checks.map((c) => [c.id, c]));
    assert.equal(byId['key-prov-1'].ok, true);
    assert.match(byId['key-prov-1'].detail, /Key works — answered in \d+ ms/);
  } finally {
    globalThis.fetch = realFetch;
  }
  // 2) rejected key → the probe reports the provider's exact HTTP error.
  __resetAi();
  ({ f } = mockDiagnosticsProvider({ chatStatus: 401, chatError: 'Invalid API key provided' }));
  realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(req('/api/admin/diagnostics?deep=1', { token: TOKEN }), e);
    const doc = await j(res);
    const byId = Object.fromEntries(doc.checks.map((c) => [c.id, c]));
    assert.equal(byId['key-prov-1'].ok, false);
    assert.match(byId['key-prov-1'].detail, /HTTP 401/);
    assert.match(byId['key-prov-1'].detail, /Invalid API key provided/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

// ── CORS on the SSE stream (the "you appear to be offline" false alarm) ──
// The student app is cross-origin to this Worker. If the SSE Response (either
// the success stream or the error frame) lacks CORS headers, the browser
// rejects it and the client mis-reads that as "offline". Both MUST carry
// access-control-allow-origin.

test('stream: the SUCCESS SSE stream carries CORS headers (cross-origin app)', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const { f } = mockStreamProvider(() => ({
    frames: ['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n', 'data: [DONE]\n\n'],
  }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }], stream: true } }),
      e
    );
    assert.equal(res.status, 200);
    // The fix: CORS on the stream itself, not just the JSON paths.
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /content-type/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('stream: the ERROR SSE frame ALSO carries CORS headers', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc();
  doc.providers[0].keys = [{ id: 'key-1', label: 'k1', value: 'nvapi-11112222' }];
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const { f } = mockStreamProvider(() => ({ errorStatus: 401, errorMessage: 'invalid api key' }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }], stream: true } }),
      e
    );
    assert.equal(res.status, 502);
    // Even the error frame must be CORS-permitted, or the client sees
    // "offline" instead of the real provider error.
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

// ── Client-side error reporting (what students hit that never reaches the
//    Worker, e.g. a CORS/network drop before the request lands) ───────────

test('POST /api/ai/report: a client-side failure is logged for the admin (technical-only)', async () => {
  const e = env();
  // A student-side "service-error" (connection fine, AI service failed).
  let res = await worker.fetch(
    req('/api/ai/report', { method: 'POST', body: { code: 'service-error', detail: 'chat fetch rejected; status probe ok' } }),
    e
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  res = await worker.fetch(req('/api/admin/errors?limit=10', { token: TOKEN }), e);
  const ldoc = await j(res);
  assert.equal(ldoc.total, 1);
  assert.equal(ldoc.errors[0].kind, 'client');
  assert.equal(ldoc.errors[0].code, 'service-error');
  assert.match(ldoc.errors[0].detail, /client:/);
  assert.match(ldoc.errors[0].detail, /service-error/);
  // Student content must never be stored.
  assert.equal(ldoc.errors[0].provider, null);
  assert.equal(ldoc.errors[0].model, null);
});

test('POST /api/ai/report: rejects malformed code + rate-limits a single client', async () => {
  const e = env();
  // Malformed / missing code → 400 (never stored).
  let res = await worker.fetch(req('/api/ai/report', { method: 'POST', body: { code: 'BAD CODE!!' } }), e);
  assert.equal(res.status, 400);
  res = await worker.fetch(req('/api/ai/report', { method: 'POST', body: { detail: 'no code' } }), e);
  assert.equal(res.status, 400);

  // A single client flooding the endpoint is rate-limited (20/hour).
  let saw429 = false;
  for (let i = 0; i < 30; i++) {
    res = await worker.fetch(req('/api/ai/report', { method: 'POST', body: { code: 'offline' } }), e);
    if (res.status === 429) { saw429 = true; break; }
  }
  assert.ok(saw429, 'expected a 429 after exceeding the per-client report limit');
});

// ── Error log must NEVER 500: it degrades to an empty list + a visible
//    warning, so the admin screen never sits on "Loading error log…" ───────

test('GET /api/admin/errors degrades to empty + warning when the log is unreadable (never a blank 500)', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  // Simulate an unreadable error table (e.g. missing column / D1 hiccup):
  // force listAiErrors to throw by pointing the stub at a broken table.
  const origPrepare = e.CONFIG_DB.prepare;
  e.CONFIG_DB.prepare = (sql) => {
    if (/FROM ai_errors/i.test(sql) && /SELECT/i.test(sql)) {
      return {
        bind: () => ({
          all: async () => { throw new Error('d1: no such column: ai_errors.detail (simulated)'); },
          first: async () => ({ n: 0 }),
        }),
      };
    }
    return origPrepare(sql);
  };
  const res = await worker.fetch(req('/api/admin/errors', { token: TOKEN }), e);
  // 200 (not 500) with an empty list + an actionable warning.
  assert.equal(res.status, 200);
  const doc = await j(res);
  assert.equal(doc.format, 'cgpa-pilot-admin-errors');
  assert.equal(doc.total, 0);
  assert.deepEqual(doc.errors, []);
  assert.match(doc.warning ?? '', /could not be read/i);
});

test('admin GET /api/admin/ai answers with ok:true (the console must render stored keys)', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const res = await worker.fetch(req('/api/admin/ai', { token: TOKEN }), e);
  assert.equal(res.status, 200);
  const doc = await j(res);
  assert.equal(doc.ok, true);
  assert.equal(doc.hasStored, true);
  assert.equal(doc.settings.providers[0].keys[0].value, 'nvapi-11112222');
  assert.ok(doc.version >= 1);
  assert.ok(doc.updatedAt);
});

// ── The two traps that made a healthy key look broken ─────────────────────
// (1) the base URL an admin pastes decides the path, and (2) the admin's own
// Test toast has to say WHICH url it hit — "HTTP 404" alone is unactionable
// from a phone in Kumasi with no way to inspect the Worker.

test('chat: an Anthropic base pasted with /v1 does not double the version path', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc({
    defaultProviderId: 'prov-ant',
    providers: [
      {
        id: 'prov-ant',
        preset: 'anthropic',
        label: 'Claude',
        type: 'anthropic',
        mode: 'worker',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-3-5-haiku-latest',
        keys: [{ id: 'k1', label: 'main', value: 'sk-ant-11112222' }],
        enabled: true,
      },
    ],
  });
  const saved = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), headers: opts?.headers, body: JSON.parse(opts?.body ?? '{}') });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ready' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.text, 'ready');
    // The whole point: …/v1 + /v1/messages used to become …/v1/v1/messages → 404.
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0].headers['x-api-key'], 'sk-ant-11112222');
    assert.equal(calls[0].body.model, 'claude-3-5-haiku-latest');
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('chat (streaming): same normalized url as the buffered path', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc({
    providers: [
      {
        ...aiSettingsDoc().providers[0],
        baseUrl: 'https://integrate.api.nvidia.com/v1/chat/completions', // a full endpoint pasted as the base
      },
    ],
  });
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const urls = [];
  const enc = new TextEncoder();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  };
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { stream: true, messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    assert.equal(res.status, 200);
    assert.deepEqual(urls, ['https://integrate.api.nvidia.com/v1/chat/completions']);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('admin Test: the raw evidence line names the exact endpoint it tried', async () => {
  const e = env();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: 'Not Found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/test', {
        method: 'POST',
        token: TOKEN,
        body: {
          provider: {
            id: 'prov-x',
            type: 'openai-compatible',
            mode: 'worker',
            baseUrl: 'https://gateway.internal',
            model: 'some-model',
            keys: [],
            enabled: true,
          },
          keyValue: 'secret-1',
        },
      }),
      e
    );
    assert.equal(res.status, 200);
    const out = await j(res);
    assert.equal(out.ok, false);
    assert.match(out.message, /not found/i);
    assert.match(out.detail, /tried POST https:\/\/gateway\.internal\/chat\/completions/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('key pool: a rejected key rests for the cooldown window instead of being re-tested', () => {
  // Synchronous on purpose: this pins the map-key contract between
  // markKeyFailed() and pickKey(), which an HTTP-level test cannot see (a
  // successful request never advances the rotation index).
  __resetAi();
  const { pick, markFailed } = __aiKeyPool;
  const provider = {
    id: 'prov-1',
    keys: [
      { id: 'a', label: 'a', value: '1' },
      { id: 'b', label: 'b', value: '2' },
      { id: 'c', label: 'c', value: '3' },
    ],
  };
  const now = Date.now();
  assert.equal(pick(provider, now).id, 'a', 'fresh pool starts at the head');

  markFailed('prov-1', 'a');
  markFailed('prov-1', 'b');
  assert.equal(pick(provider, now + 60_000).id, 'c', 'cooling keys are skipped');

  // All three cooling → the key that recovers FIRST (earliest failure), so a
  // forced retry is never aimed at the freshest failure.
  markFailed('prov-1', 'c');
  assert.notEqual(pick(provider, now + 120_000).id, 'c', 'the freshest failure is the least likely to work');

  // After the window the whole pool is eligible again.
  assert.equal(pick(provider, now + 6 * 60_000).id, 'a', 'cooldown expires after 5 minutes');
  __resetAi();
});

test('save is REFUSED for an enabled provider with no base URL (a silently dead key pool)', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc({
    defaultProviderId: 'prov-bare',
    providers: [
      {
        id: 'prov-bare',
        preset: 'custom',
        label: 'Gateway',
        type: 'openai-compatible',
        mode: 'worker',
        baseUrl: '', // the classic half-configured provider: keys present, no endpoint
        model: 'some-model',
        keys: [{ id: 'k1', label: 'main', value: 'secret-1' }],
        enabled: true,
      },
    ],
  });
  const res = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  assert.equal(res.status, 400);
  const out = await j(res);
  assert.equal(out.error, 'validation');
  assert.match(out.issues.join(' '), /base url/i);

  // …and the pure validator agrees (the admin console renders THIS call's
  // issues in its live panel, so the reason appears before any save).
  const v = validateAiSettings(doc);
  assert.equal(v.ok, false);
  assert.match(v.issues.join(' '), /Gateway.*base url/i);
  // The provider stays in the document: the console must still show the
  // admin's half-finished entry instead of swallowing it on the next load.
  assert.ok(v.normalized.providers.some((pr) => pr.id === 'prov-bare'), 'never drop an unsaved-but-entered provider');
});

test('validation: a disabled provider may stay half-configured, an enabled keyless one only warns', () => {
  const draft = {
    format: 'cgpa-pilot-ai-settings',
    enabled: true,
    providers: [
      { id: 'p1', preset: 'custom', label: 'Draft', type: 'openai-compatible', mode: 'worker', baseUrl: '', model: '', keys: [], enabled: false },
      { id: 'p2', preset: 'openai', label: 'OpenAI', type: 'openai-compatible', mode: 'worker', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keys: [], enabled: true },
    ],
  };
  const v = validateAiSettings(draft);
  assert.equal(v.ok, true, `only warnings expected, got: ${v.issues.join(' | ')}`);
  assert.ok(v.normalized.providers.some((p) => p.id === 'p1'), 'the disabled draft provider is kept');
  assert.match(v.issues.join(' '), /“OpenAI”.{0,80}no API keys/i);
});

test('chat: HTTP 410 “end of life” is a retired MODEL, not a snag to retry', async () => {
  const e = env();
  __resetAi();
  const doc = aiSettingsDoc({
    providers: [
      {
        ...aiSettingsDoc().providers[0],
        model: 'meta/llama-3.2-11b-vision-instruct',
        baseUrl: 'https://integrate.api.nvidia.com/v1/chat/', // the truncated paste real admins ship
      },
    ],
  });
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen.push(String(url));
    // Verbatim shape of NVIDIA's answer for a model it retired.
    return new Response(
      JSON.stringify({
        type: 'about:blank',
        title: 'Gone',
        status: 410,
        detail: "model 'meta/llama-3.2-11b-vision-instruct' has reached its end of life on 2026-11-05T00:00:00",
      }),
      { status: 410, headers: { 'content-type': 'application/problem+json' } }
    );
  };
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    assert.equal(res.status, 502);
    const out = await j(res);
    // It must NOT say "try again in a moment" — retrying a retired model never works.
    assert.match(out.message, /retired by the AI provider/i);
    assert.doesNotMatch(out.message, /try again in a moment/i);
    // And the base URL got normalized before the call.
    assert.deepEqual(seen, ['https://integrate.api.nvidia.com/v1/chat/completions']);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('410 does not burn the key pool (a retired model is not the key’s fault)', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    seen.push(1);
    return new Response(JSON.stringify({ title: 'Gone', status: 410, detail: 'model has reached its end of life' }), {
      status: 410,
    });
  };
  try {
    const res = await worker.fetch(
      req('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
      e
    );
    const out = await j(res);
    assert.equal(res.status, 502);
    // ONE call: 410 is not retryable, so both keys of the pool are not walked.
    assert.equal(seen.length, 1, 'a model error must not mark keys dead and rotate the pool');
    assert.match(out.message, /retired/i);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

// ── The live model list (AI Assistant → 🔄 Live models) ───────────────────
// Hosted providers retire model ids every few weeks and answer HTTP 410 for the
// dead ones, so a typed model id is a guess. The Worker asks the provider WITH
// THE KEY IT ALREADY HOLDS, which is why this route exists at all — the browser
// cannot call these endpoints (CORS) and must not learn the key for a listing.
test('models: admin-only, and asked with the stored key against /models', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.authorization ?? null });
    return new Response(JSON.stringify({ data: [{ id: 'b/model' }, { id: 'a/model' }, { id: 'a/model' }, { name: 'no id' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    // No session → refused before any provider call.
    let res = await worker.fetch(req('/api/admin/ai/models', { method: 'POST', token: undefined, body: { providerId: 'prov-1' } }), e);
    assert.equal(res.status, 401);
    assert.equal(seen.length, 0, 'an unauthenticated request must not touch the provider');

    res = await worker.fetch(req('/api/admin/ai/models', { method: 'POST', token: TOKEN, body: { providerId: 'prov-1' } }), e);
    assert.equal(res.status, 200);
    const out = await j(res);
    assert.equal(out.ok, true);
    // deduped, id-only, sorted, and the provider's own list — not a preset.
    assert.deepEqual(out.models, ['a/model', 'b/model']);
    assert.equal(seen[0].url, 'https://integrate.api.nvidia.com/v1/models');
    assert.equal(seen[0].auth, 'Bearer nvapi-11112222', 'the FIRST stored key, sent by the server');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('models: an unknown provider and a rejected key are both reported usefully', async () => {
  const e = env();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: aiSettingsDoc() }), e);
  const realFetch = globalThis.fetch;
  try {
    let res = await worker.fetch(req('/api/admin/ai/models', { method: 'POST', token: TOKEN, body: { providerId: 'nope' } }), e);
    assert.equal(res.status, 404);
    assert.match((await j(res)).message, /Unknown provider/);

    globalThis.fetch = async () => new Response('{"error":"bad key"}', { status: 401 });
    res = await worker.fetch(req('/api/admin/ai/models', { method: 'POST', token: TOKEN, body: { providerId: 'prov-1' } }), e);
    const out = await j(res);
    assert.equal(out.ok, false);
    assert.match(out.message, /rejected this key/i, 'say it is the KEY, not the model list');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('models: a draft provider is listed with the key being edited, before any save', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.authorization ?? null });
    return new Response(JSON.stringify({ data: [{ id: 'fresh/model' }] }), { status: 200 });
  };
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/models', {
        method: 'POST',
        token: TOKEN,
        body: {
          provider: {
            id: 'prov-new',
            preset: 'custom',
            label: 'New',
            type: 'openai-compatible',
            mode: 'worker',
            baseUrl: 'https://gw.example.test/v1/chat/completions', // the truncation bug shape
            model: 'x',
            keys: [],
            enabled: true,
          },
          keyValue: 'sk-draft',
        },
      }),
      env()
    );
    const out = await j(res);
    assert.equal(out.ok, true);
    assert.deepEqual(out.models, ['fresh/model']);
    // The base URL is normalized the same way the chat path does it, so the list
    // cannot fail for a URL shape the app itself would happily post to.
    assert.equal(seen[0].url, 'https://gw.example.test/v1/models');
    assert.equal(seen[0].auth, 'Bearer sk-draft');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('models: a direct/local provider is refused rather than probed from the server', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const res = await worker.fetch(
      req('/api/admin/ai/models', {
        method: 'POST',
        token: TOKEN,
        body: { provider: { id: 'p', label: 'Ollama', type: 'openai-compatible', mode: 'direct', baseUrl: 'http://localhost:11434/v1', model: 'llama3', keys: [], enabled: true } },
      }),
      env()
    );
    const out = await j(res);
    assert.equal(out.ok, false);
    assert.match(out.message, /DIRECT\/local/);
    assert.equal(calls, 0, 'the server must not reach into the admin’s laptop');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the AI settings document carries the key recycle bin through the server untouched', async () => {
  const e = env();
  const doc = { ...aiSettingsDoc(), keyTrash: [{ id: 'b1', providerId: 'prov-1', providerLabel: 'NVIDIA NIM (free)', label: 'old', value: 'nvapi-deleted', deletedAt: new Date().toISOString() }] };
  let res = await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: doc }), e);
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  res = await worker.fetch(req('/api/admin/ai', { method: 'GET', token: TOKEN }), e);
  const stored = (await j(res)).settings;
  assert.equal(stored.keyTrash.length, 1);
  assert.equal(stored.keyTrash[0].value, 'nvapi-deleted');
  // …and students never see it.
  res = await worker.fetch(req('/api/ai/status'), e);
  const text = JSON.stringify(await j(res));
  assert.ok(!text.includes('nvapi-deleted'), 'the binned key leaked into the public status');
});

// ── The provider POOL: one empty key box must not silence the assistant ───
//
// Reported live: the chat answered "No API keys are configured for NVIDIA NIM
// (free) yet" while other enabled providers had working keys, because both chat
// paths resolved a SINGLE provider (student pick → admin default → first
// enabled) and stopped there. The admin's next move was to add many keys per
// provider to spread the load — which the old cursor also undid, since it only
// advanced when a key FAILED, so every healthy request hammered key #1.

function poolDoc(over = {}) {
  const nvidia = (keys) => ({
    id: 'prov-nvidia',
    preset: 'nvidia-nim',
    label: 'NVIDIA NIM (free)',
    type: 'openai-compatible',
    mode: 'worker',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    keys,
    enabled: true,
  });
  const groq = (keys) => ({
    id: 'prov-groq',
    preset: 'groq',
    label: 'Groq',
    type: 'openai-compatible',
    mode: 'worker',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    keys,
    enabled: true,
  });
  return aiSettingsDoc({
    defaultProviderId: 'prov-nvidia',
    providers: [nvidia(over.nvidiaKeys ?? []), groq(over.groqKeys ?? [
      { id: 'g1', label: 'g1', value: 'gsk-one' },
      { id: 'g2', label: 'g2', value: 'gsk-two' },
      { id: 'g3', label: 'g3', value: 'gsk-three' },
    ])],
  });
}

const chatBody = { messages: [{ role: 'user', content: 'What is my CGPA?' }] };

test('pool: an empty key box on the default provider falls through to one that works', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(req('/api/admin/ai', { method: 'POST', token: TOKEN, body: poolDoc() }), e);
  const { f, calls } = mockProvider([{ text: 'Your CGPA is 3.42.' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
    const out = await j(res);
    assert.equal(res.status, 200, JSON.stringify(out));
    assert.equal(out.provider, 'Groq', 'the answer must come from the provider that has keys');
    assert.equal(calls.length, 1, 'the keyless provider is not even called');
    assert.match(calls[0].url, /api\.groq\.com/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('pool: nothing has keys → no-keys, and the message points at the admin console', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(
    req('/api/admin/ai', { method: 'POST', token: TOKEN, body: poolDoc({ groqKeys: [] }) }),
    e
  );
  const res = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
  const out = await j(res);
  assert.equal(out.error, 'no-keys');
  // It used to name only the one provider it had looked at, which sent admins
  // hunting in the wrong box while the other three were equally empty.
  assert.match(out.message, /Admin → AI assistant/);
  assert.doesNotMatch(out.message, /tried POST/);
});

test('pool: healthy keys take turns — one key is never the whole school’s quota', async () => {
  const e = env();
  __resetAi();
  await worker.fetch(
    req(
      '/api/admin/ai',
      {
        method: 'POST',
        token: TOKEN,
        body: poolDoc({
          nvidiaKeys: [],
          groqKeys: [
            { id: 'g1', label: 'g1', value: 'gsk-one' },
            { id: 'g2', label: 'g2', value: 'gsk-two' },
            { id: 'g3', label: 'g3', value: 'gsk-three' },
          ],
        })
      }
    ),
    e
  );
  const { f, calls } = mockProvider([{ text: 'ok' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    for (let i = 0; i < 3; i++) {
      const res = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
      assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    }
    const auth = calls.map((c) => c.headers.authorization);
    assert.deepEqual(auth, ['Bearer gsk-one', 'Bearer gsk-two', 'Bearer gsk-three']);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('pool: a provider in cooldown hands the NEXT request to a fresh one', async () => {
  const e = env();
  __resetAi();
  const shared = [
    { id: 'n1', label: 'n1', value: 'nvapi-only' },
  ];
  await worker.fetch(
    req('/api/admin/ai', { method: 'POST', token: TOKEN, body: poolDoc({ nvidiaKeys: shared }) }),
    e
  );
  let n = 0;
  const calls = [];
  const f = async (url, opts) => {
    const u = String(url);
    calls.push(u);
    n++;
    if (u.includes('nvidia')) {
      return new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const first = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
    assert.equal(first.status, 200, 'request 1 fails over on the spot');
    calls.length = 0;
    const second = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
    assert.equal(second.status, 200);
    assert.ok(!calls.some((u) => u.includes('nvidia')), `the cooling provider was retried anyway: ${calls.join(' , ')}`);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});

test('pool: a hard-down account is bounded, so the chat cannot hang on a fan-out', async () => {
  const e = env();
  __resetAi();
  const keys = (p, n) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, label: `${p}${i}`, value: `${p}-key-${i}` }));
  await worker.fetch(
    req(
      '/api/admin/ai',
      {
        method: 'POST',
        token: TOKEN,
        body: poolDoc({ nvidiaKeys: keys('n', 5), groqKeys: keys('g', 5) }),
      }
    ),
    e
  );
  const { f, calls } = mockProvider([{ errorStatus: 401, errorMessage: 'Invalid API key provided' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const res = await worker.fetch(req('/api/ai/chat', { method: 'POST', body: chatBody }), e);
    const out = await j(res);
    assert.equal(res.status, 502);
    assert.equal(out.error, 'provider-error');
    assert.ok(calls.length <= 8, `${calls.length} provider calls for one student message`);
    // The student gets the machine code and a sentence; the ADMIN log gets what
    // was actually tried, in one line — a pool failure with no trace of the
    // second provider is what made the old "NVIDIA has no keys" reply so
    // misleading, since nothing said the other three were even looked at.
    assert.ok(!JSON.stringify(out).includes('tried NVIDIA'), 'provider internals must not reach a student');
    const log = await worker.fetch(req('/api/admin/errors?limit=5', { token: TOKEN }), e);
    assert.equal(log.status, 200);
    const rows = await j(log);
    const newest = rows.errors[0];
    assert.equal(newest.code, 'provider-error');
    assert.match(newest.detail, /tried NVIDIA NIM \(free\), Groq/);
  } finally {
    globalThis.fetch = realFetch;
    __resetAi();
  }
});
