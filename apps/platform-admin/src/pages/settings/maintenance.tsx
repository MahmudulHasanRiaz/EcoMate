import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ConfirmDialog } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxDisclosure,
  SxNote,
  SxPanel,
  SxSteps,
  SxToggle,
} from './settings-ui';

export function MaintenanceSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);
  const [maintenanceMessage, setMaintenanceMessage] = useState('');
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setMaintenanceEnabled(settings.maintenance.enabled);
    setMaintenanceMessage(settings.maintenance.message);
  }, [settings]);

  if (!settings) return null;

  async function saveMaintenance() {
    setBusy(true);
    onError('');
    try {
      await api('/settings/maintenance', {
        method: 'PATCH',
        body: JSON.stringify({
          enabled: maintenanceEnabled,
          message: maintenanceMessage.trim(),
        }),
      }).then((r) => readJson(r));
      onSaved(
        maintenanceEnabled
          ? 'Maintenance mode enabled. Writes are blocked except settings and auth.'
          : 'Maintenance mode disabled.',
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const savedOn = settings.maintenance.enabled;

  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Maintenance</h2>
            <p>Block platform writes during upgrades.</p>
          </div>
          <span className="sx-chips">
            <SxChip tone={savedOn ? 'incomplete' : 'ready'}>
              {savedOn ? 'Writes blocked' : 'Writes open'}
            </SxChip>
            <SxChip tone="info">Reads keep working</SxChip>
          </span>
        </div>

        <SxPanel
          glyph="!"
          title="Maintenance mode"
          subtitle="Writes blocked, reads open"
          tone={maintenanceEnabled ? 'incomplete' : 'off'}
          statusLabel={maintenanceEnabled ? 'On' : 'Off'}
          toggle={
            <SxToggle
              checked={maintenanceEnabled}
              onChange={setMaintenanceEnabled}
              label="Maintenance mode is on"
            />
          }
        >
          {maintenanceEnabled && !savedOn ? (
            <SxNote tone="incomplete">
              Not saved yet — saving asks for confirmation first.
            </SxNote>
          ) : null}
          <div className="domain-config-grid">
            <label className="inline-field">
              <span>Message shown to API clients</span>
              <input
                value={maintenanceMessage}
                onChange={(event) =>
                  setMaintenanceMessage(event.target.value)
                }
                placeholder="We are upgrading the platform. Please try again soon."
                aria-label="Maintenance message"
              />
            </label>
          </div>
          <SxDisclosure title="What stays open while on" count={4}>
            <SxSteps
              steps={[
                'Sign-in stays open.',
                'Health checks stay open.',
                'Internal sync stays open.',
                'These settings stay open — everything else is read-only.',
              ]}
            />
          </SxDisclosure>
          <div className="progress-actions">
            <button
              type="button"
              className="button button--accent"
              onClick={() => {
                if (maintenanceEnabled && !settings?.maintenance.enabled) {
                  setConfirmEnable(true);
                } else {
                  void saveMaintenance();
                }
              }}
              disabled={busy}
            >
              {busy ? 'Saving…' : 'Save maintenance'}
            </button>
          </div>
        </SxPanel>
      </section>

      {confirmEnable ? (
        <ConfirmDialog
          open
          title="Enable maintenance mode?"
          body="Writes are blocked platform-wide except sign-in, health, internal sync and these settings. Reads keep working."
          confirmLabel="Enable maintenance"
          danger
          busy={busy}
          onConfirm={async () => {
            setConfirmEnable(false);
            await saveMaintenance();
          }}
          onClose={() => setConfirmEnable(false)}
        />
      ) : null}
    </>
  );
}
