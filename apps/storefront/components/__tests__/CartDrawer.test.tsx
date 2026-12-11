import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { StorefrontConfigProvider } from '@/context/StorefrontConfigContext';
import { AuthProvider } from '@/context/AuthContext';
import { CartProvider, useCart } from '@/context/CartContext';
import type { StorefrontConfig } from '@/lib/api/storefront-config';
import type { CartItem } from '@/lib/types';
import CartDrawer from '../CartDrawer';

const { pushMock, getProductsMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  getProductsMock: vi.fn().mockResolvedValue({ data: [] }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
  usePathname: () => '/',
}));
vi.mock('@/lib/api/products', () => ({ getProducts: getProductsMock, getProductCards: getProductsMock }));
vi.mock('@/lib/api/auth', () => ({ getMe: vi.fn().mockResolvedValue(null) }));

const CONFIG = {
  store: { name: 'Store' },
  currency: { code: 'BDT', symbol: '৳' },
  delivery: { freeDeliveryMin: 0 },
  features: {},
  menu: { header: { items: [] }, mobile: { items: [] }, footer: { version: 1, configured: false, groups: [], columns: [] } },
  planFeatures: [],
} as unknown as StorefrontConfig;

const ITEM: CartItem = { id: 'p1', name: 'Test Product', price: 100, quantity: 1 };

function Probe() {
  const { addToCart, setIsCartOpen, isCartOpen } = useCart();
  return (
    <div>
      <button onClick={() => addToCart(ITEM)}>add</button>
      <button onClick={() => setIsCartOpen(true)}>open</button>
      <button onClick={() => setIsCartOpen(false)}>close</button>
      <span data-testid="open-state">{isCartOpen ? 'open' : 'closed'}</span>
    </div>
  );
}

function renderDrawer() {
  return render(
    <StorefrontConfigProvider initialConfig={CONFIG}>
      <AuthProvider>
        <CartProvider>
          <Probe />
          <CartDrawer />
        </CartProvider>
      </AuthProvider>
    </StorefrontConfigProvider>
  );
}

describe('CartDrawer', () => {
  afterEach(() => {
    document.body.style.overflow = '';
  });

  it('locks body scroll while open and restores it on close (mobile scroll bleed fix)', () => {
    renderDrawer();
    expect(document.body.style.overflow).toBe('');

    fireEvent.click(screen.getByText('add'));
    expect(screen.getByTestId('open-state').textContent).toBe('open');
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.click(screen.getByText('close'));
    expect(document.body.style.overflow).toBe('');
  });

  it('stays mounted and slides in/out instead of popping (single animation owner)', () => {
    const { container } = renderDrawer();
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.className).toContain('translate-x-full');

    fireEvent.click(screen.getByText('add'));
    expect(dialog.className).toContain('translate-x-0');

    fireEvent.click(screen.getByText('close'));
    expect(dialog.className).toContain('translate-x-full');
  });

  it('keeps the closed drawer out of the tab order and accessibility tree (inert, not aria-hidden)', () => {
    const { container } = renderDrawer();
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    const isInert = (el: HTMLElement) =>
      el.hasAttribute('inert') || (el as unknown as { inert?: boolean }).inert === true;

    // Closed on mount: inert, and NOT aria-hidden — aria-hidden over
    // focusable descendants is the Lighthouse agentic-browsing failure
    // ("Accessibility tree is not well-formed", PSI 2026-11-05).
    expect(isInert(dialog)).toBe(true);
    expect(dialog.hasAttribute('aria-hidden')).toBe(false);

    fireEvent.click(screen.getByText('open'));
    expect(isInert(dialog)).toBe(false);

    fireEvent.click(screen.getByText('close'));
    expect(isInert(dialog)).toBe(true);
  });

  it('runs the checkout pulse a bounded number of times, never infinitely', () => {
    renderDrawer();
    fireEvent.click(screen.getByText('add'));
    const checkout = screen.getByText('Checkout');
    expect(checkout.className).toContain('animate-[bump_1.5s_ease-in-out_2]');
    expect(checkout.className).not.toContain('infinite');
  });

  it('renders the cart content area with overscroll containment', () => {
    renderDrawer();
    fireEvent.click(screen.getByText('add'));
    expect(document.querySelector('.overscroll-contain')).toBeTruthy();
  });

  it('sizes the panel to the dynamic viewport so mobile chrome cannot resize it mid-slide', () => {
    const { container } = renderDrawer();
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.className).toContain('h-dvh');
    expect(dialog.className).toContain('will-change-transform');
  });

  it('fetches upsells once per page load, not once per open', () => {
    renderDrawer();
    const callsAfterMount = getProductsMock.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    fireEvent.click(screen.getByText('add'));
    fireEvent.click(screen.getByText('close'));
    fireEvent.click(screen.getByText('open'));
    fireEvent.click(screen.getByText('close'));
    fireEvent.click(screen.getByText('open'));
    expect(getProductsMock.mock.calls.length).toBe(callsAfterMount);
  });

  it('holds the upsell section place with a skeleton while featured products load', () => {
    getProductsMock.mockImplementationOnce(() => new Promise(() => {}));
    renderDrawer();
    fireEvent.click(screen.getByText('add'));
    expect(screen.getByTestId('upsell-skeleton')).toBeTruthy();
  });
});
