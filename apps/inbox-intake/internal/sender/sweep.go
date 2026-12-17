package sender

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

// Packet43-D Go sweep caller parity (prep, flag OFF, Go still
// 0 live traffic, standalone service end state): Packet42-D
// gave the Go store the D4 stuck-QUEUED legs
// (StuckQueued/StuckExhaustedCount/MarkSendFailed), but the
// relay caller existed only on Node
// (inbox-stuck-send-sweep.service.ts, packet37-B) — a
// standalone Go sender would never recover a lost enqueue
// once Node retires. This is that caller, same contract:
// every minute, per Go-send tenant, OUTBOUND QUEUED >5m
// with no live claim is force re-enqueued to the tenant's
// ONE target (the Go queue — this sweeper only ever runs
// for tenants whose single target is Go, SENDS.md rule 1,
// never BullMQ, no fallback); exhausted rows (attempts at
// budget) are alert-only, never granted a second provider
// budget. The claim fence makes a duplicate job a no-op.
//
// Dark: main wires this only inside INBOX_SENDER_ENABLED
// (default OFF) and only for explicit
// INBOX_GO_SEND_TENANT_IDS tenants. "*" cannot be
// enumerated without the tenant registry (Node enumerates
// ACTIVE tenants from its registry sync; Go has no registry
// sync yet) — main logs that gap loudly instead of sweeping
// nobody silently. Alert = one aggregated warn log with
// counts/ages only (no body, no customer data), Node
// OpsAlerts parity minus the email leg (Go has no ops-alert
// transport; metrics/log scraping owns paging at canary).

// SweepInterval is the tick cadence (Node
// INBOX_STUCK_SWEEP_INTERVAL_MS); the 5m stuck age is
// store.StuckQueuedSeconds (D4=A).
const SweepInterval = time.Minute

// SweepBatch bounds one tenant per tick, oldest first (Node
// INBOX_STUCK_SWEEP_BATCH).
const SweepBatch = 100

// SweepSummary mirrors Node InboxStuckSweepSummary (minus
// alreadyQueued: the Go force re-enqueue always lands a
// job, the claim fence dedupes at send time).
type SweepSummary struct {
	TenantsSwept     int
	Stuck            int
	Reenqueued       int
	Exhausted        int
	OldestAgeSeconds int
	Errors           []string
}

// Sweeper is the D4 relay. Store is the Packet42-D sweep
// boundary; Queue must support the sweep-only force
// re-enqueue; TenantIDs is the explicit Go-send tenant
// list (the tenant's single target is this queue).
type Sweeper struct {
	Store     store.SweepStore
	Queue     sendqueue.ForceQueue
	TenantIDs []string
	Interval  time.Duration // default SweepInterval
	Log       *slog.Logger

	mu      sync.Mutex
	running bool
}

func (s *Sweeper) log() *slog.Logger {
	if s.Log != nil {
		return s.Log
	}
	return slog.Default()
}

// Run ticks until ctx ends. First tick after one interval
// (Node setInterval parity — boot never stampedes).
func (s *Sweeper) Run(ctx context.Context) error {
	interval := s.Interval
	if interval <= 0 {
		interval = SweepInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			s.RunOnce(ctx)
		}
	}
}

// RunOnce is one sweep across every configured tenant.
// Overlapping ticks skip (Node parity). One tenant/row
// failure never blocks the rest; the row stays QUEUED for
// the next tick.
func (s *Sweeper) RunOnce(ctx context.Context) SweepSummary {
	var summary SweepSummary
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return summary
	}
	s.running = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.running = false
		s.mu.Unlock()
	}()

	for _, tenantID := range s.TenantIDs {
		if err := ctx.Err(); err != nil {
			summary.Errors = append(summary.Errors, err.Error())
			break
		}
		s.sweepTenant(ctx, tenantID, &summary)
	}
	if summary.Reenqueued > 0 || summary.Exhausted > 0 || len(summary.Errors) > 0 {
		s.log().Warn("inbox stuck-QUEUED sweep (Go)",
			"stuck", summary.Stuck,
			"reenqueued", summary.Reenqueued,
			"exhausted", summary.Exhausted,
			"oldestAgeSeconds", summary.OldestAgeSeconds,
			"tenants", summary.TenantsSwept,
			"errors", len(summary.Errors))
	}
	return summary
}

func (s *Sweeper) sweepTenant(ctx context.Context, tenantID string, summary *SweepSummary) {
	rows, err := s.Store.StuckQueued(ctx, tenantID, store.StuckQueuedSeconds, SweepBatch)
	if err != nil {
		summary.Errors = append(summary.Errors,
			fmt.Sprintf("tenant %s: %v", tenantID, err))
		return
	}
	exhausted, err := s.Store.StuckExhaustedCount(ctx, tenantID, store.StuckQueuedSeconds)
	if err != nil {
		summary.Errors = append(summary.Errors,
			fmt.Sprintf("tenant %s: %v", tenantID, err))
		return
	}
	summary.TenantsSwept++
	summary.Exhausted += exhausted
	summary.Stuck += len(rows)
	for _, row := range rows {
		if row.AgeSeconds > summary.OldestAgeSeconds {
			summary.OldestAgeSeconds = row.AgeSeconds
		}
		// Node buildGoSendJob parity: staff actor from the
		// row's senderUserId (empty when system/auto-reply),
		// approved, attempt 1 — the worker re-derives the
		// real attempt from the row's attempts column, so a
		// swept row never regains provider budget.
		actor := domain.SendActor{Kind: domain.ActorStaff, UserID: row.SenderUserID}
		job := sendqueue.NewJob(tenantID, row.ID, actor)
		if err := s.Queue.ForceEnqueue(ctx, job); err != nil {
			summary.Errors = append(summary.Errors,
				fmt.Sprintf("tenant %s message %s: %v", tenantID, row.ID, err))
			continue
		}
		summary.Reenqueued++
	}
}
