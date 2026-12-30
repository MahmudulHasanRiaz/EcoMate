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
      { title: 'বীজ গুড়', text: '' },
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
    subtitle: 'একাধিক নিতে পারেন', productIds: ['p1'],
  },
  {
    type: 'checkout-form', variant: 'gur', title: 'অর্ডার করুন',
    subtitle: 'ম্যাংগো লাভার · রাজশাহী', submitText: 'অর্ডার নিশ্চিত করুন', productId: '',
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
    expect(screen.getByText('এক বাক্সে পাঁচ স্বাদ')).toBeTruthy();
    expect(screen.getByText('গরম চিতই পিঠা ডুবিয়ে খেতে')).toBeTruthy();
    expect(screen.getByText('ভোর ৪টা')).toBeTruthy();
    expect(screen.getByText('উঠোনে রস জ্বাল')).toBeTruthy();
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
  });

  it('media strip stays hidden until merchant uploads logos', () => {
    renderGur();
    expect(screen.queryByText('সংবাদমাধ্যমে ম্যাংগো লাভার')).toBeNull();
  });

  it('flavour selector switches the detail card', () => {
    renderGur();
    fireEvent.click(screen.getByRole('button', { name: 'বীজ গুড়' }));
    expect(screen.getByRole('button', { name: 'বীজ গুড়' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('গরম চিতই পিঠা ডুবিয়ে খেতে')).toBeNull();
  });
});
