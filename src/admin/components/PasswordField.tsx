// A secret field that can show itself.
//
// Every admin secret is typed once, on a phone or a laptop, against a value the
// browser cannot check for the admin: the passcode is verified server-side, so a
// mistyped character costs a round trip and an error message — and in the
// first-time setup it costs a credential that then has to be recovered. The eye
// is scoped per field (revealing the confirm field with the new one would defeat
// the point of confirming), and `type` flips to `text` while open so a password
// manager does not try to "help" with a visible secret.
import { useState } from 'react';

/**
 * A password input with an eye that reveals it.
 *
 * The admin passcode is typed once on a phone and once on a laptop, and every
 * failed sign-in costs a round trip to the Worker (the digest is compared
 * server-side) — so a mistyped character that the field cannot show back was
 * the one thing the console made hard. Each field owns its own visibility: the
 * confirm field revealing together with the new-passcode field would defeat
 * the point of confirming, and hiding one while the other stays open is what
 * an admin actually wants to check.
 */
export function PasswordField({
  label,
  value,
  onChange,
  placeholder,
  autoFocus = false,
  autoComplete = 'off',
  inputClass = '',
  labelClass = 'mb-1 block text-xs font-bold uppercase text-slate-500',
  revealHint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  autoComplete?: string;
  inputClass?: string;
  /** Where the field is not a sign-in label (a section's own small caption). */
  labelClass?: string;
  /** Extra nudge under the field, e.g. the two passcodes now match. */
  revealHint?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <span className="relative block">
        <input
          // `type=text` on purpose once revealed: a password manager must not
          // see a field that is showing the secret in plain text.
          type={shown ? 'text' : 'password'}
          autoFocus={autoFocus}
          autoComplete={autoComplete}
          spellCheck={false}
          className={`input pr-11 ${value.length && !shown ? 'tracking-widest' : ''} ${inputClass}`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
        <button
          type="button"
          // type=button, or the eye would submit the sign-in form with half a
          // passcode in it — the classic way these toggles lock people out.
          onClick={() => setShown((v) => !v)}
          aria-pressed={shown}
          aria-label={shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          title={shown ? 'Hide' : 'Show'}
          className="absolute right-1 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 active:scale-95"
        >
          <EyeIcon open={shown} />
        </button>
      </span>
      {revealHint && (
        <span className="mt-1 block text-[10px] font-bold text-emerald-600">✓ the two passcodes match</span>
      )}
    </label>
  );
}

function EyeIcon({ open }: { open: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
      {open ? <circle cx="12" cy="12" r="2.6" /> : <path d="M4 4l16 16" />}
    </svg>
  );
}
