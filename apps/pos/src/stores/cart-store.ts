import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { MediaSource } from '../lib/media';
import { fromPaisa, percentDiscountPaisa, toPaisa } from '../lib/money';

interface CartItem {
  productId?: string;
  variantId?: string;
  name: string;
  sku?: string;
  price: number;
  quantity: number;
  image?: MediaSource;
  imageVersion?: string;
  stockCheckStatus?: 'ok' | 'low' | 'out';
  warehouseId?: string;
}

interface CartState {
  items: CartItem[];
  orderDiscount: number;
  orderDiscountType: 'flat' | 'percentage';
  customerId: string | null;
  guestName: string;
  guestPhone: string;
  salesChannel: string;
  deliveryMethod: string;
  notes: string;
  addItem: (item: CartItem) => void;
  updateQuantity: (index: number, qty: number) => void;
  removeItem: (index: number) => void;
  setOrderDiscount: (discount: number, type: 'flat' | 'percentage') => void;
  setCustomer: (customerId: string | null, name: string, phone: string) => void;
  setSalesChannel: (channel: string) => void;
  setDeliveryMethod: (method: string) => void;
  setNotes: (notes: string) => void;
  clearCart: () => void;
  /** Integer-paisa totals — the only arithmetic the money path uses. */
  subtotalPaisa: () => number;
  totalDiscountPaisa: () => number;
  totalPaisa: () => number;
  /** Taka views of the paisa totals, for display/payload edges only. */
  subtotal: () => number;
  totalDiscount: () => number;
  total: () => number;
}

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      orderDiscount: 0,
      orderDiscountType: 'flat',
      customerId: null,
      guestName: '',
      guestPhone: '',
      salesChannel: 'POS',
      deliveryMethod: 'Counter Sale',
      notes: '',

      addItem: (item) =>
        set((state) => {
          const existing = state.items.findIndex(
            (i) => i.productId === item.productId && i.variantId === item.variantId,
          );
          if (existing >= 0) {
            const items = [...state.items];
            // Refresh mutable product/media fields when an existing cart line
            // is added again after a restore or media reprocess.
            items[existing] = {
              ...items[existing],
              ...item,
              quantity: items[existing].quantity + item.quantity,
            };
            return { items };
          }
          return { items: [...state.items, item] };
        }),

      updateQuantity: (index, qty) =>
        set((state) => {
          if (qty <= 0) return { items: state.items.filter((_, i) => i !== index) };
          const items = [...state.items];
          items[index] = { ...items[index], quantity: qty };
          return { items };
        }),

      removeItem: (index) =>
        set((state) => ({ items: state.items.filter((_, i) => i !== index) })),

      setOrderDiscount: (discount, type) => set({ orderDiscount: discount, orderDiscountType: type }),
      setCustomer: (customerId, name, phone) => set({ customerId, guestName: name, guestPhone: phone }),
      setSalesChannel: (channel) => set({ salesChannel: channel }),
      setDeliveryMethod: (method) => set({ deliveryMethod: method }),
      setNotes: (notes) => set({ notes }),
      clearCart: () => set({
        items: [], orderDiscount: 0, orderDiscountType: 'flat',
        customerId: null, guestName: '', guestPhone: '',
        salesChannel: 'POS', deliveryMethod: 'Counter Sale', notes: '',
      }),

      subtotalPaisa: () =>
        get().items.reduce((sum, i) => sum + toPaisa(i.price) * i.quantity, 0),

      totalDiscountPaisa: () => {
        const state = get();
        if (!state.orderDiscount) return 0;
        const subtotal = state.subtotalPaisa();
        // Order-level discount only. (Per-line discount fields were removed:
        // no UI ever set them, and the backend prices + validates the same
        // order-level rule — a second discount path could only disagree.)
        const discount =
          state.orderDiscountType === 'percentage'
            ? percentDiscountPaisa(subtotal, state.orderDiscount)
            : toPaisa(state.orderDiscount);
        // Never discount below zero, whatever a restored cart holds.
        return Math.min(Math.max(discount, 0), subtotal);
      },

      totalPaisa: () => get().subtotalPaisa() - get().totalDiscountPaisa(),

      subtotal: () => fromPaisa(get().subtotalPaisa()),
      totalDiscount: () => fromPaisa(get().totalDiscountPaisa()),
      total: () => fromPaisa(get().totalPaisa()),
    }),
    {
      name: 'pos-cart',
    },
  ),
);
