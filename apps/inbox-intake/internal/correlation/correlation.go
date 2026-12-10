// Package correlation carries the x-correlation-id across go-api:
// inbound HTTP (middleware in httpapi) -> context -> outbound
// platform-api fetches and the courier forward to tenant-api, so one
// id traces a delivery across Go, platform-api and the Node backend
// (launch-gap audit 2026-12-10).
package correlation

import (
	"context"
	"regexp"
)

// Header is the wire name, matching the Node services.
const Header = "X-Correlation-Id"

type contextKey struct{}

var validID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

// Valid reports whether id is a bounded, header/log-safe correlation
// id. Anything else is replaced by the caller with a fresh UUID.
func Valid(id string) bool { return validID.MatchString(id) }

// WithID returns ctx carrying id (no-op for an invalid/empty id).
func WithID(ctx context.Context, id string) context.Context {
	if !Valid(id) {
		return ctx
	}
	return context.WithValue(ctx, contextKey{}, id)
}

// FromContext returns the correlation id in ctx, or "".
func FromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	id, _ := ctx.Value(contextKey{}).(string)
	return id
}
