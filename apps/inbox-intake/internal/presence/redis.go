package presence

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/redis/go-redis/v9"
)

// ---------------------------------------------------------------------------
// Redis implementations (multi-replica correct)
// ---------------------------------------------------------------------------

// Lua scripts. Every lock transition is one atomic script — the
// check and the write can never interleave across replicas.
//
// acquire: SET NX PX semantics with same-owner refresh. Returns
// {1, ""} on acquire, {0, existingValue} when refused.
var acquireScript = redis.NewScript(`
local cur = redis.call('GET', KEYS[1])
if not cur then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
  return {1, ''}
end
local sep = string.find(cur, '\31', 1, true)
local owner = sep and string.sub(cur, 1, sep - 1) or cur
if owner == ARGV[2] then
  -- Same staff rejoining: keep the original since, refresh name+TTL.
  local rest = string.sub(cur, sep + 1)
  local sep2 = string.find(rest, '\31', 1, true)
  local since = sep2 and string.sub(rest, sep2 + 1) or ARGV[4]
  redis.call('SET', KEYS[1], ARGV[2] .. '\31' .. ARGV[5] .. '\31' .. since, 'PX', ARGV[3])
  return {1, ''}
end
return {0, cur}
`)

// heartbeat: extend-if-owner only. Never creates the key, so a
// heartbeat arriving after expiry (lock stolen by another viewer)
// cannot resurrect the old lock.
var heartbeatScript = redis.NewScript(`
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local sep = string.find(cur, '\31', 1, true)
local owner = sep and string.sub(cur, 1, sep - 1) or cur
if owner ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`)

// force: CAS-style takeover returning the previous value.
var forceScript = redis.NewScript(`
local cur = redis.call('GET', KEYS[1])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return cur
`)

// release: delete-if-owner (empty owner = unconditional).
var releaseScript = redis.NewScript(`
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
if ARGV[1] ~= '' then
  local sep = string.find(cur, '\31', 1, true)
  local owner = sep and string.sub(cur, 1, sep - 1) or cur
  if owner ~= ARGV[1] then return 0 end
end
redis.call('DEL', KEYS[1])
return 1
`)

// RedisViewerLocks is the Redis-backed viewer registry.
type RedisViewerLocks struct {
	client redis.Cmdable
	ttl    time.Duration
}

func NewRedisViewerLocks(client redis.Cmdable) *RedisViewerLocks {
	return &RedisViewerLocks{client: client, ttl: ViewerLockTTL}
}

func (v *RedisViewerLocks) TryAcquire(ctx context.Context, tenantID, conversationID, userID, name string) (bool, *events.Viewer, error) {
	now := time.Now().UTC()
	since := now.Format(time.RFC3339Nano)
	res, err := acquireScript.Run(ctx, v.client,
		[]string{viewerKey(tenantID, conversationID)},
		encodeViewer(userID, name, since), sanitize(userID),
		v.ttl.Milliseconds(), since, sanitize(name)).Result()
	if err != nil {
		return false, nil, fmt.Errorf("presence: acquire viewer lock: %w", err)
	}
	parts, ok := res.([]any)
	if !ok || len(parts) != 2 {
		return false, nil, fmt.Errorf("presence: acquire viewer lock: unexpected reply %T", res)
	}
	if code, _ := parts[0].(int64); code == 1 {
		return true, nil, nil
	}
	raw, _ := parts[1].(string)
	return false, decodeViewer(raw), nil
}

func (v *RedisViewerLocks) ForceAcquire(ctx context.Context, tenantID, conversationID, userID, name string) (*events.Viewer, error) {
	since := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := forceScript.Run(ctx, v.client,
		[]string{viewerKey(tenantID, conversationID)},
		encodeViewer(userID, name, since), v.ttl.Milliseconds()).Result()
	if err != nil {
		return nil, fmt.Errorf("presence: force viewer lock: %w", err)
	}
	raw, _ := res.(string)
	if prev := decodeViewer(raw); prev != nil && prev.UserID != userID {
		return prev, nil
	}
	return nil, nil
}

func (v *RedisViewerLocks) Heartbeat(ctx context.Context, tenantID, conversationID, userID string) bool {
	n, err := heartbeatScript.Run(ctx, v.client,
		[]string{viewerKey(tenantID, conversationID)},
		sanitize(userID), v.ttl.Milliseconds()).Int64()
	return err == nil && n == 1
}

func (v *RedisViewerLocks) Release(ctx context.Context, tenantID, conversationID, userID string) bool {
	n, err := releaseScript.Run(ctx, v.client,
		[]string{viewerKey(tenantID, conversationID)},
		sanitize(userID)).Int64()
	return err == nil && n == 1
}

func (v *RedisViewerLocks) ViewerFor(ctx context.Context, tenantID, conversationID string) (*events.Viewer, error) {
	raw, err := v.client.Get(ctx, viewerKey(tenantID, conversationID)).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("presence: viewer lookup: %w", err)
	}
	return decodeViewer(raw), nil
}

// RedisPresence is the Redis-hash presence registry.
type RedisPresence struct {
	client   redis.Cmdable
	entryTTL time.Duration
}

func NewRedisPresence(client redis.Cmdable) *RedisPresence {
	return &RedisPresence{client: client, entryTTL: PresenceEntryTTL}
}

func (p *RedisPresence) Join(ctx context.Context, tenantID, conversationID, socketID, actor string) error {
	return p.upsert(ctx, tenantID, conversationID, socketID, actor)
}

func (p *RedisPresence) Refresh(ctx context.Context, tenantID, conversationID, socketID, actor string) error {
	return p.upsert(ctx, tenantID, conversationID, socketID, actor)
}

func (p *RedisPresence) upsert(ctx context.Context, tenantID, conversationID, socketID, actor string) error {
	key := presenceKey(tenantID, conversationID)
	expires := time.Now().Add(p.entryTTL).UnixMilli()
	pipe := p.client.Pipeline()
	pipe.HSet(ctx, key, socketID, actor+"|"+strconv.FormatInt(expires, 10))
	// Whole-hash TTL a little past the entry TTL: an abandoned room
	// cleans itself up even if nobody ever reads Counts again.
	pipe.PExpire(ctx, key, p.entryTTL+30*time.Second)
	_, err := pipe.Exec(ctx)
	if err != nil {
		return fmt.Errorf("presence: join: %w", err)
	}
	return nil
}

func (p *RedisPresence) Leave(ctx context.Context, tenantID, conversationID, socketID string) error {
	if err := p.client.HDel(ctx, presenceKey(tenantID, conversationID), socketID).Err(); err != nil {
		return fmt.Errorf("presence: leave: %w", err)
	}
	return nil
}

// Counts reconciles before counting: expired fields (crashed
// replica, missed leave) are pruned, never counted.
func (p *RedisPresence) Counts(ctx context.Context, tenantID, conversationID string) (events.Presence, error) {
	key := presenceKey(tenantID, conversationID)
	all, err := p.client.HGetAll(ctx, key).Result()
	if err != nil {
		if errors.Is(err, redis.Nil) {
			return events.Presence{}, nil
		}
		return events.Presence{}, fmt.Errorf("presence: counts: %w", err)
	}
	now := time.Now().UnixMilli()
	var out events.Presence
	var stale []string
	for socketID, raw := range all {
		actor, expiry, found := strings.Cut(raw, "|")
		exp, convErr := strconv.ParseInt(expiry, 10, 64)
		if !found || convErr != nil || exp <= now {
			stale = append(stale, socketID)
			continue
		}
		switch actor {
		case "admin":
			out.Admins++
		case "visitor":
			out.Visitors++
		}
	}
	if len(stale) > 0 {
		// Best-effort reconciliation; a failed prune only means the
		// next Counts retries it.
		_ = p.client.HDel(ctx, key, stale...).Err()
	}
	return out, nil
}
