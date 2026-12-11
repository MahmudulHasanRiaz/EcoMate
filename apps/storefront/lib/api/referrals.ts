import apiClient from "@/lib/api-client";

export interface MyReferral {
  code: string;
  isActive: boolean;
  totalReferrals: number;
  totalReward: string;
  pendingReferrals: number;
  convertedReferrals: number;
  rewards: { id: string; amount: string; couponCode: string | null; givenAt: string }[];
  settings: {
    enabled: boolean;
    rewardAmountPoisha: number;
    friendRewardAmountPoisha: number;
    minOrderPoisha: number;
  };
}

export interface ReferralValidation {
  valid: boolean;
  rewardAmountPoisha?: number;
  friendRewardAmountPoisha?: number;
  minOrderPoisha?: number;
}

export async function getMyReferral(): Promise<MyReferral> {
  const { data } = await apiClient.get<MyReferral>("/referrals/my");
  return data;
}

export async function validateReferralCode(code: string): Promise<ReferralValidation> {
  const { data } = await apiClient.get<ReferralValidation>(
    `/referrals/validate/${encodeURIComponent(code)}`,
  );
  return data;
}

export async function claimReferral(code: string, phone: string, name?: string) {
  const { data } = await apiClient.post("/referrals/claim", { code, phone, name });
  return data as { id: string; status: string };
}

export const REFERRAL_APPLIED_KEY = "referral-applied-code";
