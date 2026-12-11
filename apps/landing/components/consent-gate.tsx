'use client';

import { useEffect, useState, type ReactNode } from 'react';

const STORAGE_KEY = 'ecomate_landing_tracking_consent';

/**
 * Consent gate for the landing page's own tracking tags (Boss
 * 2026-12-09). Default OFF (console Settings → Tracking): children
 * render immediately, exactly as before. When the operator enables
 * consent, no tracking script mounts until the visitor accepts the
 * banner; declining keeps every tag blocked. The decision persists
 * in localStorage so it is asked once.
 *
 * Minimal, English only, theme-aware via the landing --mk-* variables
 * (light + html.dark values live in globals.css).
 */
export function ConsentGate({
  consentRequired,
  children,
}: {
  consentRequired: boolean;
  children: ReactNode;
}) {
  const [decision, setDecision] = useState<
    'unknown' | 'granted' | 'revoked' | 'undecided'
  >('unknown');

  useEffect(() => {
    if (!consentRequired) return;
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(STORAGE_KEY);
    } catch {
      /* storage unavailable — treat as undecided */
    }
    setDecision(
      stored === 'granted' || stored === 'revoked' ? stored : 'undecided',
    );
  }, [consentRequired]);

  if (!consentRequired || decision === 'granted') return <>{children}</>;
  if (decision !== 'undecided') return null;

  const decide = (granted: boolean) => {
    try {
      localStorage.setItem(STORAGE_KEY, granted ? 'granted' : 'revoked');
    } catch {
      /* storage unavailable — state still flips for this visit */
    }
    setDecision(granted ? 'granted' : 'revoked');
  };

  return (
    <div
      role="region"
      aria-label="Cookie consent"
      style={{
        position: 'fixed',
        right: 12,
        bottom: 12,
        left: 12,
        maxWidth: 400,
        marginLeft: 'auto',
        zIndex: 99998,
        borderRadius: 8,
        border: '1px solid var(--mk-bd, #e2e8f0)',
        background: 'var(--mk-bg, #fff)',
        color: 'var(--mk-tx, #0f172a)',
        padding: 12,
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.16)',
        fontSize: 14,
      }}
    >
      <p style={{ margin: 0 }}>
        We use cookies to measure visits and improve EcoMate.
      </p>
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button
          type="button"
          onClick={() => decide(true)}
          style={{
            borderRadius: 6,
            border: 'none',
            padding: '6px 12px',
            fontSize: 14,
            fontWeight: 500,
            color: '#fff',
            background: 'var(--mk-ac, #1446cb)',
            cursor: 'pointer',
          }}
        >
          Accept
        </button>
        <button
          type="button"
          onClick={() => decide(false)}
          style={{
            borderRadius: 6,
            border: '1px solid var(--mk-bd, #e2e8f0)',
            padding: '6px 12px',
            fontSize: 14,
            fontWeight: 500,
            color: 'inherit',
            background: 'transparent',
            cursor: 'pointer',
          }}
        >
          Decline
        </button>
      </div>
    </div>
  );
}
