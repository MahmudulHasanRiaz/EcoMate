// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockConfig = vi.hoisted(() => ({
  current: null as any,
}));

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('@/context/CartContext', () => ({
  useCart: () => ({ cartCount: 0, cartTotal: 0, setIsCartOpen: vi.fn() }),
}));
vi.mock('@/context/StorefrontConfigContext', () => ({
  useStorefrontConfig: () => ({ config: mockConfig.current }),
}));
vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: any) => <>{children}</>,
  motion: {
    div: ({ children, initial, animate, exit, transition, ...props }: any) => <div {...props}>{children}</div>,
    a: ({ children, initial, animate, exit, transition, ...props }: any) => <a {...props}>{children}</a>,
  },
}));

import FloatingWidgets from '../FloatingWidgets';

function baseConfig(overrides: any = {}) {
  return {
    social: { whatsapp: '', messengerUsername: '' },
    store: { phone: '' },
    order: { whatsapp: '', callNumber: '' },
    currency: { symbol: 'Tk ' },
    branding: { colors: { primary: '#123456', accent: '#abcdef' } },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function renderWidget() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<FloatingWidgets />);
  });
  return container;
}

function byLabel(label: string) {
  return container.querySelector(`[aria-label="${label}"]`);
}

describe('FloatingWidgets contact branding', () => {
  beforeEach(() => {
    mockConfig.current = baseConfig({
      social: { whatsapp: '8801000000000', messengerUsername: 'shop' },
      store: { phone: '8801000000000' },
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    delete document.documentElement.dataset.ecomateLandingContactWidget;
  });

  it('closed contact button uses tenant primary token, not accent/coral', () => {
    const html = renderWidget().innerHTML;
    expect(html).toContain('bg-brand-blue');
    expect(html).toContain('hover:bg-brand-blue-dark/90');
    expect(html).toContain('outline-brand-blue/20');
    expect(html).not.toContain('bg-brand-coral');
    expect(html).not.toContain('outline-brand-coral');
  });

  it('hides the widget entirely when no contact channel is configured', () => {
    mockConfig.current = baseConfig();
    renderWidget();
    expect(byLabel('Open chat options')).toBeNull();
    expect(container.textContent).not.toContain('Support');
  });

  it('open state renders configured WhatsApp, Messenger and call options', () => {
    renderWidget();
    act(() => {
      (byLabel('Open chat options') as HTMLButtonElement).click();
    });
    const wa = byLabel('WhatsApp');
    const messenger = byLabel('Messenger');
    const call = byLabel('Direct Call');
    expect(wa?.getAttribute('href')).toBe('https://wa.me/8801000000000');
    expect(messenger?.getAttribute('href')).toBe('https://m.me/shop');
    expect(call?.getAttribute('href')).toBe('tel:+8801000000000');
    // Channel brand colors preserved.
    expect(wa?.innerHTML).toContain('bg-[#25D366]');
    expect(messenger?.innerHTML).toContain('bg-[#0084FF]');
  });

  it('falls back to order-contact channels when social/store fields are empty', () => {
    mockConfig.current = baseConfig({
      order: { whatsapp: '+880 1711-000000', callNumber: '+8801711000000' },
    });
    renderWidget();
    act(() => {
      (byLabel('Open chat options') as HTMLButtonElement).click();
    });
    expect(byLabel('WhatsApp')?.getAttribute('href')).toBe('https://wa.me/8801711000000');
    expect(byLabel('Direct Call')?.getAttribute('href')).toBe('tel:+8801711000000');
    expect(byLabel('Messenger')).toBeNull();
  });

  it('per-landing contact widget OFF hides the whole Support button', () => {
    // Landing publish with contactWidgetEnabled=false sets this
    // dataset flag server-side; WhatsApp/Messenger/Call are
    // configured, yet no contact widget may show.
    document.documentElement.dataset.ecomateLandingContactWidget = 'off';
    renderWidget();
    expect(byLabel('Open chat options')).toBeNull();
    expect(container.textContent).not.toContain('Support');
    expect(document.documentElement.dataset.ecomateSupport).toBeUndefined();
  });

  it('contact widget OFF applied after mount hides Support (soft navigation)', async () => {
    renderWidget();
    expect(byLabel('Open chat options')).not.toBeNull();
    await act(async () => {
      document.documentElement.dataset.ecomateLandingContactWidget = 'off';
    });
    expect(byLabel('Open chat options')).toBeNull();
    await act(async () => {
      delete document.documentElement.dataset.ecomateLandingContactWidget;
    });
    expect(byLabel('Open chat options')).not.toBeNull();
  });

  it('single support button: live chat is an option inside it, no offset stacking', () => {
    document.documentElement.dataset.ecomateLiveChat = '1';
    const html = renderWidget().innerHTML;
    expect(html).not.toContain('--ecomate-live-chat-offset');
    expect(html).toContain('safe-area-inset-right');
    // Clears the mobile dock (offset + tallest dock + gap), never touches it.
    expect(html).toContain('--ecomate-chat-bottom-mobile');
    expect(html).not.toContain('4.25rem+env(safe-area-inset-bottom)');
    delete document.documentElement.dataset.ecomateLiveChat;
  });
});
