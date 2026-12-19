"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { syncContext } from "@/lib/tracking-client";
import { CONSENT_CHANGE_EVENT, isConsentResolved, isTrackingAllowed, trackPageView } from "@/lib/tracking";
import { newSessionId } from "@/lib/session-id";

const API_URL = typeof window !== "undefined" && !window.location.hostname.includes("localhost")
  ? "/api"
  : process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/api";

function PageViewTrackerInner() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const sidRef = useRef<string>("");
  const sentUrlRef = useRef<string>("");
  const isFirstVisitRef = useRef(true);
  // Re-run when consent resolves / the shopper decides, so a first load
  // held for the consent check still counts once tracking is allowed.
  const [consentTick, setConsentTick] = useState(0);
  useEffect(() => {
    const onConsent = () => setConsentTick((v) => v + 1);
    window.addEventListener(CONSENT_CHANGE_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_CHANGE_EVENT, onConsent);
  }, []);

  useEffect(() => {
    if (!sidRef.current) {
      let sid = localStorage.getItem("pv_sid");
      if (!sid) {
        sid = newSessionId();
        localStorage.setItem("pv_sid", sid);
      }
      sidRef.current = sid;
    }

    const url = window.location.href;
    // Only fire once per distinct URL — prevents double-fire from router transitions
    if (sentUrlRef.current === url) return;

    // Consent banner: hold the beacon until the tenant's consent
    // requirement is known, and drop it for a declined/opted-out
    // shopper. Not marking sentUrlRef here lets the consent-change
    // re-run fire it once the shopper accepts.
    if (!isConsentResolved() || !isTrackingAllowed()) return;
    sentUrlRef.current = url;

    const isFirstVisit = isFirstVisitRef.current;
    isFirstVisitRef.current = false;

    // Capture ctxId + identifiers (fbp/fbc) + url + referrer on the backend for
    // every distinct URL first visit.
    syncContext();
    // Wave-2.3 — subsequent in-SPA route changes fire the browser PageView
    // (fbq('track','PageView')) — the first load's PageView is handled by
    // initMetaPixel / the inline tag setup.
    if (!isFirstVisit) trackPageView();

    const referrer = document.referrer || "";

    const payload = JSON.stringify({ url, referrer, sessionId: sidRef.current });
    const send = () => {
      // sendBeacon uses text/plain by default — backend must accept it or we set Blob type
      if (navigator.sendBeacon) {
        navigator.sendBeacon(`${API_URL}/tracking/page-view`, new Blob([payload], { type: "application/json" }));
      } else {
        fetch(`${API_URL}/tracking/page-view`, {
          method: "POST", body: payload, keepalive: true,
          headers: { "Content-Type": "application/json" },
        }).catch((err) => { console.error('Request failed:', err); });
      }
    };

    if (typeof requestIdleCallback !== "undefined") {
      requestIdleCallback(send, { timeout: 2000 });
    } else {
      setTimeout(send, 0);
    }
  }, [pathname, searchParams, consentTick]);

  return null;
}

export function PageViewTracker() {
  return (
    <Suspense fallback={null}>
      <PageViewTrackerInner />
    </Suspense>
  );
}