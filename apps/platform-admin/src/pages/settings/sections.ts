import type { ComponentType } from 'react';
import {
  Activity,
  Archive,
  Clock,
  CreditCard,
  Globe,
  HardDrive,
  KeyRound,
  Mail,
  Megaphone,
  MessageSquare,
  MessagesSquare,
  Palette,
  Percent,
  Send,
  Smartphone,
  Target,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { PaymentMethod, PlatformSettings } from '../../types';
import { AdTrackingSection } from './ad-tracking';
import { BrandingSection } from './branding';
import { LandingSection } from './landing';
import { MaintenanceSection } from './maintenance';
import { MediaSection } from './media';
import { OrganizationLimitSection } from './organization-limit';
import { RetentionSection } from './retention';
import { ConsoleInboxSection } from './console-inbox';
import { InboxChannelsSection } from './inbox-channels';
import { MarketingAttributionSection } from './marketing-attribution';
import { OAuthSection } from './oauth';
import { PaymentMethodsSection } from './payment-methods';
import { SaasSmsSection } from './saas-sms';
import { SaasSmtpSection } from './saas-smtp';
import { SmsGatewaySection } from './sms-gateway';
import { SmtpSection } from './smtp';
import { TaxSection } from './tax';
import { TrackingSection } from './tracking';
import { TrialSection } from './trial';

/**
 * Settings sections registry — the extensibility point for the console
 * Settings area. Adding a section is one registry row + one component
 * file: the route is a param route (/settings/$sectionId), so no router
 * edit is needed, and the nav (desktop column + mobile tabs) renders
 * from this list.
 *
 * Each section owns its form state and save calls; the Settings page
 * shell owns the shared data (settings + methods), the notice/error
 * banners, and the reload that follows a save.
 */
export interface SettingsSectionProps {
  settings: PlatformSettings | null;
  methods: PaymentMethod[];
  /** A save succeeded: show the notice and reload the shared data. */
  onSaved: (message: string) => void;
  /** Show a page-level error ('' clears it). */
  onError: (message: string) => void;
}

export interface SettingsSectionDef {
  /** URL id: /settings/<id>. */
  id: string;
  label: string;
  icon: LucideIcon;
  /** Nav group heading; groups render in first-seen order. */
  group: string;
  component: ComponentType<SettingsSectionProps>;
}

export const SETTINGS_SECTIONS: SettingsSectionDef[] = [
  {
    id: 'branding',
    label: 'Branding',
    icon: Palette,
    group: 'General',
    component: BrandingSection,
  },
  {
    id: 'trial',
    label: 'Trial defaults',
    icon: Clock,
    group: 'General',
    component: TrialSection,
  },
  {
    id: 'organization-limit',
    label: 'Organization limit',
    icon: Users,
    group: 'General',
    component: OrganizationLimitSection,
  },
  {
    id: 'payment-methods',
    label: 'Payment methods',
    icon: CreditCard,
    group: 'Billing',
    component: PaymentMethodsSection,
  },
  {
    id: 'tax',
    label: 'Tax',
    icon: Percent,
    group: 'Billing',
    component: TaxSection,
  },
  {
    id: 'smtp',
    label: 'SMTP and email',
    icon: Mail,
    group: 'Email',
    component: SmtpSection,
  },
  {
    id: 'saas-smtp',
    label: 'SaaS SMTP',
    icon: Send,
    group: 'Email',
    component: SaasSmtpSection,
  },
  {
    id: 'sms-gateway',
    label: 'SMS gateway',
    icon: Smartphone,
    group: 'SMS',
    component: SmsGatewaySection,
  },
  {
    id: 'saas-sms',
    label: 'SaaS SMS',
    icon: MessageSquare,
    group: 'SMS',
    component: SaasSmsSection,
  },
  {
    id: 'oauth',
    label: 'OAuth',
    icon: KeyRound,
    group: 'Auth',
    component: OAuthSection,
  },
  {
    id: 'inbox-channels',
    label: 'Inbox channels',
    icon: MessagesSquare,
    group: 'Auth',
    component: InboxChannelsSection,
  },
  {
    id: 'console-inbox',
    label: 'Sales & support inbox',
    icon: MessagesSquare,
    group: 'Support',
    component: ConsoleInboxSection,
  },
  {
    id: 'marketing-attribution',
    label: 'Marketing attribution',
    icon: Target,
    group: 'Auth',
    component: MarketingAttributionSection,
  },
  {
    id: 'maintenance',
    label: 'Maintenance',
    icon: Wrench,
    group: 'Platform',
    component: MaintenanceSection,
  },
  {
    id: 'retention',
    label: 'Media retention',
    icon: Archive,
    group: 'Platform',
    component: RetentionSection,
  },
  {
    id: 'landing',
    label: 'Landing',
    icon: Globe,
    group: 'Website',
    component: LandingSection,
  },
  {
    id: 'media',
    label: 'Media storage',
    icon: HardDrive,
    group: 'Website',
    component: MediaSection,
  },
  {
    id: 'ad-tracking',
    label: 'Ad tracking',
    icon: Megaphone,
    group: 'Website',
    component: AdTrackingSection,
  },
  {
    id: 'tracking',
    label: 'Tracking',
    icon: Activity,
    group: 'Website',
    component: TrackingSection,
  },
];

/** The section /settings redirects to (the first registry row). */
export const DEFAULT_SETTINGS_SECTION = SETTINGS_SECTIONS[0]!;

export function getSettingsSection(
  id: string | undefined,
): SettingsSectionDef | undefined {
  if (!id) return undefined;
  return SETTINGS_SECTIONS.find((section) => section.id === id);
}

/** Group labels in first-seen registry order. */
export function settingsGroups(): string[] {
  const groups: string[] = [];
  for (const section of SETTINGS_SECTIONS) {
    if (!groups.includes(section.group)) groups.push(section.group);
  }
  return groups;
}
