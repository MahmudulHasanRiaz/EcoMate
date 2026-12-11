import { SetMetadata } from '@nestjs/common';

export const OWN_SCOPED_KEY = 'ownScoped';

/**
 * Marks a handler as open to any authenticated user, on the condition that
 * the handler scopes every read/write to `request.user.userId` — its own
 * record only (own settings, own addresses, own orders, own profile).
 *
 * Neither @Roles() nor @Permissions() can express "any authenticated user,
 * own data only": a role list would have to enumerate every present and
 * future role (and customers carry no staff role), and a permission would
 * wrongly imply a staff capability. @OwnScoped() is the explicit,
 * runtime-visible declaration of that contract instead of an invisible
 * allowlist entry: RolesGuard and PermissionsGuard both treat it as an
 * authorization declaration (default-deny passes it), the boot-time
 * AuthorizationCoverageService counts it, and the authorization-coverage
 * spec counts it. The handler MUST NOT accept an id from the route/body
 * and act on it — the id always comes from @CurrentUser().userId.
 */
export const OwnScoped = () => SetMetadata(OWN_SCOPED_KEY, true);
