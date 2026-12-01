import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAdmin } from '../adminStore';
import type { AdminCatalog } from '../adminStorage';
import {
  emptyKeyTrash,
  maskKeyForDisplay,
  purgeTrashedKey,
  restoreTrashedKey,
  type AiKeyTrashEntry,
  type AiSettings,
} from '../aiSettings';
import { commitAiSettings, getAiSettings } from '../adminApi';
import {
  clearTrash,
  purgeTrashItem,
  restoreTrashItem,
} from '../adminConfigService';
import { appConfirm } from '../../components/appDialog';
import { trashOf, type TrashEntry } from '../adminStorage';

const KIND_META: Record<TrashEntry['kind'], { label: string; icon: string }> = {
  university: { label: 'University', icon: '🏛️' },
  school: { label: 'Department', icon: '🏫' },
  programme: { label: 'Programme', icon: '🎓' },
  curriculum: { label: 'Curriculum version', icon: '📚' },
};

export function RecycleBin() {
  const { catalog, apply } = useAdmin();
  const [toast, setToast] = useState<string | null>(null);
  const trash = useMemo(() => trashOf(catalog), [catalog]);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  }

  function handleRestore(entry: TrashEntry) {
    const res = restoreTrashItem(catalog, entry.id);
    if (res.ok) {
      apply(() => res.catalog);
      flash(`Restored ${KIND_META[entry.kind].label.toLowerCase()} “${entry.label}”.`);
    } else {
      flash(res.reason ?? 'Could not restore that item.');
    }
  }

  async function handlePurge(entry: TrashEntry) {
    const ok = await appConfirm({
      message: `Permanently delete ${KIND_META[entry.kind].label.toLowerCase()} “${entry.label}”? This cannot be undone.`,
      danger: true,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    apply((c) => purgeTrashItem(c, entry.id));
    flash('Item permanently deleted.');
  }

  async function handleEmpty() {
    if (trash.length === 0) return;
    const ok = await appConfirm({
      message: `Permanently delete all ${trash.length} item(s) in the recycle bin? This cannot be undone.`,
      danger: true,
      confirmLabel: 'Empty bin',
    });
    if (!ok) return;
    apply((c) => clearTrash(c));
    flash('Recycle bin emptied.');
  }

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-xl font-black text-slate-900">Recycle bin</h1>
      </header>

      {toast && (
        <div className="rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white">
          {toast}
        </div>
      )}

      {trash.length === 0 ? (
        <div className="rounded-2xl border-2 border-dashed border-slate-300 bg-white p-8 text-center">
          <p className="text-4xl">🗑️</p>
          <p className="mt-2 text-sm font-bold text-slate-600">The recycle bin is empty</p>
          <p className="mt-1 text-xs text-slate-400">
            Items you delete from Institutions, Curricula or the AI key pool appear here for recovery.
          </p>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-500">
              {trash.length} item{trash.length === 1 ? '' : 's'}
            </p>
            <button onClick={handleEmpty} className="btn-ghost !text-red-600">
              🗑️ Empty recycle bin
            </button>
          </div>

          <ul className="space-y-2">
            {trash.map((entry) => {
              const meta = KIND_META[entry.kind];
              const parentHint = parentLabel(catalog, entry);
              return (
                <li
                  key={entry.id}
                  className="flex flex-col gap-2 rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200 sm:flex-row sm:items-center"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-slate-100 text-lg">
                      {meta.icon}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-extrabold text-slate-800">
                        {entry.label}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {meta.label}
                        {parentHint ? ` · was in ${parentHint}` : ''}
                      </p>
                    </div>
                  </div>
                  <p className="shrink-0 text-[10px] font-semibold text-slate-400">
                    deleted {new Date(entry.deletedAt).toLocaleString()}
                  </p>
                  <div className="flex shrink-0 gap-2">
                    <button
                      onClick={() => handleRestore(entry)}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-700"
                    >
                      ↺ Restore
                    </button>
                    <button
                      onClick={() => handlePurge(entry)}
                      className="rounded-lg bg-red-50 px-3 py-1.5 text-xs font-bold text-red-600 ring-1 ring-red-200 transition hover:bg-red-100"
                    >
                      Delete permanently
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <AiKeyBin flash={flash} />
    </div>
  );
}

/**
 * The AI key pool's own bin.
 *
 * API keys live in the AI settings document on the server, NOT in the published
 * catalog, so they cannot ride the catalog trash above — but deleting a key is the
 * one admin action students feel immediately, so it deserves the same way back.
 * Everything here reads and writes the AI document through the same commit path
 * the AI screen uses (write, re-read, adopt what the server actually holds), which
 * is why a restore here survives a refresh instead of "coming back" on its own.
 */
function AiKeyBin({ flash }: { flash: (m: string) => void }) {
  const [doc, setDoc] = useState<AiSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const r = await getAiSettings();
    if (r.ok && r.settings) {
      setDoc(r.settings);
      setLoadError(null);
    } else {
      setLoadError(r.message ?? 'Could not read the AI settings from the server.');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function commit(next: AiSettings, note: string, id: string) {
    setBusy(id);
    const r = await commitAiSettings(next);
    setBusy(null);
    if (!r.ok) {
      flash(`⛔ ${r.blocker ?? r.issues?.[0] ?? r.message ?? 'Could not save the AI settings.'}`);
      return;
    }
    setDoc(r.settings ?? next);
    flash(r.drift.length ? `⚠️ ${note} — but the server kept something different: ${r.drift[0]}` : `✅ ${note}`);
  }

  const entries = doc?.keyTrash ?? [];
  const providerNames = new Map((doc?.providers ?? []).map((p) => [p.id, p.label]));

  return (
    <section className="rounded-2xl bg-white p-4 ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-black text-slate-800">🔑 Deleted API keys ({entries.length})</h2>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Keys removed from an AI provider. Restore puts a key back in its provider (and switches that
            provider on if it had none); “delete permanently” erases the value from the server. Entries
            older than 30 days are dropped on the next write.
          </p>
        </div>
        {entries.length > 0 && (
          <button
            onClick={async () => {
              if (!doc) return;
              const ok = await appConfirm({
                message: `Permanently delete all ${entries.length} key(s) in this bin? The values are erased from the server and cannot be recovered.`,
                danger: true,
                confirmLabel: 'Empty bin',
              });
              if (!ok) return;
              await commit(emptyKeyTrash(doc), 'AI key bin emptied.', 'empty');
            }}
            disabled={busy !== null}
            className="btn-ghost !text-red-600 disabled:opacity-40"
          >
            🗑️ Empty key bin
          </button>
        )}
      </div>

      {loadError && <p className="mt-2 text-[11px] font-semibold text-red-600">{loadError}</p>}

      {!loadError && entries.length === 0 && (
        <p className="mt-3 rounded-xl border-2 border-dashed border-slate-200 p-4 text-center text-[11px] font-semibold text-slate-400">
          No deleted keys. Remove one on the AI Assistant screen and it lands here.
        </p>
      )}

      {entries.length > 0 && (
        <ul className="mt-3 space-y-2">
          {entries.map((entry: AiKeyTrashEntry) => {
            const hostStillExists = providerNames.has(entry.providerId);
            return (
              <li
                key={entry.id}
                className="flex flex-col gap-2 rounded-2xl bg-slate-50 p-3 ring-1 ring-slate-200 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-extrabold text-slate-800">
                    {entry.label || 'key'}{' '}
                    <span className="font-mono text-[11px] font-semibold text-slate-500">
                      {maskKeyForDisplay(entry.value)}
                    </span>
                  </p>
                  <p className="text-[11px] text-slate-500">
                    was in “{providerNames.get(entry.providerId) ?? entry.providerLabel}”
                    {!hostStillExists ? ' · that provider no longer exists' : ''}
                  </p>
                </div>
                <p className="shrink-0 text-[10px] font-semibold text-slate-400">
                  deleted {new Date(entry.deletedAt).toLocaleString()}
                </p>
                <div className="flex shrink-0 gap-2">
                  <button
                    onClick={async () => {
                      if (!doc) return;
                      const res = restoreTrashedKey(doc, entry.id);
                      if (!res.ok) {
                        flash(`⛔ ${res.reason}`);
                        return;
                      }
                      await commit(
                        res.settings,
                        `Key restored to “${res.providerLabel}”${res.reactivated ? ' (provider switched back on)' : ''}.`,
                        entry.id
                      );
                    }}
                    disabled={busy !== null || !hostStillExists}
                    title={hostStillExists ? undefined : 'Add the provider again first — a key cannot live on its own.'}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ↺ Restore
                  </button>
                  <button
                    onClick={async () => {
                      if (!doc) return;
                      const ok = await appConfirm({
                        message: `Permanently delete the key “${entry.label || 'key'}”? The value cannot be recovered.`,
                        danger: true,
                        confirmLabel: 'Delete permanently',
                      });
                      if (!ok) return;
                      await commit(purgeTrashedKey(doc, entry.id), 'Key deleted permanently.', entry.id);
                    }}
                    disabled={busy !== null}
                    className="rounded-lg bg-red-50 px-3 py-1.5 text-xs font-bold text-red-600 ring-1 ring-red-200 transition hover:bg-red-100 disabled:opacity-40"
                  >
                    Delete permanently
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function parentLabel(catalog: AdminCatalog, entry: TrashEntry): string {
  const data = entry.data as { universityId?: string; schoolId?: string; programmeId?: string };
  if (entry.kind === 'curriculum') {
    const progId = entry.parent.programmeId ?? data.programmeId;
    const prog = findProgrammeName(catalog, progId);
    return prog ? `programme “${prog}”` : 'a programme';
  }
  if (entry.kind === 'programme') {
    const schoolId = entry.parent.schoolId ?? data.schoolId;
    const sname = findSchoolName(catalog, schoolId);
    return sname ? `department “${sname}”` : 'a department';
  }
  if (entry.kind === 'school') {
    const uid = entry.parent.universityId ?? data.universityId;
    const uname = catalog.universities.find((u) => u.id === uid)?.name;
    return uname ? `university “${uname}”` : 'a university';
  }
  return '';
}

function findProgrammeName(catalog: AdminCatalog, programmeId?: string): string | undefined {
  if (!programmeId) return undefined;
  for (const u of catalog.universities)
    for (const s of u.schools) {
      const p = s.programmes.find((x) => x.id === programmeId);
      if (p) return p.shortName || p.name;
    }
  return undefined;
}

function findSchoolName(catalog: AdminCatalog, schoolId?: string): string | undefined {
  if (!schoolId) return undefined;
  for (const u of catalog.universities) {
    const s = u.schools.find((x) => x.id === schoolId);
    if (s) return s.name;
  }
  return undefined;
}
