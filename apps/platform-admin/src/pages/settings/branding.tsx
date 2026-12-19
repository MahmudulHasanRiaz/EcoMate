import { useEffect, useState } from 'react';
import { useBranding } from '../../lib/branding';
import { errorMessage, readJson } from '../../lib/api';
import { MediaImageField } from '../../components/media-image-field';
import { useAuth } from '../../auth';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxDisclosure,
  SxLabel,
  SxMissing,
  SxPanel,
  SxSteps,
} from './settings-ui';

/** The image types a logo/favicon may be (picker restriction). */
const BRANDING_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
];

export function BrandingSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const { refresh: refreshBranding, brandingError } = useBranding();
  const [platformName, setPlatformName] = useState('');
  const [supportEmail, setSupportEmail] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [faviconUrl, setFaviconUrl] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setPlatformName(settings.branding.platformName);
    setSupportEmail(settings.branding.supportEmail);
    setLogoUrl(settings.branding.logoUrl);
    setFaviconUrl(settings.branding.faviconUrl ?? '');
  }, [settings]);

  if (!settings) return null;

  // Saved-state signal. Favicon falls back to the logo, so it counts
  // toward the segments but never raises a missing chip.
  const savedPieces = [
    Boolean(settings.branding.platformName),
    Boolean(settings.branding.supportEmail),
    Boolean(settings.branding.logoUrl),
    Boolean(settings.branding.faviconUrl),
  ];
  const missing = [
    settings.branding.platformName ? null : 'Platform name',
    settings.branding.supportEmail ? null : 'Support email',
    settings.branding.logoUrl ? null : 'Logo',
  ].filter((item): item is string => item !== null);
  const identityReady = Boolean(
    settings.branding.platformName && settings.branding.logoUrl,
  );

  async function saveBranding() {
    setBusy(true);
    onError('');
    try {
      await api('/settings/branding', {
        method: 'PATCH',
        body: JSON.stringify({
          platformName: platformName.trim(),
          supportEmail: supportEmail.trim(),
          logoUrl: logoUrl.trim(),
          faviconUrl: faviconUrl.trim(),
        }),
      }).then((r) => readJson(r));
      await refreshBranding();
      onSaved('Branding saved and applied to this console.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Branding</h2>
          <p>Console, login page and platform emails.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone={settings.branding.logoUrl ? 'ready' : 'incomplete'}>
            {settings.branding.logoUrl ? 'Logo set' : 'No logo'}
          </SxChip>
          <SxChip
            tone={settings.branding.faviconUrl ? 'ready' : 'off'}
          >
            {settings.branding.faviconUrl
              ? 'Favicon set'
              : 'Favicon falls back to logo'}
          </SxChip>
        </span>
      </div>
      {brandingError ? (
        <p className="notice notice--warning" role="alert">
          Live branding could not be loaded ({brandingError}) — the
          console is showing default branding until it recovers.
        </p>
      ) : null}

      <SxPanel
        glyph="B"
        title="Platform identity"
        subtitle={settings.branding.platformName || undefined}
        tone={identityReady ? 'ready' : 'incomplete'}
        statusLabel={identityReady ? 'Complete' : 'Incomplete'}
        segments={{
          done: savedPieces.filter(Boolean).length,
          total: savedPieces.length,
        }}
      >
        <SxMissing items={missing} />
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.branding.platformName)}>
              Platform name
            </SxLabel>
            <input
              value={platformName}
              onChange={(event) => setPlatformName(event.target.value)}
              aria-label="Platform name"
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.branding.supportEmail)}>
              Support email
            </SxLabel>
            <input
              type="email"
              value={supportEmail}
              onChange={(event) => setSupportEmail(event.target.value)}
              placeholder="support@ecomate.bd"
              aria-label="Support email"
            />
          </label>
          <div className="inline-field">
            <SxLabel saved={Boolean(settings.branding.logoUrl)}>Logo</SxLabel>
            <MediaImageField
              title="Choose a logo"
              value={logoUrl}
              onChange={setLogoUrl}
              mimes={BRANDING_IMAGE_MIMES}
              folder="branding"
            />
          </div>
          <div className="inline-field">
            <SxLabel saved={Boolean(settings.branding.faviconUrl)}>
              Favicon
            </SxLabel>
            <MediaImageField
              title="Choose a favicon"
              value={faviconUrl}
              onChange={setFaviconUrl}
              mimes={BRANDING_IMAGE_MIMES}
              folder="branding"
              previewSize="sm"
              hint="Optional — falls back to the logo."
            />
          </div>
        </div>
        <SxDisclosure title="Where branding shows & upload rules" count={3}>
          <SxSteps
            steps={[
              'Name, logo and favicon appear in this console — sidebar, tab title, login page — and in outgoing platform emails; changes apply as soon as you save.',
              'Pick from the media gallery, upload a file, or import a public URL — all inside the image picker.',
              'Library images are served from the platform API; a legacy uploaded logo keeps working until you change or clear it.',
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void saveBranding()}
            disabled={busy}
          >
            {busy ? 'Saving…' : 'Save branding'}
          </button>
        </div>
      </SxPanel>
    </section>
  );
}
