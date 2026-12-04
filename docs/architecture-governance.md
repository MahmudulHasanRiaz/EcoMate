# EcoMate — Architecture Governance

Boss rule, 2026-12-04. This applies to the **whole project** — every
app, service, package, script and doc — not only the NestJS layer.
No agent and no developer may break the organised structure to get a
task done faster. If a change cannot be made inside this structure,
stop and raise it; do not improvise a shortcut around it.

Read with: `docs/remaining-work-roadmap.md`,
`docs/tenant-admin-redesign-spec.md`, `docs/local-agent-prompt.md`,
`docs/deployment-guide.md`.

## 1. Organised structure, always

- Every part of the project stays organised: clear ownership, clear
  place for every file, no dumping grounds, no orphan code.
- New code goes where the existing structure says it belongs. If no
  place exists, create the proper place first (named, bounded,
  documented) — never park code in an unrelated module "for now".
- Dead/legacy code is removed, not repaired or left to rot beside
  its replacement. A replacement is finished only when the old path
  is gone or explicitly kept with a written reason and expiry.
- Consistency beats cleverness: follow the patterns already in the
  codebase (naming, layering, error handling, config, logging)
  unless the change deliberately replaces a pattern everywhere it
  applies, in the same scope, with docs updated.

## 2. Feature-first boundaries

- Organise by feature/domain first, not by technical type alone.
  A feature owns its UI, API surface, domain logic, data access,
  tests and docs-facing contracts as one bounded unit.
- Features talk to each other only through declared contracts
  (public API, events, shared types) — never by reaching into
  another feature's internals, tables, or private files.
- Cross-cutting concerns (auth, tenancy, billing, audit, media,
  notifications) live in the shared core (below), not copied into
  each feature.

## 3. Shared core

- Truly shared code lives in one shared core per layer (shared
  packages / core modules), with one owner and one implementation.
  Duplicating a helper, type, constant or rule in a second place is
  a defect, not a convenience.
- The shared core stays small and stable: domain rules that several
  features depend on belong there; feature-specific logic does not.
- Changes to the shared core are high-blast-radius: check every
  consumer, run the full affected gate set, and update contracts
  and docs in the same change.

## 4. Contracts and versioning

- Every boundary is a contract: HTTP APIs, events/messages, shared
  types, DB schema, config keys, file formats. Contracts are
  explicit, typed where the stack allows, and documented.
- Breaking a contract requires versioning (e.g. API v1/v2) or a
  migration path that keeps existing clients — including Flutter
  apps already in the field — working. Silent breaking changes are
  forbidden.
- Additive change is preferred: new optional fields/endpoints over
  changing the meaning of existing ones.
- Internal refactors must not leak: if the contract does not
  change, consumers must not need to change.

## 5. Tenant isolation (non-negotiable)

- EcoMate is multi-tenant: every data path, cache key, file/media
  path, queue job, realtime channel and AI context is tenant-scoped
  by construction, not by remembering to add a filter.
- Tenant identity comes from the established mechanism (host/org/
  session), never from client-supplied ids trusted blindly.
- Any new feature must state how tenant isolation is enforced and
  tested (including cross-tenant negative tests) before it is
  considered done. A leak between tenants is a critical defect.
- Platform-level configuration and tenant-level behaviour stay
  explicitly separate; neither may silently override the other.

## 6. Future-proof, maintainable, scalable

- Design for the next step without building it early: extension
  points where growth is known (new channels, providers, modules,
  apps), no speculative frameworks where it is not.
- Easy maintenance is a requirement: a new developer/agent must be
  able to find where a thing lives, why it works that way, and how
  to change it safely — from the structure and docs alone.
- Scalability is designed in, measured, and honest: pagination,
  indexing, caching, queues and backpressure where volume demands
  it; no unbounded queries, no N+1 by default, no "works on test
  data" as proof. Accuracy is never traded for speed (e.g. stock
  must always show the true amount).
- Every feature scope gets an explicit Rust/Go evaluation: if
  Rust/Go improves performance, accuracy, or server-resource use,
  rewrite/extract that scope — even if it already exists in
  NestJS — and finish it fully. Core business logic stays in
  NestJS + Fastify unless that evaluation says otherwise.
- Config-gated features are built with their conditional logic and
  hidden at runtime when unconfigured — never skipped because
  configuration does not exist yet.

## 7. Tests and gates

- No change is done on syntax alone. Before push: parse/syntax
  every changed file, run the full relevant test suites (backend
  Jest, admin `npm run typecheck` + `npm run build` + Vitest when
  deps allow — bare `tsc --noEmit` in `apps/admin` checks nothing),
  and grep for old expectations of changed behaviour.
- New behaviour gets tests at the right level (unit for rules,
  integration for contracts/isolation, live staging proof for
  user-visible flows). A green build is not live proof.
- Do not pause after a failed build: inspect the failure and fix
  it. Do not weaken a gate, delete a failing test, or loosen a
  check to get green without recording why.

## 8. Docs update in the same change

- When structure, contracts, deploy model, or decisions change,
  update the relevant doc in the same commit (`docs/` roadmap,
  specs, `docs/deployment-guide.md`, this file). Stale docs are a
  defect.
- Decisions are recorded with date and decider; recommendations
  are labelled as recommendations, never written as decided.
- Every agent/developer handoff states: what changed, which
  contracts/structure it touches, exact gate results, and anything
  not verified.

## 9. Hard do-nots

- No breaking the organised structure for speed; no god files/
  modules, no circular dependencies, no copy-paste features.
- No secrets in chat, files, or commits; auth/config through the
  console UI, never Portainer env, unless Boss explicitly decides.
- No feature branches (only `main` + `staging`), no production
  deploy without Boss order, no touching single-tenant
  `ecomate.bd` DNS, no reviving removed legacy (e.g. Capacitor;
  storefront PWA stays).
- No dropping/renaming/re-routing existing features, routes,
  permissions or data without explicit Boss approval.
