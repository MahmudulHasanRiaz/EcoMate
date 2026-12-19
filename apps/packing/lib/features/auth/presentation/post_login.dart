import 'package:material_ui/material_ui.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/tenant_api.dart';
import '../../../core/auth/auth_repository.dart';
import '../../../core/l10n/locale_controller.dart';

/// Shared tail of every successful sign-in (password, email OTP,
/// social): list orgs, then route.
///
/// - 1 org → resolve its tenant host, set it active, persist, `/app`.
/// - >1 org → `/orgs`.
/// - 0 orgs → throws [ApiException] (shown by the calling page).
///
/// The caller shows errors; this helper only navigates on success.
/// [onProgress] reports the setup step so the calling page can show
/// progress instead of a silent spinner through the chain. Every
/// call in the chain is bounded at 15s whole-request (ApiClient),
/// so the worst case is finite and each failure names itself.
///
/// No duplicate `/get-session`: every sign-in method already loaded
/// the session user into the repository, so this reuses it and only
/// fetches when there is none (Build 11 fetched it twice).
Future<void> handlePostLogin(
  BuildContext context,
  AuthRepository repository,
  TenantApi tenantApi, {
  void Function(String message)? onProgress,
}) async {
  onProgress?.call(LocaleController.instance.strings.settingUpOrganization);
  final user = repository.currentUser ?? await repository.fetchSession();
  if (user == null) {
    throw const ApiException(
      'Could not load your session. Please sign in again.',
    );
  }
  final orgs = await repository.listOrganizations();
  if (orgs.isEmpty) {
    throw const ApiException(
      'No organization is assigned to this account yet.',
    );
  }
  if (orgs.length == 1) {
    final org = orgs.single;
    // Resolve-then-set-active stays serial on purpose: persisting
    // the active org and its host atomically means a failed resolve
    // leaves the previous state untouched, instead of an active org
    // with an empty/stale host that the gate then cannot use.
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
