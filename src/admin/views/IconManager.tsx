import { useRef, useState, type ReactNode } from 'react';
import { useAdmin } from '../adminStore';
import { setAppearance } from '../adminConfigService';
import type { AppAppearance, AppIcon, TextBrandStyle } from '../../config/types';
import {
  BRAND_FONTS,
  brandIdentitySource,
  DEFAULT_APP_NAME,
  DEFAULT_TAGLINE,
  ICON_GROUPS,
  ICON_LOCATIONS,
  iconElement,
  iconLocationsForSlot,
  slotsByGroup,
  type IconGroup,
} from '../../config/branding';
import { Wordmark, Tagline } from '../../components/Wordmark';
import { uploadImageForCatalog, r2FallbackNote } from '../assetUpload';
import { readPublishedSnapshot } from '../adminStorage';
import { resolveAssetUrl } from '../../config/assets';
import { appAlert } from '../../components/appDialog';
import { AssetSizeBadge, CatalogSizeBanner, assetBytes } from '../components/catalogSizeUi';

export function IconManager() {
  const { catalog, apply } = useAdmin();
  const [toast, setToast] = useState<string | null>(null);
  const appearance = catalog.appearance;

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  }

  function commit(patch: (a: AppAppearance) => AppAppearance) {
    apply((c) => setAppearance(c, patch(c.appearance ?? {})));
  }

  const name = appearance?.appName?.trim() ?? DEFAULT_APP_NAME;

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-xl font-black text-slate-900">Icons &amp; branding</h1>
      </header>

      {/* v1.0.20: uploads go to R2 (catalog keeps tiny asset:<key> refs);
          when R2 is not set up yet they fall back to base64 inside the
          record — the banner tracks the whole catalog's stored size either
          way, against the ~2 MB database limit. */}
      <CatalogSizeBanner catalog={catalog} />

      {toast && (
        <div className="rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white">
          {toast}
        </div>
      )}

      {/* ── App identity ─────────────────────────────────────────────── */}
      <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-5">
        <SectionTitle
          title="App identity"
          sub="Shown on the student app's opening (select institution) screen, the app header, the PWA icon and this console. Text can be replaced by an image, and styled (size / colour / type)."
        />

        {/* Wordmark */}
        <BrandTextControls
          className="mt-3"
          title="App name (wordmark)"
          hint="Replaces “CGPA Pilot” on the opening screen and app header."
          text={name === DEFAULT_APP_NAME && !appearance?.appName ? '' : name}
          placeholder={DEFAULT_APP_NAME}
          onText={(v) => commit((a) => ({ ...a, appName: v || undefined }))}
          image={appearance?.appImage}
          onImage={(v) => {
            commit((a) => ({ ...a, appImage: v }));
            flash(v ? 'Wordmark image set.' : 'Wordmark image removed — text restored.');
          }}
          style={appearance?.appNameStyle}
          onStyle={(patch) => commit((a) => ({ ...a, appNameStyle: { ...(a.appNameStyle ?? {}), ...patch } }))}
          sizeMin={12}
          sizeMax={56}
          sizeDefault={36}
          colorDefault="#ffffff"
          preview={
            <Wordmark
              appearance={{ ...appearance, appName: appearance?.appName || undefined, appImage: appearance?.appImage, appNameStyle: appearance?.appNameStyle }}
              size={20}
              accent
              className="font-black"
            />
          }
        />

        {/* Tagline */}
        <BrandTextControls
          className="mt-3"
          title="Tagline"
          hint="Small line under the wordmark on the opening screen."
          text={appearance?.tagline ?? ''}
          placeholder={DEFAULT_TAGLINE}
          onText={(v) => commit((a) => ({ ...a, tagline: v || undefined }))}
          image={appearance?.taglineImage}
          onImage={(v) => {
            commit((a) => ({ ...a, taglineImage: v }));
            flash(v ? 'Tagline image set.' : 'Tagline image removed — text restored.');
          }}
          style={appearance?.taglineStyle}
          onStyle={(patch) => commit((a) => ({ ...a, taglineStyle: { ...(a.taglineStyle ?? {}), ...patch } }))}
          sizeMin={10}
          sizeMax={32}
          sizeDefault={16}
          colorDefault="#ffffff"
          preview={
            <Tagline
              appearance={{ ...appearance, tagline: appearance?.tagline || undefined, taglineImage: appearance?.taglineImage, taglineStyle: appearance?.taglineStyle }}
              size={12}
            />
          }
        />

        {/* App logo */}
        <div className="mt-4 border-t border-slate-100 pt-4">
          <p className="flex items-center gap-2 text-sm font-extrabold text-slate-800">
            App logo
            <AssetSizeBadge bytes={assetBytes(appearance?.logo)} />
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            The mark on the opening screen (and the PWA/tab icon). Its size scales in place — the layout never moves.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-4">
            {/* Fixed 128px preview slot: the logo grows in place like in the app. */}
            <span className="relative flex h-32 w-32 shrink-0 items-center justify-center rounded-2xl bg-slate-50 ring-1 ring-slate-200">
              <LogoPreview key={appearance?.logo ?? 'none'} src={resolveAssetUrl(appearance?.logo)} size={appearance?.logoSize ?? 80} />
            </span>
            <div className="flex flex-col gap-2">
              <ImageButton
                label="⬆️ Upload app logo (PNG / JPEG)"
                onFile={async (f) => {
                  const r = await uploadImageForCatalog(f);
                  if (!r.ok) {
                    flash(r.message);
                    return;
                  }
                  commit((a) => ({ ...a, logo: r.image.value }));
                  flash(
                    r.image.r2NotConfigured
                      ? `App logo updated${r.image.resized ? ' (resized to fit)' : ''}. ${r2FallbackNote()}`
                      : `App logo updated${r.image.resized ? ' (resized to fit)' : ''}.`
                  );
                }}
              />
              {appearance?.logo && (
                <button
                  onClick={() => {
                    commit((a) => ({ ...a, logo: undefined }));
                    flash('Custom app logo removed — bundled logo restored.');
                  }}
                  className="rounded-lg bg-red-50 px-3 py-2 text-xs font-bold text-red-600 ring-1 ring-red-200 transition hover:bg-red-100"
                >
                  ✕ Remove custom logo
                </button>
              )}
              <label className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-2 text-[11px] font-bold text-slate-500 ring-1 ring-slate-200">
                Size
                <input
                  type="range"
                  min={32}
                  max={160}
                  step={4}
                  value={appearance?.logoSize ?? 80}
                  onChange={(e) => commit((a) => ({ ...a, logoSize: Number(e.target.value) }))}
                  className="w-28 accent-brand-600"
                />
                <span className="w-9 text-right tabular-nums">{appearance?.logoSize ?? 80}px</span>
                {(appearance?.logoSize ?? 80) !== 80 && (
                  <button
                    onClick={() => commit((a) => ({ ...a, logoSize: undefined }))}
                    title="Reset to default (80px)"
                    className="rounded px-1 text-slate-400 hover:text-slate-700"
                  >
                    ✕
                  </button>
                )}
              </label>
            </div>
          </div>
        </div>

        {/* App icon mark */}
        <div className="mt-4 border-t border-slate-100 pt-4">
          <p className="text-sm font-extrabold text-slate-800">App icon</p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            The mark on the home hub and hero. It is only used by the PWA / tab / launcher icon when no App logo is set.
          </p>
          <div className="mt-2">
            <SlotEditor
              title="App icon"
              value={appearance?.appIcon}
              fallbackEmoji="🧭"
              onChange={(v) => commit((a) => ({ ...a, appIcon: v }))}
            />
          </div>
        </div>

        <IdentitySurfaces appearance={appearance} commit={commit} flash={flash} />
      </section>

      {/* ── Tools + Splash/game grouped slots ────────────────────────── */}
      {ICON_GROUPS.filter((g) => g.id !== 'identity').map((group) => (
        <GroupSection
          key={group.id}
          group={group.id}
          label={group.label}
          appearance={appearance}
          onCommit={(v, slotId) =>
            commit((a) => {
              const icons = { ...(a.icons ?? {}) };
              if (v) icons[slotId] = v;
              else delete icons[slotId];
              return { ...a, icons };
            })
          }
        />
      ))}
    </div>
  );
}

/**
 * What the OS-level identity surfaces (installed PWA tile, browser tab, home
 * screen, desktop launcher) will show — and from which field.
 *
 * `App logo` and `App icon` are two independent uploads and the identity
 * surfaces read the FIRST one that is set, so replacing only the App icon left
 * the installed PWA and the tab icon on the older App logo with nothing on
 * screen to say so. That read as "the branding does not propagate". It now
 * states the source, offers the one-click copy, and flags an unpublished change
 * (the PWA follows the PUBLISHED catalog, never this form).
 */
function IdentitySurfaces({
  appearance,
  commit,
  flash,
}: {
  appearance: AppAppearance | undefined;
  commit: (patch: (a: AppAppearance) => AppAppearance) => void;
  flash: (m: string) => void;
}) {
  const identity = brandIdentitySource(appearance);
  const logoValue = identity.logo;
  const iconImage = appearance?.appIcon?.image;
  const differsFromLogo = !!iconImage && iconImage !== appearance?.logo;
  const published = readPublishedSnapshot()?.catalog?.appearance;
  const unpublished = published !== undefined && (published.logo ?? '') !== (appearance?.logo ?? '');

  const sourceLabel =
    identity.field === 'logo'
      ? 'the App logo above'
      : identity.field === 'appIcon'
        ? 'the App icon image (no App logo is set)'
        : 'the bundled CGPA Pilot mark (nothing set yet)';

  return (
    <div className="mt-4 rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200">
      <p className="text-[10px] font-black uppercase tracking-wide text-slate-400">Identity surfaces</p>
      <p className="mt-1 text-[11px] font-semibold text-slate-600">
        Browser tab · installed PWA tile · home screen · desktop launcher →{' '}
        <span className="font-black text-slate-800">{sourceLabel}</span>
      </p>
      {logoValue ? (
        <div className="mt-2 flex items-center gap-2">
          <img src={logoValue} alt="what the PWA tab and tile will show" className="h-10 w-10 rounded-lg bg-white object-contain ring-1 ring-slate-200" />
          <p className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-400" title={logoValue}>
            {logoValue.startsWith('data:') ? `inline image · ${Math.round(logoValue.length / 1024)} KB` : logoValue}
          </p>
        </div>
      ) : null}
      {differsFromLogo ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              commit((a) => ({ ...a, logo: a.appIcon?.image }));
              flash('App icon image copied to the App logo — the PWA, tab and launcher now follow it (publish to ship).');
            }}
            className="rounded-lg bg-brand-600 px-2.5 py-1.5 text-[11px] font-black text-white transition hover:bg-brand-700"
          >
            ⤴ Use the App icon image as the App logo
          </button>
          <span className="text-[11px] font-semibold text-slate-500">
            The PWA, tab and launcher use the App logo, which is a different image — copy it over to make every surface match.
          </span>
        </div>
      ) : null}
      {unpublished ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold text-amber-700">
            This logo is not on the backend yet (last publish from this device used a different one) — students, the PWA
            tile and the browser tab keep the PUBLISHED logo until “Save &amp; Publish”.
          </span>
        </div>
      ) : null}
    </div>
  );
}

function GroupSection({
  group,
  label,
  appearance,
  onCommit,
}: {
  group: IconGroup;
  label: string;
  appearance?: AppAppearance;
  onCommit: (v: AppIcon | undefined, slotId: string) => void;
}) {
  return (
    <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-5">
      <SectionTitle title={label} />
      <div className="mt-4 space-y-2.5">
        {slotsByGroup(group).map((slot) => {
          const locations = iconLocationsForSlot(slot.id);
          return (
            <div key={slot.id} className="rounded-xl bg-slate-50/60 p-3 ring-1 ring-slate-100">
              {/* Shared default used by EVERY location until overridden. */}
              <SlotEditor
                title={`${slot.emoji} ${slot.label}`}
                hint={`${slot.hint} This is the shared default — every location below uses it unless you set a location-specific icon.`}
                value={appearance?.icons?.[slot.id]}
                fallbackEmoji={slot.emoji}
                onChange={(v) => onCommit(v, slot.id)}
              />
              {locations.length > 0 && (
                <div className="mt-1 border-t border-slate-200/70 pt-1">
                  <p className="px-1 pb-1 pt-2 text-[10px] font-black uppercase tracking-[0.15em] text-slate-400">
                    Individual locations
                  </p>
                  <div className="space-y-2.5">
                    {locations.map((locId) => {
                      const loc = ICON_LOCATIONS.find((l) => l.id === locId)!;
                      const locatedId = `${slot.id}.${locId}`;
                      return (
                        <SlotEditor
                          key={locatedId}
                          title={`${slot.emoji} ${slot.label} · ${loc.label}`}
                          hint={loc.hint}
                          value={appearance?.icons?.[locatedId]}
                          fallbackEmoji={slot.emoji}
                          onChange={(v) => onCommit(v, locatedId)}
                        />
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * The 128px App-logo slot. `key`ed by src at the call site through the value
 * itself, so a re-upload resets the failure flag: if the reference no longer
 * resolves (the R2 object was pruned, the Worker is unreachable) the slot falls
 * back to the bundled mark instead of painting a broken-image chip — the
 * preview must never look WORSE than the app it previews.
 */
function LogoPreview({ src, size }: { src: string | undefined; size: number }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span className="text-3xl">🧭</span>;
  return (
    <img
      src={src}
      alt="custom app logo"
      onError={() => setFailed(true)}
      className="relative max-w-none object-contain"
      style={{ width: size, height: size }}
    />
  );
}

function SlotEditor({
  title,
  hint,
  value,
  fallbackEmoji,
  onChange,
}: {
  title: string;
  hint?: string;
  value: AppIcon | undefined;
  fallbackEmoji: string;
  onChange: (v: AppIcon | undefined) => void;
}) {
  const [emojiInput, setEmojiInput] = useState(value?.emoji ?? '');
  const img = value?.image;
  const previewPx = value?.size ?? 48;

  function applyEmoji(emoji: string) {
    setEmojiInput(emoji);
    const trimmed = emoji.trim();
    if (trimmed) onChange({ image: img, emoji: trimmed, size: value?.size });
    else if (img) onChange({ image: img, emoji: fallbackEmoji, size: value?.size });
    else onChange(undefined);
  }

  function setSize(px: number) {
    if (img) onChange({ image: img, emoji: emojiInput.trim() || fallbackEmoji, size: px });
  }

  return (
    <div className="flex flex-col gap-3 border-b border-slate-100 pb-3 last:border-0 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="shrink-0">{renderPreview(value, fallbackEmoji)}</span>
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm font-extrabold text-slate-800">
            {title}
            <AssetSizeBadge bytes={assetBytes(img)} />
          </p>
          {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
          <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
            {img ? 'custom image set' : value?.emoji ? `emoji ${value.emoji}` : 'using default'}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={emojiInput}
          maxLength={12}
          onChange={(e) => applyEmoji(e.target.value)}
          placeholder="emoji, e.g. ⭐"
          className="input w-32"
        />
        {img && (
          <label className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-2 text-[11px] font-bold text-slate-500 ring-1 ring-slate-200">
            Size
            <input
              type="range"
              min={16}
              max={160}
              step={2}
              value={previewPx}
              onChange={(e) => setSize(Number(e.target.value))}
              className="w-24 accent-brand-600"
            />
            <span className="w-9 text-right tabular-nums">{previewPx}px</span>
          </label>
        )}
        <ImageButton
          small
          label="⬆️ Image"
          onFile={async (f) => {
            const r = await uploadImageForCatalog(f);
            if (!r.ok) {
              void appAlert(r.message, 'Could not add that image');
              return;
            }
            onChange({ image: r.image.value, emoji: emojiInput.trim() || fallbackEmoji });
          }}
        />
        {(value?.emoji || value?.image) && (
          <button
            onClick={() => {
              setEmojiInput('');
              onChange(undefined);
            }}
            className="rounded-lg bg-slate-100 px-2.5 py-2 text-xs font-bold text-slate-500 transition hover:bg-red-50 hover:text-red-600"
          >
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

// Fixed 96px preview slot: the image scales from the slot's centre
// (spilling past it at large sizes) while the row itself never reflows —
// the same "image overflows, container never grows" rule the app uses.
function renderPreview(value: AppIcon | undefined, fallbackEmoji: string) {
  const el = iconElement(value, fallbackEmoji);
  if (el.type === 'img') {
    const px = el.sizePx ?? 48;
    return (
      <span className="relative flex h-24 w-24 shrink-0 items-center justify-center">
        <span
          aria-hidden
          className="absolute inset-0 rounded-xl bg-slate-50 ring-1 ring-inset ring-slate-200"
        />
        <img
          src={el.src}
          alt=""
          className="relative max-w-none shrink-0 object-contain"
          style={{ width: px, height: px }}
        />
      </span>
    );
  }
  return (
    <span className="relative flex h-24 w-24 shrink-0 items-center justify-center">
      <span
        aria-hidden
        className="absolute inset-0 rounded-xl bg-slate-50 ring-1 ring-inset ring-slate-200"
      />
      <span className="relative text-2xl leading-none">{el.text}</span>
    </span>
  );
}

/**
 * One brand text field (wordmark / tagline): editable text OR an image,
 * plus font size / colour / type controls (text only) and a live preview
 * chip that mirrors the dark opening screen.
 */
function BrandTextControls({
  className = '',
  title,
  hint,
  text,
  placeholder,
  onText,
  image,
  onImage,
  style,
  onStyle,
  sizeMin,
  sizeMax,
  sizeDefault,
  colorDefault,
  preview,
}: {
  className?: string;
  title: string;
  hint?: string;
  text: string;
  placeholder: string;
  onText: (v: string) => void;
  image: string | undefined;
  onImage: (v: string | undefined) => void;
  style: TextBrandStyle | undefined;
  onStyle: (patch: Partial<TextBrandStyle>) => void;
  sizeMin: number;
  sizeMax: number;
  sizeDefault: number;
  colorDefault: string;
  preview: ReactNode;
}) {
  const size = style?.fontSize ?? sizeDefault;
  return (
    <div className={`rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200 ${className}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <p className="flex items-center gap-1.5 text-sm font-extrabold text-slate-800">
            {title}
            <AssetSizeBadge bytes={assetBytes(image)} />
            {hint && <span className="ml-1.5 text-[10px] font-semibold text-slate-400">{hint}</span>}
          </p>
          <input
            className="input w-full"
            value={text}
            placeholder={placeholder}
            onChange={(e) => onText(e.target.value)}
            disabled={!!image}
          />
          <div className="flex flex-wrap items-center gap-2">
            <ImageButton
              small
              label={image ? '⬆️ Replace image' : '🖼️ Use an image instead'}
              onFile={async (f) => {
                const r = await uploadImageForCatalog(f);
                if (!r.ok) {
                  void appAlert(r.message, 'Could not add that image');
                  return;
                }
                onImage(r.image.value);
              }}
            />
            {image && (
              <button
                onClick={() => onImage(undefined)}
                className="rounded-lg bg-red-50 px-2.5 py-2 text-xs font-bold text-red-600 ring-1 ring-red-200 transition hover:bg-red-100"
              >
                ✕ Remove image
              </button>
            )}
          </div>
        </div>
        {/* Live preview on the dark opening-screen colour */}
        <div className="flex h-12 w-44 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-b from-brand-900 to-brand-700 px-2">
          {preview}
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-1.5 text-[11px] font-bold text-slate-500 ring-1 ring-slate-200">
          Size
          <input
            type="range"
            min={sizeMin}
            max={sizeMax}
            step={1}
            value={size}
            onChange={(e) => onStyle({ fontSize: Number(e.target.value) })}
            className="w-24 accent-brand-600"
          />
          <span className="w-9 text-right tabular-nums">{size}px</span>
          {style?.fontSize !== undefined && (
            <button
              onClick={() => onStyle({ fontSize: undefined })}
              title={`Reset to default (${sizeDefault}px)`}
              className="rounded px-0.5 text-slate-400 hover:text-slate-700"
            >
              ✕
            </button>
          )}
        </label>
        {!image && (
          <>
            <label className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-1.5 text-[11px] font-bold text-slate-500 ring-1 ring-slate-200">
              Colour
              <input
                type="color"
                value={style?.color ?? colorDefault}
                onChange={(e) => onStyle({ color: e.target.value })}
                className="h-6 w-8 cursor-pointer rounded border border-slate-200 bg-white p-0.5"
              />
              {style?.color && (
                <button
                  onClick={() => onStyle({ color: undefined })}
                  title="Reset to default"
                  className="rounded px-0.5 text-slate-400 hover:text-slate-700"
                >
                  ✕
                </button>
              )}
            </label>
            <label className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-1.5 text-[11px] font-bold text-slate-500 ring-1 ring-slate-200">
              Font
              <select
                className="input w-auto py-1.5"
                value={style?.fontFamily ?? 'system'}
                onChange={(e) => onStyle({ fontFamily: e.target.value === 'system' ? undefined : e.target.value })}
              >
                {BRAND_FONTS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>
    </div>
  );
}

function SectionTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div>
      <h2 className="text-sm font-black text-slate-800">{title}</h2>
      {sub && <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">{sub}</p>}
    </div>
  );
}

function ImageButton({
  label,
  small,
  onFile,
}: {
  label: string;
  small?: boolean;
  onFile: (f: File) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        onClick={() => ref.current?.click()}
        className={
          small
            ? 'rounded-lg bg-brand-50 px-2.5 py-2 text-xs font-bold text-brand-700 ring-1 ring-brand-100 transition hover:bg-brand-100'
            : 'btn-ghost'
        }
      >
        {label}
      </button>
      <input
        ref={ref}
        type="file"
        accept="image/png,image/jpeg,image/jpg,image/webp"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = '';
        }}
      />
    </>
  );
}
