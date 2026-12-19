import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
} from '@tanstack/react-router';
import { lazy, Suspense, type ComponentType, type FunctionComponent } from 'react';
import { SessionSplash } from './components/session-splash';

/**
 * Route-level code splitting (2026-12-19): every page except Login was
 * statically imported, so the login screen downloaded the whole
 * console (1.6MB uncompressed JS) before first paint. Pages now load
 * on first navigation; Login stays eager.
 */
function lazyPage(
  load: () => Promise<Record<string, unknown>>,
  exportName: string,
): FunctionComponent<any> {
  const Lazy = lazy(async () => {
    const mod = await load();
    return { default: mod[exportName] as ComponentType<any> };
  });
  return function LazyPage() {
    return (
      <Suspense fallback={<SessionSplash />}>
        <Lazy />
      </Suspense>
    );
  };
}

import { AppShell } from './components/app-shell';
const AcceptInvitePage = lazyPage(() => import('./pages/accept-invite'), 'AcceptInvitePage');
const AddOnsPage = lazyPage(() => import('./pages/add-ons'), 'AddOnsPage');
const AccountPage = lazyPage(() => import('./pages/account'), 'AccountPage');
const AuditPage = lazyPage(() => import('./pages/audit'), 'AuditPage');
const BillingPage = lazyPage(() => import('./pages/billing'), 'BillingPage');
const BlogPage = lazyPage(() => import('./pages/blog'), 'BlogPage');
const CaseStudiesPage = lazyPage(() => import('./pages/case-studies'), 'CaseStudiesPage');
const ClientReviewsPage = lazyPage(() => import('./pages/client-reviews'), 'ClientReviewsPage');
const DomainsPage = lazyPage(() => import('./pages/domains'), 'DomainsPage');
const InboxPage = lazyPage(() => import('./pages/inbox'), 'InboxPage');
const LandingPage = lazyPage(() => import('./pages/landing'), 'LandingPage');
const LeadsPage = lazyPage(() => import('./pages/leads'), 'LeadsPage');
import { LoginPage } from './pages/login';
const MediaPage = lazyPage(() => import('./pages/media'), 'MediaPage');
const MetricsPage = lazyPage(() => import('./pages/metrics'), 'MetricsPage');
const MarginDashboardPage = lazyPage(() => import('./pages/margin-dashboard'), 'MarginDashboardPage');
const OverviewPage = lazyPage(() => import('./pages/overview'), 'OverviewPage');
const PlansPage = lazyPage(() => import('./pages/plans'), 'PlansPage');
const PublishApprovalsPage = lazyPage(() => import('./pages/publish-approvals'), 'PublishApprovalsPage');
const RateCardsPage = lazyPage(() => import('./pages/rate-cards'), 'RateCardsPage');
const TenantCostPage = lazyPage(() => import('./pages/tenant-cost'), 'TenantCostPage');
const WhatIfPage = lazyPage(() => import('./pages/what-if'), 'WhatIfPage');
const FeaturesPage = lazyPage(() => import('./pages/features'), 'FeaturesPage');
const SettingsPage = lazyPage(() => import('./pages/settings'), 'SettingsPage');
// First settings section id (sections.ts DEFAULT_SETTINGS_SECTION = [0],
// 'branding'). Literal here so the login bundle does not pull every
// settings section through the registry import.
const DEFAULT_SETTINGS_SECTION_ID = 'branding';
const TenantCreatePage = lazyPage(() => import('./pages/tenant-create'), 'TenantCreatePage');
const TenantDetailPage = lazyPage(() => import('./pages/tenant-detail'), 'TenantDetailPage');
const TenantsPage = lazyPage(() => import('./pages/tenants'), 'TenantsPage');
const UsagePage = lazyPage(() => import('./pages/usage'), 'UsagePage');
const UsersPage = lazyPage(() => import('./pages/users'), 'UsersPage');

function RouteFallback({ title, body }: { title: string; body: string }) {
  return (
    <main className="route-fallback">
      <h1>{title}</h1>
      <p>{body}</p>
      <p>
        <a href="/">Go to overview</a>
        {' · '}
        <button type="button" className="link-button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </p>
    </main>
  );
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: () => (
    <RouteFallback title="Page not found" body="This console page does not exist." />
  ),
  errorComponent: () => (
    <RouteFallback
      title="Something went wrong"
      body="This page failed to load — a reload usually fixes it after a deploy."
    />
  ),
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => (
    <AppShell>
      <OverviewPage />
    </AppShell>
  ),
});

const tenantsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tenants',
  component: () => (
    <AppShell>
      <TenantsPage />
    </AppShell>
  ),
});

const tenantRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tenants/$tenantId',
  component: () => (
    <AppShell>
      <TenantDetailPage />
    </AppShell>
  ),
});

// Static segment wins over the $tenantId param, so /tenants/new never
// reaches the detail page (previously it did — "uuid is expected", F1).
// ?leadId= pre-fills the form from a lead (Batch 1, C1 convert flow).
const tenantCreateRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tenants/new',
  validateSearch: (search: Record<string, unknown>): { leadId?: string } => ({
    leadId:
      typeof search.leadId === 'string' && search.leadId.length > 0
        ? search.leadId
        : undefined,
  }),
  component: () => (
    <AppShell>
      <TenantCreatePage />
    </AppShell>
  ),
});

const plansRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/plans',
  component: () => (
    <AppShell>
      <PlansPage />
    </AppShell>
  ),
});

const featuresRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/features',
  component: () => (
    <AppShell>
      <FeaturesPage />
    </AppShell>
  ),
});

const addOnsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/add-ons',
  component: () => (
    <AppShell>
      <AddOnsPage />
    </AppShell>
  ),
});

const leadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/leads',
  component: () => (
    <AppShell>
      <LeadsPage />
    </AppShell>
  ),
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/inbox',
  component: () => (
    <AppShell>
      <InboxPage />
    </AppShell>
  ),
});

const blogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/blog',
  component: () => (
    <AppShell>
      <BlogPage />
    </AppShell>
  ),
});

const landingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/landing',
  component: () => (
    <AppShell>
      <LandingPage />
    </AppShell>
  ),
});

const mediaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/media',
  component: () => (
    <AppShell>
      <MediaPage />
    </AppShell>
  ),
});

const caseStudiesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/case-studies',
  component: () => (
    <AppShell>
      <CaseStudiesPage />
    </AppShell>
  ),
});

const clientReviewsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client-reviews',
  component: () => (
    <AppShell>
      <ClientReviewsPage />
    </AppShell>
  ),
});

const billingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/billing',
  component: () => (
    <AppShell>
      <BillingPage />
    </AppShell>
  ),
});

const domainsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/domains',
  component: () => (
    <AppShell>
      <DomainsPage />
    </AppShell>
  ),
});

const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/usage',
  component: () => (
    <AppShell>
      <UsagePage />
    </AppShell>
  ),
});

const metricsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/metrics',
  component: () => (
    <AppShell>
      <MetricsPage />
    </AppShell>
  ),
});

// Pricing console (2B): rate cards, margin dashboard, per-tenant cost,
// what-if simulation, publish approvals.
const rateCardsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pricing/rate-cards',
  component: () => (
    <AppShell>
      <RateCardsPage />
    </AppShell>
  ),
});

const marginDashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pricing/margin',
  component: () => (
    <AppShell>
      <MarginDashboardPage />
    </AppShell>
  ),
});

const tenantCostRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pricing/margin/tenants/$tenantId',
  component: () => (
    <AppShell>
      <TenantCostPage />
    </AppShell>
  ),
});

const whatIfRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pricing/what-if',
  component: () => (
    <AppShell>
      <WhatIfPage />
    </AppShell>
  ),
});

const publishApprovalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pricing/approvals',
  component: () => (
    <AppShell>
      <PublishApprovalsPage />
    </AppShell>
  ),
});

// /settings redirects to the first registry section; /settings/$sectionId
// renders the section (SettingsPage renders its own AppShell so it can
// pass the settings nav column as secondaryNav).
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: () => (
    <Navigate
      to="/settings/$sectionId"
      params={{ sectionId: DEFAULT_SETTINGS_SECTION_ID }}
    />
  ),
});

const settingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/$sectionId',
  component: SettingsPage,
});

const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/users',
  component: () => (
    <AppShell>
      <UsersPage />
    </AppShell>
  ),
});

const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/audit',
  component: () => (
    <AppShell>
      <AuditPage />
    </AppShell>
  ),
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/account',
  component: () => (
    <AppShell>
      <AccountPage />
    </AppShell>
  ),
});

const acceptInviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/accept-invite',
  component: AcceptInvitePage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  acceptInviteRoute,
  overviewRoute,
  tenantsRoute,
  tenantRoute,
  tenantCreateRoute,
  leadsRoute,
  inboxRoute,
  blogRoute,
  billingRoute,
  domainsRoute,
  usageRoute,
  metricsRoute,
  plansRoute,
  featuresRoute,
  addOnsRoute,
  rateCardsRoute,
  marginDashboardRoute,
  tenantCostRoute,
  whatIfRoute,
  publishApprovalsRoute,
  landingRoute,
  mediaRoute,
  caseStudiesRoute,
  clientReviewsRoute,
  settingsRoute,
  settingsSectionRoute,
  usersRoute,
  auditRoute,
  accountRoute,
]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
