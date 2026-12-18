// Package sender is the Go outbound send worker (Round 2 Step 4):
// it claims QUEUED outbound messages from the sendqueue handoff,
// enforces the provider messaging window, delivers text/media/
// catalog through internal/provider, and finalizes the row
// atomically (QUEUED -> SENT + external id, or FAILED + staff-
// visible reason in lastError), publishing the same inbox.message
// event Node publishes (which also carries the inbox.events.v1
// envelope — see SENDS.md for the consumer contract).
//
// Parity with Node's BullMQ path: 5 attempts, exponential backoff
// from 5s (5/10/20/40s), jobId inbox-send-{messageId}, 15s provider
// timeout, retryable = network/429/5xx, attempts+lastError recorded
// per attempt. Deliberate improvements: atomic claim (Node reads
// QUEUED then sends — two executions can double-send), per-tenant
// fairness cap + bounded concurrency (Node configures neither),
// media/catalog actually delivered, window enforced before any
// provider call, TikTok token refresh single-flight.
package sender

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/provider"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/google/uuid"
)

// Config tunes the worker. Zero values get Node-parity defaults.
type Config struct {
	Concurrency    int           // in-flight sends (default 8)
	PerTenantCap   int           // fairness cap (default 2; <=0 disables)
	MaxAttempts    int           // default 5 (BullMQ parity)
	BackoffBase    time.Duration // default 5s, doubling per attempt
	ClaimLease     time.Duration // default 2m, extended per part
	Visibility     time.Duration // processing reaper threshold (default 3m)
	PromoteEvery   time.Duration // delayed/reaper tick (default 1s)
	DequeueTimeout time.Duration // default 2s
	Owner          string        // claim owner id (default hostname-ish uuid)
}

func (c Config) withDefaults() Config {
	if c.Concurrency <= 0 {
		c.Concurrency = 8
	}
	if c.MaxAttempts <= 0 {
		c.MaxAttempts = 5
	}
	if c.BackoffBase <= 0 {
		c.BackoffBase = 5 * time.Second
	}
	if c.ClaimLease <= 0 {
		c.ClaimLease = 2 * time.Minute
	}
	if c.Visibility <= 0 {
		c.Visibility = 3 * time.Minute
	}
	if c.PromoteEvery <= 0 {
		c.PromoteEvery = time.Second
	}
	if c.DequeueTimeout <= 0 {
		c.DequeueTimeout = 2 * time.Second
	}
	if c.Owner == "" {
		c.Owner = "inbox-intake-" + uuid.NewString()
	}
	return c
}

// Backoff is the BullMQ exponential parity delay before attempt
// n+1 (after attempt n failed): base * 2^(n-1) = 5s,10s,20s,40s.
func (c Config) Backoff(failedAttempt int) time.Duration {
	d := c.withDefaults().BackoffBase
	for i := 1; i < failedAttempt; i++ {
		d *= 2
	}
	return d
}

// Worker delivers queued sends.
type Worker struct {
	Store     store.SendStore
	Queue     sendqueue.Queue
	Provider  *provider.Client
	Cipher    *provider.TokenCipher
	Apps      platform.AppsProvider
	Publisher publish.Publisher
	Fairness  Fairness
	Config    Config
	Log       *slog.Logger
	Metrics   *metrics.Registry
	Now       func() time.Time
}

func (w *Worker) cfg() Config { return w.Config.withDefaults() }

func (w *Worker) log() *slog.Logger {
	if w.Log != nil {
		return w.Log
	}
	return slog.Default()
}

func (w *Worker) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *Worker) metric(name string, labels map[string]string) {
	if w.Metrics != nil {
		w.Metrics.Inc(name, labels)
	}
}

// Run starts the bounded-concurrency worker pool plus the
// delayed-job promoter/reaper, blocking until ctx is cancelled.
// In-flight sends finish their current attempt (provider calls are
// context-bound; shutdown cancels them and the claim lease +
// processing reaper make the job safely redeliverable).
func (w *Worker) Run(ctx context.Context) error {
	cfg := w.cfg()
	var wg sync.WaitGroup
	// Promoter/reaper.
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(cfg.PromoteEvery)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if _, err := w.Queue.PromoteDue(ctx, cfg.Visibility); err != nil && ctx.Err() == nil {
					w.log().Warn("inbox send promote/reap failed", "error", err)
				}
			}
		}
	}()
	for i := 0; i < cfg.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.loop(ctx)
		}()
	}
	<-ctx.Done()
	wg.Wait()
	return nil
}

func (w *Worker) loop(ctx context.Context) {
	cfg := w.cfg()
	for {
		if ctx.Err() != nil {
			return
		}
		job, raw, ok, err := w.Queue.Dequeue(ctx, cfg.DequeueTimeout)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			w.log().Warn("inbox send dequeue failed", "error", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
			continue
		}
		if !ok {
			continue
		}
		w.Process(ctx, job)
		if err := w.Queue.Ack(ctx, raw); err != nil && ctx.Err() == nil {
			// Ack failure only means redelivery later; the claim
			// guard makes that a no-op. Log, never crash the loop.
			w.log().Warn("inbox send ack failed (job will redeliver)", "messageId", job.MessageID, "error", err)
		}
	}
}

// Outcome is what Process decided (tests + metrics).
type Outcome string

const (
	OutcomeSent            Outcome = "sent"
	OutcomeFailed          Outcome = "failed"
	OutcomeRetry           Outcome = "retry_scheduled"
	OutcomeDeferred        Outcome = "deferred_fairness"
	OutcomeNotQueued       Outcome = "not_queued"
	OutcomeClaimedElse     Outcome = "claimed_elsewhere"
	OutcomeNotFound        Outcome = "not_found"
	OutcomeUnapproved      Outcome = "unapproved"
	OutcomeExhausted       Outcome = "exhausted"
	OutcomeDeferredBackoff Outcome = "deferred_backoff"
	OutcomeError           Outcome = "error"
)

// Process handles one job end to end. It never panics on provider
// or store errors: every path either finalizes the row, schedules a
// retry, defers for fairness, or logs an infrastructure error (the
// row stays QUEUED and the job/claim machinery redelivers).
func (w *Worker) Process(ctx context.Context, job sendqueue.Job) Outcome {
	cfg := w.cfg()
	if err := sendqueue.ValidateJob(job); err != nil {
		w.log().Error("inbox send job invalid, dropping", "error", err)
		return OutcomeError
	}
	// Approval gate (§2.5): pending/rejected work never reaches a
	// provider and is not FAILED — approval re-enqueues it approved.
	approval := job.ApprovalState
	if approval == "" {
		approval = domain.ApprovalApproved // staff default
	}
	if approval != domain.ApprovalApproved {
		w.log().Info("inbox send held for approval", "messageId", job.MessageID,
			"actor", job.Actor.Kind, "approvalState", approval)
		w.metric("inbox_send_total", map[string]string{"outcome": string(OutcomeUnapproved)})
		return OutcomeUnapproved
	}

	// Per-tenant fairness: over cap -> defer ~1s+jitter, yield the
	// slot (Node tenant-fairness semantics; never fail the job).
	if w.Fairness != nil {
		release, acquired, err := w.Fairness.Acquire(ctx, job.TenantID)
		if err != nil {
			w.log().Warn("inbox send fairness acquire error (fail-open)", "error", err)
			acquired = true
			release = func() {}
		}
		if !acquired {
			delay := deferBase + time.Duration(rand.Int64N(int64(deferJitter)))
			if err := w.Queue.Defer(ctx, job, delay); err != nil {
				w.log().Error("inbox send fairness defer failed", "messageId", job.MessageID, "error", err)
				return OutcomeError
			}
			w.metric("inbox_send_total", map[string]string{"outcome": string(OutcomeDeferred)})
			return OutcomeDeferred
		}
		defer release()
	}

	attempt := job.Attempt
	if attempt < 1 {
		attempt = 1
	}
	sendCtx, outcome, err := w.Store.ClaimSend(ctx, job.TenantID, job.MessageID, store.ClaimStamp{
		Owner:         cfg.Owner,
		LeaseUntil:    w.now().Add(cfg.ClaimLease),
		Actor:         job.Actor,
		ApprovalState: approval,
	})
	if err != nil {
		w.log().Error("inbox send claim failed", "messageId", job.MessageID, "error", err)
		return OutcomeError
	}
	switch outcome {
	case store.ClaimNotFound:
		return OutcomeNotFound
	case store.ClaimNotQueued:
		return OutcomeNotQueued
	case store.ClaimHeldApproval:
		// Packet49-D: stamp held (pending/rejected) even
		// though the job said approved — row stays QUEUED,
		// no attempt burned; human approval flips the stamp
		// and re-enqueues. Same outcome as the job gate.
		w.log().Info("inbox send held for approval (stamp)", "messageId", job.MessageID,
			"actor", job.Actor.Kind)
		w.metric("inbox_send_total", map[string]string{"outcome": string(OutcomeUnapproved)})
		return OutcomeUnapproved
	case store.ClaimExhausted:
		// Packet50-D: D8 budget spent — row stays QUEUED
		// for the sweep's exhausted alert; never a second
		// provider budget from a stray/duplicate job.
		w.log().Info("inbox send exhausted (budget spent)", "messageId", job.MessageID,
			"attempt", attempt)
		w.metric("inbox_send_total", map[string]string{"outcome": string(OutcomeExhausted)})
		return OutcomeExhausted
	case store.ClaimDeferred:
		// Packet51-D: backoff stamp not expired — row stays
		// QUEUED, no attempt burned. No queue defer here:
		// the delayed retry job that stamped nextAttemptAt
		// is already scheduled (or the D4 sweep relays after
		// expiry); deferring this early copy too would only
		// spin duplicates until the backoff ends.
		w.log().Info("inbox send deferred (backoff not expired)", "messageId", job.MessageID,
			"attempt", attempt)
		w.metric("inbox_send_total", map[string]string{"outcome": string(OutcomeDeferredBackoff)})
		return OutcomeDeferredBackoff
	case store.ClaimAlreadyClaimed:
		// A live lease is held (Packet53-D: same process
		// included — cfg.Owner is process-wide, so a
		// duplicate copy here is fenced exactly like a
		// foreign worker); if that worker dies, the lease +
		// reaper redeliver. Defer briefly so this job copy does not
		// spin, without consuming an attempt.
		_ = w.Queue.Defer(ctx, job, 5*time.Second)
		return OutcomeClaimedElse
	}

	msg := sendCtx.Message
	conv := sendCtx.Conversation
	channel := conv.Channel
	// The row's attempt count is authoritative if a job copy is
	// redelivered with a stale attempt number (reaper path): never
	// exceed MaxAttempts provider attempts for one message.
	if msg.Attempts >= attempt {
		attempt = msg.Attempts + 1
	}

	fail := func(reason string, countAttempt bool) Outcome {
		final, applied, err := w.Store.FailSend(ctx, job.TenantID, job.MessageID, cfg.Owner, reason, countAttempt)
		if err != nil {
			w.log().Error("inbox send fail-finalize error", "messageId", job.MessageID, "error", err)
			return OutcomeError
		}
		if applied {
			w.publish(ctx, job.TenantID, channel, final)
		}
		w.metric("inbox_send_total", map[string]string{"channel": channel, "outcome": string(OutcomeFailed)})
		return OutcomeFailed
	}

	// Connection gate (Node parity: not connected -> FAILED, honest).
	conn := sendCtx.Connection
	if conn == nil || conn.Status != "CONNECTED" || conn.AccessTokenEnc == nil || *conn.AccessTokenEnc == "" ||
		conn.ExternalAccountID == nil || *conn.ExternalAccountID == "" {
		return fail("Channel is not connected", false)
	}

	// Messaging-window enforcement BEFORE any provider call. No
	// template exception: Node has no template send support, and
	// inventing one here would promise what the product cannot do.
	if reason, blocked := windowBlock(channel, sendCtx, w.now()); blocked {
		w.metric("inbox_send_window_blocked_total", map[string]string{"channel": channel})
		return fail(reason, false)
	}

	if msg.DeletedAt != nil {
		return fail("This message was deleted before it could be sent.", false)
	}
	catalog, err := provider.NormalizeCatalog(msg.Catalog)
	if err != nil {
		return fail("Catalog could not be read for sending. Re-send the products.", false)
	}
	parts, err := w.Provider.PlanWithOptions(channel, msg.Body, msg.Attachment, catalog, provider.PlanOptions{
		QuoteExternalID: sendCtx.QuotedExternalID,
		QuickReplies:    msg.QuickReplies,
	})
	if err != nil {
		return fail(err.Error(), false)
	}

	token, err := w.Cipher.Decrypt(*conn.AccessTokenEnc)
	if err != nil {
		// Node would retry this 5x through BullMQ; a token that
		// cannot decrypt will not fix itself — fail clearly now.
		w.log().Error("inbox send token decrypt failed", "messageId", job.MessageID, "channel", channel)
		return fail(provider.ChannelName(channel)+" connection token could not be decrypted. Reconnect the channel, then resend.", false)
	}

	apps, appsErr := w.apps(ctx)
	// TikTok near-expiry refresh, single-flight per connection.
	if channel == domain.ChannelTikTok && conn.RefreshTokenEnc != nil && *conn.RefreshTokenEnc != "" &&
		conn.TokenExpiresAt != nil && conn.TokenExpiresAt.Before(w.now().Add(5*time.Minute)) {
		refreshed, err := w.refreshTikTok(ctx, job, conn, apps, appsErr)
		if err != nil {
			return w.retryOrFail(ctx, job, attempt, channel, err, fail)
		}
		conn = refreshed
		token, err = w.Cipher.Decrypt(*conn.AccessTokenEnc)
		if err != nil {
			return fail("TikTok connection token could not be decrypted. Reconnect the channel, then resend.", false)
		}
	}

	startPart := 0
	if msg.Send != nil {
		startPart = msg.Send.PartsDone()
	}
	if startPart > len(parts) {
		startPart = len(parts)
	}
	graphVersion := provider.GraphVersion(apps.Meta.GraphVersion)
	sentIDs, err := w.Provider.Send(ctx, provider.SendRequest{
		Channel:      channel,
		GraphVersion: graphVersion,
		AccountID:    *conn.ExternalAccountID,
		RecipientID:  conv.ExternalThreadID,
		Token:        token,
		Parts:        parts,
		StartPart:    startPart,
		OnPart: func(ctx context.Context, index int, externalID string) error {
			return w.Store.RecordSendPart(ctx, job.TenantID, job.MessageID, cfg.Owner,
				index, externalID, w.now().Add(cfg.ClaimLease))
		},
	})
	if err != nil {
		return w.retryOrFail(ctx, job, attempt, channel, err, fail)
	}

	externalID := ""
	if len(sentIDs) > 0 {
		externalID = sentIDs[len(sentIDs)-1]
	} else if msg.Send != nil && len(msg.Send.Parts) > 0 {
		externalID = msg.Send.Parts[len(msg.Send.Parts)-1].ExternalID
	}
	final, applied, err := w.Store.CompleteSend(ctx, job.TenantID, job.MessageID, cfg.Owner, externalID)
	if err != nil {
		// Provider accepted but the row did not flip: the claim
		// lease expiry + redelivery will resume at PartsDone and
		// complete without re-sending delivered parts.
		w.log().Error("inbox send complete-finalize error (provider accepted)", "messageId", job.MessageID, "error", err)
		return OutcomeError
	}
	if applied {
		w.publish(ctx, job.TenantID, channel, final)
	}
	w.metric("inbox_send_total", map[string]string{"channel": channel, "outcome": string(OutcomeSent)})
	return OutcomeSent
}

func (w *Worker) apps(ctx context.Context) (platform.ChannelApps, error) {
	if w.Apps == nil {
		return platform.ChannelApps{}, errors.New("channel apps not configured")
	}
	return w.Apps.GetApps(ctx)
}

func (w *Worker) refreshTikTok(ctx context.Context, job sendqueue.Job, conn *store.Connection,
	apps platform.ChannelApps, appsErr error) (*store.Connection, error) {
	if appsErr != nil {
		// Platform config outage: retryable, never a FAILED send
		// for an infrastructure blip.
		return nil, &provider.Error{Message: "Channel configuration unavailable: " + appsErr.Error(), Retryable: true}
	}
	if apps.TikTok.ClientID == nil || apps.TikTok.ClientSecret == nil {
		return nil, &provider.Error{Message: "TikTok app is not configured in the console. Configure it, then resend.", Retryable: false}
	}
	refreshBefore := w.now().Add(5 * time.Minute)
	return w.Store.RefreshConnectionToken(ctx, job.TenantID, conn.ID, refreshBefore,
		func(ctx context.Context, current *store.Connection) (string, *string, *time.Time, error) {
			if current.RefreshTokenEnc == nil || *current.RefreshTokenEnc == "" {
				return "", nil, nil, &provider.Error{Message: "TikTok connection has no refresh token. Reconnect the channel, then resend.", Retryable: false}
			}
			refreshPlain, err := w.Cipher.Decrypt(*current.RefreshTokenEnc)
			if err != nil {
				return "", nil, nil, &provider.Error{Message: "TikTok refresh token could not be decrypted. Reconnect the channel, then resend.", Retryable: false}
			}
			res, err := w.Provider.RefreshTikTokToken(ctx, *apps.TikTok.ClientID, *apps.TikTok.ClientSecret, refreshPlain)
			if err != nil {
				return "", nil, nil, err
			}
			accessEnc, err := w.Cipher.Encrypt(res.AccessToken)
			if err != nil {
				return "", nil, nil, &provider.Error{Message: err.Error(), Retryable: false}
			}
			var refreshEnc *string
			if res.RefreshToken != "" {
				enc, err := w.Cipher.Encrypt(res.RefreshToken)
				if err != nil {
					return "", nil, nil, &provider.Error{Message: err.Error(), Retryable: false}
				}
				refreshEnc = &enc
			}
			return accessEnc, refreshEnc, res.ExpiresAt, nil
		})
}

// retryOrFail applies BullMQ parity: retryable errors requeue with
// exponential backoff until MaxAttempts, then FAILED with the last
// provider reason; non-retryable errors FAILED immediately.
func (w *Worker) retryOrFail(ctx context.Context, job sendqueue.Job, attempt int, channel string,
	err error, fail func(reason string, countAttempt bool) Outcome) Outcome {
	cfg := w.cfg()
	var perr *provider.Error
	if !errors.As(err, &perr) {
		perr = &provider.Error{Message: err.Error(), Retryable: true}
	}
	if perr.Ambiguous {
		// Lost-response class: the provider may have accepted.
		// No provider idempotency key exists to dedupe the retry;
		// part progress narrows it to at most the in-flight part.
		w.log().Warn("inbox send ambiguous provider failure (retry may duplicate the in-flight part)",
			"messageId", job.MessageID, "channel", channel, "attempt", attempt, "error", perr.Message)
		w.metric("inbox_send_ambiguous_total", map[string]string{"channel": channel})
	}
	if !perr.Retryable || attempt >= cfg.MaxAttempts {
		return fail(perr.Message, true)
	}
	delay := cfg.Backoff(attempt)
	next := job
	next.Attempt = attempt + 1
	if err := w.Store.ReleaseSendForRetry(ctx, job.TenantID, job.MessageID, cfg.Owner,
		perr.Message, w.now().Add(delay)); err != nil {
		w.log().Error("inbox send release-for-retry failed", "messageId", job.MessageID, "error", err)
		return OutcomeError
	}
	if err := w.Queue.Defer(ctx, next, delay); err != nil {
		// Row is QUEUED with nextAttemptAt stamped; a re-enqueue
		// (or the processing reaper) recovers it. Loud, not silent.
		w.log().Error("inbox send retry defer failed (row stays QUEUED)", "messageId", job.MessageID, "error", err)
		return OutcomeError
	}
	w.metric("inbox_send_total", map[string]string{"channel": channel, "outcome": string(OutcomeRetry)})
	return OutcomeRetry
}

func (w *Worker) publish(ctx context.Context, tenantID, channel string, msg *domain.Message) {
	if w.Publisher == nil || msg == nil {
		return
	}
	if err := publish.PublishAll(ctx, w.Publisher, events.PublishMessage(tenantID, channel, msg)); err != nil {
		// Row is finalized; clients recover via resume. Never let a
		// publish failure re-drive the send.
		w.log().Warn("inbox send publish failed (row finalized)", "messageId", msg.ID, "error", err)
	}
}

// windowBlock enforces each channel's customer-messaging window
// from the last inbound customer message:
//   - Messenger/Instagram/WhatsApp: 24h standard/customer-service
//     window. Outside it, RESPONSE/service messages are rejected by
//     the provider; only approved templates/tags could cross, and
//     Node supports neither — so the send FAILs here with a clear
//     reason and no provider call.
//   - TikTok: 48h window, max 10 outbound messages per window
//     (TikTok Business Messaging docs, Dec 2026).
func windowBlock(channel string, sendCtx store.SendContext, now time.Time) (string, bool) {
	name := provider.ChannelName(channel)
	switch channel {
	case domain.ChannelMessenger, domain.ChannelInstagram, domain.ChannelWhatsApp:
		if sendCtx.LastInboundAt == nil {
			return fmt.Sprintf("Outside the 24-hour messaging window: the customer has not messaged on %s yet, so %s does not allow this reply. Ask the customer to message first.", name, name), true
		}
		if now.Sub(*sendCtx.LastInboundAt) > 24*time.Hour {
			return fmt.Sprintf("Outside the 24-hour messaging window: the customer last messaged more than 24 hours ago, so %s does not allow this reply. Ask the customer to message again first.", name), true
		}
	case domain.ChannelTikTok:
		if sendCtx.LastInboundAt == nil || now.Sub(*sendCtx.LastInboundAt) > 48*time.Hour {
			return "Outside the 48-hour messaging window: the customer last messaged more than 48 hours ago, so TikTok does not allow this reply. Ask the customer to message again first.", true
		}
		if sendCtx.OutboundSinceInbound >= 10 {
			return "TikTok limit reached: 10 replies already sent since the customer's last message. Wait for the customer to message again before sending more.", true
		}
	}
	return "", false
}

// EnqueueStaffSend is the Go-side handoff entry (realtime sends):
// a staff-approved job under the BullMQ-parity idempotency key.
func EnqueueStaffSend(ctx context.Context, q sendqueue.Queue, tenantID, messageID, userID string) (bool, error) {
	actor := domain.SendActor{Kind: domain.ActorStaff}
	if strings.TrimSpace(userID) != "" {
		actor.UserID = &userID
	}
	return q.Enqueue(ctx, sendqueue.NewJob(tenantID, messageID, actor))
}
