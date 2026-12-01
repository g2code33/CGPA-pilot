/// <reference types="@cloudflare/workers-types" />
// ─────────────────────────────────────────────────────────────────────────
// CGPA Pilot configuration Worker — Cloudflare Worker + D1.
//
// Roles:
//   1. HOSTS the static app (student + admin) when deployed with the
//      `assets` binding — one origin, same-origin /api, no CORS setup.
//   2. Serves the PUBLIC configuration API used by student devices:
//        GET /api/config/meta    — { version, updatedAt } (cheap probe)
//        GET /api/config/latest  — the full published document
//   3. Serves the AUTHORIZED admin API (token via Authorization: Bearer or
//      x-admin-token; the token is the ADMIN_TOKEN Worker secret):
//        GET  /api/admin/status   — what is stored on the backend
//        GET  /api/admin/catalog  — the authoritative admin catalog
//        POST /api/admin/publish  — persist catalog + publish student config
//
// Security model:
//   • Admin writes require a token that is compared in constant time.
//   • When no ADMIN_TOKEN secret is set, admin endpoints are 503 (fail
//     closed — never an open write endpoint).
//   • Every publish is re-validated on the server (same shared validation
//     module as the client); only validated documents ever reach D1, and
//     the derived student document is validated before it is stored.
//   • Public endpoints only ever return the PUBLISHED, non-personal
//     configuration. Student academic data has no place in this service.
// ─────────────────────────────────────────────────────────────────────────

import type { D1Database, Fetcher, R2Bucket } from '@cloudflare/workers-types';
import type { AdminCatalog } from '../../src/admin/catalogTypes';
import {
  MAX_ASSET_BYTES,
  bucketUsage,
  getAccountR2Usage,
  migrateCatalogAssets,
  readImageValue,
  storeAsset,
} from './assets';
import {
  validateAdminCatalogForPublish,
  validateDistributionDocument,
} from '../../src/admin/catalogValidation';
import {
  bytesToHex,
  createCredential,
  passcodePolicy,
  timingSafeEqualHex,
  verifyPasscode,
} from '../../src/admin/passcodeCrypto';
import {
  clearAiErrors,
  countAiErrors,
  createAdminCredential,
  ensureExtraTables,
  listAiErrors,
  listDrafts,
  readAdminCatalogDoc,
  readAdminCredential,
  readAiSettingsJson,
  readDraft,
  readPublished,
  readPublishedMeta,
  publishAll,
  recordAiError,
  rotateAdminCredential,
  writeAiSettingsJson,
  writeDraft,
  deleteDraft,
  readStorageCreds,
  writeStorageCreds,
  deleteStorageCreds,
} from './db';
import {
  aiPublicStatus,
  aiSettingsForServing,
  maskKey,
  parseAiSettings,
  publicAiStatus,
  runAiChat,
  streamAiChat,
  testAiKey,
  CORS_HEADERS,
  __resetAiRuntime,
  type ParsedAi,
} from './ai';
import {
  aiModelsEndpoint,
  sanitizeProvider,
  validateAiSettings,
  type AiKey,
  type AiProvider,
  type AiSettings,
} from '../../src/admin/aiSettings';
import { buildDistribution } from '../../src/admin/catalogPublish';
import {
  catalogAssetList,
  largestAssetsSummary,
  oversizeCatalogMessage,
  D1_VALUE_SAFE_BYTES,
} from '../../src/admin/catalogSize';

export interface Env {
  /** D1 database holding the authoritative configuration. */
  CONFIG_DB?: D1Database;
  /**
   * Secret: the operator token. Gates first-time passcode SETUP and remains
   * a valid API credential (automation). Everyday admin sign-in uses the
   * single passcode (→ server-signed session token).
   */
  ADMIN_TOKEN?: string;
  /** Static site binding (dist/) when the Worker also hosts the app. */
  ASSETS?: Fetcher;
  /**
   * R2 bucket for admin images (v1.0.20). When bound, uploads + the one-click
   * migration store images here and the catalog keeps only `asset:<key>`
   * references. When absent, the app runs in legacy mode (base64 in catalog)
   * and the admin UI shows the 3-step setup guide instead of failing.
   */
  R2_ASSETS?: R2Bucket;
  /** Test hook: session lifetime in ms (default 30 days). */
  SESSION_TTL_MS?: string;
}

const MAX_BODY_BYTES = 15 * 1024 * 1024; // generous: full catalogs are < 5 MB
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// D1 hard limit: ~2 MB per bound value. The publish writes TWO values
// (catalog JSON + derived distribution JSON), so BOTH must stay under it —
// the usual culprit is large base64 icon/logo images inside the catalog.
// The limits + asset measurement live in the shared module so the browser
// pre-check, the admin's size badges and these messages always agree.

/** Bytes of the JSON form a string will take as a D1 bound value. */
function jsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return -1; // not serializable — the write would fail anyway
  }
}

// Client error-report flood protection (per client IP, per isolate).
const reportWindow = new Map<string, number[]>();
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const REPORTS_PER_HOUR = 20;

function sessionTtlMs(env: Env): number {
  const v = Number(env.SESSION_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_SESSION_TTL_MS;
}

// CORS: single source of truth is CORS_HEADERS in ./ai — EVERY /api
// response (JSON, SSE stream, SSE error frames) carries identical
// cross-origin headers. (The SSE stream once shipped WITHOUT them, which
// browsers surface as a bogus student-side "no internet" error.)
const CORS = CORS_HEADERS;

type ParsedBody = { ok: true; value: Record<string, unknown> } | { ok: false; response: Response };

/** Parse a JSON object body; 400 on invalid JSON / non-object. */
async function parseJsonBody(req: Request): Promise<ParsedBody> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return { ok: false, response: json({ ok: false, error: 'invalid-json', message: 'Body must be valid JSON.' }, 400) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, response: json({ ok: false, error: 'invalid-body', message: 'Body must be a JSON object.' }, 400) };
  }
  return { ok: true, value: body as Record<string, unknown> };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
    },
  });
}

// ── Auth ──────────────────────────────────────────────────────────────────
// Two valid credentials for admin routes:
//   1. A SESSION TOKEN — issued by POST /api/admin/login after the single
//      admin passcode verifies. Format `cps1.<expMs>.<hmac>` where the HMAC
//      is keyed by the ADMIN_TOKEN secret: forgery is impossible without the
//      server secret, and the expiry is embedded + enforced.
//   2. The raw ADMIN_TOKEN secret — for first-run setup, automation, and
//      tooling (what the previous design used exclusively).
// The passcode itself is only ever sent to /login, /setup, /passcode and is
// never stored or echoed back (only its PBKDF2 digest lives in D1).

function bearerToken(req: Request): string | null {
  const auth = req.headers.get('authorization');
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim() || null;
  const x = req.headers.get('x-admin-token');
  return x && x.trim() ? x.trim() : null;
}

/** Sign a session payload with the operator secret (HMAC-SHA256). */
async function hmacHex(secret: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return bytesToHex(new Uint8Array(sig));
}

/** Issue a session token valid for the configured TTL. */
async function signSession(env: Env): Promise<{ token: string; expiresAt: string }> {
  const exp = Date.now() + sessionTtlMs(env);
  const data = `cps1.${exp}`;
  const sig = await hmacHex(env.ADMIN_TOKEN ?? '', data);
  return { token: `${data}.${sig}`, expiresAt: new Date(exp).toISOString() };
}

/** Verify a session token (format, expiry, constant-time HMAC). */
async function verifySession(env: Env, provided: string): Promise<boolean> {
  const parts = provided.split('.');
  if (parts.length !== 3 || parts[0] !== 'cps1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const data = `cps1.${exp}`;
  const expected = await hmacHex(env.ADMIN_TOKEN ?? '', data);
  return timingSafeEqualHex(expected, parts[2] ?? '');
}

/** Constant-time token comparison (SHA-256 both, XOR the digests). */
async function tokenMatches(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const ab = new Uint8Array(a);
  const bb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

/**
 * Guard for admin routes (status/catalog/publish/passcode). Accepts a valid
 * session token OR the raw operator token.
 */
async function guardAdmin(req: Request, env: Env): Promise<true | Response> {
  if (!env.ADMIN_TOKEN) {
    return json(
      {
        ok: false,
        error: 'not-configured',
        message: 'Admin endpoints are disabled until the ADMIN_TOKEN secret is set on the Worker (see docs/DEPLOYMENT.md).',
      },
      503
    );
  }
  const credential = bearerToken(req);
  if (!credential) {
    return json(
      { ok: false, error: 'token-missing', message: 'Sign in (passcode session) or present the admin API token (Authorization: Bearer …).' },
      401
    );
  }
  if (await verifySession(env, credential)) return true;
  if (await tokenMatches(credential, env.ADMIN_TOKEN)) return true;
  return json(
    { ok: false, error: 'invalid-credential', message: 'The session is invalid or expired, or the API token was rejected.' },
    401
  );
}

/** login needs only a configured Worker (the passcode IS the credential). */
async function guardAdminBase(req: Request, env: Env): Promise<true | Response> {
  if (!env.ADMIN_TOKEN) {
    return json(
      { ok: false, error: 'not-configured', message: 'Admin endpoints are disabled until the ADMIN_TOKEN secret is set on the Worker.' },
      503
    );
  }
  if (!env.CONFIG_DB) {
    return json({ ok: false, error: 'not-configured', message: 'D1 database is not configured on this Worker.' }, 503);
  }
  return true;
}

/** Setup is special: only the RAW operator token counts (no session exists yet). */
async function guardOperator(req: Request, env: Env): Promise<true | Response> {
  if (!env.ADMIN_TOKEN) {
    return json(
      { ok: false, error: 'not-configured', message: 'Set the ADMIN_TOKEN secret on the Worker first (see docs/DEPLOYMENT.md).' },
      503
    );
  }
  const credential = bearerToken(req);
  if (!credential || !(await tokenMatches(credential, env.ADMIN_TOKEN))) {
    return json(
      { ok: false, error: 'unauthorized', message: 'First-time setup requires the operator API token.' },
      401
    );
  }
  return true;
}

// ── API routing ───────────────────────────────────────────────────────────

async function handleApi(req: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  // Liveness probe.
  if (path === '/api/health') {
    return json({ ok: true, service: 'cgpa-pilot-config', time: new Date().toISOString() });
  }

  // ── Public: student configuration (read-only, non-personal) ────────────
  if (method === 'GET' && path === '/api/config/meta') {
    if (!env.CONFIG_DB) {
      return json(
        { format: 'cgpa-pilot-config-meta', error: 'not-configured', message: 'D1 database is not configured on this Worker.' },
        503
      );
    }
    const meta = await readPublishedMeta(env.CONFIG_DB);
    if (!meta) {
      return json({ format: 'cgpa-pilot-config-meta', error: 'no-config-published' }, 404);
    }
    return json({ format: 'cgpa-pilot-config-meta', version: meta.version, updatedAt: meta.updatedAt });
  }

  if (method === 'GET' && path === '/api/config/latest') {
    if (!env.CONFIG_DB) {
      return json(
        { format: 'cgpa-pilot-config', error: 'not-configured', message: 'D1 database is not configured on this Worker.' },
        503
      );
    }
    const doc = await readPublished(env.CONFIG_DB);
    if (!doc) {
      return json({ format: 'cgpa-pilot-config', error: 'no-config-published' }, 404);
    }
    return json({
      format: 'cgpa-pilot-config',
      version: doc.version,
      updatedAt: doc.updatedAt,
      payload: doc.payload,
    });
  }

  // ── Public image assets (R2) — v1.0.20 ──────────────────────────────────
  // Serves admin images by content-addressed key (e.g. catalog/<sha16>.png).
  // No auth: keys are sha256-derived (unguessable) and the images are the
  // same logos/icons students already receive inside the public config.
  // Immutable caching — content-addressed means the key never changes.
  if (method === 'GET' && path.startsWith('/api/assets/')) {
    const key = decodeURIComponent(path.slice('/api/assets/'.length));
    if (!env.R2_ASSETS) {
      return json({ ok: false, error: 'r2-not-configured', message: 'R2_ASSETS is not bound to this Worker.' }, 503);
    }
    const obj = await env.R2_ASSETS.get(key);
    if (!obj) return json({ ok: false, error: 'not-found' }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
        'content-length': String(obj.size),
        'cache-control': 'public, max-age=31536000, immutable',
        'access-control-allow-origin': '*',
      },
    });
  }

  // ── Admin: single-passcode authentication ──────────────────────────────
  // Minimal, unauthenticated state probe so the login screen can show
  // "sign in" vs "first-time setup" (discloses nothing else).
  if (method === 'GET' && path === '/api/admin/auth-state') {
    if (!env.ADMIN_TOKEN || !env.CONFIG_DB) {
      return json({ format: 'cgpa-pilot-auth-state', hasCredential: false, configured: false }, 503);
    }
    const cred = await readAdminCredential(env.CONFIG_DB);
    return json({ format: 'cgpa-pilot-auth-state', hasCredential: !!cred, configured: true });
  }

  // Sign in with the ONE admin passcode → server-signed session token.
  if (method === 'POST' && path === '/api/admin/login') {
    const guarded = await guardAdminBase(req, env);
    if (guarded !== true) return guarded;
    const cred = await readAdminCredential(env.CONFIG_DB!);
    if (!cred) {
      return json({ ok: false, error: 'no-credential', message: 'No admin passcode has been set. Use first-time setup.' }, 404);
    }
    const body = await parseJsonBody(req);
    if (!body.ok) return body.response;
    const passcode = body.value.passcode;
    if (typeof passcode !== 'string') {
      return json({ ok: false, error: 'invalid-body', message: 'Expected { passcode: string }.' }, 400);
    }
    const valid = await verifyPasscode(passcode, cred);
    if (!valid) {
      return json({ ok: false, error: 'invalid-passcode', message: 'Incorrect admin passcode.' }, 401);
    }
    const session = await signSession(env);
    return json({
      ok: true,
      session: session.token,
      expiresAt: session.expiresAt,
      credential: cred, // digest params (NOT the passcode) — cached for offline sign-in
    });
  }

  // First-time setup: create the single passcode. Operator token required.
  if (method === 'POST' && path === '/api/admin/setup') {
    const guarded = await guardOperator(req, env);
    if (guarded !== true) return guarded;
    if (await readAdminCredential(env.CONFIG_DB!)) {
      return json({ ok: false, error: 'credential-exists', message: 'The admin passcode is already set — sign in instead.' }, 409);
    }
    const body = await parseJsonBody(req);
    if (!body.ok) return body.response;
    const passcode = body.value.passcode;
    if (typeof passcode !== 'string') {
      return json({ ok: false, error: 'invalid-body', message: 'Expected { passcode: string }.' }, 400);
    }
    const policy = passcodePolicy(passcode);
    if (policy) return json({ ok: false, error: 'weak-passcode', message: policy }, 400);
    const cred = await createCredential(passcode);
    const created = await createAdminCredential(env.CONFIG_DB!, cred, new Date().toISOString());
    if (!created) {
      return json({ ok: false, error: 'credential-exists', message: 'The admin passcode is already set — sign in instead.' }, 409);
    }
    const session = await signSession(env);
    return json({ ok: true, session: session.token, expiresAt: session.expiresAt, credential: cred });
  }

  // Change the passcode (requires a current valid credential + new one).
  if (method === 'POST' && path === '/api/admin/passcode') {
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    const current = await readAdminCredential(env.CONFIG_DB!);
    if (!current) return json({ ok: false, error: 'no-credential', message: 'No admin passcode has been set. Use first-time setup.' }, 404);
    const body = await parseJsonBody(req);
    if (!body.ok) return body.response;
    const cur = body.value.current;
    const next = body.value.next;
    if (typeof cur !== 'string' || typeof next !== 'string') {
      return json({ ok: false, error: 'invalid-body', message: 'Expected { current: string, next: string }.' }, 400);
    }
    if (!(await verifyPasscode(cur, current))) {
      return json({ ok: false, error: 'invalid-current', message: 'The current passcode is incorrect.' }, 401);
    }
    const policy = passcodePolicy(next);
    if (policy) return json({ ok: false, error: 'weak-passcode', message: policy }, 400);
    const rotated = await createCredential(next, current.version + 1);
    await rotateAdminCredential(env.CONFIG_DB!, rotated, new Date().toISOString());
    return json({ ok: true, credential: rotated });
  }

  // ── Admin: authorized write/read endpoints ─────────────────────────────
  const ADMIN_PATHS = ['status', 'catalog', 'publish', 'assets', 'migrate-assets', 'storage'] as const;
  const adminName = ADMIN_PATHS.find((n) => path === `/api/admin/${n}`);
  if (adminName) {
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    if (!env.CONFIG_DB) {
      return json({ ok: false, error: 'not-configured', message: 'D1 database is not configured on this Worker.' }, 503);
    }

    if (adminName === 'status' && method === 'GET') {
      const [pub, adm] = await Promise.all([
        readPublishedMeta(env.CONFIG_DB),
        readAdminCatalogDoc(env.CONFIG_DB),
      ]);
      return json({
        format: 'cgpa-pilot-admin-status',
        hasCatalog: !!adm,
        adminVersion: adm?.version ?? null,
        hasPublished: !!pub,
        publishedVersion: pub?.version ?? null,
        updatedAt: pub?.updatedAt ?? adm?.updatedAt ?? null,
      });
    }

    if (adminName === 'catalog' && method === 'GET') {
      const adm = await readAdminCatalogDoc(env.CONFIG_DB);
      if (!adm) {
        return json({ format: 'cgpa-pilot-admin-catalog', error: 'no-catalog' }, 404);
      }
      return json({
        format: 'cgpa-pilot-admin-catalog',
        version: adm.version,
        updatedAt: adm.updatedAt,
        catalog: adm.catalog,
      });
    }

    if (adminName === 'publish' && method === 'POST') {
      const len = Number(req.headers.get('content-length') ?? 0);
      if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
        return json(
          { ok: false, error: 'payload-too-large', message: `Request body exceeds the ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} MB limit.` },
          413
        );
      }

      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return json({ ok: false, error: 'invalid-json', message: 'Body must be valid JSON.' }, 400);
      }
      const doc = body as { catalog?: unknown; note?: unknown } | null;
      if (!doc || typeof doc !== 'object' || !doc.catalog || typeof doc.catalog !== 'object') {
        return json(
          { ok: false, error: 'invalid-body', message: 'Expected { catalog: <AdminCatalog>, note?: string }.' },
          400
        );
      }

      const catalog = doc.catalog as AdminCatalog;

      // R2 auto-migration (v1.0.24): if the Worker has R2 bound and the
      // catalog still carries legacy embedded data-URL images, move them to
      // R2 FIRST and publish the slimmed catalog. This removes the "database
      // limit ~2 MB" wall without requiring the separate manual "Move
      // catalog images to R2" click. Content-addressed keys make re-runs a
      // free no-op, and the returned catalog lets the admin device store the
      // refs so it never re-uploads the same bytes again.
      let catalogToPublish = catalog;
      if (env.R2_ASSETS && catalogAssetList(catalog).length > 0) {
        try {
          const migrated = await migrateCatalogAssets(env.R2_ASSETS, catalog);
          catalogToPublish = migrated.catalog;
        } catch (e) {
          // Migration is best-effort: fall through so an explicit over-limit
          // (or validation) error below still names the offending images.
          const detail = e instanceof Error ? e.message : String(e);
          console.error(`asset-migration-failed: ${detail}`);
        }
      }

      // SIZE PRE-CHECK (runs BEFORE validation): D1 rejects bound values
      // above ~2 MB with a cryptic error that used to surface as a blank
      // 500. Catch it here and tell the admin exactly what to shrink.
      const catalogBytes = jsonByteLength(catalogToPublish);
      const distributionBytes =
        catalogBytes >= 0 ? jsonByteLength(buildDistribution(catalogToPublish)) : -1;
      const biggest = Math.max(catalogBytes, distributionBytes);
      if (catalogBytes < 0 || distributionBytes < 0) {
        return json({ ok: false, error: 'not-serializable', message: 'The catalog cannot be converted to JSON — check for broken (non-serializable) fields.' }, 400);
      }
      if (biggest > D1_VALUE_SAFE_BYTES) {
        // Name the biggest embedded images so the admin knows EXACTLY what
        // to shrink (same shared message as the browser's pre-check).
        return json(
          {
            ok: false,
            error: 'payload-too-large',
            message: oversizeCatalogMessage(biggest, catalogAssetList(catalogToPublish)),
          },
          413
        );
      }

      // Server-side validation (same shared rules as the client).
      const validation = validateAdminCatalogForPublish(catalogToPublish);
      if (!validation.ok) {
        return json({ ok: false, error: 'validation', issues: validation.issues }, 400);
      }

      const note =
        typeof doc.note === 'string' && doc.note.trim() ? doc.note.trim().slice(0, 200) : null;

      let result;
      try {
        result = await publishAll(env.CONFIG_DB, catalogToPublish, note);
      } catch (e) {
        // Surface the REAL database error (sanitized) instead of the old
        // blank "Unexpected server error." — this is what let a broken
        // publish hide while diagnostics reported "all healthy".
        const detail = e instanceof Error ? e.message : String(e);
        return json(
          {
            ok: false,
            error: 'database-write-failed',
            message: 'The database refused the publish.',
            detail: detail.slice(0, 300),
          },
          500
        );
      }

      // Defense in depth: the derived student document must itself validate
      // before it is allowed to be served (should never trigger on a
      // validated catalog — but we never serve invalid student config).
      const distCheck = validateDistributionDocument(result.distribution);
      if (!distCheck.ok) {
        return json({ ok: false, error: 'derivation-failed', issues: distCheck.issues }, 500);
      }

      return json({
        ok: true,
        adminVersion: result.adminVersion,
        publishedVersion: result.publishedVersion,
        updatedAt: result.updatedAt,
        // The exact catalog that was persisted. When R2 auto-migration ran,
        // this is the slimmed version (image values are asset:<key> refs) so
        // the admin device can store it and never re-upload the same bytes.
        catalog: catalogToPublish,
      });
    }

    // ── Image assets (R2) — v1.0.20 ────────────────────────────────────────
    // Upload an admin image to R2; the response key is what gets stored in
    // the catalog (asset:<key>). Without an R2_ASSETS binding the app runs in
    // legacy mode: clients store base64 and this answers 503 with a
    // machine-readable code so the UI can switch to the data-URL fallback.
    if (adminName === 'assets' && method === 'POST') {
      const guarded = await guardAdmin(req, env);
      if (guarded !== true) return guarded;
      if (!env.R2_ASSETS) {
        return json(
          { ok: false, error: 'r2-not-configured', message: 'R2_ASSETS is not bound to this Worker — store the image as a data URL.' },
          503
        );
      }
      const len = Number(req.headers.get('content-length') ?? 0);
      if (len > MAX_ASSET_BYTES) {
        return json(
          { ok: false, error: 'asset-too-large', message: `Images over ${MAX_ASSET_BYTES / (1024 * 1024)} MB are rejected (R2 mode).` },
          413
        );
      }
      const contentType = req.headers.get('content-type') ?? 'application/octet-stream';
      if (!/^image\//.test(contentType)) {
        return json({ ok: false, error: 'not-an-image', message: 'Only image/* uploads are accepted.' }, 400);
      }
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength > MAX_ASSET_BYTES) {
        return json({ ok: false, error: 'asset-too-large', message: `Images over ${MAX_ASSET_BYTES / (1024 * 1024)} MB are rejected (R2 mode).` }, 413);
      }
      try {
        const stored = await storeAsset(env.R2_ASSETS, bytes, contentType);
        return json({ ok: true, key: stored.key, ref: stored.ref, url: stored.url, bytes: stored.bytes, storedBytes: stored.bytes });
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Upload failed.';
        return json({ ok: false, error: msg.includes('limit') ? 'asset-too-large' : 'upload-failed', message: msg }, msg.includes('limit') ? 413 : 400);
      }
    }

    // One-click legacy migration: move every base64 image in a catalog into
    // R2 and return the slimmed catalog for the admin to save.
    //
    // The ADMIN DEVICE sends its own working catalog in the body (so unsaved
    // edits are preserved — the returned catalog is that same catalog with
    // image values swapped for asset:<key> refs). With an empty body it
    // falls back to the stored catalog (keeps the endpoint useful standalone).
    // Content-addressed keys make re-runs a free no-op (0 moved).
    if (adminName === 'migrate-assets' && method === 'POST') {
      const guarded = await guardAdmin(req, env);
      if (guarded !== true) return guarded;
      if (!env.R2_ASSETS) {
        return json(
          { ok: false, error: 'r2-not-configured', message: 'R2_ASSETS is not bound to this Worker — nothing to migrate to.' },
          503
        );
      }
      let catalog: AdminCatalog | null = null;
      const raw = await req.text().catch(() => '');
      if (raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as AdminCatalog;
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.universities)) catalog = parsed;
        } catch {
          return json({ ok: false, error: 'invalid-body', message: 'Could not parse the catalog JSON.' }, 400);
        }
      }
      if (!catalog) {
        let doc;
        try {
          doc = await readAdminCatalogDoc(env.CONFIG_DB);
        } catch {
          return json({ ok: false, error: 'database-read-failed', message: 'Could not read the stored catalog.' }, 500);
        }
        if (!doc) {
          return json({ ok: false, error: 'no-catalog', message: 'No catalog to migrate — publish one first.' }, 404);
        }
        catalog = doc.catalog;
      }
      const migrated = await migrateCatalogAssets(env.R2_ASSETS, catalog);
      const before = new TextEncoder().encode(JSON.stringify(catalog)).length;
      const after = new TextEncoder().encode(JSON.stringify(migrated.catalog)).length;
      return json({
        ok: true,
        moved: migrated.moved,
        bytesMoved: migrated.bytesMoved,
        catalogBytes: before,
        slimmedBytes: after,
        catalog: migrated.catalog,
      });
    }

    // ── Storage monitor — v1.0.20 ─────────────────────────────────────────
    // GET: app bucket usage (from R2) + optional account-wide R2 usage
    // (from the saved Cloudflare API token). POST: save/clear those creds.
    if (adminName === 'storage' && method === 'GET') {
      const guarded = await guardAdmin(req, env);
      if (guarded !== true) return guarded;
      const bucket = env.R2_ASSETS
        ? {
            configured: true,
            usage: await bucketUsage(env.R2_ASSETS),
            freeTierBytes: 10 * 1024 * 1024 * 1024,
          }
        : { configured: false, freeTierBytes: 10 * 1024 * 1024 * 1024 };
      const creds = await readStorageCreds(env.CONFIG_DB);
      let account:
        | { ok: true; totalBytes: number; buckets: { name: string; bytes: number; objects: number }[] }
        | { ok: false; message: string }
        | null = null;
      if (creds) {
        try {
          const { cf_token, cf_account_id } = JSON.parse(creds.credsJson) as {
            cf_token?: unknown;
            cf_account_id?: unknown;
          };
          if (typeof cf_token === 'string' && typeof cf_account_id === 'string' && cf_token && cf_account_id) {
            const u = await getAccountR2Usage(cf_token, cf_account_id);
            account = {
              ok: true,
              totalBytes: u.totalBytes,
              buckets: u.buckets.map((b) => ({ name: b.name, bytes: b.payloadBytes, objects: b.objectCount })),
            };
          } else {
            account = { ok: false, message: 'Saved credentials are incomplete (token or account id missing).' };
          }
        } catch (e) {
          account = { ok: false, message: e instanceof Error ? e.message : 'Could not read saved credentials.' };
        }
      }
      return json({ ok: true, bucket, account, hasCreds: Boolean(creds) });
    }

    if (adminName === 'storage' && method === 'POST') {
      const guarded = await guardAdmin(req, env);
      if (guarded !== true) return guarded;
      const body = await parseJsonBody(req);
      if (!body.ok) return body.response;
      if (body.value.clear) {
        await deleteStorageCreds(env.CONFIG_DB);
        return json({ ok: true, hasCreds: false });
      }
      const token = body.value.cf_token;
      const accountId = body.value.cf_account_id;
      if (typeof token !== 'string' || typeof accountId !== 'string' || !token.trim() || !accountId.trim()) {
        return json(
          { ok: false, error: 'invalid-body', message: 'Expected { cf_token: string, cf_account_id: string } (or { clear: true }).' },
          400
        );
      }
      // Validate before persisting — never store creds that cannot read.
      try {
        await getAccountR2Usage(token.trim(), accountId.trim());
      } catch (e) {
        return json(
          { ok: false, error: 'creds-invalid', message: e instanceof Error ? e.message : 'Cloudflare rejected those credentials.' },
          401
        );
      }
      await writeStorageCreds(
        env.CONFIG_DB,
        JSON.stringify({ cf_token: token.trim(), cf_account_id: accountId.trim() }),
        new Date().toISOString()
      );
      return json({ ok: true, hasCreds: true });
    }

    return json({ ok: false, error: 'method-not-allowed' }, 405);
  }

  // ── AI assistant: PUBLIC status + chat ──────────────────────────────────
  // Students only ever see labels/flags (never keys), except direct-mode
  // providers (local endpoints) whose endpoint+key are intentionally in the
  // status block — the client calls them directly.
  if (method === 'GET' && path === '/api/ai/status') {
    if (!env.CONFIG_DB) {
      return json({ format: 'cgpa-pilot-ai-status', enabled: false, ready: false, message: 'not-configured' }, 503);
    }
    try {
      await ensureExtraTables(env.CONFIG_DB);
    } catch {
      /* table creation is best-effort; reads below no-op on missing rows */
    }
    const row = await readAiSettingsJson(env.CONFIG_DB);
    return json(aiPublicStatus(parseAiSettings(row?.settingsJson ?? null)));
  }

  if (method === 'POST' && path === '/api/ai/chat') {
    if (!env.CONFIG_DB) {
      return json({ ok: false, error: 'not-configured' }, 503);
    }
    await ensureExtraTables(env.CONFIG_DB);
    const row = await readAiSettingsJson(env.CONFIG_DB);
    const parsed = parseAiSettings(row?.settingsJson ?? null);
    const body = await parseJsonBody(req);
    if (!body.ok) return body.response;
    const ip = req.headers.get('cf-connecting-ip') ?? 'local';
    const input = {
      settings: aiSettingsForServing(parsed),
      providerId: typeof body.value.providerId === 'string' && body.value.providerId ? body.value.providerId : null,
      messages: body.value.messages,
      context:
        body.value.context && typeof body.value.context === 'object' && !Array.isArray(body.value.context)
          ? (body.value.context as Record<string, unknown>)
          : null,
    };

    // ── STREAMING (the app's default): tokens arrive live → feels fast ────
    if (body.value.stream === true) {
      const result = await streamAiChat(input, ip);
      if (!result.ok) {
        // Log real provider failures so the admin can diagnose them.
        // PRIVACY: only technical fields — never the student's question.
        if (result.code === 'provider-error') {
          await recordAiError(env.CONFIG_DB, {
            kind: 'stream',
            code: 'provider-error',
            status: result.httpStatus ?? 0,
            provider: result.provider ?? null,
            model: result.model ?? null,
            keyLabel: result.keyLabel ?? null,
            detail: result.detail ?? result.message,
          }).catch(() => {});
        }
        const status =
          result.code === 'bad-request'
            ? 400
            : result.code === 'rate-limited'
              ? 429
              : result.code === 'ai-unavailable'
                ? 404
                : 502;
        // SSE error frame — the client's stream reader understands both
        // this and a plain JSON error. (CORS headers are REQUIRED here too —
        // without them the browser blocks even the error, and the student
        // sees a bogus "no internet" instead of the real reason.)
        return new Response(
          `event: error\ndata: ${JSON.stringify({ ok: false, error: result.code, message: result.message, retryAfterSec: result.retryAfterSec })}\n\n`,
          { status, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS } }
        );
      }
      return result.response;
    }

    const result = await runAiChat(input, ip);
    if (result.ok) {
      return json({ ok: true, text: result.text, provider: result.provider, model: result.model, ms: result.ms });
    }
    if (result.code === 'provider-error') {
      await recordAiError(env.CONFIG_DB, {
        kind: 'chat',
        code: 'provider-error',
        status: result.httpStatus ?? 0,
        provider: result.provider ?? null,
        model: result.model ?? null,
        keyLabel: result.keyLabel ?? null,
        detail: result.detail ?? result.message,
      }).catch(() => {});
    }
    const status =
      result.code === 'bad-request'
        ? 400
        : result.code === 'rate-limited'
          ? 429
          : result.code === 'ai-unavailable'
            ? 404
            : 502;
    return json({ ok: false, error: result.code, message: result.message, retryAfterSec: result.retryAfterSec }, status);
  }

  // ── AI assistant: CLIENT-SIDE error reports (what students experience) ──
  // When the student's browser fails BEFORE the worker can see it (CORS
  // block, network drop mid-stream, DNS failure), the request never arrives
  // — the admin error log would show nothing while students are blocked.
  // The client reports these technical-only events here.
  // PRIVACY: only a machine code + a short technical detail — never the
  // student's question, data, or identity. Rate-limited per client IP.
  if (method === 'POST' && path === '/api/ai/report') {
    if (!env.CONFIG_DB) return json({ ok: false, error: 'not-configured' }, 503);
    const body = await parseJsonBody(req);
    if (!body.ok) return body.response;
    const code = typeof body.value.code === 'string' ? body.value.code.trim() : '';
    const detail = typeof body.value.detail === 'string' ? body.value.detail.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/i.test(code)) {
      return json({ ok: false, error: 'invalid-body', message: 'Expected { code: string, detail?: string }.' }, 400);
    }
    const ip = req.headers.get('cf-connecting-ip') ?? 'local';
    const now = Date.now();
    if (reportWindow.size > 5000) reportWindow.clear(); // bounded memory
    const arr = (reportWindow.get(ip) ?? []).filter((t) => now - t < REPORT_WINDOW_MS);
    if (arr.length >= REPORTS_PER_HOUR) {
      return json({ ok: false, error: 'rate-limited', message: 'Too many error reports right now.' }, 429);
    }
    arr.push(now);
    reportWindow.set(ip, arr);
    await ensureExtraTables(env.CONFIG_DB).catch(() => {});
    await recordAiError(env.CONFIG_DB, {
      kind: 'client',
      code,
      status: 0,
      provider: null,
      model: null,
      keyLabel: null,
      detail: `client: ${detail ? `${detail.slice(0, 260)} ` : ''}code=${code}`.slice(0, 500),
    }).catch(() => {});
    return json({ ok: true });
  }

  // ── AI assistant: AUTHORIZED admin management (settings + keys + drafts) ─
  if (path === '/api/admin/ai' || path === '/api/admin/ai/test' || path === '/api/admin/ai/models') {
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    if (!env.CONFIG_DB) {
      return json({ ok: false, error: 'not-configured', message: 'D1 database is not configured on this Worker.' }, 503);
    }
    await ensureExtraTables(env.CONFIG_DB);
    const row = await readAiSettingsJson(env.CONFIG_DB);
    const parsed = parseAiSettings(row?.settingsJson ?? null);
    const current = aiSettingsForServing(parsed);

    if (path === '/api/admin/ai' && method === 'GET') {
      return json({
        ok: true,
        format: 'cgpa-pilot-ai-settings-admin',
        settings: current,
        hasStored: parsed.status === 'ok',
        version: current.version,
        updatedAt: current.updatedAt ?? null,
      });
    }

    if (path === '/api/admin/ai' && method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.ok) return body.response;
      const validation = validateAiSettings(body.value);
      if (!validation.ok) {
        return json({ ok: false, error: 'validation', issues: validation.issues }, 400);
      }
      const next: AiSettings = {
        ...validation.normalized,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      };
      await writeAiSettingsJson(env.CONFIG_DB, JSON.stringify(next), next.updatedAt!);
      return json({ ok: true, version: next.version, updatedAt: next.updatedAt });
    }

    if (path === '/api/admin/ai/test' && method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.ok) return body.response;
      const b = body.value as {
        provider?: unknown;
        keyValue?: unknown;
        providerId?: unknown;
        keyId?: unknown;
      };

      // Preferred: test the provider + key the admin is CURRENTLY EDITING
      // (they may not have saved the settings yet). The provider definition
      // comes from the client and is sanitized with the shared rules.
      if (b.provider && typeof b.provider === 'object' && typeof b.keyValue === 'string') {
        const prov = sanitizeProvider(b.provider);
        if (!prov) {
          return json({ ok: false, message: 'Invalid provider — check the endpoint URL (must be http/https).' }, 400);
        }
        if (prov.mode === 'direct') {
          return json({
            ok: false,
            message: 'Local/direct endpoints live on the STUDENT device — the server cannot reach them. Save the settings and test from a student browser instead.',
          });
        }
        const key: AiKey = { id: 'test', label: 'test', value: b.keyValue.trim() };
        if (!key.value) return json({ ok: false, message: 'Enter the API key value first, then Test.' });
        const res = await testAiKey(fetch, { ...prov, keys: [key] }, key, current.systemPrompt);
        // The test REQUEST succeeded — the RESULT (res.ok) says whether the
        // key works. A failed test is not an HTTP error (no 502 noise).
        return json(res);
      }

      // Legacy: test a SAVED provider/key by id.
      const providerId = typeof b.providerId === 'string' ? b.providerId : '';
      const keyId = typeof b.keyId === 'string' ? b.keyId : '';
      const provider = current.providers.find((p) => p.id === providerId);
      if (!provider) {
        return json({ ok: false, error: 'not-found', message: 'Unknown provider.' }, 404);
      }
      const key = provider.keys.find((k) => k.id === keyId);
      if (!key) {
        return json({ ok: false, error: 'not-found', message: 'Unknown key for that provider.' }, 404);
      }
      const res = await testAiKey(fetch, provider, key, current.systemPrompt);
      return json(res);
    }

    // Live model catalogue for one provider, asked FROM THE SERVER (the key
    // never leaves it). Providers retire model ids every few weeks — an admin
    // typing a model id has no way to know it is already gone until students get
    // a 410 — so the AI screen needs the provider's own list on demand.
    if (path === '/api/admin/ai/models' && method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.ok) return body.response;
      const b = body.value as { provider?: unknown; keyValue?: unknown; providerId?: unknown };
      let provider: AiProvider | null = null;
      let key: string | null = null;
      if (b.provider && typeof b.provider === 'object') {
        provider = sanitizeProvider(b.provider);
        key = typeof b.keyValue === 'string' && b.keyValue.trim() ? b.keyValue.trim() : provider?.keys[0]?.value ?? null;
        if (!provider) return json({ ok: false, message: 'That provider needs a valid http(s) base URL first.' }, 400);
      } else if (typeof b.providerId === 'string') {
        provider = current.providers.find((x) => x.id === b.providerId) ?? null;
        key = provider?.keys[0]?.value ?? null;
        if (!provider) return json({ ok: false, error: 'not-found', message: 'Unknown provider.' }, 404);
      }
      if (!provider) return json({ ok: false, message: 'Send a provider (draft or providerId).' }, 400);
      if (provider.mode === 'direct') {
        return json({
          ok: false,
          message: 'This provider is DIRECT/local — the server cannot reach it. The model list has to be typed from your own machine.',
        });
      }
      const out = await listProviderModels(fetch, provider, key);
      return json(out, out.ok ? 200 : out.status === 401 || out.status === 403 ? 200 : 502);
    }

    return json({ ok: false, error: 'method-not-allowed' }, 405);
  }

  // ── Admin catalog DRAFTS (saved without publishing) ─────────────────────
  const draftMatch = path.match(/^\/api\/admin\/drafts(?:\/([A-Za-z0-9_-]+))?$/);
  if (draftMatch) {
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    if (!env.CONFIG_DB) {
      return json({ ok: false, error: 'not-configured', message: 'D1 database is not configured on this Worker.' }, 503);
    }
    await ensureExtraTables(env.CONFIG_DB);
    const id = draftMatch[1] ?? null;

    if (!id && method === 'GET') {
      const list = await listDrafts(env.CONFIG_DB);
      return json({ format: 'cgpa-pilot-admin-drafts', drafts: list });
    }

    if (!id && method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.ok) return body.response;
      const catalog = body.value.catalog;
      // Drafts are snapshots, but they must be structurally sane so a
      // restore can never put a broken catalog on screen.
      if (!catalog || typeof catalog !== 'object' || !Array.isArray((catalog as { universities?: unknown }).universities)) {
        return json({ ok: false, error: 'invalid-body', message: 'Expected { id, name, note?, catalog }.' }, 400);
      }
      const validation = validateAdminCatalogForPublish(catalog);
      const hardErrors = validation.issues.filter((i) => !/warning/i.test(i));
      void hardErrors; // drafts may be mid-work: store, but surface issues
      const draftId =
        typeof body.value.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(body.value.id)
          ? body.value.id
          : `draft-${Date.now().toString(36)}`;
      const name = typeof body.value.name === 'string' && body.value.name.trim() ? body.value.name.trim().slice(0, 80) : `Draft ${new Date().toLocaleString('en-GB')}`;
      const note = typeof body.value.note === 'string' && body.value.note.trim() ? body.value.note.trim().slice(0, 200) : null;
      await writeDraft(env.CONFIG_DB, draftId, name, note, catalog as AdminCatalog, new Date().toISOString());
      return json({ ok: true, id: draftId }, 201);
    }

    if (id && method === 'GET') {
      const doc = await readDraft(env.CONFIG_DB, id);
      if (!doc) return json({ ok: false, error: 'not-found', message: 'Draft not found.' }, 404);
      return json({ format: 'cgpa-pilot-admin-draft', ...doc });
    }

    if (id && method === 'DELETE') {
      await deleteDraft(env.CONFIG_DB, id);
      return json({ ok: true });
    }

    return json({ ok: false, error: 'method-not-allowed' }, 405);
  }

  // ── Admin: student-facing AI error log + system diagnostics ─────────────
  const errMatch = path.match(/^\/api\/admin\/errors(\/clear)?$/);
  if (errMatch) {
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    if (!env.CONFIG_DB) {
      return json({ ok: false, error: 'not-configured', message: 'D1 database is not configured on this Worker.' }, 503);
    }
    await ensureExtraTables(env.CONFIG_DB);
    if (errMatch[1] === '/clear') {
      if (method !== 'POST') return json({ ok: false, error: 'method-not-allowed' }, 405);
      await clearAiErrors(env.CONFIG_DB);
      return json({ ok: true });
    }
    if (method !== 'GET') return json({ ok: false, error: 'method-not-allowed' }, 405);
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 100, 500));
    // Never 500 here: a blank failure made the admin screen sit on
    // "Loading error log…" forever with no explanation. Degrade to an
    // empty log + a visible warning instead.
    try {
      const [errors, total] = await Promise.all([listAiErrors(env.CONFIG_DB, limit), countAiErrors(env.CONFIG_DB)]);
      return json({ format: 'cgpa-pilot-admin-errors', total, errors });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return json({
        format: 'cgpa-pilot-admin-errors',
        total: 0,
        errors: [],
        warning: `The error log could not be read: ${detail.slice(0, 240)}`,
      });
    }
  }

  if (path === '/api/admin/diagnostics') {
    if (method !== 'GET') return json({ ok: false, error: 'method-not-allowed' }, 405);
    const guarded = await guardAdmin(req, env);
    if (guarded !== true) return guarded;
    const deep = url.searchParams.get('deep') === '1';
    type Check = { id: string; label: string; ok: boolean; detail: string; ms?: number };
    const checks: Check[] = [];
    checks.push({ id: 'worker', label: 'API Worker reachable', ok: true, detail: 'You are reading its answer right now.' });
    if (!env.CONFIG_DB) {
      checks.push({ id: 'd1', label: 'D1 database attached', ok: false, detail: 'The CONFIG_DB binding is missing on this deployment.' });
      return json({ format: 'cgpa-pilot-admin-diagnostics', at: new Date().toISOString(), deep, checks });
    }
    checks.push({ id: 'd1', label: 'D1 database attached', ok: true, detail: 'Binding present.' });
    let tablesOk = false;
    let tablesDetail = '';
    try {
      await ensureExtraTables(env.CONFIG_DB);
      await listAiErrors(env.CONFIG_DB, 1);
      tablesOk = true;
      tablesDetail = 'ai_settings, admin_drafts and ai_errors tables are reachable.';
    } catch (e) {
      tablesDetail = `Table check failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    checks.push({ id: 'tables', label: 'Configuration tables', ok: tablesOk, detail: tablesDetail });
    let adminCat: { version: number } | null = null;
    let published: { version: number } | null = null;
    try {
      const adminDoc = await readAdminCatalogDoc(env.CONFIG_DB);
      adminCat = adminDoc ? { version: adminDoc.version } : null;
      const pubMeta = await readPublishedMeta(env.CONFIG_DB);
      published = pubMeta ? { version: pubMeta.version } : null;
    } catch {
      /* reported below */
    }
    checks.push({
      id: 'catalog',
      label: 'Admin catalog stored',
      ok: adminCat !== null,
      detail: adminCat ? `Version ${adminCat.version} on the server.` : 'No admin catalog saved yet — Save & Publish once from the console.',
    });
    checks.push({
      id: 'published',
      label: 'Student config published',
      ok: published !== null,
      detail: published ? `Published version ${published.version} is live for students.` : 'Nothing published yet — students run on the bundled seed.',
    });

    // ── PUBLISH DRY-RUN: simulate the exact writes a "Save & Publish" will
    // perform, WITHOUT writing — validation + D1 value-size limits. This is
    // the check that must catch a publish 500 while it is still fixable. ──
    try {
      const storedDoc = await readAdminCatalogDoc(env.CONFIG_DB);
      if (!storedDoc) {
        checks.push({
          id: 'publish-path',
          label: 'Publish path (dry run)',
          ok: false,
          detail: 'No catalog stored yet — the first Save & Publish will be the first write; nothing to pre-check.',
        });
      } else {
        const validation = validateAdminCatalogForPublish(storedDoc.catalog as AdminCatalog);
        const cBytes = jsonByteLength(storedDoc.catalog);
        const dBytes = jsonByteLength(buildDistribution(storedDoc.catalog as AdminCatalog));
        const mb = (n: number) => (n / 1_000_000).toFixed(2);
        if (!validation.ok) {
          checks.push({
            id: 'publish-path',
            label: 'Publish path (dry run)',
            ok: false,
            detail: `The stored catalog would be REJECTED: ${validation.issues[0] ?? 'validation failed'}${validation.issues.length > 1 ? ` (+${validation.issues.length - 1} more)` : ''}.`,
          });
        } else if (cBytes < 0 || dBytes < 0) {
          checks.push({ id: 'publish-path', label: 'Publish path (dry run)', ok: false, detail: 'The stored catalog cannot be serialized to JSON — a publish would fail.' });
        } else if (Math.max(cBytes, dBytes) > D1_VALUE_SAFE_BYTES) {
          const top = largestAssetsSummary(catalogAssetList(storedDoc.catalog as AdminCatalog), 3);
          checks.push({
            id: 'publish-path',
            label: 'Publish path (dry run)',
            ok: false,
            detail: `Publish WOULD FAIL — the stored catalog is ${mb(Math.max(cBytes, dBytes))} MB as JSON (catalog ${mb(cBytes)} MB / derived ${mb(dBytes)} MB) against the ~2 MB database limit.${
              top ? ` Largest images: ${top}.` : ''
            } Shrink those images (or empty the Recycle bin), then publish.`,
          });
        } else {
          checks.push({
            id: 'publish-path',
            label: 'Publish path (dry run)',
            ok: true,
            detail: `Stored catalog v${storedDoc.version} validates and fits the database (catalog ${mb(cBytes)} MB / derived ${mb(dBytes)} MB, limit ~2 MB). A publish should succeed.`,
          });
        }
      }
    } catch (e) {
      checks.push({
        id: 'publish-path',
        label: 'Publish path (dry run)',
        ok: false,
        detail: `Dry run could not be completed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }

    // ── AI settings (read once, reused by the AI / student / provider checks) ──
    let s: AiSettings | null = null;
    let parsed: ParsedAi | null = null;
    try {
      const row = await readAiSettingsJson(env.CONFIG_DB);
      parsed = parseAiSettings(row?.settingsJson ?? null);
      s = aiSettingsForServing(parsed);
    } catch {
      /* below */
    }
    if (s) {
      const keys = s.providers.reduce((n, p) => n + (p.enabled ? p.keys.length : 0), 0);
      const providers = s.providers.filter((p) => p.enabled).length;
      const ready = parsed!.status === 'ok' ? publicAiStatus(s).ready : false;
      checks.push({
        id: 'ai',
        label: 'AI assistant',
        ok: s.enabled && ready && keys > 0,
        detail: !s.enabled
          ? 'OFF — students cannot see the assistant. Turn the Feature switch on.'
          : keys === 0
            ? 'ON but no usable API keys in any enabled provider.'
            : ready
              ? `ON · settings v${s.version} · ${providers} enabled provider(s) · ${keys} key(s) in the rotation pool.`
              : 'ON but not ready — check the providers/keys.',
      });
      // What the STUDENT actually experiences right now.
      checks.push({
        id: 'students',
        label: 'Student view',
        ok: s.enabled && ready,
        detail: !s.enabled
          ? 'Students see NO AI at all (feature switch is off).'
          : ready
            ? 'Students see the AI and it is ready to answer.'
            : 'Students see the AI, but it cannot answer yet (no usable provider/key).',
      });
      // Reachability of each enabled worker-mode provider endpoint.
      for (const p of s.providers.filter((p) => p.enabled && p.mode === 'worker')) {
        const probe = await probeProviderEndpoint(p);
        checks.push({
          id: `endpoint-${p.id}`,
          label: `Endpoint · ${p.label}`,
          ok: probe.ok,
          detail: `${probe.detail} · model “${p.model}”.`,
          ms: probe.ms,
        });
      }
      // Student error activity over the last 24 hours.
      try {
        const recent = await listAiErrors(env.CONFIG_DB, 500);
        const dayAgo = Date.now() - 86_400_000;
        const last24 = recent.filter((e) => Date.parse(e.ts) >= dayAgo);
        checks.push({
          id: 'errors-24h',
          label: 'Student errors (24 h)',
          ok: last24.length === 0,
          detail:
            last24.length === 0
              ? 'No student errors in the last 24 hours.'
              : `${last24.length} student error(s) in the last 24 h — latest: ${last24[0].provider ?? 'unknown provider'}${last24[0].status ? ` · HTTP ${last24[0].status}` : ''} · ${String(last24[0].detail ?? '').slice(0, 140)}`,
        });
      } catch {
        checks.push({ id: 'errors-24h', label: 'Student errors (24 h)', ok: false, detail: 'Could not read the error log.' });
      }
      // Deep mode: a REAL request with the first key of each provider.
      if (deep) {
        const withKeys = s.providers.filter((p) => p.enabled && p.mode === 'worker' && p.keys.length > 0);
        if (!withKeys.length) {
          checks.push({ id: 'key-none', label: 'Key probe', ok: false, detail: 'No worker-mode provider with a key to probe.' });
        }
        for (const p of withKeys) {
          const key = p.keys[0];
          checks.push({
            id: `key-${p.id}`,
            label: `Key probe · ${p.label}${key.label ? ` (${key.label})` : ''}`,
            ...(await probeAiKey(p, key)),
          });
        }
      }
    } else {
      checks.push({ id: 'ai', label: 'AI assistant', ok: false, detail: 'AI settings could not be read.' });
    }

    // PWA / OS identity: exactly what /app-icon and the manifest serve, and
    // why — the one thing an admin cannot see from the branding form.
    try {
      const icon = await resolvePublishedIcon(env);
      checks.push({
        id: 'pwa-icon',
        label: 'PWA / launcher icon',
        ok: !!icon.info,
        detail: icon.info
          ? `${icon.source} · ${icon.info.bytes.length} bytes of ${icon.info.mime} — installed PWAs and the browser tab follow it.`
          : `${icon.source} — the BUNDLED icon is being served instead. ${icon.problem ?? ''}`.trim(),
      });
    } catch {
      checks.push({ id: 'pwa-icon', label: 'PWA / launcher icon', ok: false, detail: 'Could not resolve the published identity icon.' });
    }

    return json({ format: 'cgpa-pilot-admin-diagnostics', at: new Date().toISOString(), deep, checks });
  }

  // Latest app version — powers the in-app "new version available" check for
  // clients that cannot self-update (Android APK / iOS). Best-effort: any
  // failure reports `ok:false` and the client stays silent.
  if (path === '/api/app/latest') {
    return handleAppLatest();
  }

  return json({ error: 'not-found', message: `Unknown API path: ${path}` }, 404);
}

/**
 * Ask a provider for the model ids this key can actually use.
 * Returns the ids (capped, sorted) or the provider's own failure message — the
 * admin screen shows whichever it gets, because "which model is live?" is a
 * question only the provider can answer.
 */
async function listProviderModels(
  fetchImpl: typeof fetch,
  provider: AiProvider,
  key: string | null
): Promise<{ ok: boolean; models: string[]; status: number; message?: string; note?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const headers: Record<string, string> = {};
    if (key) {
      if (provider.type === 'anthropic') headers['x-api-key'] = key;
      else headers.authorization = `Bearer ${key}`;
    }
    if (provider.type === 'anthropic') headers['anthropic-version'] = '2023-06-01';
    const url = aiModelsEndpoint(provider.baseUrl, provider.type);
    const res = await fetchImpl(url, { method: 'GET', signal: ctrl.signal, headers });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 240);
      } catch {
        detail = '';
      }
      return {
        ok: false,
        models: [],
        status: res.status,
        message:
          res.status === 401 || res.status === 403
            ? `The provider rejected this key (HTTP ${res.status}) — Test the key first.`
            : `The provider did not answer its model list (HTTP ${res.status}). Check the base URL; you can still type a model id.`,
        note: detail || undefined,
      };
    }
    const doc = (await res.json()) as { data?: unknown[] } | unknown[];
    const arr = Array.isArray(doc) ? doc : (doc?.data ?? []);
    const models = Array.from(
      new Set(
        (Array.isArray(arr) ? arr : [])
          .map((m) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : m))
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      )
    )
      .sort()
      .slice(0, 400);
    return {
      ok: true,
      models,
      status: 200,
      note: models.length ? `${models.length} model(s) this account can use` : 'The provider answered with no model ids.',
    };
  } catch (e) {
    return { ok: false, models: [], status: 0, message: `Could not reach the provider: ${e instanceof Error ? e.message : 'network error'}.` };
  } finally {
    clearTimeout(timer);
  }
}

/** Test hook: reset the AI runtime (key rotation + rate-limit windows). */
/**
 * Lightweight reachability probe for a provider endpoint. A 200/4xx means the
 * network path is alive (a 401/403 specifically means the KEY was rejected);
 * a 5xx or a network failure means the endpoint itself is the problem.
 */
async function probeProviderEndpoint(p: AiProvider): Promise<{ ok: boolean; detail: string; ms: number }> {
  const key = p.keys[0]?.value;
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const headers: Record<string, string> = {};
    // Same normalization as the chat call, so the probe can never report a
    // bogus "endpoint problem" for a base URL the chat path handles fine.
    let url: string;
    if (p.type === 'anthropic') {
      url = aiModelsEndpoint(p.baseUrl, 'anthropic');
      if (key) headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      url = aiModelsEndpoint(p.baseUrl, 'openai-compatible');
      if (key) headers.authorization = `Bearer ${key}`;
    }
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal, headers });
    const ms = Date.now() - t0;
    if (res.status === 200) {
      let n = 0;
      try {
        const d = (await res.json()) as { data?: unknown[] } | unknown[];
        const arr = Array.isArray(d) ? d : (d as { data?: unknown[] } | null)?.data;
        n = Array.isArray(arr) ? arr.length : 0;
      } catch {
        n = 0;
      }
      return { ok: true, detail: `Reachable in ${ms} ms${n ? ` · lists ${n} model(s)` : ''}`, ms };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, detail: `Endpoint reachable (${ms} ms) but the key was REJECTED (HTTP ${res.status}).`, ms };
    }
    if (res.status >= 400 && res.status < 500) {
      return { ok: true, detail: `Reachable in ${ms} ms (HTTP ${res.status} on the probe path — expected).`, ms };
    }
    return { ok: false, detail: `Endpoint answered HTTP ${res.status} in ${ms} ms — the provider is having trouble.`, ms };
  } catch (e) {
    const ms = Date.now() - t0;
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, detail: `Unreachable after ${ms} ms — ${/abort|timeout/i.test(msg) ? 'timed out' : msg.slice(0, 120)}`, ms };
  } finally {
    clearTimeout(timer);
  }
}

/** Deep check: a REAL minimal chat request with one key (costs a few tokens). */
async function probeAiKey(p: AiProvider, key: AiKey): Promise<{ ok: boolean; detail: string; ms: number }> {
  const t0 = Date.now();
  try {
    const r = await testAiKey(fetch, p, key, 'You are a connectivity probe.');
    const ms = r.ms ?? Date.now() - t0;
    if (r.ok) return { ok: true, detail: `Key works — answered in ${ms} ms.`, ms };
    return { ok: false, detail: `${r.message}${r.detail ? ` · ${r.detail}` : ''} (${ms} ms)`, ms };
  } catch (e) {
    const ms = Date.now() - t0;
    return { ok: false, detail: `Probe failed after ${ms} ms — ${e instanceof Error ? e.message : String(e)}`, ms };
  }
}

export function __resetAi(): void {
  __resetAiRuntime();
}

/** Repo that CI publishes the release (APK + desktop + latest.yml) to. */
const APP_REPO = 'g2code33/CGPA-pilot';
const LATEST_TTL_MS = 5 * 60 * 1000; // 5-minute in-isolate cache
let latestCache: { at: number; value: string | null; url: string | null } | null = null;

async function handleAppLatest(): Promise<Response> {
  if (latestCache && Date.now() - latestCache.at < LATEST_TTL_MS) {
    const { value, url } = latestCache;
    return value
      ? json({ ok: true, format: 'cgpa-pilot-app-latest', version: value, url })
      : json({ ok: false, format: 'cgpa-pilot-app-latest', error: 'unavailable' });
  }
  let value: string | null = null;
  let url: string | null = null;
  try {
    const res = await fetch(`https://api.github.com/repos/${APP_REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
    });
    if (res.ok) {
      const doc = (await res.json()) as { tag_name?: string; html_url?: string };
      const tag = (doc.tag_name ?? '').replace(/^v/, '');
      if (/^\d+\.\d+\.\d+$/.test(tag)) {
        value = tag;
        url = doc.html_url ?? null;
      }
    }
  } catch {
    /* offline / rate-limited / network error → unavailable */
  }
  latestCache = { at: Date.now(), value, url };
  return value
    ? json({ ok: true, format: 'cgpa-pilot-app-latest', version: value, url })
    : json({ ok: false, format: 'cgpa-pilot-app-latest', error: 'unavailable' });
}

/** Test hook: clear the latest-version cache between assertions. */
export function __resetLatestAppVersionCache(): void {
  latestCache = null;
}

// ── PWA identity (dynamic manifest + app icon) ───────────────────────────
// The app logo the admin sets must be reflected EVERYWHERE the app identity
// appears — including the browser tab icon and the installed PWA icon (the
// desktop shortcut / standalone window). Those come from the manifest + an
// icon file, so both are served from the PUBLISHED catalog: the admin's logo
// when set, the bundled icon-512.png otherwise.

/** The published catalog's appearance block (null until first publish). */
async function publishedAppearance(
  env: Env
): Promise<{ logo?: string; appIcon?: { image?: string }; appName?: string; tagline?: string } | null> {
  if (!env.CONFIG_DB) return null;
  try {
    const doc = await readPublished(env.CONFIG_DB);
    return (doc?.payload.appearance as
      | { logo?: string; appIcon?: { image?: string }; appName?: string; tagline?: string }
      | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * Short content hash of the logo bytes, appended to the manifest icon URL as
 * `?v=…`. Whenever the admin changes the app logo the manifest itself
 * changes, so browsers re-download the icon — Chrome/iOS otherwise keep the
 * first PWA icon they ever installed, forever.
 */
async function iconVersion(bytes: Uint8Array): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest).slice(0, 8))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }
}

/**
 * The admin's identity icon, read from the PUBLISHED catalog (never the
 * admin draft: this is what students and any installed PWA must agree on),
 * WITH THE REASON it could not be used.
 *
 * Before this, every failure path fell through to the bundled icon in silence —
 * so "the PWA still shows the OLD logo" was undiagnosable from the console:
 * an `asset:` reference with no R2 binding, a deleted object, a value that is
 * neither data: nor asset:, or simply no appearance in the published document.
 * Each one now names itself, in the response header and in admin diagnostics.
 */
/** The published appearance block, with the identity icon resolved from it. */
async function resolvePublishedIcon(env: Env): Promise<{
  info: { mime: string; bytes: Uint8Array } | null;
  /** Which source the served bytes (or the fallback) came from. */
  source: string;
  /** Why the admin's own image could not be used, when it could not. */
  problem?: string;
  /** The same appearance the icon came from — the manifest also reads name/tagline. */
  appearance: Awaited<ReturnType<typeof publishedAppearance>>;
}> {
  const appearance = await publishedAppearance(env);
  const rawLogo = appearance?.logo;
  const rawIcon = appearance?.appIcon?.image;
  const fromLogo = await readImageValue(rawLogo, env.R2_ASSETS);
  const info = fromLogo ?? (await readImageValue(rawIcon, env.R2_ASSETS));
  if (info) {
    return {
      info,
      appearance,
      source: rawLogo && fromLogo ? 'published:appearance.logo' : 'published:appearance.appIcon.image',
    };
  }
  if (!appearance) {
    return { info: null, appearance, source: 'bundled:no-appearance-published', problem: 'The published configuration has no appearance block - no app logo has been published yet.' };
  }
  const refs = [rawLogo, rawIcon].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (!refs.length) {
    return {
      info: null,
      appearance,
      source: 'bundled:nothing-set',
      problem: 'Neither an App logo nor an App icon image is set, so the bundled icon is the correct answer.',
    };
  }
  const assetRef = refs.find((v) => v.startsWith('asset:'));
  if (assetRef && !env.R2_ASSETS) {
    return {
      info: null,
      appearance,
      source: 'bundled:r2-unbound',
      problem: `The published logo points at R2 (${assetRef.slice(0, 48)}) but this Worker deployment has NO R2_ASSETS binding, so the bytes cannot be read. Bind the bucket in wrangler.toml / the worker settings, or re-upload the logo.`,
    };
  }
  if (!refs.some((v) => v.startsWith('data:') || v.startsWith('asset:'))) {
    return {
      info: null,
      appearance,
      source: 'bundled:bad-value',
      problem: `The published logo value is neither a data URL nor an asset reference (${refs[0].slice(0, 48)}…), so it cannot be embedded. Re-upload it in Icons & branding.`,
    };
  }
  return {
    info: null,
    appearance,
    source: 'bundled:unreadable',
    problem: 'The published logo could not be read - the R2 object is missing or empty. Re-upload it in Icons & branding.',
  };
}

async function handlePwaIdentity(url: URL, req: Request, env: Env): Promise<Response> {
  // Since v1.0.20 the logo is an `asset:<key>` reference into R2 (older
  // publishes carry the inline data URL). Both resolve above; a value that
  // resolves to nothing falls back to the bundled icon below — never a 404 in
  // front of the manifest — and says why in x-cgpa-icon-source.
  const resolved = await resolvePublishedIcon(env);
  const logoInfo = resolved.info;
  const appearance = resolved.appearance;
  // Header values must be ASCII — a note with an em dash or an ellipsis makes
  // `new Response(…, { headers })` THROW, which would turn the diagnostic
  // itself into a 500 in front of the manifest (the PWA icon failing BECAUSE
  // we tried to explain the icon is exactly the wrong trade).
  const headerSafe = (text: string) => text.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  const iconHeaders = {
    'x-cgpa-icon-source': resolved.source,
    'x-cgpa-icon-note': headerSafe(resolved.problem ?? 'ok').slice(0, 200),
  };

  if (url.pathname === '/app-icon') {
    if (logoInfo) {
      // Cache-busted by the manifest's ?v=<logo-hash>, so it may be
      // cached aggressively — the URL changes whenever the logo changes.
      return new Response(logoInfo.bytes, {
        status: 200,
        headers: {
          'content-type': logoInfo.mime,
          'cache-control': 'public, max-age=31536000, immutable',
          ...iconHeaders,
        },
      });
    }
    // No custom logo → the bundled default icon (static asset).
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(new Request(new URL('icon-512.png', url.href).href));
      return new Response(res.body, {
        status: res.ok ? 200 : 404,
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=300', ...iconHeaders },
      });
    }
    // No assets binding to fall back on either — still answer with the reason.
    return new Response(null, { status: 404, headers: iconHeaders });
  }

  // manifest.webmanifest — app name follows the admin branding, and the
  // icons point at /app-icon (admin logo, cache-busted with a hash of the
  // logo bytes) or the bundled default.
  const appName = appearance?.appName?.trim() || 'CGPA Pilot';
  const logoVer = logoInfo ? await iconVersion(logoInfo.bytes) : null;
  const manifest = {
    name: appearance?.appName?.trim()
      ? `${appName} — Navigate Your Academic Future`
      : 'CGPA Pilot — Navigate Your Academic Future',
    short_name: appName,
    description:
      appearance?.tagline?.trim() ||
      'Offline-first CGPA calculator, target planner and flight-path tool. No account, no tracking, nothing stored.',
    start_url: './',
    scope: './',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#eef2f7',
    theme_color: '#4f46e5',
    icons: logoInfo && logoVer
      ? [
          { src: `/app-icon?v=${logoVer}`, sizes: 'any', type: logoInfo.mime, purpose: 'any' },
          { src: `/app-icon?v=${logoVer}`, sizes: 'any', type: logoInfo.mime, purpose: 'maskable' },
        ]
      : [
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
  };
  return new Response(JSON.stringify(manifest), {
    status: 200,
    headers: {
      'content-type': 'application/manifest+json; charset=utf-8',
      'cache-control': 'no-store',
      ...iconHeaders,
    },
  });
}

// ── Handler ───────────────────────────────────────────────────────────────

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return json({ error: 'bad-url' }, 400);
    }

    // CORS preflight for the API (the app is same-origin by default; this
    // keeps separate-origin dev setups and mobile webviews working).
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: { ...CORS } });
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(req, url, env);
      } catch {
        return json({ ok: false, error: 'internal', message: 'Unexpected server error.' }, 500);
      }
    }

    // PWA identity: dynamic manifest + app icon (admin branding).
    if (url.pathname === '/manifest.webmanifest' || url.pathname === '/app-icon') {
      try {
        return await handlePwaIdentity(url, req, env);
      } catch {
        return json({ ok: false, error: 'internal', message: 'Unexpected server error.' }, 500);
      }
    }

    // Static site (student + admin) when the Worker hosts the assets.
    if (env.ASSETS) return env.ASSETS.fetch(req);

    return json({ error: 'not-found', message: 'This Worker serves the configuration API only.' }, 404);
  },
} as const;
