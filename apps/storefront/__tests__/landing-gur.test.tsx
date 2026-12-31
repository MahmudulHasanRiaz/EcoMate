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

describe('Gur Lover landing renderer', () => {
  it('renders the original composition and Bangla memo checkout', () => {
    renderGur();
    expect(screen.getByText('খেজুরের গুড়')).toBeTruthy();
    expect(screen.getByText(/৫০০ গ্রাম ঝোলা গুড় ফ্রি/)).toBeTruthy();
    expect(screen.getByText('ফয়েল পাটালি')).toBeTruthy();
    expect(screen.getAllByText('এক বাক্সে পাঁচ স্বাদ').length).toBe(2);
    expect(screen.getByText('গরম চিতই পিঠা ডুবিয়ে খেতে')).toBeTruthy();
    expect(screen.getByText('ভোর ৪টা')).toBeTruthy();
    expect(screen.getAllByText('উঠোনে রস জ্বাল').length).toBe(2);
    // Picker row: Bangla-digit price + compare-at strike.
    expect(screen.getAllByText(/৳৯৯০/).length).toBeGreaterThan(0);
    expect(screen.getByText(/৳১,২০০/)).toBeTruthy();
    // Checkout steps ২/৩ in Bangla, no English form labels.
    expect(screen.getByText('কোথায় পাঠাব?')).toBeTruthy();
    expect(screen.getByPlaceholderText('আপনার নাম')).toBeTruthy();
    expect(screen.getByPlaceholderText('মোবাইল নম্বর')).toBeTruthy();
    expect(screen.getByPlaceholderText('সম্পূর্ণ ঠিকানা')).toBeTruthy();
    expect(screen.getByText(/আপনার বিল/)).toBeTruthy();
    expect(screen.getByText('সর্বমোট')).toBeTruthy();
    expect(screen.queryByText('Order Summary')).toBeNull();
    expect(screen.queryByPlaceholderText('Your Full Name')).toBeNull();
    expect(screen.getByText('পেমেন্ট শুধু ক্যাশ অন ডেলিভারি।')).toBeTruthy();
    // One order block: heading above step ১, estimate + terms in bill.
    expect(screen.getByRole('heading', { name: 'অর্ডার করুন' })).toBeTruthy();
    expect(screen.getByText(/সম্ভাব্য ডেলিভারি/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'শর্তাবলি' }).every((a) => a.getAttribute('href') === '/terms-conditions')).toBe(true);
    expect(screen.getAllByRole('link', { name: 'রিটার্ন নীতিমালা' }).every((a) => a.getAttribute('href') === '/refund-policy')).toBe(true);
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন · ৳৯৯০/ })).toBeTruthy();
    // Sign-off call / WhatsApp from the seeded phone.
    expect(screen.getByRole('link', { name: /কল করুন/ }).getAttribute('href')).toBe('tel:+8801301636461');
    expect(screen.getByRole('link', { name: 'হোয়াটসঅ্যাপ' }).getAttribute('href')).toBe('https://wa.me/8801301636461');
  });

  it('product grid renders assigned order with images, not API reverse order', () => {
    const names = [
      'গুড়ের ২.৫ কেজি কম্বো', 'ফ্যামিলি কম্বো-০২', 'ইট পাটালি গুড়',
      'ঝোলা গুড় প্যাক', 'বীজ গুড় প্যাক', 'ফয়েল পাটালি গুড়',
    ];
    const assigned = names.map((name, i) => ({
      id: `g${i + 1}`, name, salePrice: 990 - i * 100, basePrice: 1200,
      images: [`${IMG}/card-${i + 1}.webp`], variants: [], stock: 10,
    }));
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'featured-grid'
        ? { ...sec, productIds: assigned.map((p) => p.id) }
        : sec,
    );
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          {/* API newest-first: exactly the staging reverse order. */}
          <LandingTemplateRenderer sections={sections} products={[...assigned].reverse()} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    const grid = container.querySelector('[data-gur-product-grid]');
    expect(grid).toBeTruthy();
    expect(grid?.className).toContain('lg:grid-cols-3');
    const cards = [...(grid?.querySelectorAll('li') || [])];
    expect(cards).toHaveLength(6);
    expect(cards.map((c) => c.querySelector('h3')?.textContent)).toEqual(names);
    expect(cards.map((c) => c.querySelector('img')?.getAttribute('alt'))).toEqual(names);
    // Original loads with the combo already selected in the bill.
    expect(cards[0].textContent).toContain('১');
  });

  it('imageless assigned products fall back to seeded picker card images in order', () => {
    const assigned = [1, 2].map((i) => ({
      id: `x${i}`, name: `গুড় ${i}`, salePrice: 400, basePrice: 520,
      images: [], variants: [], stock: 10,
    }));
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'featured-grid'
        ? { ...sec, productIds: assigned.map((x) => x.id), images: [`${IMG}/card-combo.webp`, `${IMG}/card-family.webp`] }
        : sec,
    );
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={assigned} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    const grid = container.querySelector('[data-gur-product-grid]');
    const srcs = [...(grid?.querySelectorAll('img') || [])].map((img) => img.getAttribute('src') || '');
    expect(srcs[0]).toContain('card-combo');
    expect(srcs[1]).toContain('card-family');
  });

  it('reverse-assigned imageless packs render canonical order, matched images, free delivery', () => {
    // Staging truth 2026-12-31: six packs assigned newest-first
    // (foil first), no product images, tenant delivery ৳60/free
    // from ৳1,000. Original: combo first preselected ৳990, card
    // image matches its pack, combo+family home delivery free,
    // bill delivery ফ্রি total ৳৯৯০.
    const names = [
      'গুড়ের ২.৫ কেজি কম্বো', 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল',
      'ইট পাটালি গুড়', 'ঝোলা গুড়', 'বীজ গুড়', 'ফয়েল পাটালি গুড়',
    ];
    const prices = [990, 1780, 400, 400, 500, 410];
    const assigned = names.map((name, i) => ({
      id: `r${i + 1}`, name, salePrice: prices[i], basePrice: prices[i],
      images: [], variants: [], stock: 10,
    }));
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'featured-grid'
        ? { ...sec, productIds: [...assigned].reverse().map((x) => x.id), images: [] }
        : sec,
    );
    const config = {
      currency: { code: 'BDT', symbol: '৳' },
      delivery: { charge: 60, freeDeliveryMin: 1000 },
      deliveryConfigured: true,
    } as unknown as StorefrontConfig;
    const { container } = render(
      <StorefrontConfigProvider initialConfig={config}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={[...assigned].reverse()} landingSlug="gur-lover" />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    const grid = container.querySelector('[data-gur-product-grid]');
    const cards = [...(grid?.querySelectorAll('li') || [])];
    expect(cards.map((c) => c.querySelector('h3')?.textContent)).toEqual(names);
    const srcs = cards.map((c) => c.querySelector('img')?.getAttribute('src') || '');
    expect(srcs[0]).toContain('card-combo');
    expect(srcs[1]).toContain('card-family');
    expect(srcs[2]).toContain('card-brick');
    expect(srcs[3]).toContain('card-jhola');
    expect(srcs[4]).toContain('card-bij');
    expect(srcs[5]).toContain('card-foil');
    // Combo preselected, not foil.
    expect(cards[0].textContent).toContain('১');
    expect(container.querySelector('[data-gur-selector-total]')?.textContent).toContain('৯৯০');
    // Free-delivery badge only on combo + family, like original.
    expect(cards[0].textContent).toContain('হোম ডেলিভারি ফ্রি');
    expect(cards[1].textContent).toContain('হোম ডেলিভারি ফ্রি');
    expect(cards[2].textContent).not.toContain('হোম ডেলিভারি ফ্রি');
    // Units/contents/notes: buyer sees what quantity ১ means.
    expect(cards[0].textContent).toContain('৳৯৯০ / ২.৫ কেজি');
    expect(cards[0].textContent).toContain('প্রতিটি ৫০০ গ্রাম');
    expect(cards[1].textContent).toContain('৳১,৭৮০ / ৪ কেজি');
    expect(cards[1].textContent).toContain('বীজ গুড় ১ কেজি');
    expect(cards[1].textContent).toContain('সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি');
    expect(cards[2].textContent).toContain('৳৪০০ / কেজি');
    expect(cards[2].textContent).toContain('মিনিমাম অর্ডার ২ কেজি');
    expect(cards[5].textContent).toContain('৳৪১০ / কেজি');
    // Bill: delivery ফ্রি despite tenant ৳60, total stays ৳৯৯০.
    // Two free-delivery badges + bill delivery each render ফ্রি.
    expect(screen.getAllByText('ফ্রি')).toHaveLength(3);
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন · ৳৯৯০/ })).toBeTruthy();
  });

  it('explicit freeDelivery false bills tenant charge again', () => {
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'checkout-form' ? { ...sec, freeDelivery: false } : sec,
    );
    const config = {
      currency: { code: 'BDT', symbol: '৳' },
      delivery: { charge: 60, freeDeliveryMin: 1000 },
      deliveryConfigured: true,
    } as unknown as StorefrontConfig;
    render(
      <StorefrontConfigProvider initialConfig={config}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={PRODUCTS} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন · ৳১,০৫০/ })).toBeTruthy();
  });

  it('hero fan falls back to seeded packs when stored hero has no images', () => {
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'hero' ? { ...sec, images: [], items: [] } : sec,
    );
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={PRODUCTS} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    const srcs = [...container.querySelectorAll('img')].map(
      (img) => img.getAttribute('src') || '',
    );
    expect(srcs.some((src) => src.includes('pack-foil'))).toBe(true);
    expect(srcs.some((src) => src.includes('pack-bij'))).toBe(true);
    // Composite stage: basket layer renders AFTER (over) the packs
    // so pack bottoms are occluded by the woven front — packs held
    // inside the basket, never polaroids floating above it.
    const stage = container.querySelector('[data-gur-hero-stage]');
    const basket = container.querySelector('[data-gur-hero-basket]');
    expect(stage).toBeTruthy();
    expect(basket?.className).toContain('z-10');
    const packImg = [...container.querySelectorAll('img')].find((img) =>
      (img.getAttribute('src') || '').includes('pack-foil'),
    );
    expect(
      packImg!.compareDocumentPosition(basket!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByText('ফয়েল পাটালি').length).toBeGreaterThan(0);
    expect(screen.getAllByText('বীজ গুড়').length).toBeGreaterThan(0);
  });

  it('preselects first assigned product on Gur checkout-only render', () => {
    const assigned = [1, 2].map((i) => ({
      id: `c${i}`, name: `কম্বো ${i}`, salePrice: 990, basePrice: 1200,
      images: [], variants: [], stock: 10,
    }));
    const sections = SECTIONS.filter(
      (sec: any) => sec.type === 'checkout-form',
    );
    render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={assigned} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    // Bill already carries the first product, like the original.
    expect(screen.getByText(/কম্বো ১|কম্বো 1/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন · ৳৯৯০/ })).toBeTruthy();
  });

  it('media strip heals legacy empty section with original outlet names', () => {
    renderGur();
    expect(screen.getByText('সংবাদমাধ্যমে ম্যাংগো লাভার')).toBeTruthy();
    expect(screen.getByText('কালের কণ্ঠ')).toBeTruthy();
    expect(screen.getByText('আরটিভি')).toBeTruthy();
  });

  it('flavour selector switches the detail card', () => {
    renderGur();
    fireEvent.click(screen.getByRole('button', { name: 'বীজ গুড়' }));
    expect(screen.getByRole('button', { name: 'বীজ গুড়' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('গরম চিতই পিঠা ডুবিয়ে খেতে')).toBeNull();
    expect(screen.getByText('মুড়ি আর নারকেলের সঙ্গে মেখে খেতে')).toBeTruthy();
  });
});

describe('Gur total/footer defects (staging compare)', () => {
  it('bill has no subtotal row or coupon; sticky has no free-delivery progress', () => {
    const config = {
      currency: { code: 'BDT', symbol: '৳' },
      delivery: { charge: 60, freeDeliveryMin: 1000 },
      deliveryConfigured: true,
    } as unknown as StorefrontConfig;
    render(
      <StorefrontConfigProvider initialConfig={config}>
        <AuthProvider>
          <LandingTemplateRenderer sections={SECTIONS} products={PRODUCTS} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText('সর্বমোট')).toBeTruthy();
    expect(screen.queryByText('পণ্যের মোট')).toBeNull();
    expect(screen.queryByText(/কুপন কোড/)).toBeNull();
    expect(screen.queryByText(/হলেই ফ্রি ডেলিভারি/)).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('selector + updates selector total and bill; variant price survives stepper', () => {
    const assigned = [
      { id: 's1', name: 'গুড়ের ২.৫ কেজি কম্বো', salePrice: 990, basePrice: 1200, images: [], variants: [], stock: 10 },
      {
        id: 's2', name: 'ঝোলা গুড় প্যাক', salePrice: 400, basePrice: 520, images: [], stock: 10,
        variants: [
          { id: 'v1', price: 400, stock: 10, isActive: true, attributeValues: [{ attributeValue: { value: '১ কেজি' } }] },
          { id: 'v2', price: 750, stock: 10, isActive: true, attributeValues: [{ attributeValue: { value: '২ কেজি' } }] },
        ],
      },
    ];
    const sections = SECTIONS.map((sec: any) =>
      sec.type === 'featured-grid' ? { ...sec, productIds: ['s1', 's2'] } : sec);
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          <LandingTemplateRenderer sections={sections} products={assigned} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    const total = () => container.querySelector('[data-gur-selector-total]')?.textContent || '';
    // Combo preselected: selector total starts at ৳৯৯০.
    expect(total()).toContain('৯৯০');
    // Choose the ২ কেজি variant (৳৭৫০), then stepper + once:
    // qty 2 x 750 + 990 = ৳২,৪৯০ (not first-variant 400).
    fireEvent.click(screen.getByRole('button', { name: '২ কেজি' }));
    expect(total()).toContain('১,৭৪০');
    const plus = screen.getAllByRole('button', { name: 'বাড়ান' });
    fireEvent.click(plus[1]);
    expect(total()).toContain('২,৪৯০');
    expect(screen.getByRole('button', { name: /অর্ডার নিশ্চিত করুন · ৳২,৪৯০/ })).toBeTruthy();
  });
});

describe('Gur hero/gallery/form parity (2026-12-31 compare)', () => {
  it('hero headline, healed album gallery, short COD form, plain year', () => {
    const { container } = renderGur();
    expect(screen.getByText('পিঠা-পায়েসের মিঠে আয়োজন')).toBeTruthy();
    expect(screen.getByText('পুষ্টিবিদ মুরাদ পারভেজের')).toBeTruthy();
    expect(screen.getByRole('button', { name: /পাঁচটাই নিন · ৳৯৯০/ })).toBeTruthy();
    // Sticky bar count in Bangla digits, not mixed numerals.
    expect(container.textContent).toContain('১টি নির্বাচিত');
    expect(container.textContent).not.toContain('1টি নির্বাচিত');
    // Legacy sections carry no album: renderer heals one after journey.
    expect(container.querySelector('[data-gur-album]')).toBeTruthy();
    // Original form is name + mobile + address only: optional
    // email/district/thana and the single-COD selector stay hidden.
    expect(screen.queryByPlaceholderText('ইমেইল')).toBeNull();
    expect(screen.queryByPlaceholderText('জেলা')).toBeNull();
    expect(screen.queryByPlaceholderText('থানা')).toBeNull();
    expect(screen.queryByText('পেমেন্ট মাধ্যম')).toBeNull();
    expect(screen.queryByText('Cash on Delivery')).toBeNull();
    // © year without thousands grouping.
    expect(container.textContent).not.toContain('২,০২');
    expect(container.textContent).toContain('© ২০২');
  });
});

describe('Gur hero/media/tabs/gallery/footer parity (2026-12-31 compare)', () => {
  it('hero wordmark + headline + CTA, media plates, footer letter/links/credit', () => {
    const { container } = renderGur();
    expect(screen.getByText('ম্যাংগো লাভার')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'পিঠা-পায়েসের মিঠে আয়োজন' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'এখনই অর্ডার করুন' })).toBeTruthy();
    expect(container.querySelector('[data-gur-media]')?.children.length).toBe(7);
    // Healed album: original 10 named photos.
    const album = container.querySelector('[data-gur-album]');
    expect(album?.children.length).toBe(10);
    expect(screen.getByText('খেজুরতলায় পিঠার আসর')).toBeTruthy();
    // Sign-off letter + policy links + credit.
    expect(screen.getByText('ভালোবাসা ভরে পাঠালাম')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'গোপনীয়তা' }).getAttribute('href')).toBe('/privacy-policy');
    expect(screen.getAllByRole('link', { name: 'রিটার্ন নীতিমালা' }).every((a) => a.getAttribute('href') === '/refund-policy')).toBe(true);
    expect(screen.getByText(/Arc Labs Corporation/)).toBeTruthy();
    // Bilingual form labels, minus button never blank.
    expect(screen.getByText(/Full name/)).toBeTruthy();
    expect(screen.getByText(/Delivery address/)).toBeTruthy();
    const minus = screen.getAllByRole('button', { name: 'কমান' });
    expect(minus.every((b) => b.textContent === '−')).toBe(true);
  });

  it('কোন গুড় কিসে জমে? four tabs switch rows', () => {
    render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider>
          <LandingTemplateRenderer sections={[{
            type: 'product-info', variant: 'gur', layout: 'uses',
            title: 'কোন গুড় কিসে জমে?', subtitle: 'ঝোলা গুড়',
            image: `${IMG}/uses-jhola.webp`,
            items: [
              { title: 'চিতই পিঠা', text: 'ডুবিয়ে' },
              { title: 'ভাপা পিঠা', text: 'ওপরে ঢেলে' },
              { title: 'রুটি-পরোটা', text: 'ছিঁড়ে ডুবিয়ে' },
            ],
          }]} products={[]} />
        </AuthProvider>
      </StorefrontConfigProvider>,
    );
    for (const name of ['ঝোলা গুড়', 'বীজ গুড়', 'ফয়েল পাটালি', 'ইট পাটালি']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: 'ফয়েল পাটালি' }));
    expect(screen.getByRole('button', { name: 'ফয়েল পাটালি' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('পাটিসাপটা')).toBeTruthy();
    expect(screen.queryByText('রুটি-পরোটা')).toBeNull();
  });
});

describe('Gur hero fold + quantity label (2026-12-31 compare)', () => {
  it('pack quantity reads ১ × ২.৫ কেজি, never ১২.৫ কেজি; hero stage viewport-capped', () => {
    const { container } = renderGur();
    const labels = [...container.querySelectorAll('[data-gur-qty-label]')].map((e) => e.textContent);
    // Preselected combo stepper + bill line both carry the × form.
    expect(labels).toContain('১ × ২.৫ কেজি');
    expect(container.textContent).toContain('— ১ × ২.৫ কেজি');
    expect(container.textContent).not.toContain('১ ২.৫ কেজি');
    // Hero stage capped by viewport height so offer + CTA stay
    // above the fold; basket edges feathered (no rectangular cut).
    const stage = container.querySelector('[data-gur-hero-stage]');
    expect(stage?.className).toContain('52svh');
    const basket = container.querySelector('[data-gur-hero-basket]');
    expect(basket?.className).toContain('mask-image');
  });
});
