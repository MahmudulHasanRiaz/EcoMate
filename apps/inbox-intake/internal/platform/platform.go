// Package platform talks to platform-api for the two things inbox
// intake cannot know on its own, mirroring Node's ChannelAppsClient
// (apps/backend/src/inbox/channel-apps.client.ts):
//
//   - Channel-app config (Meta appSecret/verifyToken, TikTok secret)
//     from GET /internal/settings/inbox-channel-apps, 60s cache.
//     No env fallback: an unconfigured channel fails closed.
//   - Tenant binding for an external account from
//     GET /internal/inbox-bindings/resolve?channel=&externalAccountId=,
//     cross-request cache: 60s positive / 2s unknown-or-failure
//     (launch gaps slice B — previously one platform-api call per
//     POST per account; a binding change takes effect within one
//     TTL, same contract as host resolution below).
//   - Tenant for a request Host (courier webhooks carry no account
//     id, only a Host) from GET /internal/tenants/resolve-host?host=,
//     60s positive / 2s negative cache.
//
// Both calls carry the x-platform-service-token service token and a
// 5s timeout, exactly like Node. Failure semantics (Step 2):
//   - A fetched config (even stored=false / empty secrets — the
//     operator has not configured the channel) is cached 60s and
//     returned; signature verification then fails closed (401).
//   - A fetch FAILURE (platform-api down, non-200, undecodable, or
//     client unconfigured) is an error, never an empty config: the
//     webhook handler answers 5xx so the provider retries instead
//     of the message being dropped as a bad signature. Node returns
//     EMPTY here (webhooks 401 during an outage); Go deliberately
//     differs — no silent message loss. Stale secrets are never
//     served past the 60s TTL (rotation/revocation), and failures
//     are negative-cached only 2s so recovery is near-immediate
//     without hammering a down platform-api per webhook.
package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ChannelApps mirrors InboxChannelApps (subset intake needs).
type ChannelApps struct {
	Stored bool
	Meta   MetaApp
	TikTok TikTokApp
}

// MetaApp mirrors MetaAppConfig.
type MetaApp struct {
	Enabled      bool
	AppID        *string
	AppSecret    *string
	ConfigID     *string
	VerifyToken  *string
	GraphVersion *string
}

// TikTokApp mirrors TikTokAppConfig.
type TikTokApp struct {
	Enabled      bool
	ClientID     *string
	ClientSecret *string
	AuthURL      *string
}

// Binding is a resolved (tenant, connection) for an external account.
type Binding struct {
	TenantID     string
	ConnectionID string
}

// HostTenant is a tenant resolved from a request Host (courier
// webhook intake: the Host is the only tenant identifier a courier
// delivery carries). Status is informational (logging/metrics);
// Node runs webhooks regardless of subscription state and Go
// preserves that.
type HostTenant struct {
	TenantID string
	Slug     string
	Status   string
}

// Client fetches channel config and bindings from platform-api.
type Client struct {
	baseURL    string
	secret     string
	httpClient *http.Client
	log        *slog.Logger

	mu       sync.Mutex
	cached   *ChannelApps
	cachedAt time.Time
	failedAt time.Time
	failErr  error
	now      func() time.Time

	// Host resolution cache (courier intake), separate mutex so a
	// slow resolve-host call never blocks channel-app fetches.
	hostMu    sync.Mutex
	hostCache map[string]hostCacheEntry

	// Binding resolution cache (cross-request), separate mutex +
	// per-key singleflight so concurrent misses for one account
	// share one platform-api call without serialising other keys.
	bindingMu       sync.Mutex
	bindingCache    map[string]bindingCacheEntry
	bindingInFlight map[string]*bindingCall
}

type bindingCacheEntry struct {
	binding *Binding // nil = unbound (404) or fetch failure (err set)
	err     error
	at      time.Time
}

type bindingCall struct {
	done    chan struct{}
	binding *Binding
	err     error
}

type hostCacheEntry struct {
	tenant *HostTenant // nil = unknown host (404)
	err    error       // fetch failure (never an unknown host)
	at     time.Time
}

const cacheTTL = 60 * time.Second

// failureBackoff bounds refetch attempts while platform-api is down.
const failureBackoff = 2 * time.Second

// NewClient returns a Client. Empty baseURL/secret is allowed — calls
// then fail closed (empty config / nil binding), like Node.
func NewClient(baseURL, secret string) *Client {
	return &Client{
		baseURL:    strings.TrimRight(baseURL, "/"),
		secret:     secret,
		httpClient: &http.Client{Timeout: 5 * time.Second},
		log:        slog.Default(),
		now:        time.Now,
	}
}

// GetApps returns the cached channel-app config, refreshing after
// 60s. A non-nil error means the config could not be fetched at all
// (platform-api outage / unconfigured client): callers must fail
// closed with 5xx, never treat it as "no secret configured".
func (c *Client) GetApps(ctx context.Context) (ChannelApps, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if c.cached != nil && now.Sub(c.cachedAt) < cacheTTL {
		return *c.cached, nil
	}
	if c.failErr != nil && now.Sub(c.failedAt) < failureBackoff {
		return ChannelApps{}, c.failErr
	}
	apps, err := c.fetchApps(ctx)
	if err != nil {
		c.failErr = err
		c.failedAt = now
		return ChannelApps{}, err
	}
	c.cached = &apps
	c.cachedAt = now
	c.failErr = nil
	return apps, nil
}

func (c *Client) fetchApps(ctx context.Context) (ChannelApps, error) {
	if c.baseURL == "" || c.secret == "" {
		return ChannelApps{}, errors.New("platform-api channel-app config is not configured (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/internal/settings/inbox-channel-apps", nil)
	if err != nil {
		return ChannelApps{}, fmt.Errorf("channel-app config request: %w", err)
	}
	req.Header.Set("x-platform-service-token", c.secret)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.log.Warn("inbox channel-app config fetch failed (fail closed, webhook 5xx)", "error", err)
		return ChannelApps{}, fmt.Errorf("channel-app config fetch: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		c.log.Warn("inbox channel-app config fetch failed (fail closed, webhook 5xx)", "status", resp.StatusCode)
		return ChannelApps{}, fmt.Errorf("channel-app config fetch: platform-api status %d", resp.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		c.log.Warn("inbox channel-app config decode failed (fail closed, webhook 5xx)", "error", err)
		return ChannelApps{}, fmt.Errorf("channel-app config decode: %w", err)
	}
	return parseChannelApps(body), nil
}

func strPtr(v any) *string {
	s, ok := v.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return nil
	}
	return &s
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	if m == nil {
		return map[string]any{}
	}
	return m
}

func parseChannelApps(body map[string]any) ChannelApps {
	meta := asMap(body["meta"])
	tiktok := asMap(body["tiktok"])
	return ChannelApps{
		Stored: body["stored"] == true,
		Meta: MetaApp{
			Enabled:      meta["enabled"] == true,
			AppID:        strPtr(meta["appId"]),
			AppSecret:    strPtr(meta["appSecret"]),
			ConfigID:     strPtr(meta["configId"]),
			VerifyToken:  strPtr(meta["verifyToken"]),
			GraphVersion: strPtr(meta["graphVersion"]),
		},
		TikTok: TikTokApp{
			Enabled:      tiktok["enabled"] == true,
			ClientID:     strPtr(tiktok["clientId"]),
			ClientSecret: strPtr(tiktok["clientSecret"]),
			AuthURL:      strPtr(tiktok["authUrl"]),
		},
	}
}

// MetaConfigured mirrors Node's metaConfigured().
func MetaConfigured(a ChannelApps) bool {
	if !a.Meta.Enabled || a.Meta.AppID == nil || a.Meta.AppSecret == nil ||
		a.Meta.ConfigID == nil || a.Meta.VerifyToken == nil || a.Meta.GraphVersion == nil {
		return false
	}
	return graphVersionPattern.MatchString(*a.Meta.GraphVersion)
}

var graphVersionPattern = regexp.MustCompile(`^v\d+\.\d+$`)

// ResolveBinding resolves an external account to its tenant
// (webhook tenant resolution). Three outcomes, deliberately distinct
// so no verified webhook is silently lost:
//   - (binding, nil): bound account.
//   - (nil, nil): platform-api says unbound (404) — the handler
//     answers 200 and drops, exactly like Node (no oracle).
//   - (nil, err): config missing, transport failure, or a non-404
//     platform-api error — the handler answers 5xx so the provider
//     retries instead of the message vanishing (Node returns null
//     for all three; this is a deliberate no-silent-loss difference).
func (c *Client) ResolveBinding(ctx context.Context, channel, externalAccountID string) (*Binding, error) {
	if strings.TrimSpace(externalAccountID) == "" {
		return nil, nil // nothing to resolve; Node drops these too
	}
	if c.baseURL == "" || c.secret == "" {
		return nil, errors.New("platform-api binding resolution is not configured")
	}
	key := channel + "|" + externalAccountID
	c.bindingMu.Lock()
	now := c.now()
	if entry, ok := c.bindingCache[key]; ok {
		ttl := failureBackoff
		if entry.binding != nil {
			ttl = cacheTTL
		}
		if now.Sub(entry.at) < ttl {
			c.bindingMu.Unlock()
			return copyBinding(entry.binding), entry.err
		}
	}
	if call, ok := c.bindingInFlight[key]; ok {
		c.bindingMu.Unlock()
		select {
		case <-call.done:
			return copyBinding(call.binding), call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &bindingCall{done: make(chan struct{})}
	if c.bindingInFlight == nil {
		c.bindingInFlight = map[string]*bindingCall{}
	}
	c.bindingInFlight[key] = call
	c.bindingMu.Unlock()

	binding, err := c.fetchBinding(ctx, channel, externalAccountID)

	c.bindingMu.Lock()
	if c.bindingCache == nil {
		c.bindingCache = map[string]bindingCacheEntry{}
	}
	// Bound the cache under account churn (probe traffic): expired
	// entries are dropped opportunistically past a size threshold.
	if len(c.bindingCache) > 4096 {
		for k, entry := range c.bindingCache {
			if now.Sub(entry.at) >= cacheTTL {
				delete(c.bindingCache, k)
			}
		}
	}
	c.bindingCache[key] = bindingCacheEntry{binding: binding, err: err, at: c.now()}
	delete(c.bindingInFlight, key)
	call.binding, call.err = binding, err
	close(call.done)
	c.bindingMu.Unlock()
	return copyBinding(binding), err
}

func copyBinding(b *Binding) *Binding {
	if b == nil {
		return nil
	}
	cp := *b
	return &cp
}

func (c *Client) fetchBinding(ctx context.Context, channel, externalAccountID string) (*Binding, error) {
	qs := url.Values{"channel": {channel}, "externalAccountId": {externalAccountID}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		c.baseURL+"/internal/inbox-bindings/resolve?"+qs.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-platform-service-token", c.secret)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.log.Warn("inbox binding resolve failed", "channel", channel, "error", err)
		return nil, fmt.Errorf("resolve inbox binding: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		c.log.Warn("inbox binding resolve failed", "channel", channel, "status", resp.StatusCode)
		return nil, fmt.Errorf("resolve inbox binding: platform-api status %d", resp.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("resolve inbox binding: decode response: %w", err)
	}
	tenantID, _ := body["tenantId"].(string)
	connectionID, _ := body["connectionId"].(string)
	if tenantID == "" || connectionID == "" {
		return nil, errors.New("resolve inbox binding: platform-api returned an incomplete binding")
	}
	return &Binding{TenantID: tenantID, ConnectionID: connectionID}, nil
}

// NormaliseHost mirrors Node's normaliseHost
// (apps/backend/src/tenancy/tenant-host.ts): trim, lowercase, strip
// scheme, path and port.
func NormaliseHost(host string) string {
	host = strings.ToLower(strings.TrimSpace(host))
	host = strings.TrimPrefix(host, "https://")
	host = strings.TrimPrefix(host, "http://")
	if i := strings.IndexByte(host, '/'); i >= 0 {
		host = host[:i]
	}
	if i := strings.LastIndexByte(host, ':'); i >= 0 {
		if _, err := strconv.Atoi(host[i+1:]); err == nil {
			host = host[:i]
		}
	}
	return host
}

// ResolveHost resolves a request Host to its tenant via
// GET /internal/tenants/resolve-host?host= (platform-api owns the
// domain truth: slug subdomains, verified custom domains and
// redirect aliases resolve exactly as Node's tenant middleware).
// Three outcomes, deliberately distinct like ResolveBinding:
//   - (tenant, nil): known tenant host.
//   - (nil, nil): platform-api says unknown/platform/reserved host
//     (404) — the handler answers a generic 404, no oracle.
//   - (nil, err): config missing, transport failure, or a non-404
//     platform-api error — the handler answers 503 so the courier
//     retries instead of the delivery being dropped.
//
// Positive results cache 60s, unknown/failure 2s; stale entries are
// never served past their TTL (a domain reassignment or platform
// recovery takes effect within one TTL).
func (c *Client) ResolveHost(ctx context.Context, host string) (*HostTenant, error) {
	host = NormaliseHost(host)
	if host == "" {
		return nil, nil
	}
	c.hostMu.Lock()
	defer c.hostMu.Unlock()
	now := c.now()
	if entry, ok := c.hostCache[host]; ok {
		ttl := failureBackoff
		if entry.tenant != nil {
			ttl = cacheTTL
		}
		if now.Sub(entry.at) < ttl {
			return entry.tenant, entry.err
		}
	}
	tenant, err := c.fetchHost(ctx, host)
	if c.hostCache == nil {
		c.hostCache = map[string]hostCacheEntry{}
	}
	// Bound the cache under host churn (probe traffic): expired
	// entries are dropped opportunistically past a size threshold.
	if len(c.hostCache) > 4096 {
		for h, entry := range c.hostCache {
			if now.Sub(entry.at) >= cacheTTL {
				delete(c.hostCache, h)
			}
		}
	}
	c.hostCache[host] = hostCacheEntry{tenant: tenant, err: err, at: now}
	return tenant, err
}

func (c *Client) fetchHost(ctx context.Context, host string) (*HostTenant, error) {
	if c.baseURL == "" || c.secret == "" {
		return nil, errors.New("platform-api host resolution is not configured")
	}
	qs := url.Values{"host": {host}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		c.baseURL+"/internal/tenants/resolve-host?"+qs.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-platform-service-token", c.secret)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.log.Warn("tenant host resolve failed", "host", host, "error", err)
		return nil, fmt.Errorf("resolve tenant host: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		c.log.Warn("tenant host resolve failed", "host", host, "status", resp.StatusCode)
		return nil, fmt.Errorf("resolve tenant host: platform-api status %d", resp.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("resolve tenant host: decode response: %w", err)
	}
	tenantID, _ := body["tenantId"].(string)
	if tenantID == "" {
		return nil, errors.New("resolve tenant host: platform-api returned an incomplete tenant")
	}
	slug, _ := body["slug"].(string)
	status, _ := body["status"].(string)
	return &HostTenant{TenantID: tenantID, Slug: slug, Status: status}, nil
}

// BindingResolver is the interface ingest depends on (fakeable in tests).
type BindingResolver interface {
	ResolveBinding(ctx context.Context, channel, externalAccountID string) (*Binding, error)
}

// HostResolver is the interface courier intake depends on.
type HostResolver interface {
	ResolveHost(ctx context.Context, host string) (*HostTenant, error)
}

// AppsProvider is the interface ingest depends on for channel secrets.
type AppsProvider interface {
	GetApps(ctx context.Context) (ChannelApps, error)
}

var _ BindingResolver = (*Client)(nil)
var _ HostResolver = (*Client)(nil)
var _ AppsProvider = (*Client)(nil)
