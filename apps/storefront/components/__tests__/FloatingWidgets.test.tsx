import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('@/context/CartContext', () => ({
  useCart: () => ({ cartCount: 0, cartTotal: 0, setIsCartOpen: vi.fn() }),
}));
vi.mock('@/context/StorefrontConfigContext', () => ({
  useStorefrontConfig: () => ({
    config: {
      social: { whatsapp: '8801000000000', messengerUsername: 'shop' },
      store: { phone: '8801000000000' },
      currency: { symbol: 'Tk ' },
      branding: { colors: { primary: '#123456', accent: '#abcdef' } },
    },
  }),
}));
vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: any) => <>{children}</>,
  motion: {
    div: ({ children, ...props }: any) => <div {...props}>{children}</div>,
    a: ({ children, ...props }: any) => <a {...props}>{children}</a>,
  },
}));

import FloatingWidgets from '../FloatingWidgets';

describe('FloatingWidgets contact branding', () => {
  it('closed contact button uses tenant primary token, not accent/coral', () => {
    const html = renderToString(<FloatingWidgets />);
    expect(html).toContain('bg-brand-blue');
    expect(html).toContain('hover:bg-brand-blue-dark/90');
    expect(html).toContain('outline-brand-blue/20');
    expect(html).not.toContain('bg-brand-coral');
    expect(html).not.toContain('outline-brand-coral');
  });
});
