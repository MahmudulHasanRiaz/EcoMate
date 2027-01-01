"use client";

import { useEffect } from "react";

/**
 * Per-landing contact-widget toggle, client half. The server
 * script in the landing page sets the dataset flag before
 * hydration on a hard load (no flash); this effect covers
 * client-side navigation into the landing (inserted scripts
 * may not run) and clears the flag on unmount so the widget
 * returns on the rest of the store.
 */
export default function LandingContactWidgetFlag({ off }: { off: boolean }) {
  useEffect(() => {
    const root = document.documentElement;
    if (off) root.dataset.ecomateLandingContactWidget = "off";
    else delete root.dataset.ecomateLandingContactWidget;
    return () => {
      delete root.dataset.ecomateLandingContactWidget;
    };
  }, [off]);
  return null;
}
