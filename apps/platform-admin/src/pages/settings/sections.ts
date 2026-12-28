import { createElement, lazy, Suspense, type ComponentType } from 'react';
import { Skeleton } from '../../components/ui';

/** Each section is its own chunk: opening Branding must not download
 *  OAuth/inbox-channels/marketing and every other section. */
function lazySection(
  load: () => Promise<Record<string, unknown>>,
  exportName: string,
): ComponentType<SettingsSectionProps> {
  const Lazy = lazy(async () => {
    const mod = await load();
    return { default: mod[exportName] as ComponentType<SettingsSectionProps> };
  });
  return function LazySection(props: SettingsSectionProps) {
    return createElement(Suspense, { fallback: createElement(Skeleton) }, createElement(Lazy, props));
  };
}
import {
  Activity,
  Archive,
  Clock,
  CreditCard,
  Globe,
  HardDrive,
  KeyRound,
  Layers,
  LayoutTemplate,
  Mail,
  Megaphone,
  MessageSquare,
  MessagesSquare,
  LifeBuoy,
  Palette,
  Percent,
  Send,
  ShieldCheck,
  Smartphone,
  Target,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { PaymentMethod, PlatformSettings } from '../../types';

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
  /** Hidden entirely (nav, tabs, direct URL) for non-SUPERADMIN. */
  superadminOnly?: boolean;
  component: ComponentType<SettingsSectionProps>;
}

export const SETTINGS_SECTIONS: SettingsSectionDef[] = [
  {
    id: 'branding',
    label: 'Branding',
    icon: Palette,
    group: 'General',
    component: lazySection(() => import('./branding'), 'BrandingSection'),
  },
  {
    id: 'trial',
    label: 'Trial defaults',
    icon: Clock,
    group: 'General',
    component: lazySection(() => import('./trial'), 'TrialSection'),
  },
  {
    id: 'organization-limit',
    label: 'Organization limit',
    icon: Users,
    group: 'General',
    component: lazySection(() => import('./organization-limit'), 'OrganizationLimitSection'),
  },
  {
    id: 'website-lifecycle',
    label: 'EcoMate Website',
    icon: Layers,
    group: 'Billing',
    component: lazySection(
      () => import('./website-lifecycle'),
      'WebsiteLifecycleSection',
    ),
  },
  {
    id: 'payment-methods',
    label: 'Payment methods',
    icon: CreditCard,
    group: 'Billing',
    component: lazySection(() => import('./payment-methods'), 'PaymentMethodsSection'),
  },
  {
    id: 'tax',
    label: 'Tax',
    icon: Percent,
    group: 'Billing',
    component: lazySection(() => import('./tax'), 'TaxSection'),
  },
  {
    id: 'smtp',
    label: 'Platform email (SMTP)',
    icon: Mail,
    group: 'Email',
    component: lazySection(() => import('./smtp'), 'SmtpSection'),
  },
  {
    id: 'saas-smtp',
    label: 'Tenant email pricing',
    icon: Send,
    group: 'Email',
    component: lazySection(() => import('./saas-smtp'), 'SaasSmtpSection'),
  },
  {
    id: 'sms-gateway',
    label: 'Platform SMS gateway',
    icon: Smartphone,
    group: 'SMS',
    component: lazySection(() => import('./sms-gateway'), 'SmsGatewaySection'),
  },
  {
    id: 'saas-sms',
    label: 'Tenant SMS pricing',
    icon: MessageSquare,
    group: 'SMS',
    component: lazySection(() => import('./saas-sms'), 'SaasSmsSection'),
  },
  {
    id: 'oauth',
    label: 'OAuth',
    icon: KeyRound,
    group: 'Auth',
    component: lazySection(() => import('./oauth'), 'OAuthSection'),
  },
  {
    id: 'security',
    label: 'Security',
    icon: ShieldCheck,
    group: 'Auth',
    superadminOnly: true,
    component: lazySection(() => import('./security'), 'SecuritySection'),
  },
  {
    id: 'inbox-channels',
    label: 'Inbox channels',
    icon: MessagesSquare,
    group: 'Inbox',
    component: lazySection(() => import('./inbox-channels'), 'InboxChannelsSection'),
  },
  {
    id: 'marketing-attribution',
    label: 'Marketing attribution',
    icon: Target,
    group: 'Marketing',
    component: lazySection(() => import('./marketing-attribution'), 'MarketingAttributionSection'),
  },
  {
    id: 'console-inbox',
    label: 'Sales & support inbox',
    icon: LifeBuoy,
    group: 'Inbox',
    component: lazySection(() => import('./console-inbox'), 'ConsoleInboxSection'),
  },
  {
    id: 'maintenance',
    label: 'Maintenance',
    icon: Wrench,
    group: 'Platform',
    component: lazySection(() => import('./maintenance'), 'MaintenanceSection'),
  },
  {
    id: 'retention',
    label: 'Tenant media retention',
    icon: Archive,
    group: 'Platform',
    component: lazySection(() => import('./retention'), 'RetentionSection'),
  },
  {
    id: 'landing',
    label: 'Landing page',
    icon: Globe,
    group: 'Website',
    component: lazySection(() => import('./landing'), 'LandingSection'),
  },
  {
    id: 'media',
    label: 'Media storage',
    icon: HardDrive,
    group: 'Website',
    component: lazySection(() => import('./media'), 'MediaSection'),
  },
  {
    id: 'ad-tracking',
    label: 'Ad tracking',
    icon: Megaphone,
    group: 'Website',
    component: lazySection(() => import('./ad-tracking'), 'AdTrackingSection'),
  },
  {
    id: 'tracking',
    label: 'Own-site tracking',
    icon: Activity,
    group: 'Website',
    component: lazySection(() => import('./tracking'), 'TrackingSection'),
  },
  {
    id: 'template-releases',
    label: 'Template releases',
    icon: LayoutTemplate,
    group: 'Website',
    superadminOnly: true,
    component: lazySection(
      () => import('./template-releases'),
      'TemplateReleasesSection',
    ),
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

/** Sections visible to a role — inaccessible sections are hidden. */
export function visibleSettingsSections(
  role: string | undefined,
): SettingsSectionDef[] {
  return SETTINGS_SECTIONS.filter(
    (section) => !section.superadminOnly || role === 'SUPERADMIN',
  );
}
