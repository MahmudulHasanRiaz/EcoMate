"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import {
  claimReferral,
  validateReferralCode,
  REFERRAL_APPLIED_KEY,
  type ReferralValidation,
} from "@/lib/api/referrals";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { hasPlanFeature } from "@/lib/api/storefront-config";

/**
 * Referred-friend landing: quiet, single-purpose. The friend confirms
 * their mobile number once; attribution is stored server-side and the
 * reward is issued when their first qualifying order is placed.
 * Hidden (plain not-available state) when the add-on is off.
 */
export default function ReferralLandingPage({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  const { code } = use(params);
  const { config } = useStorefrontConfig();
  const enabled = hasPlanFeature(config, "storefront_referral");
  const [validation, setValidation] = useState<ReferralValidation | null>(null);
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "applied" | "error">("idle");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled) return;
    validateReferralCode(code)
      .then(setValidation)
      .catch(() => setValidation({ valid: false }));
  }, [code, enabled]);

  if (!enabled || validation?.valid === false) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <h1 className="text-xl font-bold text-gray-800 mb-2">Referral not available</h1>
        <p className="text-sm text-gray-500 mb-6">This referral link is not active.</p>
        <Link href="/" className="text-sm font-semibold text-brand-blue">Continue shopping</Link>
      </div>
    );
  }

  if (state === "applied") {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <h1 className="text-xl font-bold text-gray-800 mb-2">Referral applied</h1>
        <p className="text-sm text-gray-500 mb-6">
          Place your first order with this mobile number and the referral reward will be issued.
        </p>
        <Link
          href="/"
          className="inline-flex h-10 px-5 items-center bg-brand-blue hover:bg-brand-blue/90 text-white text-sm font-semibold rounded-lg"
        >
          Continue shopping
        </Link>
      </div>
    );
  }

  const friendReward = (validation?.friendRewardAmountPoisha ?? 0) / 100;
  const symbol = config.currency.symbol;

  const submit = async () => {
    setState("sending");
    setError("");
    try {
      await claimReferral(code, phone, name || undefined);
      try { localStorage.setItem(REFERRAL_APPLIED_KEY, code.toUpperCase()); } catch { /* ignore */ }
      setState("applied");
    } catch (err) {
      const message =
        (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
      setError(message || "Could not apply this referral. Please check your number.");
      setState("error");
    }
  };

  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 md:p-8">
        <h1 className="text-xl font-bold text-gray-800 mb-2">You were referred</h1>
        <p className="text-sm text-gray-500 mb-6">
          {friendReward > 0
            ? `Confirm your mobile number and get a ${symbol}${friendReward.toLocaleString()} coupon after your first order.`
            : "Confirm your mobile number so your friend gets credit for your first order."}
        </p>
        <div className="space-y-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Your name (optional)"
            className="w-full h-10 px-3 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-brand-blue"
          />
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="Mobile number (01XXXXXXXXX)"
            inputMode="tel"
            className="w-full h-10 px-3 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-brand-blue"
          />
          {error && <p className="text-sm text-red-500">{error}</p>}
          <button
            onClick={submit}
            disabled={state === "sending" || phone.trim().length < 10}
            className="w-full h-10 bg-brand-blue hover:bg-brand-blue/90 text-white text-sm font-semibold rounded-lg disabled:opacity-60"
          >
            {state === "sending" ? "Applying..." : "Apply referral"}
          </button>
        </div>
      </div>
    </div>
  );
}
