"use client";

import { createContext, useContext, useState, useCallback, type ReactNode } from "react";
import type { CartCustomization } from "@/lib/customization";

export interface OrderLineItem {
  productId: string;
  productName: string;
  productImage?: string;
  variantId?: string;
  variantLabel?: string;
  quantity: number;
  price: number;
  maxStock: number;
  customization?: CartCustomization | null;
}

export interface DeliveryZone {
  label: string;
  charge: number;
}

interface OrderContextValue {
  items: OrderLineItem[];
  deliveryZone: DeliveryZone;
  setDeliveryZone: (zone: DeliveryZone) => void;
  subtotal: number;
  deliveryCharge: number;
  total: number;
  updateItem: (productId: string, updates: Partial<OrderLineItem>) => void;
  removeItem: (productId: string) => void;
  reset: () => void;
}

// TODO(delivery-census 2026-12-30): hardcoded 60 stays only until
// config-less tenants are listed and filled; then the charge must
// come from the delivery resolver (explicit 0 = free).
const DEFAULT_DELIVERY: DeliveryZone = { label: "Inside Dhaka", charge: 60 };

const OrderContext = createContext<OrderContextValue | null>(null);

export function LandingOrderProvider({ children, initialItems = [] }: { children: ReactNode; initialItems?: OrderLineItem[] }) {
  const [items, setItems] = useState<OrderLineItem[]>(() => initialItems.map(i => ({ ...i, quantity: Math.min(Math.max(0,i.quantity||0), Math.max(0, i.maxStock ?? 999)) })));
  const [deliveryZone, setDeliveryZone] = useState<DeliveryZone>(DEFAULT_DELIVERY);

  const updateItem = useCallback((productId: string, updates: Partial<OrderLineItem>) => {
    // Stock cap at the single choke point (website cart parity):
    // quantity never exceeds known stock; stock 0 = unselectable.
    const cap = (item: Partial<OrderLineItem>) => {
      if (item.quantity === undefined) return item;
      const max = item.maxStock;
      const q = Math.max(0, Math.floor(item.quantity) || 0);
      return { ...item, quantity: typeof max === 'number' && Number.isFinite(max) ? Math.min(q, Math.max(0, max)) : q };
    };
    updates = cap(updates);
    setItems(prev => {
      // Upsert, never a silent no-op: a picker-assigned product
      // that is not in the page-level initial items (section
      // productIds can differ from landing productIds) must
      // still enter the bill, or the Gur selector quantity and
      // total never move when the customer taps +.
      if (!prev.some(item => item.productId === productId)) {
        return [...prev, {
          productId,
          productName: updates.productName || "",
          quantity: 0,
          price: 0,
          maxStock: 999,
          ...updates,
        }];
      }
      return prev.map(item =>
        item.productId === productId ? { ...item, ...cap({ ...item, ...updates }) } : item
      );
    });
  }, []);

  const removeItem = useCallback((productId: string) => {
    setItems(prev => prev.filter(i => i.productId !== productId));
  }, []);

  const reset = useCallback(() => {
    setItems([]);
    setDeliveryZone(DEFAULT_DELIVERY);
  }, []);

  // Customization add-ons ride the subtotal exactly as website
  // checkout (cartLineTotal): per-unit x qty + per-line once.
  const subtotal = items.reduce((sum, i) => sum + (i.quantity > 0
    ? (i.price + (i.customization?.addonPerUnit || 0)) * i.quantity + (i.customization?.addonPerLine || 0)
    : 0), 0);
  const deliveryCharge = deliveryZone.charge;
  const total = subtotal + deliveryCharge;

  return (
    <OrderContext.Provider value={{ items, deliveryZone, setDeliveryZone, subtotal, deliveryCharge, total, updateItem, removeItem, reset }}>
      {children}
    </OrderContext.Provider>
  );
}

export function useOrder() {
  const ctx = useContext(OrderContext);
  if (!ctx) throw new Error("useOrder must be used within LandingOrderProvider");
  return ctx;
}
