// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/context/StorefrontConfigContext', () => ({
  useStorefrontConfig: () => ({
    config: {
      // TrackingScripts licence-gates each platform via hasPlanFeature;
      // without this the Meta pixel is (correctly) suppressed and the
      // component renders nothing at all — no script, no banner.
      planFeatures: ['integration_meta'],
      meta: { pixelEnabled: true, pixelId: '1234567890', pixelIds: ['1234567890'], purchaseMode: 'instant' },
      tiktok: { pixelEnabled: false, pixelCode: '', purchaseMode: 'instant' },
    },
  }),
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));
vi.mock('next/script', () => ({
  default: (props: any) => <script data-testid={props.id} />,
}));

import TrackingScripts from '../TrackingScripts';

let container: HTMLDivElement;
let root: Root;

async function renderScripts() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<TrackingScripts />);
  });
  // Flush the /tracking/config fetch promise chain.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function mockConfig(consentRequired: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      json: async () => ({ consentRequired, ga4: null, clarity: null }),
    })),
  );
}

describe('TrackingScripts consent banner', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
  });

  it('default OFF: no banner, tracking script loads', async () => {
    mockConfig(false);
    const el = await renderScripts();
    expect(el.querySelector('[aria-label="Cookie consent"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-tracking-init"]')).not.toBeNull();
  });

  it('enabled + undecided: banner shows, no tracking script', async () => {
    mockConfig(true);
    const el = await renderScripts();
    expect(el.querySelector('[aria-label="Cookie consent"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="app-tracking-init"]')).toBeNull();
  });

  it('accept persists the decision and loads tracking', async () => {
    mockConfig(true);
    const el = await renderScripts();
    const accept = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Accept',
    )!;
    await act(async () => {
      accept.click();
    });
    expect(localStorage.getItem('ecomate_tracking_consent')).toBe('granted');
    expect(el.querySelector('[aria-label="Cookie consent"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-tracking-init"]')).not.toBeNull();
  });

  it('decline persists the decision and keeps tracking blocked', async () => {
    mockConfig(true);
    const el = await renderScripts();
    const decline = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Decline',
    )!;
    await act(async () => {
      decline.click();
    });
    expect(localStorage.getItem('ecomate_tracking_consent')).toBe('revoked');
    expect(el.querySelector('[aria-label="Cookie consent"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-tracking-init"]')).toBeNull();
  });

  it('previously granted: no banner, tracking loads', async () => {
    localStorage.setItem('ecomate_tracking_consent', 'granted');
    mockConfig(true);
    const el = await renderScripts();
    expect(el.querySelector('[aria-label="Cookie consent"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-tracking-init"]')).not.toBeNull();
  });
});
