import { useCallback, useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Check, Copy, Globe } from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { domainDnsInstructions } from '../lib/domain-dns';
import { tlsTone } from './tenant-logic';
import { formatDateTime, formatStatus } from '../lib/format';
import type {
  DomainConfig,
  Page,
  Tenant,
  TenantDomain,
} from '../types';
import {
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  InfoTip,
  PageHeader,
  Pager,
  ReadOnlyNotice,
  Skeleton,
  StatusBadge,
  SearchableSelect,
} from '../components/ui';

export function tlsMatches(
  tlsStatus: string | null | undefined,
  filter: string,
): boolean {
  if (!filter) return true;
  if (filter === 'not-issued') return !tlsStatus;
  const tone = tlsTone(tlsStatus);
  if (filter === 'ready') return tone === 'success';
  if (filter === 'pending') return tone === 'warning';
  if (filter === 'failed') return tone === 'danger' && Boolean(tlsStatus);
  return true;
}

const DOMAIN_STATUSES = ['', 'PENDING', 'VERIFIED', 'FAILED'];

export function DomainDnsInstructions({
  domain,
  config,
  copiedKey,
  onCopy,
}: {
  domain: TenantDomain;
  config: DomainConfig;
  copiedKey: string | null;
  onCopy: (key: string, value: string) => void;
}) {
  const instructions = domainDnsInstructions(domain, config);
  if (!instructions) return null;
  return (
    <div className="domain-dns" aria-label={`DNS records for ${domain.host}`}>
      <span className="domain-dns-title">DNS records</span>
      {instructions.records.map((record) => {
        const key = `${domain.id}:${record.type}:${record.name}:${record.value}`;
        const copied = copiedKey === key;
        return (
          <div className="domain-dns-row" key={key}>
            <span className="domain-dns-type">{record.type}</span>
            <span className="domain-dns-values">
              <span className="mono break">{record.name}</span>
              <span className="mono break">{record.value}</span>
            </span>
            <button
              type="button"
              className="button button--ghost domain-dns-copy"
              aria-label={`Copy ${record.type} value for ${domain.host}`}
              onClick={() => onCopy(key, record.value)}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        );
      })}
      {instructions.missingEdgeIp ? (
        <span className="sub">
          Set the custom-domain edge IPv4/IPv6 above to show the apex
          traffic record.
        </span>
      ) : null}
    </div>
  );
}

export function DomainsPage() {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [config, setConfig] = useState<DomainConfig | null>(null);
  const [domains, setDomains] = useState<Page<TenantDomain> | null>(null);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [primaryDomain, setPrimaryDomain] = useState('');
  const [baseDomains, setBaseDomains] = useState('');
  const [appDomain, setAppDomain] = useState('');
  const [landingHost, setLandingHost] = useState('');
  const [platformAdminHost, setPlatformAdminHost] = useState('');
  const [platformApiHost, setPlatformApiHost] = useState('');
  const [landingUrl, setLandingUrl] = useState('');
  const [adminUrl, setAdminUrl] = useState('');
  const [fallbackDomain, setFallbackDomain] = useState('');
  const [customDomainCname, setCustomDomainCname] = useState('');
  const [edgeIpv4, setEdgeIpv4] = useState('');
  const [edgeIpv6, setEdgeIpv6] = useState('');
  const [allowExternalFallback, setAllowExternalFallback] = useState(false);
  const [primaryHealthy, setPrimaryHealthy] = useState(true);
  const [status, setStatus] = useState('');
  const [tlsFilter, setTlsFilter] = useState('');
  const [search, setSearch] = useState('');
  const [domainPage, setDomainPage] = useState(1);
  const [domainLimit, setDomainLimit] = useState(20);
  const [tenantDomainsError, setTenantDomainsError] = useState<string | null>(null);
  const [draftSearch, setDraftSearch] = useState('');
  const [newTenantId, setNewTenantId] = useState('');
  const [newHost, setNewHost] = useState('');
  const [newPurpose, setNewPurpose] = useState<string | null>(null);
  const [newTenantDomains, setNewTenantDomains] = useState<
    TenantDomain[] | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<TenantDomain | null>(null);
  const [confirmMain, setConfirmMain] = useState<TenantDomain | null>(null);
  const [confirmRedirect, setConfirmRedirect] =
    useState<TenantDomain | null>(null);
  const [confirmAddMain, setConfirmAddMain] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy('load');
    setError(null);
    try {
      const params = new URLSearchParams({ limit: String(domainLimit), page: String(domainPage) });
      if (status) params.set('status', status);
      if (tlsFilter) params.set('tlsStatus', tlsFilter);
      if (search) params.set('search', search);
      const [nextConfig, nextDomains, tenantPage] = await Promise.all([
        api('/domains/config').then((r) => readJson<DomainConfig>(r)),
        api(`/domains/tenants?${params.toString()}`).then((r) =>
          readJson<Page<TenantDomain>>(r),
        ),
        api('/tenants?limit=20').then((r) => readJson<Page<Tenant>>(r)),
      ]);
      setConfig(nextConfig);
      setDomains(nextDomains);
      setTenants(tenantPage.data);
      setPrimaryDomain(nextConfig.primaryDomain);
      setBaseDomains(nextConfig.baseDomains.join(', '));
      setAppDomain(nextConfig.appDomain ?? '');
      setLandingHost(nextConfig.platformHosts.landing);
      setPlatformAdminHost(nextConfig.platformHosts.platformAdmin);
      setPlatformApiHost(nextConfig.platformHosts.platformApi);
      setLandingUrl(
        nextConfig.landingUrl ?? `https://${nextConfig.platformHosts.landing}`,
      );
      setAdminUrl(
        nextConfig.adminUrl ??
          `https://${nextConfig.platformHosts.platformAdmin}`,
      );
      setFallbackDomain(nextConfig.fallbackDomain ?? '');
      setCustomDomainCname(nextConfig.customDomainCname);
      setEdgeIpv4((nextConfig.customDomainEdgeIpv4 ?? []).join(', '));
      setEdgeIpv6((nextConfig.customDomainEdgeIpv6 ?? []).join(', '));
      setAllowExternalFallback(nextConfig.allowExternalFallback);
      setPrimaryHealthy(nextConfig.primaryHealthy);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [api, status, tlsFilter, search, domainPage, domainLimit]);

  useEffect(() => {
    void load();
  }, [load, refresh]);

  useEffect(() => {
    if (!newTenantId) {
      setNewTenantDomains(null);
      return;
    }
    let cancelled = false;
    setNewTenantDomains(null);
    setTenantDomainsError(null);
    api(`/tenants/${newTenantId}/domains`)
      .then((r) => readJson<TenantDomain[]>(r))
      .then((rows) => {
        if (!cancelled) setNewTenantDomains(rows);
      })
      .catch((err) => {
        if (!cancelled) {
          setNewTenantDomains(null);
          setTenantDomainsError(errorMessage(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, newTenantId, refresh]);

  // Safe default (§34): a new host is an Additional domain unless the
  // operator explicitly chooses Main — main is never preselected, so
  // one untouched click can never replace a tenant's main domain.
  const selectedNewPurpose = newPurpose ?? 'STANDARD';
  const currentMainHost =
    newTenantDomains?.find((domain) => domain.isPrimary)?.host ?? null;
  const newHostValid =
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(
      newHost.trim(),
    );

  // Save stays disabled until a field actually differs from the saved
  // config (cycle-12: enabled pristine). Comparison mirrors load()'s
  // field derivation exactly, incl. derived landing/admin URLs.
  const configDirty =
    !!config &&
    (primaryDomain !== config.primaryDomain ||
      baseDomains !== config.baseDomains.join(', ') ||
      appDomain !== (config.appDomain ?? '') ||
      landingHost !== config.platformHosts.landing ||
      platformAdminHost !== config.platformHosts.platformAdmin ||
      platformApiHost !== config.platformHosts.platformApi ||
      landingUrl !==
        (config.landingUrl ?? `https://${config.platformHosts.landing}`) ||
      adminUrl !==
        (config.adminUrl ??
          `https://${config.platformHosts.platformAdmin}`) ||
      fallbackDomain !== (config.fallbackDomain ?? '') ||
      customDomainCname !== config.customDomainCname ||
      edgeIpv4 !== (config.customDomainEdgeIpv4 ?? []).join(', ') ||
      edgeIpv6 !== (config.customDomainEdgeIpv6 ?? []).join(', ') ||
      allowExternalFallback !== config.allowExternalFallback ||
      primaryHealthy !== config.primaryHealthy);

  async function saveConfig() {
    setBusy('config');
    setError(null);
    setNotice(null);
    try {
      const response = await api('/domains/config', {
        method: 'PATCH',
        body: JSON.stringify({
          primaryDomain: primaryDomain.trim(),
          baseDomains: baseDomains
            .split(',')
            .map((domain) => domain.trim())
            .filter(Boolean),
          appDomain: appDomain.trim(),
          platformHosts: {
            landing: landingHost.trim(),
            platformAdmin: platformAdminHost.trim(),
            platformApi: platformApiHost.trim(),
            webhooks: platformApiHost.trim(),
          },
          landingUrl: landingUrl.trim(),
          adminUrl: adminUrl.trim(),
          fallbackDomain: fallbackDomain.trim(),
          customDomainCname: customDomainCname.trim(),
          customDomainEdgeIpv4: edgeIpv4.split(',').map((v) => v.trim()).filter(Boolean),
          customDomainEdgeIpv6: edgeIpv6.split(',').map((v) => v.trim()).filter(Boolean),
          allowExternalFallback,
          primaryHealthy,
        }),
      });
      const next = await readJson<DomainConfig>(response);
      setConfig(next);
      setNotice('Domain configuration saved and applied at runtime.');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function addDomain() {
    if (!newTenantId || !newHost.trim()) {
      setError('Choose a tenant and enter a hostname.');
      return;
    }
    setBusy('add');
    setError(null);
    setNotice(null);
    try {
      const response = await api(`/tenants/${newTenantId}/domains`, {
        method: 'POST',
        body: JSON.stringify({ host: newHost.trim(), purpose: selectedNewPurpose }),
      });
      const data = await readJson<{ dns?: unknown }>(response);
      setNotice(
        data.dns
          ? 'Domain added. Create the DNS records shown to the tenant, then re-check.'
          : 'Domain added.',
      );
      setNewHost('');
      setNewPurpose(null);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function copyDnsValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(
        () => setCopiedKey((current) => (current === key ? null : current)),
        1600,
      );
    } catch {
      setError('Copy failed — select the DNS value and copy it manually.');
    }
  }

  async function recheck(domain: TenantDomain) {
    setBusy(`check:${domain.id}`);
    setError(null);
    setNotice(null);
    try {
      const response = await api(`/domains/tenants/${domain.id}/recheck`, {
        method: 'POST',
      });
      const result = await readJson<{ verified: boolean; domain: TenantDomain }>(
        response,
      );
      setNotice(
        result.verified
          ? `${domain.host} verified.`
          : `${domain.host} is not ready yet. Check the DNS records and try again.`,
      );
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function setMain(domain: TenantDomain) {
    if (!domain.tenantId) return;
    setBusy(`main:${domain.id}`);
    setError(null);
    try {
      const response = await api(
        `/tenants/${domain.tenantId}/domains/${domain.id}/main`,
        { method: 'POST' },
      );
      await readJson<unknown>(response);
      setNotice(`${domain.host} is now the main domain.`);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function setRedirect(domain: TenantDomain, enabled: boolean) {
    if (!domain.tenantId) return;
    setBusy(`redirect:${domain.id}`);
    setError(null);
    try {
      const response = await api(
        `/tenants/${domain.tenantId}/domains/${domain.id}/redirect`,
        { method: 'PATCH', body: JSON.stringify({ enabled }) },
      );
      await readJson<unknown>(response);
      setNotice(
        enabled
          ? `${domain.host} now redirects to the main domain.`
          : `${domain.host} redirect disabled.`,
      );
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function removeDomain(domain: TenantDomain) {
    if (!domain.tenantId) return;
    setBusy(`remove:${domain.id}`);
    setError(null);
    try {
      const response = await api(
        `/tenants/${domain.tenantId}/domains/${domain.id}`,
        { method: 'DELETE' },
      );
      await readJson<unknown>(response);
      setNotice(`${domain.host} removed.`);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Domains"
        title="Routing and TLS"
        description="Platform base domains, tenant hosts and custom-domain verification."
      />

      {error ? <ErrorNote message={error} onRetry={() => setRefresh((n) => n + 1)} /> : null}
      {!isSuperadmin ? <ReadOnlyNotice text="Domain configuration is superadmin-only; recheck stays available to support and billing." /> : null}
      {tenantDomainsError ? <ErrorNote message={`Could not load this tenant's domains: ${tenantDomainsError}`} /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}
      {!config && busy ? <Skeleton /> : null}

      {config ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>Domain configuration
              <InfoTip text="Persisted in PlatformSetting.domains and applied without a deploy. Primary must lead the base list. The app domain and the tenant domain must stay fully separate." />
            </h2>
            </div>
          </div>
          <h3 className="domain-group-title">Tenant domains</h3>
          <div className="domain-config-grid">
            <label className="inline-field">
              <span>Primary domain (tenant base)</span>
              <input
                value={primaryDomain}
                onChange={(event) => setPrimaryDomain(event.target.value)}
                aria-label="Primary domain"
              />
            </label>
            <label className="inline-field">
              <span>Base domains (comma separated)</span>
              <input
                value={baseDomains}
                onChange={(event) => setBaseDomains(event.target.value)}
                aria-label="Base domains"
              />
            </label>
            <label className="inline-field">
              <span>Fallback domain</span>
              <input
                value={fallbackDomain}
                onChange={(event) => setFallbackDomain(event.target.value)}
                placeholder="Optional"
                aria-label="Fallback domain"
              />
            </label>
            <label className="inline-field">
              <span>Custom-domain CNAME target</span>
              <input
                value={customDomainCname}
                onChange={(event) => setCustomDomainCname(event.target.value)}
                aria-label="Custom domain CNAME"
              />
              <span className="sub">
                Follows the tenant domain when the primary changes, unless
                you set it explicitly.
              </span>
            </label>
            <label className="inline-field">
              <span>Optional root edge IPv4 (apex A, comma separated)</span>
              <input
                value={edgeIpv4}
                onChange={(event) => setEdgeIpv4(event.target.value)}
                placeholder="Public edge IPv4"
                aria-label="Custom domain edge IPv4"
              />
              <span className="sub">
                Only for tenants who explicitly choose a root domain.
                Normal subdomain setup needs exactly one CNAME + one TXT
                and never uses this field.
              </span>
            </label>
            <label className="inline-field">
              <span>Optional root edge IPv6 (apex AAAA, comma separated)</span>
              <input
                value={edgeIpv6}
                onChange={(event) => setEdgeIpv6(event.target.value)}
                placeholder="Blank = publish no AAAA"
                aria-label="Custom domain edge IPv6"
              />
              <span className="sub">
                Set only when the edge actually listens on IPv6.
              </span>
            </label>
          </div>
          <h3 className="domain-group-title">App domains</h3>
          <div className="domain-config-grid">
            <label className="inline-field">
              <span>App domain (console + API parent)</span>
              <input
                value={appDomain}
                onChange={(event) => setAppDomain(event.target.value)}
                placeholder="Blank = same as tenant domain"
                aria-label="App domain"
              />
              <span className="sub">
                Blank keeps the single-domain setup. When set, it must
                differ from the tenant domain and must not be its
                subdomain or parent.
              </span>
            </label>
            <label className="inline-field">
              <span>Landing host</span>
              <input
                value={landingHost}
                onChange={(event) => setLandingHost(event.target.value)}
                aria-label="Landing host"
              />
            </label>
            <label className="inline-field">
              <span>Console host</span>
              <input
                value={platformAdminHost}
                onChange={(event) => setPlatformAdminHost(event.target.value)}
                aria-label="Console host"
              />
            </label>
            <label className="inline-field">
              <span>API host</span>
              <input
                value={platformApiHost}
                onChange={(event) => setPlatformApiHost(event.target.value)}
                aria-label="API host"
              />
            </label>
          </div>
          <h3 className="domain-group-title">Public URLs</h3>
          <div className="domain-config-grid">
            <label className="inline-field">
              <span>Landing URL</span>
              <input
                value={landingUrl}
                onChange={(event) => setLandingUrl(event.target.value)}
                aria-label="Landing URL"
              />
              <span className="sub">
                Used in verification emails and as the landing&apos;s
                canonical URL. Changing the landing host re-derives it
                unless you edit it here in the same save.
              </span>
            </label>
            <label className="inline-field">
              <span>Console URL</span>
              <input
                value={adminUrl}
                onChange={(event) => setAdminUrl(event.target.value)}
                aria-label="Console URL"
              />
              <span className="sub">
                Used in operator invite links. Changing the console host
                re-derives it unless you edit it here in the same save.
              </span>
            </label>
          </div>
          <div className="domain-flags">
            <label>
              <input
                type="checkbox"
                checked={allowExternalFallback}
                onChange={(event) =>
                  setAllowExternalFallback(event.target.checked)
                }
              />
              Allow a fallback outside the base list
            </label>
            <label>
              <input
                type="checkbox"
                checked={primaryHealthy}
                onChange={(event) => setPrimaryHealthy(event.target.checked)}
              />
              Primary domain is healthy
            </label>
          </div>
          <div className="domain-notes" role="note">
            <p>
              <strong>Applies immediately:</strong> platform links and
              emails, tenant resolution in the backend (within about a
              minute), and the landing&apos;s canonical URLs (within a few
              minutes).
            </p>
            <p>
              <strong>Needs a redeploy:</strong> Caddy routing for new
              hosts (stack env: SAAS_APP_DOMAIN, PLATFORM_LANDING_HOST,
              PLATFORM_ADMIN_HOST, PLATFORM_API_HOST), DNS records for new
              hosts, and the media base URL.
            </p>
            <p>
              <strong>Turnstile:</strong> if the landing host ever moves
              off ecomate.bd, add the new host to the Turnstile widget in
              Cloudflare first, or signup verification will stop working.
            </p>
          </div>
          <div className="progress-actions">
            {configDirty ? (
              <span className="badge badge--warning">Unsaved changes</span>
            ) : null}
            <button
              type="button"
              className="button button--accent"
              onClick={saveConfig}
              disabled={!!busy || !isSuperadmin || !configDirty}
            >
              {busy === 'config' ? 'Saving…' : 'Save configuration'}
            </button>
          </div>
        </section>
      ) : null}

      {config ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Add tenant domain
              <InfoTip text="Normal setup is a subdomain (www/shop/etc.) with exactly one CNAME + one TXT; no extra DNS record is required. Root/apex A/AAAA—or ALIAS/ANAME/CNAME flattening where supported—is only an optional alternative for tenants who explicitly want root. EcoMate handles routing, TLS, canonical redirects, and PWA identity after verification." />
            </h2>
          </div>
        </div>
        <div className="domain-add">
          <label className="inline-field">
            <span>Tenant</span>
            <SearchableSelect value={newTenantId} onChange={(v) => { setNewTenantId(v); setNewPurpose(null); }} ariaLabel="Domain tenant" placeholder="Select a tenant" onSearch={(query) => { void api(`/tenants?limit=20${query ? `&search=${encodeURIComponent(query)}` : ''}`).then((r) => readJson<Page<Tenant>>(r)).then((page) => setTenants((current) => { const keep = current.filter((t) => t.id === newTenantId && !page.data.some((p) => p.id === t.id)); return [...keep, ...page.data]; })).catch((err) => setError(errorMessage(err))); }} options={tenants.map((tenant) => ({ value: tenant.id, label: `${tenant.name} (${tenant.slug})` }))} />
          </label>
          <label className="inline-field">
            <span>Hostname</span>
            <input
              value={newHost}
              onChange={(event) => setNewHost(event.target.value)}
              placeholder="shop.example.com"
              aria-label="New domain host"
            />
          </label>
          <label className="inline-field">
            <span>Use as</span>
            <select
              value={selectedNewPurpose}
              onChange={(event) => setNewPurpose(event.target.value)}
              aria-label="New domain purpose"
            >
              <option value="MAIN">Main domain</option>
              <option value="REDIRECT">Redirect to main domain</option>
              <option value="STANDARD">Additional domain</option>
            </select>
          </label>
          <button
            type="button"
            className="button button--accent"
            onClick={() =>
              selectedNewPurpose === 'MAIN'
                ? setConfirmAddMain(true)
                : void addDomain()
            }
            disabled={
              !!busy ||
              !newTenantId ||
              !newHostValid ||
              !(isSuperadmin || session?.user.role === 'BILLING' || session?.user.role === 'SUPPORT')
            }
            title={
              !newTenantId
                ? 'Pick a tenant first'
                : !newHostValid
                  ? 'Enter a valid hostname'
                  : undefined
            }
          >
            {busy === 'add' ? 'Adding…' : 'Add domain'}
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>Tenant domains
              <InfoTip text="Verification and TLS state across every workspace." />
            </h2>
          </div>
        </div>
        <div className="toolbar">
          <form
            className="toolbar-search"
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(draftSearch.trim());
            }}
          >
            <input
              value={draftSearch}
              onChange={(event) => {
                const next = event.target.value;
                setDraftSearch(next);
                if (next.trim() === '' && search !== '') {
                  setSearch('');
                }
              }}
              placeholder="Search host or tenant"
              aria-label="Search domains"
            />
            <button type="submit" className="button">
              Search
            </button>
          </form>
          {search ? (
            <span className="filter-chip">
              Search: {search}
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setDomainPage(1);
                  setSearch('');
                  setDraftSearch('');
                }}
              >
                ×
              </button>
            </span>
          ) : null}
          <label className="toolbar-filter">
            <span>Status</span>
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value)}
              aria-label="Domain status filter"
            >
              {DOMAIN_STATUSES.map((value) => (
                <option key={value || 'all'} value={value}>
                  {value ? formatStatus(value) : 'All statuses'}
                </option>
              ))}
            </select>
          </label>
          <label className="toolbar-filter">
            <span>TLS</span>
            <select
              value={tlsFilter}
              onChange={(event) => {
                setTlsFilter(event.target.value);
                setDomainPage(1);
              }}
              aria-label="TLS status filter"
            >
              <option value="">All TLS</option>
              <option value="ready">Ready</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
              <option value="not-issued">Not checked</option>
            </select>
          </label>
          {tlsFilter && domains ? (
            <span className="muted-note" role="status">
              {`${domains.data.filter((d) => tlsMatches(d.tlsStatus, tlsFilter)).length} of ${domains.data.length} shown match TLS`}
            </span>
          ) : null}
        </div>
        {domains && domains.data.filter((d) => tlsMatches(d.tlsStatus, tlsFilter)).length === 0 ? (
          <EmptyState icon={Globe} title="No domains match this filter">
            Try a different search or status.
          </EmptyState>
        ) : null}
        {domains && domains.data.filter((d) => tlsMatches(d.tlsStatus, tlsFilter)).length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Host</th>
                  <th>Tenant</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>TLS</th>
                  <th>Last checked</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {domains.data
                  .filter((domain) => tlsMatches(domain.tlsStatus, tlsFilter))
                  .map((domain) => (
                  <tr key={domain.id}>
                    <td>
                      <span className="mono">{domain.host}</span>
                      <DomainDnsInstructions
                        domain={domain}
                        config={config}
                        copiedKey={copiedKey}
                        onCopy={(key, value) => void copyDnsValue(key, value)}
                      />
                    </td>
                    <td>
                      {domain.tenant ? (
                        <Link
                          to="/tenants/$tenantId"
                          params={{ tenantId: domain.tenant.id }}
                          className="table-link"
                        >
                          {domain.tenant.name}
                        </Link>
                      ) : (
                        '—'
                      )}
                      <span className="sub">{domain.tenant?.slug}</span>
                    </td>
                    <td>
                      {formatStatus(domain.type)}
                      {domain.isPrimary ? (
                        <span className="sub">Main</span>
                      ) : domain.role === 'REDIRECT' ? (
                        <span className="sub">
                          Redirects to {domain.redirectToHost ?? 'main'}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <StatusBadge status={domain.status} />
                      {(domain.status === 'VERIFIED' ||
                        domain.status === 'ACTIVE') &&
                      domain.tlsStatus &&
                      tlsTone(domain.tlsStatus) !== 'success' ? (
                        <span className="sub">
                          ⚠ TLS not ready — HTTPS may fail
                        </span>
                      ) : null}
                      {!domain.lastCheckedAt ? (
                        <span className="sub">Never checked</span>
                      ) : null}
                    </td>
                    <td>
                      {domain.tlsStatus ? (
                        <StatusBadge status={domain.tlsStatus} />
                      ) : (
                        <span className="badge badge--warning">
                          Not checked yet
                        </span>
                      )}
                    </td>
                    <td>{domain.lastCheckedAt ? formatDateTime(domain.lastCheckedAt) : 'Never'}</td>
                    <td>
                      <div className="row-action">
                        <button
                          type="button"
                          className="button button--ghost"
                          onClick={() => recheck(domain)}
                          disabled={!!busy}
                        >
                          {busy === `check:${domain.id}`
                            ? 'Checking…'
                            : 'Re-check'}
                        </button>
                        {!domain.isPrimary &&
                        (domain.type === 'SUBDOMAIN' ||
                          domain.status === 'VERIFIED' ||
                          domain.status === 'ACTIVE') ? (
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => setConfirmMain(domain)}
                            disabled={!!busy}
                          >
                            Make main
                          </button>
                        ) : null}
                        {domain.type === 'CUSTOM' &&
                        !domain.isPrimary &&
                        (domain.status === 'VERIFIED' ||
                          domain.status === 'ACTIVE') ? (
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => setConfirmRedirect(domain)}
                            disabled={!!busy}
                          >
                            {domain.role === 'REDIRECT'
                              ? 'Stop redirect'
                              : 'Redirect to main'}
                          </button>
                        ) : null}
                        {domain.type === 'CUSTOM' ? (
                          <button
                            type="button"
                            className="button button--danger"
                            onClick={() => setConfirmRemove(domain)}
                            disabled={!!busy || !(isSuperadmin || session?.user.role === 'BILLING')}
                          >
                            {busy === `remove:${domain.id}`
                              ? 'Removing…'
                              : 'Remove'}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {domains && domains.meta.totalPages > 1 ? (
          <Pager page={domainPage} totalPages={domains.meta.totalPages} total={domains.meta.total} limit={domainLimit} onPage={setDomainPage} onLimit={(limit) => { setDomainLimit(limit); setDomainPage(1); }} />
        ) : null}
      </section>

      {confirmAddMain ? (
        <ConfirmDialog
          open
          title={`Make ${newHost.trim()} the main domain?`}
          body={
            currentMainHost
              ? `${currentMainHost} stops being the main domain once ${newHost.trim()} is verified. Canonical URLs and redirects follow the new main.`
              : `${newHost.trim()} becomes the tenant's main domain once verified. Canonical URLs and redirects follow it.`
          }
          confirmLabel="Add as main domain"
          busy={busy === 'add'}
          onConfirm={async () => {
            setConfirmAddMain(false);
            await addDomain();
          }}
          onClose={() => setConfirmAddMain(false)}
        />
      ) : null}

      {confirmMain ? (
        <ConfirmDialog
          open
          title={`Make ${confirmMain.host} the main domain?`}
          body="Canonical URLs and redirects follow the new main domain immediately."
          confirmLabel="Make main"
          busy={busy === `main:${confirmMain.id}`}
          onConfirm={async () => {
            const domain = confirmMain;
            setConfirmMain(null);
            await setMain(domain);
          }}
          onClose={() => setConfirmMain(null)}
        />
      ) : null}

      {confirmRedirect ? (
        <ConfirmDialog
          open
          title={
            confirmRedirect.role === 'REDIRECT'
              ? `Stop redirecting ${confirmRedirect.host}?`
              : `Redirect ${confirmRedirect.host} to the main domain?`
          }
          body={
            confirmRedirect.role === 'REDIRECT'
              ? 'The host serves the store directly again.'
              : 'Visitors to this host are sent to the main domain.'
          }
          confirmLabel={
            confirmRedirect.role === 'REDIRECT'
              ? 'Stop redirect'
              : 'Redirect to main'
          }
          busy={busy === `redirect:${confirmRedirect.id}`}
          onConfirm={async () => {
            const domain = confirmRedirect;
            setConfirmRedirect(null);
            await setRedirect(domain, domain.role !== 'REDIRECT');
          }}
          onClose={() => setConfirmRedirect(null)}
        />
      ) : null}

      {confirmRemove ? (
        <ConfirmDialog
          open
          title={`Remove ${confirmRemove.host}?`}
          body="Traffic to this host will stop resolving."
          confirmLabel="Remove domain"
          danger
          busy={busy === `remove:${confirmRemove.id}`}
          onConfirm={async () => {
            const domain = confirmRemove;
            setConfirmRemove(null);
            await removeDomain(domain);
          }}
          onClose={() => setConfirmRemove(null)}
        />
      ) : null}
        </>
      ) : null}
    </>
  );
}
