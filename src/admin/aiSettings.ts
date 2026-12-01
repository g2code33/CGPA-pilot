// ─────────────────────────────────────────────────────────────────────────
// aiSettings — the admin-managed AI assistant configuration.
//
// PURE (no DOM, no storage, no network) so it is shared by:
//   • the admin console (the AI Settings view + its API client)
//   • the Cloudflare Worker (validates + stores the document, and runs the
//     key pool / provider calls for the student chat endpoint)
//
// SECURITY MODEL:
//   • The document (including API KEYS) lives ONLY on the Worker (D1 table
//     `ai_settings`). It is NEVER part of the published student config —
//     students can only ever read the PUBLIC /api/ai/status (labels + flags,
//     no keys) and POST /api/ai/chat.
//   • EXCEPTION: a provider can run in `direct` mode (local setups such as
//     Ollama / LM Studio that only the student's own machine can reach). In
//     direct mode the public status MUST include that provider's key so the
//     client can call the local endpoint itself — the admin chooses this
//     knowingly, and it applies to direct-mode providers only.
// ─────────────────────────────────────────────────────────────────────────

/** How the client reaches the provider. */
export type AiProviderMode =
  | 'worker' // Worker proxies the call; keys stay server-side (default)
  | 'direct'; // the client calls the provider itself (local endpoints)

export type AiProviderType = 'openai-compatible' | 'anthropic';

/** One API key inside a provider's pool. */
export interface AiKey {
  id: string;
  /** Admin label (e.g. "nim-key-1") — shown in the console, never to students. */
  label: string;
  /** The secret itself. Only ever returned to authenticated admin clients. */
  value: string;
}

export interface AiProvider {
  id: string;
  /** Preset id — drives the console's quick-pick (base URL + model hints). */
  preset: AiPresetId;
  /** Display label (e.g. "NVIDIA NIM (free)"). */
  label: string;
  type: AiProviderType;
  mode: AiProviderMode;
  /** OpenAI-compatible base URL (…/v1) or, for anthropic, the API root. */
  baseUrl: string;
  /** Model id sent to the provider (e.g. "meta/llama-3.3-70b-instruct"). */
  model: string;
  /** The key pool — the Worker rotates across these for many users. */
  keys: AiKey[];
  enabled: boolean;
}

/** The full AI configuration document (single row in D1 `ai_settings`). */
/**
 * A key the admin removed. Deleting a key is the one edit students feel
 * instantly, and it is also the one an admin can regret — so a removal moves
 * the key to the Recycle bin (restore or delete forever) instead of vanishing.
 * It lives in the SAME server-side document as the live pool, never in the
 * published student config, so it survives a refresh like the keys do.
 */
export interface AiKeyTrashEntry {
  id: string;
  /** The provider the key belonged to — restore needs that host to still exist. */
  providerId: string;
  providerLabel: string;
  label: string;
  value: string;
  deletedAt: string;
}

/** How long a deleted key waits in the bin (entries older than this are dropped). */
export const AI_KEY_TRASH_TTL_DAYS = 30;
/** Never let the bin grow without bound inside the settings document. */
export const AI_KEY_TRASH_LIMIT = 40;

export interface AiSettings {
  format: 'cgpa-pilot-ai-settings';
  /** Bumped on every admin save (monotonic, informational). */
  version: number;
  /** Master switch: off = the AI section is hidden from students. */
  enabled: boolean;
  /** The assistant's display name in the student app. */
  label: string;
  /** Privacy notice shown in the student AI screen (empty = built-in text). */
  notice: string;
  /** Persona + instructions the admin can tune. */
  systemPrompt: string;
  /** Sampling temperature, 0–2. */
  temperature: number;
  /** Max tokens per answer, 64–4096. */
  maxTokens: number;
  /** Rate limit: max chat messages per client IP per hour (1–500). */
  maxMessagesPerHour: number;
  /** When true the student's in-memory tool data is included as context. */
  sendContext: boolean;
  /** Provider id used when the client does not pick one (null = first). */
  defaultProviderId: string | null;
  providers: AiProvider[];
  /** Deleted keys, newest first — see AiKeyTrashEntry. */
  keyTrash: AiKeyTrashEntry[];
  updatedAt: string | null;
}

export type AiPresetId =
  | 'nvidia'
  | 'google'
  | 'groq'
  | 'cerebras'
  | 'mistral'
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'custom';

export interface AiPreset {
  id: AiPresetId;
  label: string;
  type: AiProviderType;
  /** Pre-filled base URL (always editable in the console). */
  baseUrl: string;
  /** A sensible free-tier (or common) model to start from (editable). */
  defaultModel: string;
  /** Shown in the console so the admin knows the cost profile. */
  freeTier: boolean;
  /** True for presets that only the student's own machine can host. */
  local?: boolean;
}

/**
 * Known providers — "accepts all AI set-ups": every preset is ultimately an
 * OpenAI-compatible (or Anthropic) endpoint, and `custom` covers anything
 * else (vLLM, LM Studio, Azure-compatible gateways, self-hosted, …).
 */
export const AI_PRESETS: AiPreset[] = [
  {
    id: 'nvidia',
    label: 'NVIDIA NIM (free)',
    type: 'openai-compatible',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    // This provider retires hosted model ids every few weeks (meta/llama-3.3-70b-instruct
    // and meta/llama-3.2-11b-vision-instruct both now answer HTTP 410 "end of life"), so
    // the value below is only a STARTING POINT: the AI screen's "Live models" list is the
    // authority, and a preset that no longer answers is reported, not trusted.
    defaultModel: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    freeTier: true,
  },
  {
    id: 'google',
    label: 'Google AI Studio · Gemini (free)',
    type: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.0-flash',
    freeTier: true,
  },
  {
    id: 'groq',
    label: 'Groq (free)',
    type: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    freeTier: true,
  },
  {
    id: 'cerebras',
    label: 'Cerebras (free)',
    type: 'openai-compatible',
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultModel: 'llama3.3-70b',
    freeTier: true,
  },
  {
    id: 'mistral',
    label: 'Mistral La Plateforme (free tier)',
    type: 'openai-compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    freeTier: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (has :free models)',
    type: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    freeTier: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    type: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    freeTier: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    type: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-3-5-haiku-latest',
    freeTier: false,
  },
  {
    id: 'ollama',
    label: 'Local · Ollama (free, on the student’s device)',
    type: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.1',
    freeTier: true,
    local: true,
  },
  {
    id: 'custom',
    label: 'Custom (any OpenAI-compatible endpoint)',
    type: 'openai-compatible',
    baseUrl: '',
    defaultModel: '',
    freeTier: false,
  },
];

export function aiPreset(id: AiPresetId): AiPreset {
  return AI_PRESETS.find((p) => p.id === id) ?? AI_PRESETS[AI_PRESETS.length - 1];
}

// ── Endpoint building (ONE rule, shared by the Worker, the student client
//    and the admin diagnostics — so "Test" always predicts the real call) ──
//
// An admin pastes a base URL copied from wherever the provider documents its
// SDK, so the same field legitimately carries `https://api.openai.com/v1`,
// `https://api.anthropic.com`, `https://…/v1beta/openai` or even a FULL
// endpoint (`…/v1/chat/completions`). Every one of those shapes used to be a
// coin flip: the Anthropic branch appended `/v1/messages` to a base that
// already ended in `/v1` (→ `POST …/v1/v1/messages`, HTTP 404), and a pasted
// full endpoint doubled up (`…/chat/completions/chat/completions`, also 404).
// A 404 from a wrong path looks EXACTLY like a bad key from the admin's
// chair — "my API keys are not working" — while the key is fine. So the path
// is normalized here, once, instead of being guessed at each call site.

/** Trim whitespace + trailing slashes so paths can be appended safely. */
function aiBaseOnly(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/**
 * Drop a pasted endpoint suffix. NVIDIA/model-hub pages print the WHOLE call
 * URL (`https://integrate.api.nvidia.com/v1/chat/completions`) into a field
 * labelled "Base URL", and narrow phone inputs truncate it to
 * `…/v1/chat/` — so `/chat`, `/completions` and `/messages` all count as a
 * suffix, not part of the base.
 */
function aiStripEndpointSuffix(base: string): string {
  return base.replace(/\/(?:chat(?:\/completions)?|completions|messages)$/i, '').replace(/\/+$/, '');
}

/** For Anthropic, the API ROOT is the base — a trailing `/v1` belongs to the path. */
function aiAnthropicRoot(base: string): string {
  return base.replace(/\/v1$/i, '').replace(/\/+$/, '');
}

/** The chat endpoint for a provider (`type` picks the wire protocol). */
export function aiChatEndpoint(baseUrl: string, type: AiProviderType): string {
  const base = aiStripEndpointSuffix(aiBaseOnly(baseUrl));
  return type === 'anthropic' ? `${aiAnthropicRoot(base)}/v1/messages` : `${base}/chat/completions`;
}

/** The model-list endpoint used by the admin endpoint probe (never 404s on a double `/v1`). */
export function aiModelsEndpoint(baseUrl: string, type: AiProviderType): string {
  const base = aiStripEndpointSuffix(aiBaseOnly(baseUrl));
  return type === 'anthropic' ? `${aiAnthropicRoot(base)}/v1/models` : `${base}/models`;
}

export const DEFAULT_AI_SYSTEM_PROMPT =
  'You are the built-in assistant of CGPA Pilot, an offline-first academic ' +
  'planning app for university students. A student has asked you a question. ' +
  'Answer precisely, concisely (a few short paragraphs or a tight list), in ' +
  'plain language a student can act on. When a STUDENT CONTEXT block is ' +
  'provided it holds the student’s CURRENT live data from the app tools ' +
  '(results, semesters, target, planned credits) — use it to answer about ' +
  'their actual position, and prefer its numbers over anything else. Never ' +
  'invent grades or results that are not in the context. When a STUDENT DOSSIER ' +
  'block is present, its figures are the app’s own computed results: use them ' +
  'exactly as written and never do your own arithmetic, re-check, or ' +
  'self-correction on screen — for a “what if” question, read the matching ' +
  'WHAT-IF LADDER row instead of projecting your own; if a number is not in the ' +
  'dossier, say which tool holds it. Never soften the dossier’s verdict. When the context is ' +
  'empty or missing, say what they should fill in (My results, Target, Next ' +
  'Semester) so you can answer with their real numbers. You are a planning ' +
  'aid, not an academic record or an official university source.';

export const DEFAULT_AI_LABEL = 'CGPA Pilot AI';

/** A fresh, safe configuration (feature off, no keys, sensible limits). */
export function defaultAiSettings(): AiSettings {
  return {
    format: 'cgpa-pilot-ai-settings',
    version: 0,
    enabled: false,
    label: DEFAULT_AI_LABEL,
    notice:
      'When you ask the AI a question, your current tool data — your CGPA, the ' +
      'courses and grades you entered, your target, and the plan this app ' +
      'computed for the credits you still have — is sent to the AI provider ' +
      'configured by your administrator, only for that question. It is not ' +
      'stored by the app.',
    systemPrompt: DEFAULT_AI_SYSTEM_PROMPT,
    temperature: 0.4,
    maxTokens: 700,
    maxMessagesPerHour: 20,
    sendContext: true,
    defaultProviderId: null,
    providers: [],
    keyTrash: [],
    updatedAt: null,
  };
}

// ── Validation (shared: admin client pre-flight + Worker storage gate) ────

export interface AiValidation {
  ok: boolean;
  issues: string[];
  /** The document with safe defaults applied to missing fields. */
  normalized: AiSettings;
}

export function validateAiSettings(raw: unknown): AiValidation {
  const issues: string[] = [];
  const base = defaultAiSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: ['AI settings must be a JSON object.'], normalized: base };
  }
  const r = raw as Record<string, unknown>;
  const s: AiSettings = { ...base, ...sanitizeCore(r), providers: [] };

  if (r.version != null && (typeof r.version !== 'number' || !Number.isFinite(r.version))) {
    issues.push('version must be a number.');
  }
  s.version = typeof r.version === 'number' && Number.isFinite(r.version) ? Math.max(0, Math.floor(r.version)) : base.version;

  if (s.systemPrompt.length > 4000) issues.push('System prompt is too long (max 4000 characters).');
  if (s.label.length > 40) issues.push('AI label is too long (max 40 characters).');
  if (s.notice.length > 1000) issues.push('Privacy notice is too long (max 1000 characters).');
  if (r.providers != null && !Array.isArray(r.providers)) issues.push('providers must be an array.');

  const seenProviderIds = new Set<string>();
  for (const p of Array.isArray(r.providers) ? (r.providers as unknown[]) : []) {
    const prov = sanitizeProvider(p);
    if (!prov) {
      // sanitizeProvider returns null for a non-object entry or a base URL that
      // is not http(s). Silently dropping a whole provider is how "I added the
      // keys and they disappeared" happens: the save succeeds, the keys are
      // gone, and nothing on screen explains it.
      const raw = p && typeof p === 'object' ? (p as Record<string, unknown>) : null;
      const label = typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : 'Unnamed provider';
      const base = typeof raw?.baseUrl === 'string' ? raw.baseUrl.trim() : '';
      issues.push(
        `Provider “${label}” cannot be saved${base ? ` — its base URL “${base.slice(0, 60)}” must start with http:// or https://` : ' — it has no usable base URL'}.`
      );
      continue;
    }
    // Keys are deduped by value inside sanitizeProvider; a dropped key must be
    // named here, never swallowed.
    const rawKeys = Array.isArray((p as Record<string, unknown>).keys) ? (p as { keys: unknown[] }).keys.length : 0;
    if (prov.keys.length < rawKeys) {
      issues.push(
        `Provider “${prov.label}”: ${rawKeys - prov.keys.length} of ${rawKeys} key(s) were rejected — each key needs a value, and two keys in one provider cannot hold the same value.`
      );
    }
    if (seenProviderIds.has(prov.id)) {
      issues.push(`Provider “${prov.label}” has a duplicate id.`);
      continue;
    }
    seenProviderIds.add(prov.id);
    // An enabled provider with no base URL can never answer — saving it
    // produced a stored document that LOOKED configured while every request
    // died on a relative URL. Fail the save with the reason instead.
    if (prov.enabled && !prov.baseUrl) {
      issues.push(`Provider “${prov.label}” needs a base URL (e.g. https://api.openai.com/v1) before it can be enabled.`);
    }
    if (prov.enabled && prov.mode === 'worker' && !prov.keys.length) {
      issues.push(`Warning: provider “${prov.label}” is enabled but has no API keys — students will see “being set up”.`);
    }
    s.providers.push(prov);
  }

  // Not a hard error: an enabled feature with no keys simply reports
  // “being set up” to students — but flag it so the admin notices.
  if (s.enabled && !s.providers.some((p) => p.enabled && (p.mode === 'direct' || p.keys.length > 0))) {
    issues.push('Warning: AI is enabled but has no usable provider/keys yet — students will see “being set up”.');
  }

  if (s.defaultProviderId && !s.providers.some((p) => p.id === s.defaultProviderId)) {
    // Auto-corrected (below), so this is a heads-up, not a hard error.
    issues.push('Warning: the default provider no longer exists — the first usable provider will be used instead.');
    s.defaultProviderId = null;
  }

  // ok = no HARD errors (warnings are savable — they only flag the admin).
  return { ok: !issues.some((i) => !i.startsWith('Warning:')), issues, normalized: s };
}

function sanitizeCore(r: Record<string, unknown>): Omit<AiSettings, 'providers'> {
  const base = defaultAiSettings();
  const num = (v: unknown, fallback: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  const str = (v: unknown, fallback: string): string =>
    typeof v === 'string' ? v : fallback;
  return {
    format: 'cgpa-pilot-ai-settings',
    version: base.version,
    enabled: r.enabled === true,
    label: str(r.label, base.label).slice(0, 40) || base.label,
    notice: str(r.notice, base.notice).slice(0, 1000),
    systemPrompt: str(r.systemPrompt, base.systemPrompt).slice(0, 4000) || base.systemPrompt,
    temperature: num(r.temperature, base.temperature, 0, 2),
    maxTokens: num(r.maxTokens, base.maxTokens, 64, 4096),
    maxMessagesPerHour: num(r.maxMessagesPerHour, base.maxMessagesPerHour, 1, 500),
    sendContext: r.sendContext !== false,
    defaultProviderId: typeof r.defaultProviderId === 'string' ? r.defaultProviderId : null,
    keyTrash: sanitizeKeyTrash(r.keyTrash),
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
  };
}

/**
 * Read the recycle bin back defensively: a corrupt or hand-edited entry must not
 * be able to smuggle a malformed key into a provider on restore, and the bin is
 * capped so a long-lived settings document cannot grow without limit. Entries
 * older than AI_KEY_TRASH_TTL_DAYS are dropped on the next write.
 */
export function sanitizeKeyTrash(raw: unknown): AiKeyTrashEntry[] {
  if (!Array.isArray(raw)) return [];
  const cut = Date.now() - AI_KEY_TRASH_TTL_DAYS * 24 * 60 * 60 * 1000;
  const out: AiKeyTrashEntry[] = [];
  const seen = new Set<string>();
  for (const e of raw as unknown[]) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const o = e as Record<string, unknown>;
    const value = typeof o.value === 'string' ? o.value.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const deletedAt = typeof o.deletedAt === 'string' ? o.deletedAt : '';
    if (deletedAt) {
      const t = Date.parse(deletedAt);
      if (Number.isFinite(t) && t < cut) continue; // expired — truly gone
    }
    out.push({
      id: typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 40) : `bin-${Math.random().toString(36).slice(2, 8)}`,
      providerId: typeof o.providerId === 'string' ? o.providerId.slice(0, 40) : '',
      providerLabel: typeof o.providerLabel === 'string' ? o.providerLabel.slice(0, 60) : '',
      label: typeof o.label === 'string' ? o.label.slice(0, 40) : '',
      value,
      deletedAt: deletedAt || new Date().toISOString(),
    });
    if (out.length >= AI_KEY_TRASH_LIMIT) break;
  }
  return out;
}

export function sanitizeProvider(p: unknown): AiProvider | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const o = p as Record<string, unknown>;
  const preset = AI_PRESETS.some((x) => x.id === o.preset) ? (o.preset as AiPresetId) : 'custom';
  const presetDef = aiPreset(preset);
  const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 40) : `prov-${Math.random().toString(36).slice(2, 8)}`;
  const baseUrl = typeof o.baseUrl === 'string' ? o.baseUrl.trim().replace(/\/+$/, '') : presetDef.baseUrl;
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) return null;
  const keys: AiKey[] = [];
  const seenKeys = new Set<string>();
  for (const k of Array.isArray(o.keys) ? (o.keys as unknown[]) : []) {
    if (!k || typeof k !== 'object') continue;
    const ko = k as Record<string, unknown>;
    const value = typeof ko.value === 'string' ? ko.value.trim() : '';
    if (!value || seenKeys.has(value)) continue;
    seenKeys.add(value);
    keys.push({
      id: typeof ko.id === 'string' && ko.id.trim() ? ko.id.trim().slice(0, 40) : `key-${Math.random().toString(36).slice(2, 8)}`,
      label: typeof ko.label === 'string' ? ko.label.slice(0, 40) : '',
      value,
    });
  }
  return {
    id,
    preset,
    label: (typeof o.label === 'string' && o.label.trim() ? o.label.trim() : presetDef.label).slice(0, 60),
    type: o.type === 'anthropic' ? 'anthropic' : 'openai-compatible',
    mode: o.mode === 'direct' ? 'direct' : 'worker',
    baseUrl,
    model: typeof o.model === 'string' ? o.model.trim().slice(0, 120) : presetDef.defaultModel,
    keys,
    enabled: o.enabled !== false,
  };
}

// ── The key recycle bin (pure moves on the document — no I/O) ─────────────

/**
 * Take one key out of a provider and put it in the bin. Returns the next
 * document plus whether that was the provider's LAST key — the caller must warn
 * about that loudly, because an enabled provider with no keys means students
 * immediately stop getting answers.
 */
export function moveKeyToTrash(
  s: AiSettings,
  providerId: string,
  keyId: string
): { settings: AiSettings; entry: AiKeyTrashEntry | null; lastKey: boolean } {
  const provider = s.providers.find((p) => p.id === providerId);
  const key = provider?.keys.find((k) => k.id === keyId);
  if (!provider || !key) return { settings: s, entry: null, lastKey: false };
  const entry: AiKeyTrashEntry = {
    id: `bin-${Math.random().toString(36).slice(2, 8)}`,
    providerId: provider.id,
    providerLabel: provider.label,
    label: key.label,
    value: key.value,
    deletedAt: new Date().toISOString(),
  };
  return {
    settings: {
      ...s,
      providers: s.providers.map((p) =>
        p.id === providerId ? { ...p, keys: p.keys.filter((k) => k.id !== keyId) } : p
      ),
      keyTrash: [entry, ...(s.keyTrash ?? [])].slice(0, AI_KEY_TRASH_LIMIT),
    },
    entry,
    lastKey: provider.keys.length === 1,
  };
}

/**
 * Move EVERY key of a provider to the bin (used when a provider is removed, so
 * "remove provider" can never quietly destroy the only copy of a key).
 */
export function moveProviderKeysToTrash(s: AiSettings, providerId: string): AiSettings {
  const provider = s.providers.find((p) => p.id === providerId);
  if (!provider || provider.keys.length === 0) return s;
  const stamp = new Date().toISOString();
  const entries: AiKeyTrashEntry[] = provider.keys.map((k) => ({
    id: `bin-${Math.random().toString(36).slice(2, 8)}`,
    providerId: provider.id,
    providerLabel: provider.label,
    label: k.label,
    value: k.value,
    deletedAt: stamp,
  }));
  return {
    ...s,
    providers: s.providers.map((p) => (p.id === providerId ? { ...p, keys: [] } : p)),
    keyTrash: [...entries, ...(s.keyTrash ?? [])].slice(0, AI_KEY_TRASH_LIMIT),
  };
}

export type AiTrashRestore =
  | { ok: true; settings: AiSettings; providerLabel: string; reactivated: boolean }
  | { ok: false; reason: string };

/**
 * Put a binned key back into its provider. If that provider is gone the key
 * cannot be restored on its own — say so instead of inventing an endpoint, and
 * leave the entry in the bin for permanent deletion.
 */
export function restoreTrashedKey(s: AiSettings, entryId: string): AiTrashRestore {
  const entry = (s.keyTrash ?? []).find((e) => e.id === entryId);
  if (!entry) return { ok: false, reason: 'That entry is no longer in the recycle bin.' };
  const host = s.providers.find((p) => p.id === entry.providerId);
  if (!host) {
    return {
      ok: false,
      reason: `“${entry.providerLabel || 'that provider'}” no longer exists, so this key has nothing to attach to. Add the provider again, or delete the key forever.`,
    };
  }
  if (host.keys.some((k) => k.value === entry.value)) {
    return {
      ok: true,
      providerLabel: host.label,
      reactivated: false,
      settings: { ...s, keyTrash: (s.keyTrash ?? []).filter((e) => e.id !== entryId) },
    };
  }
  return {
    ok: true,
    providerLabel: host.label,
    // A provider left with no keys saves as usable but answers nothing; a
    // restored key is only useful if the provider is switched on again.
    reactivated: !host.enabled,
    settings: {
      ...s,
      providers: s.providers.map((p) =>
        p.id === host.id
          ? {
              ...p,
              enabled: true,
              keys: [...p.keys, { id: `key-${Math.random().toString(36).slice(2, 8)}`, label: entry.label, value: entry.value }],
            }
          : p
      ),
      keyTrash: (s.keyTrash ?? []).filter((e) => e.id !== entryId),
    },
  };
}

/**
 * Mask a key for any screen: first 4 + last 4 (or "••••" when short). ONE
 * implementation on purpose — the admin screens are the only place a key value is
 * ever displayed, and two copies of a masking rule is how a reveal slips in.
 */
export function maskKeyForDisplay(value: string): string {
  const v = value.trim();
  if (v.length <= 8) return '••••';
  return `${v.slice(0, 4)}••••${v.slice(-4)}`;
}

/** Permanent delete — the value leaves the document for good. */
export function purgeTrashedKey(s: AiSettings, entryId: string): AiSettings {
  return { ...s, keyTrash: (s.keyTrash ?? []).filter((e) => e.id !== entryId) };
}

/** Empty the bin (every key in it is gone for good). */
export function emptyKeyTrash(s: AiSettings): AiSettings {
  return (s.keyTrash?.length ?? 0) ? { ...s, keyTrash: [] } : s;
}

/**
 * Why this draft must NOT be written yet, or null when it is safe.
 *
 * Saving REPLACES the whole stored document, and the shared validator silently
 * drops a provider it cannot sanitise (no http(s) base URL, a malformed entry).
 * So an autosave fired while a half-typed provider sits in the form would delete
 * that provider — and its keys — from the server. Any edit that writes itself
 * therefore has to refuse first and tell the admin what to fix.
 */
export function aiCommitBlocker(draft: AiSettings, normalized: AiSettings): string | null {
  // Normalization only ever REMOVES providers from what was sent, so an equal
  // count means nothing was dropped — and the shape check keeps a hand-built or
  // corrupt draft from throwing inside a save handler.
  const drafted = Array.isArray(draft.providers) ? draft.providers : [];
  if (drafted.length === normalized.providers.length) return null;
  const kept = new Set(normalized.providers.map((p) => p.id));
  const lost = drafted.filter((p) => !kept.has(p.id));
  if (lost.length) {
    const first = lost[0];
    return `Provider “${first.label || first.id}” could not be saved${
      first.baseUrl ? '' : ' (it has no base URL yet)'
    }, and saving now would delete it and its ${first.keys.length} key(s) from the server. Fix that provider first.`;
  }
  return null;
}

/**
 * Compare what the admin SENT with what the server answers after a save.
 * The stored document is normalized on write, so a save can legitimately
 * "succeed" while the server kept something different — and before this check
 * existed, that looked exactly like persistence being broken. Returns human
 * readable differences (empty array = the server holds what you sent).
 */
export function aiSettingsDrift(sent: AiSettings, stored: AiSettings): string[] {
  const out: string[] = [];
  const byId = new Map(stored.providers.map((p) => [p.id, p]));
  for (const p of sent.providers) {
    const got = byId.get(p.id);
    if (!got) {
      out.push(`provider “${p.label}” was not stored at all`);
      continue;
    }
    if (got.baseUrl !== p.baseUrl) out.push(`“${p.label}” kept a different base URL (${got.baseUrl || 'empty'})`);
    if (got.model !== p.model) out.push(`“${p.label}” kept a different model (${got.model || 'empty'})`);
    if (got.type !== p.type) out.push(`“${p.label}” kept a different type (${got.type})`);
    if (got.mode !== p.mode) out.push(`“${p.label}” kept a different mode (${got.mode})`);
    if (got.enabled !== p.enabled) out.push(`“${p.label}” kept enabled=${got.enabled}`);
    const gotKeys = new Map(got.keys.map((k) => [k.id, k]));
    const lost = p.keys.filter((k) => !gotKeys.has(k.id));
    const changed = p.keys.filter((k) => gotKeys.has(k.id) && gotKeys.get(k.id)!.value !== k.value);
    if (lost.length) out.push(`“${p.label}” did not store ${lost.length} key(s): ${lost.map((k) => k.label || k.id).join(', ')}`);
    if (changed.length) out.push(`“${p.label}” did not update ${changed.length} key value(s)`);
    const added = got.keys.filter((k) => !p.keys.some((x) => x.id === k.id));
    if (added.length) out.push(`“${p.label}” holds ${added.length} extra key(s) you did not send`);
  }
  const extraStored = stored.providers.filter((p) => !sent.providers.some((x) => x.id === p.id));
  if (extraStored.length) out.push(`${extraStored.length} provider(s) exist on the server that this form did not send`);
  const binSent = sent.keyTrash?.length ?? 0;
  const binStored = stored.keyTrash?.length ?? 0;
  if (binSent !== binStored) {
    out.push(`the recycle bin holds ${binStored} deleted key(s) after the save, not ${binSent}`);
  }
  if (sent.enabled !== stored.enabled) out.push(`the feature switch reads ${stored.enabled ? 'ON' : 'OFF'} on the server`);
  const def = sent.defaultProviderId;
  if (def && stored.defaultProviderId !== def) out.push('the default provider was reset');
  return out;
}

// ── Chat contract (shared by the student client + the Worker) ─────────────

/**
 * Message content. Plain string for text; content parts when the student
 * attaches an image (vision-capable providers render the parts, others get a
 * friendly "cannot read images" answer).
 */
export type AiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; dataUrl: string };

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string | AiContentPart[];
}

/** True when a message carries at least one image part. */
export function messageHasImage(m: AiChatMessage): boolean {
  return Array.isArray(m.content) && m.content.some((p) => p.type === 'image');
}

/**
 * The student's LIVE, in-memory tool data — formatted into the system prompt
 * by the Worker when the admin allows context. Only sent to the AI provider
 * when the student asks a question (nothing is stored or uploaded otherwise).
 */
export interface AiStudentContext {
  institution?: { university?: string; school?: string; programme?: string } | null;
  mode?: 'history' | 'current' | null;
  levelIndex?: number | null;
  semesterIndex?: number | null;
  confirmedCgpa?: number | null;
  gradedCredits?: number | null;
  classification?: string | null;
  semesters?: {
    label: string;
    gpa: number | null;
    credits: number;
    pending: boolean;
    courses?: { code: string; grade: string | null; credits: number; pending: boolean }[];
  }[];
  pendingCredits?: number | null;
  /**
   * True when the pending credits are already counted in the reported CGPA's
   * denominator at 0 points (cumulative CGPA), so releasing them only improves
   * the numerator — never grows the credit base.
   */
  pendingCreditsInBase?: boolean;
  targetCgpa?: number | null;
  plannedNextCredits?: number | null;
  hasAnyData?: boolean;
  /**
   * GPA-History mode: the student's journey from Level 100 to the current
   * level — each level's CUMULATIVE CGPA (as typed) and which levels are
   * still missing. Lets the assistant talk about the WHOLE progress, and
   * warn when the history is incomplete.
   */
  journey?: {
    level: number; // 1 = Level 100
    /** The CUMULATIVE CGPA the student typed for this level (not per-level). */
    cgpa: number | null;
    status: 'complete' | 'missing' | 'current';
  }[];
  /**
   * The engine's full dossier, pre-rendered as text (see services/aiDossier):
   * the arithmetic the app already did, the whole programme with course NAMES,
   * and the rules that stop the model from re-deriving any of it. When present
   * the Worker uses it INSTEAD of re-implementing the formatting, so the
   * offline (direct) path and the hosted path tell the model the same thing.
   */
  dossierText?: string | null;
}

/** Public view of the settings — what students may ever see. */
export interface AiPublicStatus {
  format: 'cgpa-pilot-ai-status';
  enabled: boolean;
  label: string;
  notice: string;
  /** true when at least one enabled provider has a key (worker) or direct config. */
  ready: boolean;
  /** Display labels of the enabled providers (never keys or urls for worker mode). */
  providers: { id: string; label: string; model: string; mode: AiProviderMode }[];
  /** For DIRECT-mode providers only (local endpoints): the client needs these. */
  direct?: { baseUrl: string; model: string; key: string; type: AiProviderType } | null;
  defaultProviderId: string | null;
  version: number;
  updatedAt: string | null;
}

export function publicAiStatus(s: AiSettings): AiPublicStatus {
  const enabledProviders = s.providers.filter((p) => p.enabled);
  const ready = enabledProviders.some(
    (p) => p.baseUrl.length > 0 && (p.mode === 'direct' ? p.model.length > 0 : p.keys.length > 0)
  );
  const directProv =
    s.enabled && ready
      ? enabledProviders.find((p) => p.mode === 'direct' && p.baseUrl && p.model) ?? null
      : null;
  return {
    format: 'cgpa-pilot-ai-status',
    enabled: s.enabled,
    label: s.label,
    notice: s.notice,
    ready,
    providers: enabledProviders.map((p) => ({ id: p.id, label: p.label, model: p.model, mode: p.mode })),
    direct: directProv
      ? {
          baseUrl: directProv.baseUrl,
          model: directProv.model,
          key: directProv.keys[0]?.value ?? '',
          type: directProv.type,
        }
      : null,
    defaultProviderId: s.defaultProviderId,
    version: s.version,
    updatedAt: s.updatedAt,
  };
}
