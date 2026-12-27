import { useState } from 'react';
import { useAuth } from '../../auth';
import { ConfirmDialog } from '../../components/ui';
import { MediaImageField } from '../../components/media-image-field';
import { errorMessage, readJson } from '../../lib/api';
import {
  PAYMENT_METHOD_TYPES,
  paymentMethodLabel,
} from '../../lib/settings';
import type { PaymentMethod } from '../../types';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxDisclosure, SxNote, SxPanel, SxToggle } from './settings-ui';

type MethodConfirm =
  | { kind: 'method-toggle'; method: PaymentMethod }
  | { kind: 'method-delete'; method: PaymentMethod }
  | null;

export function PaymentMethodsSection({
  methods,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [showMethodForm, setShowMethodForm] = useState(false);
  const [editingMethodId, setEditingMethodId] = useState<string | null>(null);
  const [methodType, setMethodType] = useState('BKASH');
  const [methodName, setMethodName] = useState('');
  const [methodAccountName, setMethodAccountName] = useState('');
  const [methodAccountNumber, setMethodAccountNumber] = useState('');
  const [methodInstructions, setMethodInstructions] = useState('');
  const [methodQrUrl, setMethodQrUrl] = useState('');
  const [methodIsActive, setMethodIsActive] = useState(true);
  const [methodVisibility, setMethodVisibility] = useState<
    'PUBLIC' | 'ADMIN_ONLY'
  >('PUBLIC');
  const [methodSortOrder, setMethodSortOrder] = useState('0');
  const [confirm, setConfirm] = useState<MethodConfirm>(null);
  const [busy, setBusy] = useState<string | null>(null);

  function startAddMethod() {
    setEditingMethodId(null);
    setMethodType('BKASH');
    setMethodName('');
    setMethodAccountName('');
    setMethodAccountNumber('');
    setMethodInstructions('');
    setMethodQrUrl('');
    setMethodIsActive(true);
    setMethodVisibility('PUBLIC');
    setMethodSortOrder('0');
    setShowMethodForm(true);
  }

  function startEditMethod(method: PaymentMethod) {
    setEditingMethodId(method.id);
    setMethodType(method.type);
    setMethodName(method.name);
    setMethodAccountName(method.accountName ?? '');
    setMethodAccountNumber(method.accountNumber ?? '');
    setMethodInstructions(method.instructions ?? '');
    setMethodQrUrl(method.qrMediaUrl ?? '');
    setMethodIsActive(method.isActive);
    setMethodVisibility(method.visibility ?? 'PUBLIC');
    setMethodSortOrder(String(method.sortOrder));
    setShowMethodForm(true);
  }

  async function saveMethod() {
    if (!methodName.trim()) {
      onError('Give the payment method a name.');
      return;
    }
    setBusy('method');
    onError('');
    try {
      const body = JSON.stringify({
        type: methodType,
        name: methodName.trim(),
        accountName: methodAccountName.trim(),
        accountNumber: methodAccountNumber.trim(),
        instructions: methodInstructions.trim(),
        qrMediaUrl: methodQrUrl.trim(),
        isActive: methodIsActive,
        visibility: methodVisibility,
        sortOrder: Number(methodSortOrder),
      });
      if (editingMethodId) {
        await api(`/billing/methods/${editingMethodId}`, {
          method: 'PATCH',
          body,
        }).then((r) => readJson(r));
      } else {
        await api('/billing/methods', { method: 'POST', body }).then((r) =>
          readJson(r),
        );
      }
      setShowMethodForm(false);
      setEditingMethodId(null);
      onSaved(
        editingMethodId ? 'Payment method updated.' : 'Payment method added.',
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function toggleMethod(method: PaymentMethod) {
    setBusy(`method-${method.id}`);
    onError('');
    try {
      await api(`/billing/methods/${method.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !method.isActive }),
      }).then((r) => readJson(r));
      onSaved(
        method.isActive
          ? `${method.name} deactivated.`
          : `${method.name} activated.`,
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function deleteMethod(method: PaymentMethod) {
    setBusy(`method-${method.id}`);
    onError('');
    try {
      await api(`/billing/methods/${method.id}`, { method: 'DELETE' }).then(
        (r) => readJson(r),
      );
      onSaved(`${method.name} deleted.`);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Payment methods</h2>
            <p>Manual methods tenants pay with. Public methods show at tenant checkout and signup; admin-only methods stay in this console.</p>
          </div>
          <span className="sx-chips">
            <SxChip tone={methods.some((m) => m.isActive) ? 'ready' : 'incomplete'}>
              {methods.filter((m) => m.isActive).length} active
            </SxChip>
            <SxChip tone="off">
              {methods.filter((m) => !m.isActive).length} inactive
            </SxChip>
          </span>
          <button
            type="button"
            className="button button--accent"
            onClick={startAddMethod}
            disabled={!!busy}
          >
            Add method
          </button>
        </div>

        {methods.length === 0 ? (
          <SxNote tone="incomplete">
            No payment methods yet — add one to accept manual payments.
          </SxNote>
        ) : (
          methods.map((method) => (
            <SxPanel
              key={method.id}
              glyph={paymentMethodLabel(method.type).charAt(0) || '$'}
              title={method.name}
              subtitle={paymentMethodLabel(method.type)}
              tone={method.isActive ? 'ready' : 'off'}
              statusLabel={method.isActive ? 'Active' : 'Inactive'}
              toggle={
                <SxToggle
                  checked={method.isActive}
                  onChange={() =>
                    setConfirm({ kind: 'method-toggle', method })
                  }
                  label={
                    method.isActive
                      ? `Deactivate ${method.name}`
                      : `Activate ${method.name}`
                  }
                  disabled={!!busy}
                />
              }
            >
              <span className="sx-chips">
                <SxChip tone="info">
                  {method.accountNumber ?? method.accountName ?? 'No account'}
                </SxChip>
                {method.accountNumber && method.accountName ? (
                  <SxChip>{method.accountName}</SxChip>
                ) : null}
                <SxChip>Order {method.sortOrder}</SxChip>
                {method.qrMediaUrl ? <SxChip tone="ready">QR set</SxChip> : null}
                <SxChip tone={method.visibility === 'ADMIN_ONLY' ? 'info' : 'ready'}>
                  {method.visibility === 'ADMIN_ONLY'
                    ? 'Admin only'
                    : 'Public'}
                </SxChip>
                {method.instructions ? (
                  <SxChip tone="ready">Instructions set</SxChip>
                ) : null}
              </span>
              {method.qrMediaUrl ? (
                <img
                  src={method.qrMediaUrl}
                  alt={`${method.name} QR code`}
                  style={{
                    width: 72,
                    height: 72,
                    objectFit: 'contain',
                    background: '#fff',
                    borderRadius: 4,
                    border: '1px solid var(--em-border)',
                  }}
                />
              ) : null}
              <div className="row-actions">
                <button
                  type="button"
                  className="button button--sm"
                  onClick={() => startEditMethod(method)}
                  disabled={!!busy}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="button button--sm button--ghost"
                  onClick={() => setConfirm({ kind: 'method-toggle', method })}
                  disabled={!!busy}
                >
                  {method.isActive ? 'Deactivate' : 'Activate'}
                </button>
                <button
                  type="button"
                  className="button button--sm button--danger"
                  onClick={() => setConfirm({ kind: 'method-delete', method })}
                  disabled={!!busy}
                >
                  Delete
                </button>
              </div>
            </SxPanel>
          ))
        )}

        <SxDisclosure title="Deleting vs deactivating">
          <SxNote tone="incomplete">
            Deactivate instead of deleting a method that proofs or payments
            already reference.
          </SxNote>
        </SxDisclosure>

        {showMethodForm ? (
          <SxPanel
            glyph="+"
            title={
              editingMethodId ? `Edit ${methodName || 'method'}` : 'Add method'
            }
            subtitle={paymentMethodLabel(methodType)}
            tone="info"
            statusLabel={editingMethodId ? 'Editing' : 'New'}
          >
            <div className="domain-config-grid">
              <label className="inline-field">
                <span>Type</span>
                <select
                  value={methodType}
                  onChange={(event) => setMethodType(event.target.value)}
                  aria-label="Payment method type"
                >
                  {PAYMENT_METHOD_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {paymentMethodLabel(type)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="inline-field">
                <span>Name</span>
                <input
                  value={methodName}
                  onChange={(event) => setMethodName(event.target.value)}
                  placeholder="bKash Personal"
                  aria-label="Payment method name"
                />
              </label>
              <label className="inline-field">
                <span>Account name</span>
                <input
                  value={methodAccountName}
                  onChange={(event) => setMethodAccountName(event.target.value)}
                  placeholder="Optional"
                  aria-label="Account name"
                />
              </label>
              <label className="inline-field">
                <span>Account number</span>
                <input
                  value={methodAccountNumber}
                  onChange={(event) =>
                    setMethodAccountNumber(event.target.value)
                  }
                  placeholder="Optional"
                  aria-label="Account number"
                />
              </label>
              <label className="inline-field">
                <span>Sort order</span>
                <input
                  type="number"
                  min="0"
                  value={methodSortOrder}
                  onChange={(event) => setMethodSortOrder(event.target.value)}
                  aria-label="Sort order"
                />
              </label>
              <MediaImageField
                label="QR image"
                title="Choose a QR image"
                value={methodQrUrl}
                onChange={setMethodQrUrl}
                folder="payment-methods"
                previewSize="lg"
                hint="Optional — shown to tenants at payment time."
              />
              <div className="inline-field">
                <span>Visibility</span>
                <div
                  className="segmented"
                  role="group"
                  aria-label="Payment method visibility"
                >
                  <button
                    type="button"
                    className={
                      methodVisibility === 'PUBLIC'
                        ? 'button button--accent-outline button--sm'
                        : 'button button--sm'
                    }
                    aria-pressed={methodVisibility === 'PUBLIC'}
                    onClick={() => setMethodVisibility('PUBLIC')}
                  >
                    Public (checkout / signup)
                  </button>
                  <button
                    type="button"
                    className={
                      methodVisibility === 'ADMIN_ONLY'
                        ? 'button button--accent-outline button--sm'
                        : 'button button--sm'
                    }
                    aria-pressed={methodVisibility === 'ADMIN_ONLY'}
                    onClick={() => setMethodVisibility('ADMIN_ONLY')}
                  >
                    Admin only
                  </button>
                </div>
                <span className="muted-note">
                  {methodVisibility === 'ADMIN_ONLY'
                    ? 'Hidden from tenant checkout and signup — console operators only.'
                    : 'Shown to tenants when they pay an invoice.'}
                </span>
              </div>
              <div className="inline-field">
                <span>Active</span>
                <SxToggle
                  checked={methodIsActive}
                  onChange={setMethodIsActive}
                  label="Payment method active"
                />
              </div>
              <label className="inline-field">
                <span>Payment instructions</span>
                <input
                  value={methodInstructions}
                  onChange={(event) =>
                    setMethodInstructions(event.target.value)
                  }
                  placeholder="Shown to tenants at payment time"
                  aria-label="Payment instructions"
                />
              </label>
            </div>
            <span className="sx-chips">
              <SxChip tone={methodName.trim() ? 'ready' : 'incomplete'}>
                Name {methodName.trim() ? 'set' : 'required'}
              </SxChip>
              <SxChip tone={methodAccountNumber.trim() ? 'ready' : 'off'}>
                Account {methodAccountNumber.trim() ? 'set' : 'optional'}
              </SxChip>
              <SxChip tone={methodQrUrl.trim() ? 'ready' : 'off'}>
                QR {methodQrUrl.trim() ? 'set' : 'optional'}
              </SxChip>
              <SxChip tone="info">
                {methodVisibility === 'ADMIN_ONLY' ? 'Admin only' : 'Public'}
              </SxChip>
              <SxChip tone={methodIsActive ? 'ready' : 'off'}>
                {methodIsActive ? 'Active' : 'Inactive'}
              </SxChip>
            </span>
            <div className="progress-actions">
              <button
                type="button"
                className="button button--accent"
                onClick={() => void saveMethod()}
                disabled={!!busy}
              >
                {busy === 'method'
                  ? 'Saving…'
                  : editingMethodId
                    ? 'Save changes'
                    : 'Add method'}
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => {
                  setShowMethodForm(false);
                  setEditingMethodId(null);
                }}
                disabled={!!busy}
              >
                Cancel
              </button>
            </div>
          </SxPanel>
        ) : null}
      </section>

      {confirm ? (
        <ConfirmDialog
          open
          title={
            confirm.kind === 'method-toggle'
              ? confirm.method.isActive
                ? `Deactivate ${confirm.method.name}?`
                : `Activate ${confirm.method.name}?`
              : `Delete ${confirm.method.name}?`
          }
          body={
            confirm.kind === 'method-toggle'
              ? confirm.method.isActive
                ? 'Tenants will no longer see this method when they pay. Existing proofs and payments are unaffected.'
                : 'Tenants will see this method when they pay an invoice.'
              : 'Methods referenced by proofs or payments cannot be deleted — deactivate them instead.'
          }
          confirmLabel={
            confirm.kind === 'method-toggle'
              ? confirm.method.isActive
                ? 'Deactivate'
                : 'Activate'
              : 'Delete method'
          }
          danger={
            confirm.kind === 'method-delete' ||
            (confirm.kind === 'method-toggle' && confirm.method.isActive)
          }
          busy={busy === `method-${confirm.method.id}`}
          onConfirm={async () => {
            const current = confirm;
            setConfirm(null);
            if (current.kind === 'method-toggle')
              await toggleMethod(current.method);
            else await deleteMethod(current.method);
          }}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </>
  );
}
