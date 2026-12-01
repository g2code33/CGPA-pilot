// ─────────────────────────────────────────────────────────────────────────
// THE AI KEY POOL: deletions, the recycle bin, and the one save path.
//
// The report: "i deleted the api keys and refreshed and it came back". Cause:
// the key pool was ordinary FORM STATE. Adding, editing and removing a key only
// touched the draft; the only write was the 💾 Save AI settings button at the top
// of a long page, far away from the ✕ on a key row. So a delete "worked" until the
// next refresh re-read the untouched server document — which looked exactly like a
// database that ignores you. Worse, the deletion was unrecoverable, since nothing
// but the server held the key value.
//
// These pin the fixes: every key-pool change commits through ONE path that writes
// and then re-reads, a removed key lands in a recycle bin that can restore it, and
// an autosave refuses rather than silently deleting a half-edited provider.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import * as ai from '../src/admin/aiSettings.ts';
import * as api from '../src/admin/adminApi.ts';

const KEY = 'nvapi-AAAAbbbbCCCCdddd';

function provider(over = {}) {
  return {
    id: 'prov-1',
    preset: 'nvidia',
    label: 'NVIDIA NIM (free)',
    type: 'openai-compatible',
    mode: 'worker',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'meta/llama-3.2-3b-instruct',
    enabled: true,
    keys: [
      { id: 'k1', label: '1st', value: KEY },
      { id: 'k2', label: '2nd', value: 'nvapi-1111222233334444' },
    ],
    ...over,
  };
}

function doc(over = {}) {
  return { ...ai.defaultAiSettings(), enabled: true, providers: [provider()], ...over };
}

// ── the bin itself ────────────────────────────────────────────────────────

test('removing a key moves it to the bin, and says when it was the last one', () => {
  const before = doc();
  const first = ai.moveKeyToTrash(before, 'prov-1', 'k1');
  assert.equal(first.settings.providers[0].keys.length, 1);
  assert.equal(first.lastKey, false);
  assert.equal(first.entry.label, '1st');
  assert.equal(first.entry.value, KEY, 'the bin must hold the real value, or restore is pointless');
  assert.equal(first.entry.providerId, 'prov-1');

  const second = ai.moveKeyToTrash(first.settings, 'prov-1', 'k2');
  assert.equal(second.lastKey, true, 'the caller must warn: no keys = students get “being set up”');
  assert.equal(second.settings.providers[0].keys.length, 0);
  assert.equal(second.settings.keyTrash.length, 2);
  // Newest first, so the last thing you deleted is the first thing you find.
  assert.equal(second.settings.keyTrash[0].label, '2nd');
});

test('an unknown provider/key is a no-op, not a crash', () => {
  const d = doc();
  assert.equal(ai.moveKeyToTrash(d, 'nope', 'k1').entry, null);
  assert.equal(ai.moveKeyToTrash(d, 'prov-1', 'nope').entry, null);
  assert.equal(ai.moveKeyToTrash(d, 'prov-1', 'nope').settings, d);
});

test('removing a provider sends its keys to the bin first', () => {
  const next = ai.moveProviderKeysToTrash(doc(), 'prov-1');
  assert.deepEqual(next.providers[0].keys, []);
  assert.equal(next.keyTrash.length, 2);
  assert.equal(next.keyTrash[0].providerLabel, 'NVIDIA NIM (free)');
  // A provider with no keys changes nothing (no empty entries to restore).
  const empty = doc({ providers: [provider({ keys: [] })] });
  assert.equal(ai.moveProviderKeysToTrash(empty, 'prov-1'), empty);
});

test('restore puts the key back, and re-arms a provider that had nothing', () => {
  const removed = ai.moveKeyToTrash(
    doc({ providers: [provider({ keys: [{ id: 'k1', label: '1st', value: KEY }], enabled: false })] }),
    'prov-1',
    'k1'
  );
  const back = ai.restoreTrashedKey(removed.settings, removed.entry.id);
  assert.equal(back.ok, true);
  assert.equal(back.reactivated, true, 'the last key being restored must switch the provider back on');
  assert.equal(back.settings.providers[0].keys.length, 1);
  assert.equal(back.settings.providers[0].enabled, true);
  assert.deepEqual(back.settings.keyTrash, []);
});

test('restore is refused, with a reason, when the provider is gone', () => {
  const removed = ai.moveKeyToTrash(doc(), 'prov-1', 'k1');
  const noProvider = { ...removed.settings, providers: [] };
  const res = ai.restoreTrashedKey(noProvider, removed.entry.id);
  assert.equal(res.ok, false);
  assert.match(res.reason, /no longer exists/);
  assert.match(res.reason, /delete the key forever/);
  // Refusing must not consume the entry — it stays in the bin.
  assert.equal(noProvider.keyTrash.length, 1);
});

test('restore of a key that came back by another route just clears the bin entry', () => {
  const removed = ai.moveKeyToTrash(doc(), 'prov-1', 'k1');
  const readded = {
    ...removed.settings,
    providers: [{ ...removed.settings.providers[0], keys: [{ id: 'k9', label: 'pasted again', value: KEY }] }],
  };
  const res = ai.restoreTrashedKey(readded, removed.entry.id);
  assert.equal(res.ok, true);
  assert.equal(res.settings.providers[0].keys.length, 1, 'no duplicate key value in the pool');
  assert.deepEqual(res.settings.keyTrash, []);
});

test('permanent delete and emptying remove the value for good', () => {
  const removed = ai.moveKeyToTrash(doc(), 'prov-1', 'k1');
  const purged = ai.purgeTrashedKey(removed.settings, removed.entry.id);
  assert.deepEqual(purged.keyTrash, []);
  const two = ai.moveKeyToTrash(ai.moveKeyToTrash(doc(), 'prov-1', 'k1').settings, 'prov-1', 'k2').settings;
  assert.equal(ai.emptyKeyTrash(two).keyTrash.length, 0);
  // Emptying an empty bin returns the SAME object (no pointless write).
  assert.equal(ai.emptyKeyTrash(purged), purged);
});

// ── the stored document must actually carry the bin ───────────────────────

test('the bin is part of the stored document, and garbage entries are dropped', () => {
  const v = ai.validateAiSettings({
    ...doc(),
    keyTrash: [
      { ...ai.moveKeyToTrash(doc(), 'prov-1', 'k1').entry },
      { label: 'no value', value: '' }, // nothing to restore → dropped
      'not an object',
      { label: 'dup', value: KEY }, // same value as the entry above → dropped
    ],
  });
  assert.equal(v.ok, true);
  assert.equal(v.normalized.keyTrash.length, 1);
  assert.equal(v.normalized.keyTrash[0].value, KEY);
});

test('the bin is capped, and entries older than 30 days are dropped on write', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: `b${i}`,
    providerId: 'prov-1',
    providerLabel: 'p',
    label: `k${i}`,
    value: `value-${i}`,
    deletedAt: new Date().toISOString(),
  }));
  assert.equal(ai.sanitizeKeyTrash(many).length, ai.AI_KEY_TRASH_LIMIT);

  const old = new Date(Date.now() - (ai.AI_KEY_TRASH_TTL_DAYS + 1) * 864e5).toISOString();
  const fresh = new Date().toISOString();
  const kept = ai.sanitizeKeyTrash([
    { id: 'a', providerId: 'p', providerLabel: 'p', label: 'stale', value: 'x', deletedAt: old },
    { id: 'b', providerId: 'p', providerLabel: 'p', label: 'recent', value: 'y', deletedAt: fresh },
  ]);
  assert.deepEqual(kept.map((e) => e.label), ['recent']);
});

test('students can never see a binned key: the public status carries no key material', () => {
  const removed = ai.moveKeyToTrash(doc(), 'prov-1', 'k1');
  const status = ai.publicAiStatus({ ...removed.settings, enabled: true });
  const json = JSON.stringify(status);
  assert.ok(!json.includes(KEY), 'the binned value leaked into the student-facing status');
  assert.ok(!json.includes('keyTrash'), 'the bin itself must not be part of the public shape');
});

test('drift is reported when the server kept a different bin', () => {
  const sent = doc();
  const stored = { ...sent, keyTrash: [ai.moveKeyToTrash(sent, 'prov-1', 'k1').entry] };
  const d = ai.aiSettingsDrift(sent, stored);
  assert.ok(d.some((x) => /recycle bin/.test(x)), d.join(' · '));
});

// ── the write path ───────────────────────────────────────────────────────

test('aiCommitBlocker refuses a save that would delete an unsavable provider', () => {
  const broken = doc({ providers: [provider(), provider({ id: 'prov-2', label: 'Ollama', baseUrl: 'localhost:11434' })] });
  const normalized = ai.validateAiSettings({ ...broken, providers: [broken.providers[0]] }).normalized;
  const msg = ai.aiCommitBlocker(broken, normalized);
  assert.match(msg, /Ollama/);
  assert.match(msg, /would delete it and its 2 key\(s\)/);
  // A draft whose providers all survive normalization is safe to write.
  assert.equal(ai.aiCommitBlocker(doc(), ai.validateAiSettings(doc()).normalized), null);
});

/** A fetch that records calls and answers like the Worker does. */
function fakeBackend(stored) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST') {
      Object.assign(stored, JSON.parse(init.body));
      stored.version += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, version: stored.version, updatedAt: 'now' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, format: 'cgpa-pilot-ai-settings-admin', settings: stored, hasStored: true }),
    };
  };
  return { fetchImpl, calls };
}

const DEPS = { tokenOverride: 'tok' };

test('commitAiSettings: a delete is WRITTEN, then read back, so a refresh shows the same thing', async () => {
  const stored = { ...ai.validateAiSettings(doc()).normalized };
  const { fetchImpl, calls } = fakeBackend(stored);
  const removed = ai.moveKeyToTrash(stored, 'prov-1', 'k1');
  const r = await api.commitAiSettings(removed.settings, { ...DEPS, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.drift.length, 0, r.drift.join(' · '));
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  // What the server holds now: one live key, one in the bin.
  assert.equal(r.settings.providers[0].keys.length, 1);
  assert.equal(r.settings.keyTrash.length, 1);
  assert.equal(r.settings.providers[0].keys[0].label, '2nd');
  assert.equal(stored.version, 1, 'the version bumped exactly once');
});

test('commitAiSettings: nothing is written when the draft would lose a provider', async () => {
  const stored = { ...ai.validateAiSettings(doc()).normalized };
  const { fetchImpl, calls } = fakeBackend(stored);
  const draft = { ...stored, providers: [...stored.providers, provider({ id: 'prov-2', label: 'Local', baseUrl: 'localhost:11434' })] };
  const r = await api.commitAiSettings(draft, { ...DEPS, fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.blocker, /Local/);
  assert.equal(calls.length, 0, 'a refused commit must not touch the network at all');
  assert.equal(stored.providers.length, 1, 'and must not change the server copy');
});

test('commitAiSettings: an invalid document is reported, not swallowed', async () => {
  const { fetchImpl, calls } = fakeBackend({});
  const r = await api.commitAiSettings({ ...doc(), providers: 'nope' }, { ...DEPS, fetchImpl });
  assert.equal(r.ok, false);
  assert.ok(r.issues.length > 0);
  assert.equal(calls.length, 0);
});

test('commitAiSettings: the server keeping an extra key is surfaced as drift', async () => {
  // Simulate an older Worker that merges instead of replacing.
  const stored = { ...ai.validateAiSettings(doc()).normalized };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(init.method ?? 'GET');
    if (init.method === 'POST') {
      const sent = JSON.parse(init.body);
      // Deliberately ignore key removals — the exact bug class being fixed.
      stored.providers = sent.providers.map((p) => {
        const old = stored.providers.find((x) => x.id === p.id) ?? p;
        return { ...p, keys: p.keys.length >= old.keys.length ? p.keys : old.keys };
      });
      stored.keyTrash = sent.keyTrash;
      stored.version += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, version: stored.version }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: stored }) };
  };
  const removed = ai.moveKeyToTrash(stored, 'prov-1', 'k1');
  const r = await api.commitAiSettings(removed.settings, { ...DEPS, fetchImpl });
  assert.equal(r.ok, true, 'the write succeeded — but the admin must be TOLD');
  assert.ok(r.drift.some((d) => /extra key\(s\)/.test(d)), r.drift.join(' · '));
});

// ── The wiring that makes it stay deleted ─────────────────────────────────
// Behaviour of a React screen is not measurable without a browser, so these pin
// the structure that carries the fix: every key-pool edit must reach the server
// through the ONE commit path, and the bin must be restorable from the Recycle
// bin screen. A future refactor that re-introduces a draft-only key edit (the bug
// that made deletion look like it "came back") fails here instead of in production.
import { readFileSync } from 'node:fs';

const view = readFileSync(new URL('../src/admin/views/AiSettings.tsx', import.meta.url), 'utf8');
const bin = readFileSync(new URL('../src/admin/views/RecycleBin.tsx', import.meta.url), 'utf8');

test('the AI screen writes through — no key edit is left as draft-only state', () => {
  assert.ok(!/saveAiSettings\s*\(/.test(view), 'the view must not POST directly; use commitAiSettings so the write is read back');
  assert.match(view, /commitAiSettings/, 'the save path must be the shared commit');
  // The key pool specifically: add, replace and remove each go through it.
  assert.match(view, /function commitKeys/);
  assert.match(view, /onCommitKeys\(\s*\[\.\.\.provider\.keys/);
  assert.match(view, /onCommitKeys\(\s*\n?\s*provider\.keys\.map/);
  assert.match(view, /moveKeyToTrash\(draftRef\.current/);
  assert.match(view, /removeKey\(p, k\)/, 'the ✕ on a key row must call the removing handler');
  // …and the removal asks first, because the value only exists on the server.
  assert.match(view, /Move to Recycle bin/);
  assert.match(view, /LAST key/, 'removing the last key must be warned about');
  // Removing a provider must not silently destroy its keys.
  assert.match(view, /moveProviderKeysToTrash/);
});

test('the Recycle bin can restore or permanently delete a binned key', () => {
  assert.match(bin, /Deleted API keys/);
  assert.match(bin, /restoreTrashedKey/);
  assert.match(bin, /purgeTrashedKey/);
  assert.match(bin, /emptyKeyTrash/);
  assert.match(bin, /commitAiSettings/, 'bin actions must write through the same confirmed path');
  assert.match(bin, /getAiSettings/, 'and read from the server, not from the catalog store');
  // A masked value only: the bin must not print the whole secret.
  assert.match(bin, /maskKeyForDisplay\(entry\.value\)/);
});

test('fetchAiModels needs a session and never posts without one', async () => {
  const calls = [];
  const f = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    return { ok: true, status: 200, json: async () => ({ ok: true, models: ['a/m'] }) };
  };
  const r = await api.fetchAiModels({ providerId: 'p' }, { fetchImpl: f, tokenOverride: null });
  assert.equal(r.ok, false);
  assert.match(r.message, /Sign in first/);
  assert.deepEqual(calls, []);

  const ok = await api.fetchAiModels({ provider: provider() }, { fetchImpl: f, tokenOverride: 'tok' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.models, ['a/m']);
  assert.equal(calls.length, 1, 'exactly one request, and only after the session check');
  assert.match(calls[0], /^POST .*\/api\/admin\/ai\/models$/);
});
