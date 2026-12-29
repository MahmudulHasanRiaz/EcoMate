"use client";

import { User, UserRound, Package, MapPin, Heart, LogOut, Briefcase, UserPlus } from 'lucide-react';
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { hasPlanFeature } from '@/lib/api/storefront-config';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { useTemplateLanguage } from '@/lib/template-language';

type Section = 'profile' | 'orders' | 'addresses' | 'hr' | 'referral';

/**
 * My HR is employee self-service (salary, payslips, leave): it shows only
 * when the tenant is HR-entitled AND this login is linked to an Employee
 * record. An Employee row alone (e.g. a shadow/test record on an owner or
 * customer login) must not expose HR on a store whose plan has no HR.
 */
export function canViewMyHr(
  user: { isEmployee?: boolean; role?: string } | null | undefined,
  config: { planFeatures?: string[] } | null | undefined,
): boolean {
  return Boolean(user?.isEmployee || user?.role === 'employee')
    && hasPlanFeature(config, 'admin_hr');
}

const LABELS = {
  en: {
    profile: 'Profile Overview', orders: 'My Orders', addresses: 'Saved Addresses',
    wishlist: 'Wishlist', referral: 'Refer a Friend', hr: 'My HR', logout: 'Log Out',
  },
  bn: {
    profile: 'প্রোফাইল', orders: 'আমার অর্ডার', addresses: 'সংরক্ষিত ঠিকানা',
    wishlist: 'উইশলিস্ট', referral: 'বন্ধুকে রেফার করুন', hr: 'আমার HR', logout: 'লগ আউট',
  },
} as const;

function SidebarItem({
  icon, label, isActive, onClick,
}: {
  icon: React.ReactNode;
  label: string;
  isActive?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-3 p-3 rounded-lg transition-colors ${
        isActive
          ? 'bg-brand-blue/10 text-brand-blue font-semibold'
          : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900 font-medium'
      }`}
    >
      <div className={isActive ? 'text-brand-blue' : 'text-gray-400'}>{icon}</div>
      <span className="text-sm">{label}</span>
    </button>
  );
}

export function Sidebar({
  activeSection,
  onNavigate,
}: {
  activeSection: Section;
  onNavigate: (section: Section) => void;
}) {
  const { user, logout } = useAuth();
  const { config } = useStorefrontConfig();
  const router = useRouter();
  const t = LABELS[useTemplateLanguage()];

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 md:p-8">
      <div className="flex items-center gap-4 mb-8">
        {user?.image ? (
          // Real profile photo, circular with a soft brand ring.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={user.image}
            alt=""
            width={64} height={64}
            className="h-16 w-16 shrink-0 rounded-full object-cover ring-2 ring-brand-blue/20"
          />
        ) : (
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-brand-blue/15 to-brand-blue/5 text-brand-blue ring-1 ring-brand-blue/15">
            <UserRound size={30} strokeWidth={1.75} />
          </div>
        )}
        <div>
          <h3 className="font-bold text-gray-800 text-lg">
            {user?.firstName} {user?.lastName}
          </h3>
          <p className="text-sm text-gray-500">{user?.email}</p>
        </div>
      </div>

      <div className="space-y-1">
        <SidebarItem icon={<User size={18} />} label={t.profile} isActive={activeSection === 'profile'} onClick={() => onNavigate('profile')} />
        <SidebarItem icon={<Package size={18} />} label={t.orders} isActive={activeSection === 'orders'} onClick={() => onNavigate('orders')} />
        <SidebarItem icon={<MapPin size={18} />} label={t.addresses} isActive={activeSection === 'addresses'} onClick={() => onNavigate('addresses')} />
        {hasPlanFeature(config, 'storefront_wishlist') && (
          <SidebarItem icon={<Heart size={18} />} label={t.wishlist} onClick={() => router.push('/wishlist')} />
        )}
        {hasPlanFeature(config, 'storefront_referral') && (
          <SidebarItem icon={<UserPlus size={18} />} label={t.referral} isActive={activeSection === 'referral'} onClick={() => onNavigate('referral')} />
        )}
        {canViewMyHr(user, config) && (
          <SidebarItem icon={<Briefcase size={18} />} label={t.hr} isActive={activeSection === 'hr'} onClick={() => onNavigate('hr')} />
        )}
      </div>

      <div className="mt-8 pt-8 border-t border-gray-100">
        <button
          onClick={logout}
          className="w-full flex items-center justify-between text-sm font-semibold text-gray-600 hover:text-red-500 transition-colors p-3 rounded-lg hover:bg-red-50"
        >
          <span>{t.logout}</span>
          <LogOut size={18} />
        </button>
      </div>
    </div>
  );
}
