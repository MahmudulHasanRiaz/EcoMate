import 'package:material_ui/material_ui.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/tenant_api.dart';
import '../../../core/auth/auth_repository.dart';

/// Shared tail of every successful sign-in (password or email OTP):
/// load the session, list orgs, then route.
///
/// - 1 org → set it active, resolve its tenant host, persist, `/app`.
/// - >1 org → `/orgs`.
/// - 0 orgs → throws [ApiException] (shown by the calling page).
///
/// The caller shows errors; this helper only navigates on success.
Future<void> handlePostLogin(
  BuildContext context,
  AuthRepository repository,
  TenantApi tenantApi,
) async {
  final user = await repository.fetchSession();
  if (user == null) {
    throw const ApiException(
      'Could not load your session. Please sign in again.',
    );
  }
  final orgs = await repository.listOrganizations();
  if (orgs.isEmpty) {
    throw const ApiException('No store is assigned to this account yet.');
  }
  if (orgs.length == 1) {
    final org = orgs.single;
    final host = await tenantApi.resolveTenantHost(org.id);
    await repository.setActiveOrganization(org, host: host.host);
    if (context.mounted) {
      Navigator.of(context).pushReplacementNamed('/app');
    }
    return;
  }
  if (context.mounted) {
    Navigator.of(context).pushReplacementNamed('/orgs');
  }
}
