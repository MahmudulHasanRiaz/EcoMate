package pgtest

import (
	"testing"

	"github.com/jackc/pgx/v5"
)

// Regression for Build #215: pgx ConnConfig.ConnString() returns the
// original DSN, so mutating User/Database on a parsed config was a
// silent no-op — AppDSN connected as the postgres superuser to the
// shared postgres database. dsnFor must really rewrite both.
func TestDSNForRewritesUserAndDatabase(t *testing.T) {
	base := "postgres://postgres@127.0.0.1:55435/postgres?sslmode=disable"
	cfg, err := pgx.ParseConfig(base)
	if err != nil {
		t.Fatal(err)
	}

	app := dsnFor(base, cfg, "ecomate_app", "", "inbox_test_abc123")
	appCfg, err := pgx.ParseConfig(app)
	if err != nil {
		t.Fatalf("parse app DSN %q: %v", app, err)
	}
	if appCfg.User != "ecomate_app" {
		t.Errorf("app DSN user = %q, want ecomate_app", appCfg.User)
	}
	if appCfg.Database != "inbox_test_abc123" {
		t.Errorf("app DSN database = %q, want inbox_test_abc123", appCfg.Database)
	}
	if appCfg.Host != "127.0.0.1" || appCfg.Port != 55435 {
		t.Errorf("app DSN host/port = %s:%d, want 127.0.0.1:55435", appCfg.Host, appCfg.Port)
	}

	admin := dsnFor(base, cfg, cfg.User, cfg.Password, "inbox_test_abc123")
	adminCfg, err := pgx.ParseConfig(admin)
	if err != nil {
		t.Fatalf("parse admin DSN %q: %v", admin, err)
	}
	if adminCfg.User != "postgres" || adminCfg.Database != "inbox_test_abc123" {
		t.Errorf("admin DSN = user %q db %q, want postgres/inbox_test_abc123",
			adminCfg.User, adminCfg.Database)
	}
}
