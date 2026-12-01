import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Last line of defence against a white screen: any render error anywhere in
 * the student app lands here and shows a friendly, recoverable card instead
 * of unmounting the whole tree into a blank page. The error is logged to the
 * console (with component stack) so it can be diagnosed.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('CGPA Pilot UI error:', error, info.componentStack);
    // A module that failed to LOAD (not a screen that failed to render) has one
    // cause: the build under this tab changed while it was open. That reloads
    // itself correctly — once, guarded, because a reload loop is worse than the
    // error card. Any other error is left on screen with its reason visible.
    if (isChunkFailure(error) && markReloadAttempted()) window.location.reload();
  }


  render() {
    const error = this.state.error;
    if (error) {
      const chunk = isChunkFailure(error);
      return (
        <div className="grid min-h-[100dvh] place-items-center bg-slate-50 p-6">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
            <p className="text-3xl">🛩️</p>
            <h1 className="mt-2 text-base font-black text-slate-800">
              Something went off course
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              {chunk
                ? 'A new build was published while this tab was open, so part of the app could not be loaded. Reloading brings you up to date — your results are safe on this device.'
                : 'This screen hit an unexpected error. Your results are safe on this device — reload to pick up exactly where you left off.'}
            </p>
            {/* WHAT happened, on the card. A screenshot of a friendly card told
                the developer nothing at all; the reason has to be readable
                without opening a console, because the person who sees the crash
                is often the only one who can report it. */}
            <details className="mt-3 text-left">
              <summary className="cursor-pointer text-[11px] font-bold text-slate-500">
                What went wrong
              </summary>
              <p className="mt-1.5 max-h-32 select-all overflow-y-auto break-words rounded-xl bg-slate-50 px-3 py-2 font-mono text-[10px] leading-relaxed text-slate-600 ring-1 ring-slate-100">
                {error.message || String(error)}
              </p>
              {error.name && error.name !== 'Error' ? (
                <p className="mt-1 font-mono text-[10px] text-slate-400">{error.name}</p>
              ) : null}
            </details>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-xl bg-brand-600 px-5 py-2.5 text-xs font-bold text-white transition hover:bg-brand-700 active:scale-[0.98]"
            >
              {chunk ? 'Reload now' : 'Reload the app'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/** The signature of a code-split/asset load failure after a redeploy. */
function isChunkFailure(error: Error | null): boolean {
  const msg = `${error?.name ?? ''} ${error?.message ?? ''}`;
  return /dynamically imported module|Importing a module script failed|Failed to fetch dynamically|error loading dynamically imported module|Loading chunk \d+ failed|ChunkLoadError|expected a JavaScript module/i.test(
    msg
  );
}

/**
 * Called from main.tsx once the app has mounted: the guard exists to stop a
 * reload LOOP, so a healthy boot must clear it — otherwise a stale-build
 * recovery could only ever happen once per tab for its whole lifetime.
 */
export function clearChunkReloadGuard(): void {
  try {
    window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
  } catch {
    /* no sessionStorage — nothing to clear */
  }
}

/** One automatic reload per session — never a loop, even if the boot file 404s. */
const CHUNK_RELOAD_KEY = 'cgpa-pilot:chunk-reload';

function markReloadAttempted(): boolean {
  const KEY = CHUNK_RELOAD_KEY;
  try {
    if (window.sessionStorage.getItem(KEY)) return false;
    window.sessionStorage.setItem(KEY, '1');
    return true;
  } catch {
    // No sessionStorage (privacy mode, sandboxed frame): do NOT auto-reload —
    // without a guard an unfixable load failure would refresh forever.
    return false;
  }
}
