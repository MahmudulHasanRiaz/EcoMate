"use client";

import React, { useState } from "react";
import { MessageSquare, ShoppingBag, MessageCircle, Phone, X, MessageCircleMore } from "lucide-react";
import { useCart } from "@/context/CartContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { motion, AnimatePresence } from "motion/react";
import { usePathname } from "next/navigation";

export default function FloatingWidgets() {
  const pathname = usePathname();
  const { cartCount, cartTotal, setIsCartOpen } = useCart();
  const { config } = useStorefrontConfig();
  const [isChatOpen, setIsChatOpen] = useState(false);

  if (pathname && pathname.startsWith('/checkout')) return null;

  // PDP mobile keeps the screen clean for buying: the support widget stays
  // available on desktop PDP and on every other page.
  const isPdp = !!pathname && /^\/products\/.+/.test(pathname);

  // Contact channels: social settings first, order-contact settings as
  // fallback — a tenant who configured only Order WhatsApp / Order Call
  // still gets a working widget instead of an empty one.
  const wa = (config.social.whatsapp || config.order?.whatsapp || '').replace(/[^0-9]/g, '');
  const phoneDigits = (config.store.phone || config.order?.callNumber || '').replace(/[^0-9]/g, '');
  const messenger = (config.social.messengerUsername || '')
    .trim()
    .replace(/^@/, '')
    .replace(/^https?:\/\/(www\.)?(m\.me|facebook\.com)\//, '')
    .replace(/\/$/, '');

  const chatOptions = [
    ...(wa ? [{
      name: "WhatsApp",
      icon: <MessageCircle size={20} />,
      color: "bg-[#25D366] text-white",
      link: `https://wa.me/${wa}`,
      delay: 0.1
    }] : []),
    ...(messenger ? [{
      name: "Messenger",
      icon: <MessageCircleMore size={20} />,
      color: "bg-[#0084FF] text-white",
      link: `https://m.me/${messenger}`,
      delay: 0.2
    }] : []),
    ...(phoneDigits ? [{
      name: "Direct Call",
      icon: <Phone size={20} />,
      color: "bg-brand-dark text-brand-bg",
      link: `tel:+${phoneDigits}`,
      delay: 0.3
    }] : []),
  ];

  return (
    <>
      {/* Right side floating cart */}
      <div 
        id="floating-cart"
        onClick={() => setIsCartOpen(true)}
        suppressHydrationWarning
        className={`fixed right-0 top-1/2 -translate-y-1/2 z-40 bg-brand-blue text-white rounded-l shadow-[-2px_0_10px_rgba(0,0,0,0.1)] flex flex-col items-center cursor-pointer hover:bg-brand-blue/90 overflow-hidden transition-all duration-300 ease-in-out ${cartCount > 0 ? 'translate-x-0 opacity-100 ease-out' : 'translate-x-[120%] opacity-0 ease-in pointer-events-none'}`}
      >
        <div className="flex flex-col items-center justify-center w-16 px-1 py-2">
          <ShoppingBag size={20} className="mb-0.5" strokeWidth={2} />
          <div className="text-[10px] font-medium leading-tight text-center tracking-wide" suppressHydrationWarning>
            {cartCount} Items
          </div>
        </div>
        <div className="bg-brand-bg text-brand-blue w-full text-center py-1.5 text-[11px] font-bold border-t border-brand-blue/10" suppressHydrationWarning>
          {config.currency.symbol}{cartTotal.toLocaleString()}
        </div>
      </div>

      {/* Floating Chat Button — hidden on PDP mobile, and hidden entirely
          when no contact channel is configured (never a dead-end X). */}
      {chatOptions.length > 0 && (
      <div className={`fixed bottom-[calc(max(5rem,env(safe-area-inset-bottom))+var(--ecomate-live-chat-offset,0px))] md:bottom-[calc(max(1.5rem,env(safe-area-inset-bottom))+var(--ecomate-live-chat-offset,0px))] right-[max(1.5rem,env(safe-area-inset-right))] z-[60] flex flex-col items-end gap-3 ${isPdp ? 'max-[900px]:hidden' : ''}`}>
        <AnimatePresence>
          {isChatOpen && (
            <motion.div 
              initial={{ opacity: 0, y: 20, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.9 }}
              className="flex flex-col items-end gap-3 mb-2"
            >
              {chatOptions.map((option) => (
                <motion.a
                  key={option.name}
                  href={option.link}
                  aria-label={option.name}
                  target="_blank"
                  rel="noreferrer"
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: option.delay }}
                  className="group flex items-center gap-3"
                >
                  <span className="bg-brand-bg text-brand-dark text-[12px] font-bold px-3 py-1.5 rounded-lg shadow-lg opacity-0 group-hover:opacity-100 transition-opacity border border-brand-border">
                    {option.name}
                  </span>
                  <div className={`${option.color} w-12 h-12 rounded-full flex items-center justify-center shadow-xl hover:scale-110 transition-transform active:scale-95`}>
                    {option.icon}
                  </div>
                </motion.a>
              ))}
            </motion.div>
          )}
        </AnimatePresence>

        <div className="flex items-center gap-3">
          {!isChatOpen && (
            <motion.div 
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              className="bg-brand-bg shadow-lg border border-brand-border px-4 py-2 rounded-xl hidden sm:flex items-center gap-2 relative"
            >
              <span className="text-xl leading-none animate-bounce">👋</span>
              <span className="text-[13px] font-bold text-brand-dark uppercase tracking-wider">
                Support
              </span>
              <div className="absolute -right-2 top-1/2 -translate-y-1/2 border-y-[6px] border-y-transparent border-l-[8px] border-l-brand-bg"></div>
            </motion.div>
          )}
          
          <button 
            onClick={() => setIsChatOpen(!isChatOpen)}
            aria-label={isChatOpen ? "Close chat options" : "Open chat options"}
            className={`w-14 h-14 ${isChatOpen ? 'bg-brand-dark text-brand-bg' : 'bg-brand-blue text-white hover:bg-brand-blue-dark/90'} rounded-full flex items-center justify-center shadow-2xl hover:scale-105 transition-all outline outline-4 ${isChatOpen ? 'outline-brand-dark/20' : 'outline-brand-blue/20'} z-50`}
          >
            {isChatOpen ? <X size={26} strokeWidth={2.5} /> : <MessageSquare size={26} fill="currentColor" />}
          </button>
        </div>
      </div>
      )}
    </>
  );
}
