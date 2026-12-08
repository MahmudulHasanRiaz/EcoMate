// Package store defines the persistence boundary for inbox intake.
//
// Round 2 Step 1: the interface carries context.Context on every
// method and exposes ATOMIC operations instead of Node's sequence of
// separate awaits. IngestInbound writes the webhook ledger row, the
// conversation upsert and the message row in ONE transaction, so a
// crash can never leave a ledger row whose message was lost (the
// provider retry then re-ingests instead of being deduped away).
// CreateMessage likewise commits the message and its conversation
// side effects (unread/reopen for inbound, preview/firstResponseAt/
// auto-assign for outbound, nothing for internal notes) together.
//
// Two implementations:
//   - PostgresStore (postgres.go): pgx v5 + pgxpool against the
//     Prisma-owned tables, connecting as the NOBYPASSRLS
//     ecomate_app role via TENANT_DATABASE_URL. Every transaction
//     starts with set_config('app.tenant_id', $1, true).
//   - MemoryStore: in-process, for tests and explicit dev runs only.
//     It mirrors the same semantics (including atomicity under one
//     mutex) but is NOT durable — main refuses to start on it unless
//     INBOX_ALLOW_MEMORY_STORE=true, so a missing DSN can never
//     silently swallow webhooks into RAM.
//
// Tenant isolation is enforced here, not just in handlers: every
// lookup is scoped by tenantID (plus RLS in Postgres), and a
// conversation/message from another tenant is indistinguishable from
// "not found". A missing tenant id fails closed with ErrTenantRequired.
package store

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/google/uuid"
)

// ErrNotFound is returned when a tenant-scoped lookup misses.
var ErrNotFound = errors.New("not found")

// ErrTenantRequired is returned when a store call carries no tenant
// id. Fail closed: no query runs without a tenant context.
var ErrTenantRequired = errors.New("tenant context missing")

// IngestParams is one normalised inbound provider event (Node's
// ingestInbound input).
type IngestParams struct {
	TenantID          string
	Channel           string // provider, e.g. MESSENGER
	ConnectionID      string
	ExternalThreadID  string
	ExternalMessageID string
	Body              string
	CustomerName      *string
	CustomerPhone     *string
	ProviderEventID   string
}

// IngestResult is the outcome of an atomic ingest. Duplicate=true
// means the event was already stored (ledger or externalMessageId
// hit) and NOTHING was written by this call — the handler answers
// 200 {received:true} so the provider stops retrying.
type IngestResult struct {
	Duplicate    bool
	Conversation *domain.Conversation
	Message      *domain.Message // sender name already resolved
}

// Store is the persistence boundary for intake. Every method takes a
// context (cancellation/timeouts) and is tenant-scoped.
type Store interface {
	// IngestInbound atomically records the provider-event ledger
	// row, upserts the conversation (reopen, unread+1, preview) and
	// inserts the INBOUND message. A duplicate provider event or
	// externalMessageId writes nothing and returns Duplicate=true.
	// Any other failure rolls everything back and returns an error —
	// the caller must answer 5xx so the provider retries.
	IngestInbound(ctx context.Context, in IngestParams) (IngestResult, error)

	// CreateMessage atomically stores a staff/visitor message and
	// applies its conversation side effects (Node postMessage /
	// createVisitorMessage parity):
	//   INBOUND (visitor): reopen, unread+1, preview, lastMessageAt.
	//   OUTBOUND: preview + lastMessageAt, firstResponseAt if unset,
	//     auto-assign to the sender if unassigned. No unread/reopen.
	//   INTERNAL_NOTE: no conversation touch at all.
	// When ClientMessageID is set and a message with that key already
	// exists in the conversation, that earlier message is returned
	// with created=false and nothing is written (idempotent resend).
	CreateMessage(ctx context.Context, m *domain.Message) (msg *domain.Message, created bool, err error)

	// UpdateMessageStatus applies a monotonic delivery-status update
	// by provider message id (Node ingestStatus). applied=false with
	// a nil error means unknown message or a stale (lower-rank)
	// update — both are no-ops, never fabricated. The returned
	// message carries its resolved sender name.
	UpdateMessageStatus(ctx context.Context, tenantID, externalMessageID, status string, lastError *string) (msg *domain.Message, applied bool, err error)

	// GetConversation returns a conversation by id, tenant-scoped.
	GetConversation(ctx context.Context, tenantID, conversationID string) (*domain.Conversation, error)
	// GetMessage returns a message by id within a conversation,
	// tenant-scoped (quote resolution — a direct lookup, not a scan).
	GetMessage(ctx context.Context, tenantID, conversationID, messageID string) (*domain.Message, error)
	// FindByClientMessageID returns the earlier message with this
	// client-supplied idempotency key in the conversation, if any.
	FindByClientMessageID(ctx context.Context, tenantID, conversationID, clientMessageID string) (*domain.Message, error)

	// MarkOutboundRead marks SENT/DELIVERED outbound messages READ
	// and returns the latest outbound message (visitorMarkRead).
	// ErrNotFound when the conversation does not exist; a nil
	// message with nil error when it exists but has no outbound
	// message yet (Node publishes readThrough undefined then).
	MarkOutboundRead(ctx context.Context, tenantID, conversationID string) (*domain.Message, error)

	// MarkConversationRead is the ADMIN read (Node
	// updateConversation markRead): unreadCount = 0, outbound
	// message statuses untouched. Returns the conversation channel
	// for the inbox.read/updated events. ErrNotFound when the
	// conversation does not exist (Node 404s -> read_failed).
	MarkConversationRead(ctx context.Context, tenantID, conversationID string) (channel string, err error)

	// ResolveCatalog resolves admin-chosen product ids into the
	// metadata.catalog snapshot (Node resolveCatalogProducts):
	// active products only, input order, at most 20. Errors carry
	// Node's texts (domain.ErrCatalogEmpty / ErrCatalogNoProducts).
	ResolveCatalog(ctx context.Context, tenantID string, productIDs []string) (*domain.Catalog, error)

	// MessagesAfter returns messages after cursor ("" = from start),
	// oldest first, up to limit, with sender names resolved and
	// attachment availability stamped (mediaId whose Media row is
	// gone -> status "expired", Node stampAttachmentStatus). When
	// publicOnly is true, INTERNAL_NOTE messages are excluded
	// (visitor resume) — the same filter Node applies. An empty
	// conversationID is the admin tenant-wide resume (Node parity);
	// with publicOnly it returns nothing.
	MessagesAfter(ctx context.Context, tenantID, conversationID, cursor string, publicOnly bool, limit int) ([]*domain.Message, string, error)

	// StaffName resolves a staff display name from UserProfile
	// ("First Last"), tenant-scoped. Returns "Staff" when the
	// profile is missing/blank, exactly like Node's staffName /
	// attachSenderNames fallback.
	StaffName(ctx context.Context, tenantID, userID string) (string, error)

	// Ping checks the backing store is reachable (startup gate).
	Ping(ctx context.Context) error
	// Close releases the backing store (pool). Safe to call once.
	Close() error
}

// requireTenant fails closed on a missing tenant id.
func requireTenant(tenantID string) error {
	if strings.TrimSpace(tenantID) == "" {
		return ErrTenantRequired
	}
	return nil
}

// normalizePtr treats empty strings as absent, matching Node's
// truthiness checks (`...(input.customerName ? {...} : {})`).
func normalizePtr(p *string) *string {
	if p == nil || *p == "" {
		return nil
	}
	return p
}

// nowMS is the current time truncated to milliseconds — Prisma
// DateTime columns are TIMESTAMP(3), and the resume cursor compares
// createdAt exactly, so Go must not carry nanoseconds the DB drops.
func nowMS() time.Time {
	return time.Now().UTC().Truncate(time.Millisecond)
}

// ---------------------------------------------------------------------------
// MemoryStore
// ---------------------------------------------------------------------------

// MemoryStore is an in-process Store for tests and explicit dev runs.
// It is NOT durable across restarts.
type MemoryStore struct {
	mu        sync.Mutex
	refreshMu sync.Mutex // serializes token refresh (single-flight)

	webhookEvents map[string]domain.WebhookEvent // tenant|provider|eventID
	conversations map[string]*domain.Conversation
	convByThread  map[string]string // tenant|connection|thread -> conversationID
	messages      map[string]*domain.Message
	msgByExternal map[string]string      // tenant|externalMessageID -> messageID
	msgByClient   map[string]string      // tenant|conversation|clientMessageID -> messageID
	order         []string               // message ids in creation order
	profiles      map[string]string      // tenant|userID -> display name
	products      map[string]catalogSeed // tenant|productID -> snapshot seed
	media         map[string]bool        // tenant|mediaID -> exists
	connections   map[string]*Connection // tenant|connectionID -> connection (send path)
}

// catalogSeed is a pre-resolved catalog snapshot card (tests/dev;
// Postgres resolves the real Product rows).
type catalogSeed struct {
	product domain.CatalogProduct
	active  bool
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		webhookEvents: map[string]domain.WebhookEvent{},
		conversations: map[string]*domain.Conversation{},
		convByThread:  map[string]string{},
		messages:      map[string]*domain.Message{},
		msgByExternal: map[string]string{},
		msgByClient:   map[string]string{},
		profiles:      map[string]string{},
		products:      map[string]catalogSeed{},
		media:         map[string]bool{},
		connections:   map[string]*Connection{},
	}
}

// SetUserProfile seeds a staff display name (tests/dev; Postgres
// resolves the real UserProfile row).
func (s *MemoryStore) SetUserProfile(tenantID, userID, firstName, lastName string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.profiles[tenantID+"|"+userID] = strings.TrimSpace(firstName + " " + lastName)
}

// SeedCatalogProduct seeds one catalog snapshot card (tests/dev).
func (s *MemoryStore) SeedCatalogProduct(tenantID string, product domain.CatalogProduct, active bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.products[tenantID+"|"+product.ProductID] = catalogSeed{product: product, active: active}
}

// SeedMedia marks a Media row as existing (attachment stamping).
func (s *MemoryStore) SeedMedia(tenantID, mediaID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.media[tenantID+"|"+mediaID] = true
}

// DeleteMedia removes a Media row (attachment then stamps expired).
func (s *MemoryStore) DeleteMedia(tenantID, mediaID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.media, tenantID+"|"+mediaID)
}

// SeedConversation creates (or returns) a conversation without a
// message — test/dev seeding only; Postgres conversations arrive via
// ingest or Node.
func (s *MemoryStore) SeedConversation(tenantID, connectionID, channel, externalThreadID string, customerName *string) *domain.Conversation {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := tenantID + "|" + connectionID + "|" + externalThreadID
	if id, ok := s.convByThread[key]; ok {
		return cloneConversation(s.conversations[id])
	}
	now := nowMS()
	c := &domain.Conversation{
		ID: uuid.NewString(), TenantID: tenantID, ConnectionID: connectionID,
		Channel: channel, ExternalThreadID: externalThreadID,
		CustomerName: normalizePtr(customerName), Status: "OPEN",
		CreatedAt: now, UpdatedAt: now,
	}
	s.conversations[c.ID] = c
	s.convByThread[key] = c.ID
	return cloneConversation(c)
}

func (s *MemoryStore) Ping(context.Context) error { return nil }
func (s *MemoryStore) Close() error               { return nil }

func (s *MemoryStore) IngestInbound(_ context.Context, in IngestParams) (IngestResult, error) {
	if err := requireTenant(in.TenantID); err != nil {
		return IngestResult{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	ledgerKey := in.TenantID + "|" + in.Channel + "|" + in.ProviderEventID
	extKey := in.TenantID + "|" + in.ExternalMessageID
	if ev, ok := s.webhookEvents[ledgerKey]; ok {
		// Duplicate — unless the ledger row exists without its
		// message (Node's non-transactional crash window). Heal that
		// one case by storing the message now; the payload guard
		// keeps a mismatched replay a plain duplicate.
		if ev.ExternalMessageID != in.ExternalMessageID {
			return IngestResult{Duplicate: true}, nil
		}
		if _, exists := s.msgByExternal[extKey]; exists {
			return IngestResult{Duplicate: true}, nil
		}
		// fall through: store conversation + message, ledger stays.
	} else if _, exists := s.msgByExternal[extKey]; exists {
		// Message already stored under another provider event id:
		// duplicate, and (unlike Node) no ledger row / unread bump
		// is left behind.
		return IngestResult{Duplicate: true}, nil
	} else {
		s.webhookEvents[ledgerKey] = domain.WebhookEvent{
			TenantID: in.TenantID, Provider: in.Channel, EventID: in.ProviderEventID,
			ExternalMessageID: in.ExternalMessageID, ProcessedAt: nowMS(),
		}
	}

	conv := s.upsertConversationLocked(in)
	msg := &domain.Message{
		ID:                uuid.NewString(),
		TenantID:          in.TenantID,
		ConversationID:    conv.ID,
		Direction:         domain.DirectionInbound,
		Body:              in.Body,
		ExternalMessageID: strPtr(in.ExternalMessageID),
		Status:            domain.StatusReceived,
		MediaStatus:       "ACTIVE",
		CreatedAt:         nowMS(),
	}
	now := msg.CreatedAt
	msg.UpdatedAt = &now
	s.insertMessageLocked(msg)
	return IngestResult{Conversation: cloneConversation(conv), Message: s.namedLocked(cloneMessage(msg))}, nil
}

// upsertConversationLocked mirrors Node's conversation upsert in
// ingestInbound: create unread=1; update reopen + unread increment;
// customer name/phone only overwritten when supplied.
func (s *MemoryStore) upsertConversationLocked(in IngestParams) *domain.Conversation {
	key := in.TenantID + "|" + in.ConnectionID + "|" + in.ExternalThreadID
	now := nowMS()
	preview := domain.Preview(in.Body)
	if id, ok := s.convByThread[key]; ok {
		c := s.conversations[id]
		c.Status = "OPEN"
		c.UnreadCount++
		c.LastMessageAt = &now
		c.LastMessagePreview = &preview
		if name := normalizePtr(in.CustomerName); name != nil {
			c.CustomerName = name
		}
		if phone := normalizePtr(in.CustomerPhone); phone != nil {
			c.CustomerPhone = phone
		}
		c.UpdatedAt = now
		return c
	}
	c := &domain.Conversation{
		ID:                 uuid.NewString(),
		TenantID:           in.TenantID,
		ConnectionID:       in.ConnectionID,
		Channel:            in.Channel,
		ExternalThreadID:   in.ExternalThreadID,
		CustomerName:       normalizePtr(in.CustomerName),
		CustomerPhone:      normalizePtr(in.CustomerPhone),
		Status:             "OPEN",
		UnreadCount:        1,
		LastMessageAt:      &now,
		LastMessagePreview: &preview,
		CreatedAt:          now,
		UpdatedAt:          now,
	}
	s.conversations[c.ID] = c
	s.convByThread[key] = c.ID
	return c
}

func (s *MemoryStore) insertMessageLocked(m *domain.Message) {
	s.messages[m.ID] = m
	s.order = append(s.order, m.ID)
	if m.ExternalMessageID != nil {
		s.msgByExternal[m.TenantID+"|"+*m.ExternalMessageID] = m.ID
	}
	if m.ClientMessageID != nil {
		s.msgByClient[m.TenantID+"|"+m.ConversationID+"|"+*m.ClientMessageID] = m.ID
	}
}

func (s *MemoryStore) CreateMessage(_ context.Context, m *domain.Message) (*domain.Message, bool, error) {
	if err := requireTenant(m.TenantID); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	conv, ok := s.conversations[m.ConversationID]
	if !ok || conv.TenantID != m.TenantID {
		return nil, false, ErrNotFound
	}
	if m.ClientMessageID != nil && *m.ClientMessageID != "" {
		if id, ok := s.msgByClient[m.TenantID+"|"+m.ConversationID+"|"+*m.ClientMessageID]; ok {
			return s.namedLocked(cloneMessage(s.messages[id])), false, nil
		}
	}
	if m.ExternalMessageID != nil {
		if _, exists := s.msgByExternal[m.TenantID+"|"+*m.ExternalMessageID]; exists {
			return nil, false, domain.ErrDuplicate
		}
	}
	cp := *m
	if cp.ID == "" {
		cp.ID = uuid.NewString()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = nowMS()
	} else {
		cp.CreatedAt = cp.CreatedAt.UTC().Truncate(time.Millisecond)
	}
	if cp.MediaStatus == "" {
		cp.MediaStatus = "ACTIVE"
	}
	if cp.Status == "" {
		cp.Status = domain.StatusRecorded
	}
	now := cp.CreatedAt
	cp.UpdatedAt = &now
	s.insertMessageLocked(&cp)
	applyConversationEffects(conv, &cp)
	return s.namedLocked(cloneMessage(&cp)), true, nil
}

// applyConversationEffects is the shared Node-parity side-effect
// table for CreateMessage (see the Store interface doc).
func applyConversationEffects(conv *domain.Conversation, msg *domain.Message) {
	switch msg.Direction {
	case domain.DirectionInbound:
		preview := domain.RichPreview(msg.Body, msg.Attachment, msg.Catalog)
		conv.Status = "OPEN"
		conv.UnreadCount++
		at := msg.CreatedAt
		conv.LastMessageAt = &at
		conv.LastMessagePreview = &preview
		conv.UpdatedAt = msg.CreatedAt
	case domain.DirectionOutbound:
		preview := domain.RichPreview(msg.Body, msg.Attachment, msg.Catalog)
		at := msg.CreatedAt
		conv.LastMessageAt = &at
		conv.LastMessagePreview = &preview
		if conv.FirstResponseAt == nil {
			fr := msg.CreatedAt
			conv.FirstResponseAt = &fr
		}
		if conv.AssignedToUserID == nil && msg.SenderUserID != nil && *msg.SenderUserID != "" {
			assignee := *msg.SenderUserID
			conv.AssignedToUserID = &assignee
		}
		conv.UpdatedAt = msg.CreatedAt
	case domain.DirectionInternalNote:
		// Notes touch nothing (Node postMessage only updates the
		// conversation for OUTBOUND).
	}
}

func (s *MemoryStore) UpdateMessageStatus(_ context.Context, tenantID, externalMessageID, status string, lastError *string) (*domain.Message, bool, error) {
	if _, ok := domain.StatusRank[status]; !ok {
		return nil, false, errors.New("unknown message status " + status)
	}
	if err := requireTenant(tenantID); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.msgByExternal[tenantID+"|"+externalMessageID]
	if !ok {
		return nil, false, nil
	}
	m := s.messages[id]
	// Monotonic rank, mirroring Node's ingestStatus: a lower-rank
	// update never overwrites a higher-rank one, except a FAILED
	// message may move again (provider retry after failure).
	if domain.StatusRank[status] < domain.StatusRank[m.Status] && m.Status != domain.StatusFailed {
		return nil, false, nil
	}
	m.Status = status
	if lastError != nil && *lastError != "" {
		m.LastError = lastError
	}
	now := nowMS()
	m.UpdatedAt = &now
	return s.namedLocked(cloneMessage(m)), true, nil
}

func (s *MemoryStore) GetConversation(_ context.Context, tenantID, conversationID string) (*domain.Conversation, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[conversationID]
	if !ok || c.TenantID != tenantID {
		return nil, ErrNotFound
	}
	return cloneConversation(c), nil
}

func (s *MemoryStore) GetMessage(_ context.Context, tenantID, conversationID, messageID string) (*domain.Message, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.messages[messageID]
	if !ok || m.TenantID != tenantID || m.ConversationID != conversationID {
		return nil, ErrNotFound
	}
	return cloneMessage(m), nil
}

func (s *MemoryStore) FindByClientMessageID(_ context.Context, tenantID, conversationID, clientMessageID string) (*domain.Message, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.msgByClient[tenantID+"|"+conversationID+"|"+clientMessageID]
	if !ok {
		return nil, ErrNotFound
	}
	return s.namedLocked(cloneMessage(s.messages[id])), nil
}

func (s *MemoryStore) MarkOutboundRead(_ context.Context, tenantID, conversationID string) (*domain.Message, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if conv, ok := s.conversations[conversationID]; !ok || conv.TenantID != tenantID {
		return nil, ErrNotFound
	}
	var latest *domain.Message
	for _, id := range s.order {
		m := s.messages[id]
		if m.TenantID != tenantID || m.ConversationID != conversationID || m.Direction != domain.DirectionOutbound {
			continue
		}
		if latest == nil || m.CreatedAt.After(latest.CreatedAt) ||
			(m.CreatedAt.Equal(latest.CreatedAt) && m.ID > latest.ID) {
			latest = m
		}
		if m.Status == domain.StatusSent || m.Status == domain.StatusDelivered {
			m.Status = domain.StatusRead
			now := nowMS()
			m.UpdatedAt = &now
		}
	}
	if latest == nil {
		return nil, nil // conversation exists, nothing outbound yet
	}
	return cloneMessage(latest), nil
}

// MarkConversationRead clears unreadCount (admin read); outbound
// statuses are NOT touched.
func (s *MemoryStore) MarkConversationRead(_ context.Context, tenantID, conversationID string) (string, error) {
	if err := requireTenant(tenantID); err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	conv, ok := s.conversations[conversationID]
	if !ok || conv.TenantID != tenantID {
		return "", ErrNotFound
	}
	conv.UnreadCount = 0
	conv.UpdatedAt = nowMS()
	return conv.Channel, nil
}

// ResolveCatalog returns snapshot cards for active seeded products,
// in input order (Node resolveCatalogProducts semantics).
func (s *MemoryStore) ResolveCatalog(_ context.Context, tenantID string, productIDs []string) (*domain.Catalog, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	ids := domain.CleanCatalogIDs(productIDs)
	if len(ids) == 0 {
		return nil, domain.ErrCatalogEmpty
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var items []domain.CatalogProduct
	for _, id := range ids {
		if seed, ok := s.products[tenantID+"|"+id]; ok && seed.active {
			items = append(items, seed.product)
		}
	}
	if len(items) == 0 {
		return nil, domain.ErrCatalogNoProducts
	}
	return &domain.Catalog{Products: items}, nil
}

func (s *MemoryStore) MessagesAfter(_ context.Context, tenantID, conversationID, cursor string, publicOnly bool, limit int) ([]*domain.Message, string, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 {
		limit = 100
	}
	if limit > 200 {
		limit = 200
	}
	cursorAt, cursorID, err := parseCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if conversationID == "" && publicOnly {
		// Tenant-wide resume is an admin scope only.
		return nil, "", nil
	}
	var rows []*domain.Message
	for _, id := range s.order {
		m := s.messages[id]
		if m.TenantID != tenantID || (conversationID != "" && m.ConversationID != conversationID) {
			continue
		}
		if publicOnly && m.Direction == domain.DirectionInternalNote {
			continue
		}
		if cursor != "" && (m.CreatedAt.Before(cursorAt) || (m.CreatedAt.Equal(cursorAt) && m.ID <= cursorID)) {
			continue
		}
		rows = append(rows, s.namedLocked(cloneMessage(m)))
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].CreatedAt.Equal(rows[j].CreatedAt) {
			return rows[i].ID < rows[j].ID
		}
		return rows[i].CreatedAt.Before(rows[j].CreatedAt)
	})
	var nextCursor string
	if len(rows) > limit {
		last := rows[limit-1]
		nextCursor = formatCursor(last)
		rows = rows[:limit]
	}
	// Attachment availability stamping (Node stampAttachmentStatus).
	existing := map[string]bool{}
	for _, m := range rows {
		if m.Attachment != nil && m.Attachment.MediaID != nil && *m.Attachment.MediaID != "" {
			if s.media[tenantID+"|"+*m.Attachment.MediaID] {
				existing[*m.Attachment.MediaID] = true
			}
		}
	}
	for _, m := range rows {
		m.Attachment = domain.StampAttachmentStatus(m.Attachment, existing)
	}
	return rows, nextCursor, nil
}

func (s *MemoryStore) StaffName(_ context.Context, tenantID, userID string) (string, error) {
	if err := requireTenant(tenantID); err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if name := s.profiles[tenantID+"|"+userID]; name != "" {
		return name, nil
	}
	return "Staff", nil
}

// namedLocked resolves SenderName/SenderRole like Node's
// attachSenderNames: INBOUND is the conversation's customer
// (fallback "Customer", role "customer"); OUTBOUND/INTERNAL_NOTE is
// the staff author (fallback "Staff", role null — UserProfile has
// no role column since the identity collapse; Node's select of
// `role` there is stale).
func (s *MemoryStore) namedLocked(m *domain.Message) *domain.Message {
	if m.Direction == domain.DirectionInbound {
		name := "Customer"
		if conv, ok := s.conversations[m.ConversationID]; ok &&
			conv.CustomerName != nil && *conv.CustomerName != "" {
			name = *conv.CustomerName
		}
		role := "customer"
		m.SenderName = &name
		m.SenderRole = &role
		return m
	}
	name := "Staff"
	if m.SenderUserID != nil {
		if profile := s.profiles[m.TenantID+"|"+*m.SenderUserID]; profile != "" {
			name = profile
		}
	}
	m.SenderName = &name
	m.SenderRole = nil
	return m
}

// parseCursor parses Node's "<ISO createdAt>|<id>" resume cursor.
func parseCursor(cursor string) (time.Time, string, error) {
	if cursor == "" {
		return time.Time{}, "", nil
	}
	parts := strings.SplitN(cursor, "|", 2)
	if len(parts) != 2 || parts[1] == "" {
		return time.Time{}, "", errors.New("Invalid resume cursor")
	}
	at, err := time.Parse(time.RFC3339Nano, parts[0])
	if err != nil {
		return time.Time{}, "", errors.New("Invalid resume cursor")
	}
	return at, parts[1], nil
}

func formatCursor(m *domain.Message) string {
	return m.CreatedAt.UTC().Format(time.RFC3339Nano) + "|" + m.ID
}

func cloneConversation(c *domain.Conversation) *domain.Conversation {
	cp := *c
	return &cp
}

func cloneMessage(m *domain.Message) *domain.Message {
	cp := *m
	return &cp
}

func strPtr(s string) *string { return &s }
