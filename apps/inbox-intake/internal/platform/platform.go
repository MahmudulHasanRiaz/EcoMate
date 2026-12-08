// Package platform talks to platform-api for the two things inbox
// intake cannot know on its own, mirroring Node's ChannelAppsClient
// (apps/backend/src/inbox/channel-apps.client.ts):
//
//   - Channel-app config (Meta appSecret/verifyToken, TikTok secret)
//     from GET /internal/settings/inbox-channel-apps, 60s cache.
//     No env fallback: an unconfigured channel fails closed.
//   - Tenant binding for an external account from
//     GET /internal/inbox-bindings/resolve?channel=&externalAccountId=.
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

// BindingResolver is the interface ingest depends on (fakeable in tests).
type BindingResolver interface {
	ResolveBinding(ctx context.Context, channel, externalAccountID string) (*Binding, error)
}

// AppsProvider is the interface ingest depends on for channel secrets.
type AppsProvider interface {
	GetApps(ctx context.Context) (ChannelApps, error)
}

var _ BindingResolver = (*Client)(nil)
var _ AppsProvider = (*Client)(nil)
