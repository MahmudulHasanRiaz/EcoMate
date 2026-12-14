import { ForbiddenException } from '@nestjs/common';

export type ForbiddenCode =
  | 'IP_BLOCKED'
  | 'ORG_NOT_MEMBER'
  | 'FEATURE_NOT_INCLUDED'
  | 'ROLE_DENIED'
  | 'TENANT_CONTEXT_REQUIRED'
  | 'TENANT_ACCESS_DENIED'
  | 'PAYMENT_PENDING'
  | 'PERMISSION_DENIED'
  | 'AUTHORIZATION_MISSING';

/** Stable machine-readable 403: clients must branch on code, never prose. */
export function forbidden(code: ForbiddenCode, message: string) {
  return new ForbiddenException({ statusCode: 403, code, message });
}
