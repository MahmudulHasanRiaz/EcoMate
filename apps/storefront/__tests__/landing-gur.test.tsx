import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import LandingTemplateRenderer from '@/components/landing/TemplateRenderer';
import { StorefrontConfigProvider } from '@/context/StorefrontConfigContext';
import { AuthProvider } from '@/context/AuthContext';
import type { StorefrontConfig } from '@/lib/api/storefront-config';

vi.mock('@/lib/api/auth', () => ({
  getMe: vi.fn().mockResolvedValue(null),
}));

const CONFIG = {
  currency: { code: 'BDT', symbol: '৳' },
  delivery: { charge: 0, freeDeliveryMin: 0 },
  deliveryConfigured: true,
} as unknown as StorefrontConfig;

const IMG = 'https://www.mangolover.com.bd/new-khejurer-gur';

const SECTIONS = [
  {
    type: 'hero', variant: 'gur', layout: 'fan', title: 'খেজুরের গুড়',
    subtitle: 'যে কোনো ৪ কেজি গুড়ের সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি',
    image: `${IMG}/basket.webp`,
    images: [`${IMG}/pack-foil.webp`, `${IMG}/pack-jhola.webp`],
    items: [{ title: 'ফয়েল পাটালি', text: '' }, { title: 'ঝোলা গুড়', text: '' }],
    ctaText: 'অর্ডার করুন', badgeText: 'ম্যাংগো লাভার · রাজশাহী',
  },
  { type: 'trust-badges', variant: 'gur', layout: 'media', title: 'সংবাদমাধ্যমে ম্যাংগো লাভার', images: [], items: [] },
  {
    type: 'product-info', variant: 'gur', layout: 'flavours', title: 'এক বাক্সে পাঁচ স্বাদ',
    subtitle: 'প্রতিটি ৫০০ গ্রাম · সারা দেশে ডেলিভারি ফ্রি', image: `${IMG}/wheel.webp`,
    images: [`${IMG}/jar-jhola.webp`, `${IMG}/jar-bij.webp`],
    items: [
      { title: 'ঝোলা গুড়', text: 'গরম চিতই পিঠা ডুবিয়ে খেতে' },
      { title: 'বীজ গুড়', text: 'মুড়ি আর নারকেলের সঙ্গে মেখে খেতে' },
    ],
  },
  {
    type: 'image-gallery', variant: 'gur', layout: 'journey', title: 'গুড়ের যাত্রা',
    images: [`${IMG}/tree-still.webp`, `${IMG}/village.webp`, `${IMG}/boil-still.webp`],
    items: [
      { title: 'ভোর ৪টা', text: 'গাছে ওঠা' },
      { title: 'ভোর ৬টা', text: 'রস নিয়ে পথে' },
      { title: 'সকাল ৮টা', text: 'উঠোনে রস জ্বাল' },
    ],
  },
  {
    type: 'featured-grid', variant: 'gur', layout: 'picker', title: 'গুড় বেছে নিন',
    subtitle: 'একাধিক নিতে পারেন', badgeText: 'ম্যাংগো লাভার · রাজশাহী', productIds: ['p1'],
  },
  {
    type: 'checkout-form', variant: 'gur', title: '',
    subtitle: '', submitText: 'অর্ডার নিশ্চিত করুন', productId: '',
  },
  {
    type: 'trust-badges', variant: 'gur', layout: 'signoff',
    title: 'বিশ্বাসের সঙ্গে, ম্যাংগো লাভার', subtitle: 'নওহাটা, পবা, রাজশাহী',
    items: [
      { icon: '', text: 'গুড় হাতে পেয়ে কেমন লাগল, জানাবেন আমাদের।' },
      { icon: '', text: 'কল করুন: ০১৩০১-৬৩৬৪৬১' },
    ],
  },
  {
    type: 'faq', variant: 'gur', title: 'ডেলিভারি ও ফেরত নীতি',
    items: [{ question: 'পেমেন্ট শুধু ক্যাশ অন ডেলিভারি।', answer: '' }],
  },
];

const PRODUCTS = [{
  id: 'p1', name: 'গুড়ের ২.৫ কেজি কম্বো', salePrice: 990, basePrice: 1200,
  images: [`${IMG}/card-combo.webp`], variants: [], stock: 10,
}];

function renderGur() {
  return render(
    <StorefrontConfigProvider initialConfig={CONFIG}>
      <AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={PRODUCTS} />
      </AuthProvider>
    </StorefrontConfigProvider>,
  );
}

describe('Gur Lover landing — Space exact port', () => {
  it('renders Space section order and DOM classes', () => {
    const { container } = renderGur();
    const root = container.querySelector('.gur-space');
    expect(root).toBeTruthy();
    const order = [...container.querySelectorAll('section')].map((s) => s.className);
    expect(order).toEqual(['yard', 'shop', 'album', 'nb', 'order-sec']);
    expect(container.querySelector('.prints')?.children.length).toBe(6);
    expect(container.querySelector('.wall')?.children.length).toBe(5);
    expect(screen.getByRole('heading', { name: /পিঠা পায়েশের/ })).toBeTruthy();
    expect(screen.getByText('মুরাদ পারভেজের')).toBeTruthy();
    expect(screen.getByText(/কতটুকু নেবেন/)).toBeTruthy();
    expect(screen.getByText('খেজুরতলায় পিঠার আসর')).toBeTruthy();
    expect(screen.getByText(/পুষ্টিবিদের কথা/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'অর্ডার করুন' })).toBeTruthy();
    expect(screen.getByText('খাতা নং')).toBeTruthy();
    expect(screen.getByPlaceholderText('আপনার সম্পূর্ণ নাম লিখুন')).toBeTruthy();
    expect(screen.getByPlaceholderText('01XXXXXXXXX')).toBeTruthy();
    expect(screen.getByPlaceholderText('বাড়ি / হোল্ডিং, রাস্তা, এলাকা')).toBeTruthy();
    expect(screen.getByText('সর্বমোট')).toBeTruthy();
    expect(screen.getByText(/সম্ভাব্য ডেলিভারি/)).toBeTruthy();
    expect(container.textContent).toContain('১টি গুড় · ডেলিভারিসহ');
    expect(screen.getByRole('link', { name: /কল করুন/ }).getAttribute('href')).toBe('tel:+8801301636461');
  });

  it('canonical order, product-data images, combo preselected, free delivery', () => {
    const names = ['গুড়ের ২.৫ কেজি কম্বো', 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল', 'ইট পাটালি গুড়', 'ঝোলা গুড়', 'বীজ গুড়', 'ফয়েল পাটালি গুড়'];
    const prices = [990, 1780, 400, 400, 500, 410];
    const assigned = names.map((name, i) => ({
      id: `r${i + 1}`, name, salePrice: prices[i], basePrice: prices[i],
      images: [`${IMG}/card-${['combo', 'family', 'brick', 'jhola', 'bij', 'foil'][i]}.webp`], variants: [], stock: 10,
    }));
    const sections = SECTIONS.map((sec: any) => sec.type === 'featured-grid'
      ? { ...sec, productIds: [...assigned].reverse().map((x) => x.id), images: [] } : sec);
    const config = { currency: { code: 'BDT', symbol: '৳' }, delivery: { charge: 60, freeDeliveryMin: 1000 }, deliveryConfigured: true } as unknown as StorefrontConfig;
    const { container } = render(
      <StorefrontConfigProvider initialConfig={config}><AuthProvider>
        <LandingTemplateRenderer sections={sections} products={[...assigned].reverse()} landingSlug="gur-lover" />
      </AuthProvider></StorefrontConfigProvider>,
    );
    const rows = [...container.querySelectorAll('#rows .row')];
    expect(rows.map((r) => r.querySelector('.copy b')?.textContent)).toEqual(names);
    expect(rows[0].querySelector('img.thumb')?.getAttribute('src')).toContain('card-combo');
    expect(rows[5].querySelector('img.thumb')?.getAttribute('src')).toContain('card-foil');
    expect(rows[0].getAttribute('data-checked')).toBe('true');
    expect(rows[0].textContent).toContain('হোম ডেলিভারি');
    expect(rows[2].textContent).toContain('মিনিমাম অর্ডার ২ কেজি');
    // Shop showcase: 5 rows, family checkout-only (Space SHOP).
    expect(container.querySelectorAll('#products article').length).toBe(5);
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন/ }).textContent).toContain('৳৯৯০');
  });

  it('imageless products render no template fallback image in rows', () => {
    const assigned = [1, 2].map((i) => ({ id: `x${i}`, name: `ঝোলা গুড় ${i}`, salePrice: 400, basePrice: 520, images: [], variants: [], stock: 10 }));
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}><AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={assigned} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    expect(container.querySelectorAll('#rows img')).toHaveLength(0);
    expect(container.querySelectorAll('.gal-slide img')).toHaveLength(0);
  });

  it('explicit freeDelivery false bills tenant charge', () => {
    const sections = SECTIONS.map((sec: any) => sec.type === 'checkout-form' ? { ...sec, freeDelivery: false } : sec);
    const config = { currency: { code: 'BDT', symbol: '৳' }, delivery: { charge: 60, freeDeliveryMin: 1000 }, deliveryConfigured: true } as unknown as StorefrontConfig;
    render(
      <StorefrontConfigProvider initialConfig={config}><AuthProvider>
        <LandingTemplateRenderer sections={sections} products={PRODUCTS} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন/ }).textContent).toContain('৳১,০৫০');
  });

  it('stepper updates bill total', () => {
    const { container } = renderGur();
    const plus = screen.getAllByRole('button', { name: 'বাড়ান' });
    fireEvent.click(plus[0]);
    expect(container.querySelector('#submitTotal')?.textContent).toContain('১,৯৮০');
  });

  it('Space fonts, sweet viewBox, chk ids; per-field errors on empty submit', () => {
    const { container } = renderGur();
    expect(container.querySelector('link[href*="Galada"]')).toBeTruthy();
    expect(container.querySelector('link[href*="Noto+Serif+Bengali"]')).toBeTruthy();
    expect(container.querySelector('.pairing svg')?.getAttribute('viewBox')).toBe('0 0 120 112');
    expect(container.querySelector('#chk-combo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন/ }));
    expect(container.querySelector('#nameError')?.textContent).toContain('কমপক্ষে ২ অক্ষরে');
    expect(container.querySelector('#km-name')?.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#phoneError')).toBeTruthy();
    expect(container.querySelector('#addressError')).toBeTruthy();
  });

  it('shop showcase picks 1kg bij over 500g sibling', () => {
    const assigned = [
      { id: 'b500', name: 'খেজুরের বীজ গুড় ৫০০ গ্রাম', salePrice: 250, basePrice: 250, images: [`${IMG}/bij500.webp`], variants: [], stock: 10 },
      { id: 'b1k', name: 'খেজুরের বীজ গুড়', salePrice: 500, basePrice: 620, images: [`${IMG}/bij1k.webp`], variants: [], stock: 10 },
    ];
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}><AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={assigned} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    const shopImg = container.querySelector('#products article .product-print img');
    expect(shopImg?.getAttribute('src')).toContain('bij1k');
    // duplicate keys get unique row ids
    const ids = [...container.querySelectorAll('#rows .row')].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('gallery is canonical six slides, Bangla display name, 500g label', () => {
    const names = ['গুড়ের ২.৫ কেজি কম্বো | Combo', 'ফ্যামিলি কম্বো-০২', 'ইট পাটালি গুড়', 'ঝোলা গুড় | Jhola', 'বীজ গুড়', 'ফয়েল পাটালি গুড়', 'খেজুরের বীজ গুড় ৫০০ গ্রাম'];
    const assigned = names.map((name, i) => ({ id: `g${i}`, name, salePrice: 400, basePrice: 400, images: [`${IMG}/g${i}.webp`], variants: [], stock: 10 }));
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}><AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={assigned} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    expect(container.querySelectorAll('.gal-slide')).toHaveLength(6);
    expect(container.querySelectorAll('#galCapsule button')).toHaveLength(6);
    expect(container.textContent).not.toContain('Date Palm');
    expect(container.textContent).not.toContain('| Jhola');
    const row500 = [...container.querySelectorAll('#rows .row')].find((r) => r.querySelector('.copy b')?.textContent?.includes('৫০০ গ্রাম'));
    expect(row500?.querySelector('.rprice')?.textContent).toContain('/ ৫০০ গ্রাম');
  });
});

describe('Gur landing — CN parity fixes', () => {
  it('delivery line/memo use tenant config, not Space ৳100, when freeDelivery off', () => {
    const sections = SECTIONS.map((sec: any) => sec.type === 'checkout-form' ? { ...sec, freeDelivery: false } : sec);
    const config = { currency: { code: 'BDT', symbol: '৳' }, delivery: { charge: 120, freeDeliveryMin: 2600 }, deliveryConfigured: true } as unknown as StorefrontConfig;
    const { container } = render(
      <StorefrontConfigProvider initialConfig={config}><AuthProvider>
        <LandingTemplateRenderer sections={sections} products={PRODUCTS} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    expect(container.querySelector('#deliveryLine')?.textContent).toContain('৳১২০');
    expect(container.querySelector('#deliveryLine')?.textContent).not.toContain('৳১০০');
    // combo no longer promises free shipping the bill does not give
    expect(container.querySelector('#rows')?.textContent).not.toContain('হোম ডেলিভারি');
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন/ }).textContent).toContain('১,১১০');
  });

  it('variant chips switch price/label; stock 0 unselectable', () => {
    const assigned = [{
      id: 'v1', name: 'ঝোলা গুড়', salePrice: 400, basePrice: 400,
      images: [`${IMG}/jhola.webp`], stock: 10,
      variants: [
        { id: 'va', isActive: true, price: 400, stock: 10, attributeValues: [{ attributeValue: { value: '১ কেজি' } }] },
        { id: 'vb', isActive: true, price: 250, stock: 10, attributeValues: [{ attributeValue: { value: '৫০০ গ্রাম' } }] },
      ],
    }, {
      id: 'v2', name: 'বীজ গুড়', salePrice: 500, basePrice: 500,
      images: [`${IMG}/bij.webp`], variants: [], stock: 0,
    }];
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}><AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={assigned} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    const chip = screen.getByRole('button', { name: '৫০০ গ্রাম' });
    fireEvent.click(chip);
    const row = container.querySelector('#row-jhola');
    expect(row?.querySelector('.rprice')?.textContent).toContain('৳২৫০');
    expect(row?.querySelector('.rprice')?.textContent).toContain('/ ৫০০ গ্রাম');
    const bijRow = container.querySelector('#row-bij');
    expect(bijRow?.textContent).toContain('স্টক শেষ');
    expect((bijRow?.querySelector('input[type=checkbox]') as HTMLInputElement)?.disabled).toBe(true);
  });

  it('config contact wins over Space fallback in footer', () => {
    const config = {
      currency: { code: 'BDT', symbol: '৳' }, delivery: { charge: 0, freeDeliveryMin: 0 }, deliveryConfigured: true,
      store: { name: 'Demo', phone: '01712345678', address: 'ঢাকা, বাংলাদেশ' },
      order: { callNumber: '', whatsapp: '01712345678' }, social: { whatsapp: '' },
    } as unknown as StorefrontConfig;
    const { container } = render(
      <StorefrontConfigProvider initialConfig={config}><AuthProvider>
        <LandingTemplateRenderer sections={SECTIONS} products={PRODUCTS} />
      </AuthProvider></StorefrontConfigProvider>,
    );
    expect(screen.getByRole('link', { name: /কল করুন/ }).getAttribute('href')).toBe('tel:01712345678');
    expect(container.querySelector('.ft-copy')?.textContent).toContain('ঢাকা, বাংলাদেশ');
  });
});
