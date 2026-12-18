// Hand-written Drizzle schema for the central auth DB (`ecomate_auth`)
// — packet 27 batch C, flag-OFF prep. NOT a DDL owner: Prisma still
// owns DDL for these tables (DEC-18 fallback); nothing here generates
// or applies a migration. This is a typed map over the live tables.
//
// Why hand-written (AUTH-SPIKE-B): the Relations-v1 adapter entry has
// no schema generation, the relations-v2 generator emits Drizzle-1.0
// API invalid on the 0.45.4 pin, and generator defaults snake_case
// every name. Live physical names are Prisma `@@map` table names
// (incl. quoted camelCase "organizationRole" / "twoFactor" and the
// snake_case service tables) with quoted camelCase columns (no @map).
// Never rename live tables/columns to suit the adapter.
//
// Source of truth checked 2026-12-17: prisma/schema.prisma (12 models:
// 9 Better Auth + 3 service-owned) and prisma/migrations/* (5 files).
// Column order follows the Prisma model scalar order so a mapped row's
// key order matches a Prisma row; physical append order differs for
// user (phone/admin fields) and session (impersonatedBy) — irrelevant
// to row shape.
//
// Timestamps: live columns are TIMESTAMP(3) WITHOUT time zone, wall
// time stored as UTC (Prisma reads them as UTC). Every timestamp is
// pinned { precision: 3 } (generator default 6 would catalog-diff on
// every column — AUTH-SPIKE-C diff 2), date mode, withTimezone false.
// No timestamp column declares a Drizzle default: several live columns
// carry DB DEFAULT CURRENT_TIMESTAMP, but prep code must always supply
// an explicit JS Date (UTC instant) — raw now()/CURRENT_TIMESTAMP
// writes are banned in this tier (AUTH-SPIKE-C diff 1: under a Dhaka
// DB timezone they store +6h wall that BA reads as UTC future). The
// catalog-diff gate must therefore allowlist exactly those DB defaults
// as known-intentional, not "fix" them by adding defaults here.
// Non-time defaults (booleans, counters, role/status) mirror the DDL.
//
// updatedAt has no DB trigger (Prisma @updatedAt is client-side; BA
// advances it through the adapter). Service-table closures set it
// explicitly. Trigger decision (DEC-5/6/7) is still owed — see report.
import { relations } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { precision: 3 });

// ---------------------------------------------------------------------------
// Better Auth models (9)
// ---------------------------------------------------------------------------

export const user = pgTable(
  'user',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    emailVerified: boolean('emailVerified').notNull().default(false),
    image: text('image'),
    createdAt: ts('createdAt').notNull(),
    updatedAt: ts('updatedAt').notNull(),
    twoFactorEnabled: boolean('twoFactorEnabled').default(false),
    phoneNumber: text('phoneNumber'),
    phoneNumberVerified: boolean('phoneNumberVerified')
      .notNull()
      .default(false),
    platformRole: text('platformRole'),
    role: text('role'),
    banned: boolean('banned').default(false),
    banReason: text('banReason'),
    banExpires: ts('banExpires'),
  },
  (table) => [
    uniqueIndex('user_email_key').on(table.email),
    uniqueIndex('user_phoneNumber_key').on(table.phoneNumber),
  ],
);

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: ts('expiresAt').notNull(),
    token: text('token').notNull(),
    createdAt: ts('createdAt').notNull(),
    updatedAt: ts('updatedAt').notNull(),
    ipAddress: text('ipAddress'),
    userAgent: text('userAgent'),
    userId: text('userId').notNull(),
    activeOrganizationId: text('activeOrganizationId'),
    impersonatedBy: text('impersonatedBy'),
  },
  (table) => [
    uniqueIndex('session_token_key').on(table.token),
    index('session_userId_expiresAt_idx').on(table.userId, table.expiresAt),
    index('session_expiresAt_idx').on(table.expiresAt),
    foreignKey({
      name: 'session_userId_fkey',
      columns: [table.userId],
      foreignColumns: [user.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('accountId').notNull(),
    providerId: text('providerId').notNull(),
    userId: text('userId').notNull(),
    accessToken: text('accessToken'),
    refreshToken: text('refreshToken'),
    idToken: text('idToken'),
    accessTokenExpiresAt: ts('accessTokenExpiresAt'),
    refreshTokenExpiresAt: ts('refreshTokenExpiresAt'),
    scope: text('scope'),
    password: text('password'),
    createdAt: ts('createdAt').notNull(),
    updatedAt: ts('updatedAt').notNull(),
  },
  (table) => [
    index('account_userId_idx').on(table.userId),
    // Deliberately NOT unique (live duplicate check owed first).
    index('account_providerId_accountId_idx').on(
      table.providerId,
      table.accountId,
    ),
    foreignKey({
      name: 'account_userId_fkey',
      columns: [table.userId],
      foreignColumns: [user.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: ts('expiresAt').notNull(),
    createdAt: ts('createdAt').notNull(),
    updatedAt: ts('updatedAt').notNull(),
  },
  (table) => [
    index('verification_identifier_expiresAt_idx').on(
      table.identifier,
      table.expiresAt,
    ),
  ],
);

export const organization = pgTable(
  'organization',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    logo: text('logo'),
    createdAt: ts('createdAt').notNull(),
    metadata: text('metadata'),
  },
  (table) => [uniqueIndex('organization_slug_key').on(table.slug)],
);

export const organizationRole = pgTable(
  'organizationRole',
  {
    id: text('id').primaryKey(),
    organizationId: text('organizationId').notNull(),
    role: text('role').notNull(),
    permission: text('permission').notNull(),
    createdAt: ts('createdAt').notNull(),
    updatedAt: ts('updatedAt'),
  },
  (table) => [
    index('organizationRole_organizationId_idx').on(table.organizationId),
    index('organizationRole_role_idx').on(table.role),
    foreignKey({
      name: 'organizationRole_organizationId_fkey',
      columns: [table.organizationId],
      foreignColumns: [organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const member = pgTable(
  'member',
  {
    id: text('id').primaryKey(),
    organizationId: text('organizationId').notNull(),
    userId: text('userId').notNull(),
    role: text('role').notNull().default('member'),
    createdAt: ts('createdAt').notNull(),
  },
  (table) => [
    index('member_organizationId_idx').on(table.organizationId),
    index('member_userId_idx').on(table.userId),
    // DRIFT (packet 27C): prisma/schema.prisma declares
    // @@index([organizationId, userId]) but no migration creates
    // member_organizationId_userId_idx. This map follows the live
    // migration DDL; staging catalog diff must confirm, and the
    // Prisma-side drift is owed a decision (add migration or drop
    // the @@index) before DDL ownership moves.
    foreignKey({
      name: 'member_organizationId_fkey',
      columns: [table.organizationId],
      foreignColumns: [organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      name: 'member_userId_fkey',
      columns: [table.userId],
      foreignColumns: [user.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const invitation = pgTable(
  'invitation',
  {
    id: text('id').primaryKey(),
    organizationId: text('organizationId').notNull(),
    email: text('email').notNull(),
    role: text('role'),
    status: text('status').notNull().default('pending'),
    expiresAt: ts('expiresAt').notNull(),
    createdAt: ts('createdAt').notNull(),
    inviterId: text('inviterId').notNull(),
  },
  (table) => [
    index('invitation_organizationId_idx').on(table.organizationId),
    index('invitation_email_idx').on(table.email),
    foreignKey({
      name: 'invitation_organizationId_fkey',
      columns: [table.organizationId],
      foreignColumns: [organization.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      name: 'invitation_inviterId_fkey',
      columns: [table.inviterId],
      foreignColumns: [user.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

export const twoFactor = pgTable(
  'twoFactor',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    backupCodes: text('backupCodes').notNull(),
    userId: text('userId').notNull(),
    verified: boolean('verified').default(true),
    failedVerificationCount: integer('failedVerificationCount').default(0),
    lockedUntil: ts('lockedUntil'),
  },
  (table) => [
    index('twoFactor_secret_idx').on(table.secret),
    index('twoFactor_userId_idx').on(table.userId),
    foreignKey({
      name: 'twoFactor_userId_fkey',
      columns: [table.userId],
      foreignColumns: [user.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
  ],
);

// ---------------------------------------------------------------------------
// Service-owned tables (3) — not Better Auth models. PK ids are
// Prisma @default(uuid()) client-side; closures supply randomUUID()
// explicitly, same as Prisma does today. No FKs live (user/org ids are
// plain text by design — handoffs must survive user/org deletion for
// audit retention).
// ---------------------------------------------------------------------------

export const loginLockout = pgTable('login_lockout', {
  email: text('email').primaryKey(),
  failedAttempts: integer('failedAttempts').notNull().default(0),
  lockoutUntil: ts('lockoutUntil'),
  updatedAt: ts('updatedAt').notNull(),
});

export const impersonationHandoff = pgTable(
  'impersonation_handoff',
  {
    id: text('id').primaryKey(),
    tokenHash: text('tokenHash').notNull(),
    organizationId: text('organizationId').notNull(),
    targetUserId: text('targetUserId').notNull(),
    adminUserId: text('adminUserId').notNull(),
    adminSessionTokenEnc: text('adminSessionTokenEnc').notNull(),
    expiresAt: ts('expiresAt').notNull(),
    usedAt: ts('usedAt'),
    consumedIp: text('consumedIp'),
    consumedUserAgent: text('consumedUserAgent'),
    createdAt: ts('createdAt').notNull(),
  },
  (table) => [
    uniqueIndex('impersonation_handoff_tokenHash_key').on(table.tokenHash),
    index('impersonation_handoff_organizationId_createdAt_idx').on(
      table.organizationId,
      table.createdAt,
    ),
    index('impersonation_handoff_expiresAt_idx').on(table.expiresAt),
  ],
);

export const socialHandoff = pgTable(
  'social_handoff',
  {
    id: text('id').primaryKey(),
    codeHash: text('codeHash').notNull(),
    userId: text('userId').notNull(),
    organizationId: text('organizationId').notNull(),
    returnTo: text('returnTo').notNull(),
    expiresAt: ts('expiresAt').notNull(),
    usedAt: ts('usedAt'),
    consumedIp: text('consumedIp'),
    consumedUserAgent: text('consumedUserAgent'),
    createdAt: ts('createdAt').notNull(),
  },
  (table) => [
    uniqueIndex('social_handoff_codeHash_key').on(table.codeHash),
    index('social_handoff_organizationId_createdAt_idx').on(
      table.organizationId,
      table.createdAt,
    ),
    index('social_handoff_expiresAt_idx').on(table.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// Relations v1 (0.45 pin — never defineRelations/relations-v2 shapes).
// One-to-many keys use the adapter's `${joinModel}s` naming so a later
// joins:true flip (separate gate, off today) finds them; invitation's
// user FK is relationName 'inviter' to disambiguate from member.userId.
// ---------------------------------------------------------------------------

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  members: many(member),
  invitations: many(invitation, { relationName: 'inviter' }),
  twoFactors: many(twoFactor),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

export const organizationRelations = relations(organization, ({ many }) => ({
  organizationRoles: many(organizationRole),
  members: many(member),
  invitations: many(invitation),
}));

export const organizationRoleRelations = relations(
  organizationRole,
  ({ one }) => ({
    organization: one(organization, {
      fields: [organizationRole.organizationId],
      references: [organization.id],
    }),
  }),
);

export const memberRelations = relations(member, ({ one }) => ({
  organization: one(organization, {
    fields: [member.organizationId],
    references: [organization.id],
  }),
  user: one(user, { fields: [member.userId], references: [user.id] }),
}));

export const invitationRelations = relations(invitation, ({ one }) => ({
  organization: one(organization, {
    fields: [invitation.organizationId],
    references: [organization.id],
  }),
  user: one(user, {
    fields: [invitation.inviterId],
    references: [user.id],
    relationName: 'inviter',
  }),
}));

export const twoFactorRelations = relations(twoFactor, ({ one }) => ({
  user: one(user, { fields: [twoFactor.userId], references: [user.id] }),
}));

/** Full schema for drizzle(pool, { schema }) — all 12 tables. */
export const authSchema = {
  user,
  session,
  account,
  verification,
  organization,
  organizationRole,
  member,
  invitation,
  twoFactor,
  loginLockout,
  impersonationHandoff,
  socialHandoff,
  userRelations,
  sessionRelations,
  accountRelations,
  organizationRelations,
  organizationRoleRelations,
  memberRelations,
  invitationRelations,
  twoFactorRelations,
};

/**
 * Schema object handed to the Better Auth Drizzle adapter: keyed by BA
 * model name (9 models) + relations. Service tables are deliberately
 * absent — they are not BA models and must never become adapter-visible.
 */
export const betterAuthAdapterSchema = {
  user,
  session,
  account,
  verification,
  organization,
  organizationRole,
  member,
  invitation,
  twoFactor,
  userRelations,
  sessionRelations,
  accountRelations,
  organizationRelations,
  organizationRoleRelations,
  memberRelations,
  invitationRelations,
  twoFactorRelations,
};

export type UserRow = typeof user.$inferSelect;
export type SessionRow = typeof session.$inferSelect;
export type AccountRow = typeof account.$inferSelect;
export type VerificationRow = typeof verification.$inferSelect;
export type OrganizationRow = typeof organization.$inferSelect;
export type OrganizationRoleRow = typeof organizationRole.$inferSelect;
export type MemberRow = typeof member.$inferSelect;
export type InvitationRow = typeof invitation.$inferSelect;
export type TwoFactorRow = typeof twoFactor.$inferSelect;
export type LoginLockoutRow = typeof loginLockout.$inferSelect;
export type ImpersonationHandoffRow = typeof impersonationHandoff.$inferSelect;
export type SocialHandoffRow = typeof socialHandoff.$inferSelect;
