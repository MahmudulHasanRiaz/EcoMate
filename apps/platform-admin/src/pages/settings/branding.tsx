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
  SxSaveButton,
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
  const [logoUrlDark, setLogoUrlDark] = useState('');
  const [faviconUrl, setFaviconUrl] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setPlatformName(settings.branding.platformName);
    setSupportEmail(settings.branding.supportEmail);
    setLogoUrl(settings.branding.logoUrl);
    // Both-theme logos: the settings payload does not carry a dark
    // variant yet (backend need, lane report) — read it if present so
    // the field is live the moment the API returns it.
    setLogoUrlDark(
      (settings.branding as { logoUrlDark?: string }).logoUrlDark ?? '',
    );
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
          logoUrlLight: logoUrl.trim(),
          logoUrlDark: logoUrlDark.trim(),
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
            <SxLabel saved={Boolean(settings.branding.logoUrl)}>
              Logo (light theme)
            </SxLabel>
            <MediaImageField
              title="Choose a logo"
              value={logoUrl}
              onChange={setLogoUrl}
              mimes={BRANDING_IMAGE_MIMES}
              folder="branding"
            />
          </div>
          <div className="inline-field">
            <SxLabel saved={Boolean(logoUrlDark)}>
              Logo (dark theme)
            </SxLabel>
            <MediaImageField
              title="Choose a dark-theme logo"
              value={logoUrlDark}
              onChange={setLogoUrlDark}
              mimes={BRANDING_IMAGE_MIMES}
              folder="branding"
              hint="Optional — falls back to the light-theme logo."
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
        <SxSaveButton
          label="Save branding"
          busy={busy}
          dirty={
            platformName !== settings.branding.platformName ||
            supportEmail !== settings.branding.supportEmail ||
            logoUrl !== settings.branding.logoUrl ||
            logoUrlDark !==
              ((settings.branding as { logoUrlDark?: string }).logoUrlDark ?? '') ||
            faviconUrl !== (settings.branding.faviconUrl ?? '')
          }
          onClick={() => void saveBranding()}
        />
      </SxPanel>
    </section>
  );
}
