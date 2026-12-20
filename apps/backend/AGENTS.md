# Backend Agent Rules

## Database Rules

Prisma is removed (chunk G): no schema.prisma, no Prisma client/CLI.
Schema changes ship as hand-written SQL in `prisma/migrations/<name>/migration.sql`
(applied by `packages/db-migrate` on boot) plus matching updates to the
Drizzle schema / lane-D model metadata. See root `AGENTS.md`.

### Backend-Specific

- **ALWAYS** run `npx nest build` after modifying any `.ts` file
- Never commit without successful build
- Use class-validator decorators on all DTOs
- Use `@Roles()` and `@RequiresFeature()` decorators on all endpoints
- Wrap mutations in a transaction when multiple writes are needed

### Endpoint Conventions

- `GET /` — List (paginated)
- `GET /:id` — Get one
- `POST /` — Create
- `PUT /:id` — Update
- `DELETE /:id` — Delete
- `POST /:id/variants/generate` — Generate variants (not PATCH)
- `PUT /:id/variants/:variantId` — Update single variant

### Stock Rules

- `managedStockQuantity` is the source of truth for physical stock
- Never allow direct editing of stock via product/variant update endpoints
- Always use `/inventory/adjust` for stock changes (creates ledger entry)
- Set `availabilityMode: 'MANAGED_STOCK'` for variable products by default
