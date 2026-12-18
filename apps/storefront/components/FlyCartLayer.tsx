"use client";

import React, { useCallback, useEffect, useState } from 'react';
import Image from 'next/image';
import { PLACEHOLDER_IMAGE } from "@/lib/constants";
import { prefersReducedMotion } from "@/hooks/useReducedMotion";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { hasPlanFeature } from "@/lib/api/storefront-config";

/** P7: fly-to-cart flight time — capped at 500ms (was 850ms). */
const FLY_DURATION_MS = 500;

interface FlyingItem {
  id: number;
  x: number;
  y: number;
  image: string;
  productImage?: string;
}

export default function FlyCartLayer() {
  const [items, setItems] = useState<FlyingItem[]>([]);
  // Flying-cart animation is the storefront_flying_cart add-on: without
  // it add-to-cart is a standard silent add (dispatchers still fire
  // 'fly-to-cart', but nothing listens/renders). planFeatures is in the
  // critical config subset and defaults to [] (fail-closed) before the
  // tenant config loads, so this never animates for a tenant without
  // the entitlement.
  const { config } = useStorefrontConfig();
  const enabled = hasPlanFeature(config, 'storefront_flying_cart');

  useEffect(() => {
    if (!enabled) return;
    const handleFly = ((e: CustomEvent) => {
      setItems(prev => [
        ...prev,
        { id: Date.now() + Math.random(), x: e.detail.x, y: e.detail.y, image: e.detail.image, productImage: e.detail.productImage }
      ]);
    }) as EventListener;
    
    window.addEventListener('fly-to-cart', handleFly);
    return () => window.removeEventListener('fly-to-cart', handleFly);
  }, [enabled]);

  const removeItem = useCallback((id: number) => {
    setItems(prev => prev.filter(item => item.id !== id));
  }, []);

  if (!enabled) return null;

  return (
    <div className="fixed inset-0 pointer-events-none z-[999999]" style={{ overflow: 'hidden' }}>
      {items.map(item => (
        <FlyingDot key={item.id} item={item} onComplete={removeItem} />
      ))}
    </div>
  );
}

function FlyingDot({ item, onComplete }: { item: FlyingItem, onComplete: (id: number) => void; key?: string | number }) {
  const [isActive, setIsActive] = useState(false);
  const [targetPos, setTargetPos] = useState({ x: item.x, y: item.y });

  useEffect(() => {
    const target = document.getElementById('floating-cart');
    if (!target) return;

    let targetX = window.innerWidth - 30;
    let targetY = window.innerHeight / 2;

    if (!target.className.includes('translate-x-[120%]')) {
      const rect = target.getBoundingClientRect();
      targetX = rect.left + rect.width / 2;
      targetY = rect.top + rect.height / 2;
    }

    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTargetPos({ x: targetX, y: targetY });

    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setIsActive(true);
      });
    });

    // Reduced motion: skip the flight entirely and complete at once.
    const timer = setTimeout(() => {
        // Only scale/filter here: #floating-cart already owns its `translate`
        // via Tailwind utilities, and a second translate class on the same
        // element fights it (same CSS property) — that clash was the visible
        // glitch when add-to-cart opened the side cart.
        target?.classList.add('scale-[1.15]', 'brightness-110');
        setTimeout(() => {
          target?.classList.remove('scale-[1.15]', 'brightness-110');
        }, 300);
        onComplete(item.id);
    }, prefersReducedMotion() ? 0 : FLY_DURATION_MS);

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [item, onComplete]);

  return (
    <div 
      className="fixed pointer-events-none"
      style={{
        left: item.x,
        top: item.y,
        transform: isActive ? `translate(${targetPos.x - item.x}px, 0)` : 'translate(0px, 0px)',
        transition: 'transform 0.5s cubic-bezier(0.2, 0.8, 0.2, 1)',
        zIndex: 999999
      }}
    >
      <div
        className="w-24 h-24 md:w-32 md:h-32 bg-white rounded-full p-2 border-[4px] border-brand-blue flex items-center justify-center shadow-brand-strong overflow-hidden"
        style={{
          transform: isActive
            ? `translate(-50%, calc(${targetPos.y - item.y}px - 50%)) scale(0.1) rotate(720deg)`
            : 'translate(-50%, -50%) scale(1) rotate(-45deg)',
          transition: 'transform 0.5s cubic-bezier(0.5, -0.6, 0.5, 1.3), opacity 0.5s ease-in',
          opacity: isActive ? 0.3 : 1,
        }}
      >
        <Image src={item.image || PLACEHOLDER_IMAGE} alt="Flying Item" width={128} height={128} className="w-full h-full object-contain drop-shadow-md"
          onError={(e) => { e.currentTarget.src = item.productImage || PLACEHOLDER_IMAGE; }} />
      </div>
    </div>
  );
}
