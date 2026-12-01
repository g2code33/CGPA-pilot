// ─────────────────────────────────────────────────────────────────────────
// worker — the OS-level identity surfaces (/app-icon, /manifest.webmanifest,
// admin diagnostics) and WHERE the logo they serve comes from.
//
// The bug this pins: the admin replaces the logo, the PWA tile / browser tab
// keeps the OLD one, and nothing anywhere said why. The Worker had four silent
// ways to fall back to the bundled icon (no published appearance · nothing set
// · `asset:` reference with R2_ASSETS unbound · missing R2 object) and one
// precedence rule (appearance.logo outranks appearance.appIcon.image) that the
// form never mentioned. Every one of them now announces itself — in a response
// header (so `curl -I` answers the question) and in the admin diagnostics.
// ─────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.ts';
import { createD1Stub } from './helpers/d1Stub.mjs';
import { createR2Stub } from './helpers/r2Stub.mjs';
import { makeValidCatalog } from './helpers/fixtures.mjs';

const TOKEN = 'test-admin-token';
const BASE = 'https://cfg.example.test';
const LOGO = 'ADMIN-LOGO-BYTES-v2';

function env({ r2 = false, assets = false } = {}) {
  return {
    CONFIG_DB: createD1Stub(),
    ADMIN_TOKEN: TOKEN,
    R2_ASSETS: r2 ? createR2Stub() : undefined,
    ASSETS: assets ? { fetch: async () => new Response('bundled', { status: 200 }) } : undefined,
  };
}

function req(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function publishAppearance(e, appearance) {
  const catalog = makeValidCatalog();
  catalog.appearance = { ...(catalog.appearance ?? {}), ...appearance };
  const res = await worker.fetch(req('/api/admin/publish', { method: 'POST', token: TOKEN, body: { catalog, note: 'branding' } }), e);
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  return catalog;
}

const dataUrl = (text) => `data:image/png;base64,${Buffer.from(text).toString('base64')}`;

test('/app-icon serves the published data-URL logo and names its source', async () => {
  const e = env();
  await publishAppearance(e, { logo: dataUrl(LOGO) });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'published:appearance.logo');
  assert.equal(res.headers.get('x-cgpa-icon-note'), 'ok');
  assert.equal(new TextDecoder().decode(await res.arrayBuffer()), LOGO);
});

test('the manifest cache-busts the icon URL with the logo hash, so a new logo reaches installed PWAs', async () => {
  const e = env();
  await publishAppearance(e, { logo: dataUrl(LOGO) });
  const doc = await (await worker.fetch(req('/manifest.webmanifest'), e)).json();
  assert.equal(doc.icons.length, 2);
  assert.match(doc.icons[0].src, /^\/app-icon\?v=[0-9a-f]{8,16}$/);
  // BOTH purposes must be versioned: Chrome picks one of the two, so if only
  // `any` changed, a PWA installed with the maskable copy would keep the old
  // icon forever.
  assert.deepEqual(
    doc.icons.map((i) => i.src),
    [doc.icons[0].src, doc.icons[0].src],
    'any + maskable share the cache-busted URL'
  );
  assert.deepEqual(doc.icons.map((i) => i.purpose), ['any', 'maskable']);
  // Change the logo → the manifest URL must change too, or Chrome/iOS keep the
  // first icon they ever installed forever.
  await publishAppearance(e, { logo: dataUrl(`${LOGO}-DIFFERENT`) });
  const after = await (await worker.fetch(req('/manifest.webmanifest'), e)).json();
  assert.notEqual(after.icons[0].src, doc.icons[0].src);
});

test('only an App icon set → identity uses it, and says so', async () => {
  const e = env();
  await publishAppearance(e, { logo: undefined, appIcon: { emoji: '🧭', image: dataUrl('ICON-ONLY') } });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'published:appearance.appIcon.image');
});

test('an App logo outranks the App icon image — the precedence that looks like "my new logo is ignored"', async () => {
  const e = env();
  await publishAppearance(e, { logo: dataUrl('OLD-LOGO'), appIcon: { emoji: '🧭', image: dataUrl('NEW-ICON') } });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'published:appearance.logo');
  assert.equal(new TextDecoder().decode(await res.arrayBuffer()), 'OLD-LOGO');
});

test('asset: logo with R2 unbound → the bundled fallback EXPLAINS itself (header + diagnostics)', async () => {
  const e = env({ r2: false, assets: true });
  await publishAppearance(e, { logo: 'asset:catalog/appearance/logo-1.png' });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.status, 200, 'never a 404 in front of the manifest');
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'bundled:r2-unbound');
  assert.match(res.headers.get('x-cgpa-icon-note'), /NO R2_ASSETS binding/);

  const diag = await (await worker.fetch(req('/api/admin/diagnostics', { token: TOKEN }), e)).json();
  const check = diag.checks.find((c) => c.id === 'pwa-icon');
  assert.ok(check, 'diagnostics must report the identity source');
  assert.equal(check.ok, false);
  assert.match(check.detail, /BUNDLED icon/);
  assert.match(check.detail, /R2_ASSETS/);

  // …and the manifest stops pointing at /app-icon when there is no icon to serve.
  const doc = await (await worker.fetch(req('/manifest.webmanifest'), e)).json();
  assert.equal(doc.icons[0].src, 'icon-512.png');
});

test('asset: logo with R2 bound → served from the bucket', async () => {
  const e = env({ r2: true, assets: true });
  // The object must exist BEFORE the publish is read back, so seed the bucket
  // through the same reference the catalog stores.
  const put = await e.R2_ASSETS.put('catalog/appearance/logo-1.png', new Uint8Array(Buffer.from('BUCKET-LOGO')), {
    httpMetadata: { contentType: 'image/png' },
  });
  assert.equal(put.key, 'catalog/appearance/logo-1.png');
  await publishAppearance(e, { logo: 'asset:catalog/appearance/logo-1.png' });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'published:appearance.logo');
  assert.equal(new TextDecoder().decode(await res.arrayBuffer()), 'BUCKET-LOGO');

  const diag = await (await worker.fetch(req('/api/admin/diagnostics', { token: TOKEN }), e)).json();
  assert.equal(diag.checks.find((c) => c.id === 'pwa-icon').ok, true);
});

test('no logo set at all → the bundled icon is CORRECT, and the note says so', async () => {
  const e = env({ assets: true });
  await publishAppearance(e, { logo: undefined, appIcon: undefined });
  const res = await worker.fetch(req('/app-icon'), e);
  assert.equal(res.headers.get('x-cgpa-icon-source'), 'bundled:nothing-set');
  assert.match(res.headers.get('x-cgpa-icon-note'), /bundled icon is the correct answer/);

  const diag = await (await worker.fetch(req('/api/admin/diagnostics', { token: TOKEN }), e)).json();
  const check = diag.checks.find((c) => c.id === 'pwa-icon');
  assert.equal(check.ok, false, 'nothing is published, so this is still worth showing');
  assert.match(check.detail, /correct answer/);
});
