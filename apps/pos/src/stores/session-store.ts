import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useCartStore } from './cart-store';

interface SessionState {
  sessionId: string | null;
  showroomId: string | null;
  showroomName: string | null;
  cashierName: string | null;
  openedAt: string | null;  // ISO timestamp when session was opened
  // UI-only mirror of the /auth/me gate result (role + effective
  // permissions) for affordances like the full-discount guard. The
  // backend re-checks every request; this never grants anything.
  role: string | null;
  permissions: string[];
  // Signed-in identity (name or email) from /auth/me. The session
  // payload carries no cashierName, so this is the cashier label
  // fallback — never '?'.
  identityName: string | null;
  // In-memory only (never persisted): session id the cashier explicitly
  // resumed this visit, so the stale cold-start guard lets it through.
  explicitResumeId: string | null;
  setAccess: (access: { role: string | null; permissions: string[]; identityName?: string | null }) => void;
  clearAccess: () => void;
  setSession: (session: { id: string; showroomId: string; showroomName: string; cashierName: string; openedAt?: string; explicitResume?: boolean }) => void;
  clearSession: () => void;
}

export const useSessionStore = create<SessionState>()(
  persist(
    (set) => ({
      sessionId: null,
      showroomId: null,
      showroomName: null,
      cashierName: null,
      openedAt: null,
      role: null,
      permissions: [],
      identityName: null,
      explicitResumeId: null,
      setAccess: (access) => set({ role: access.role, permissions: access.permissions, identityName: access.identityName ?? null }),
      clearAccess: () => set({ role: null, permissions: [], identityName: null }),
      setSession: (session) => {
        // A different session (or a fresh open) must never inherit the
        // previous cashier's cart, customer, discount or notes. Reload
        // persistence still works because rehydration calls no setter.
        const prevId = useSessionStore.getState().sessionId;
        set({
          sessionId: session.id,
          showroomId: session.showroomId,
          showroomName: session.showroomName,
          cashierName: session.cashierName,
          openedAt: session.openedAt || new Date().toISOString(),
          explicitResumeId: session.explicitResume ? session.id : null,
        });
        if (prevId !== session.id) {
          useCartStore.getState().clearCart();
        }
      },
      clearSession: () => {
        set({
          sessionId: null,
          showroomId: null,
          showroomName: null,
          cashierName: null,
          openedAt: null,
          explicitResumeId: null,
        });
        useCartStore.getState().clearCart();
      },
    }),
    { name: 'pos-session', partialize: (s) => ({ ...s, explicitResumeId: null }) },
  ),
);
