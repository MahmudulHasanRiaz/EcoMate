"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { getMyReferral, type MyReferral } from "@/lib/api/referrals";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { hasPlanFeature } from "@/lib/api/storefront-config";

/**
 * Quiet referral section on the account page — no popups, no banners
 * elsewhere. Hidden entirely unless the tenant has the referral add-on
 * (storefront_referral) and the program is enabled in admin settings.
 */
export function ReferralSection() {
  const { config } = useStorefrontConfig();
  const [referral, setReferral] = useState<MyReferral | null>(null);
  const [copied, setCopied] = useState(false);
  const enabled = hasPlanFeature(config, "storefront_referral");

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    getMyReferral()
      .then((data) => { if (!cancelled) setReferral(data); })
      .catch(() => { if (!cancelled) setReferral(null); });
    return () => { cancelled = true; };
  }, [enabled]);

  if (!enabled || !referral || !referral.settings.enabled || !referral.isActive) {
    return null;
  }

  const symbol = config.currency.symbol;
  const link = `${window.location.origin}/refer/${referral.code}`;
  const reward = referral.settings.rewardAmountPoisha / 100;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard unavailable */ }
  };

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 md:p-8">
      <h3 className="text-xl font-bold text-gray-800 mb-2">Refer a Friend</h3>
      <p className="text-sm text-gray-500 mb-6">
        {reward > 0
          ? `Share your link. When a friend places their first order, you get a ${symbol}${reward.toLocaleString()} coupon.`
          : "Share your link with friends who are new to this store."}
      </p>

      <div className="flex flex-col sm:flex-row gap-2 mb-6">
        <input
          readOnly
          value={link}
          aria-label="Your referral link"
          className="flex-1 h-10 px-3 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-700 outline-none"
          onFocus={(e) => e.target.select()}
        />
        <button
          onClick={() => copy(link)}
          className="h-10 px-4 bg-brand-blue hover:bg-brand-blue/90 text-white text-sm font-semibold rounded-lg flex items-center justify-center gap-2"
        >
          {copied ? <Check size={16} /> : <Copy size={16} />}
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>

      <div className="grid grid-cols-3 gap-3 text-center mb-6">
        <div className="bg-gray-50 rounded-lg p-3">
          <p className="text-lg font-bold text-gray-800">{referral.pendingReferrals}</p>
          <p className="text-xs text-gray-500">Waiting</p>
        </div>
        <div className="bg-gray-50 rounded-lg p-3">
          <p className="text-lg font-bold text-gray-800">{referral.convertedReferrals}</p>
          <p className="text-xs text-gray-500">Ordered</p>
        </div>
        <div className="bg-gray-50 rounded-lg p-3">
          <p className="text-lg font-bold text-gray-800">{symbol}{Number(referral.totalReward).toLocaleString()}</p>
          <p className="text-xs text-gray-500">Total reward</p>
        </div>
      </div>

      {referral.rewards.length > 0 && (
        <div>
          <p className="text-sm font-semibold text-gray-700 mb-2">Your reward coupons</p>
          <ul className="space-y-2">
            {referral.rewards.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 bg-gray-50 rounded-lg px-3 py-2">
                <span className="font-mono text-sm font-medium text-gray-800">{r.couponCode ?? "Coupon"}</span>
                <span className="text-sm text-gray-500">{symbol}{Number(r.amount).toLocaleString()}</span>
                {r.couponCode && (
                  <button onClick={() => copy(r.couponCode as string)} className="text-sm font-medium text-brand-blue">
                    Copy
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
