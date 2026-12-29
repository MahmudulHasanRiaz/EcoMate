import '../l10n/app_strings.dart';
import 'api_exceptions.dart';

/// Why module access could not be granted (Build 12 diagnostics).
///
/// The no-access screen must say WHICH of these happened — a dead
/// tenant host, a 401, a package without the module and a missing
/// permission all used to render as the same "Could not verify your
/// access", which made the real failure undiagnosable from a
/// screenshot.
enum AccessFailureReason {
  /// Socket/DNS/TLS failure — the host could not be reached at all.
  network,

  /// The whole-request timeout elapsed (headers or body).
  timeout,

  /// The server answered with an error status (see statusCode).
  server,

  /// 401 — the session is dead; the app clears it and goes to login.
  sessionExpired,

  /// 403 — authenticated, but the server refused this organization.
  forbidden,

  /// Access loaded, but the tenant package lacks the module feature.
  noModuleFeature,

  /// Access loaded, but the user lacks the module permission.
  noPermission,

  /// No active organization / no tenant host stored.
  noOrganization,

  /// Anything else.
  unknown,
}

/// One access failure with the diagnostic facts a screenshot needs:
/// the tenant [host] that was called, the failing [endpoint], and the
/// HTTP [statusCode] when the server answered.
class AccessFailure implements Exception {
  const AccessFailure({
    required this.reason,
    this.host = '',
    this.endpoint = '',
    this.statusCode,
    this.detail = '',
  });

  /// Maps a thrown error to a reason, keeping host/endpoint/status.
  /// [host]/[endpoint] are fallbacks when the error does not carry
  /// its own (the ApiClient stamps both on every ApiException).
  factory AccessFailure.fromError(
    Object error, {
    String host = '',
    String endpoint = '',
  }) {
    if (error is AccessFailure) return error;
    if (error is ApiException) {
      final reason = switch (error) {
        UnauthorizedException() => AccessFailureReason.sessionExpired,
        ForbiddenException() => AccessFailureReason.forbidden,
        OfflineException(isTimeout: true) => AccessFailureReason.timeout,
        OfflineException() => AccessFailureReason.network,
        _ when (error.statusCode ?? 0) >= 400 =>
          AccessFailureReason.server,
        _ => AccessFailureReason.unknown,
      };
      return AccessFailure(
        reason: reason,
        host: error.host ?? host,
        endpoint: error.endpoint ?? endpoint,
        statusCode: error.statusCode,
        detail: error.message,
      );
    }
    return AccessFailure(
      reason: AccessFailureReason.unknown,
      host: host,
      endpoint: endpoint,
      detail: '${error.runtimeType}: $error',
    );
  }

  final AccessFailureReason reason;

  /// Tenant host that was called ('' when none was stored).
  final String host;

  /// Failing call, e.g. `/api/auth/me`.
  final String endpoint;

  /// HTTP status when the server answered, else null.
  final int? statusCode;

  /// Raw detail (server message / missing keys) for diagnostics.
  final String detail;

  /// One-line, language-neutral diagnostic for the no-access screen:
  /// `canary.staging.faah.net · /api/auth/me · 503`. Identifiers only
  /// (host, path, status) — never localized, never user data.
  String get diagnosticLine {
    final parts = <String>[
      reason.name,
      if (host.isNotEmpty) host,
      if (endpoint.isNotEmpty) endpoint,
      if (statusCode != null) '$statusCode' else 'no-response',
      if (detail.isNotEmpty &&
          reason == AccessFailureReason.noModuleFeature)
        detail,
      if (detail.isNotEmpty && reason == AccessFailureReason.noPermission)
        detail,
      if (detail.isNotEmpty && reason == AccessFailureReason.unknown) detail,
    ];
    return parts.join(' · ');
  }

  /// True when the failure is the server/connection, not the
  /// user's permission: a 502/503, network drop or timeout must
  /// never be labelled "No access" (EcoChat lane C). Retry is
  /// the right action for these; asking the owner is not.
  bool get isServerUnavailable => switch (reason) {
    AccessFailureReason.server ||
    AccessFailureReason.network ||
    AccessFailureReason.timeout ||
    AccessFailureReason.unknown => true,
    _ => false,
  };

  /// Honest screen title: server failures say so; only a real
  /// permission/package/forbidden denial says "No access".
  String localizedTitle(AppStrings strings) =>
      isServerUnavailable ? strings.serverUnavailable : strings.noAccess;

  /// Honest, localized reason text for the no-access screen.
  /// [moduleTitle] names the module for package/permission reasons.
  String localizedMessage(AppStrings strings, {String moduleTitle = ''}) {
    return switch (reason) {
      AccessFailureReason.network => strings.accessNetworkError,
      AccessFailureReason.timeout => strings.accessTimeoutError,
      AccessFailureReason.server => strings.accessServerError(
        statusCode ?? 0,
      ),
      AccessFailureReason.sessionExpired => strings.sessionExpired,
      AccessFailureReason.forbidden => strings.accessForbiddenError,
      AccessFailureReason.noModuleFeature => strings.accessNoModuleFeature(
        moduleTitle,
      ),
      AccessFailureReason.noPermission => strings.accessNoPermission(
        moduleTitle,
      ),
      AccessFailureReason.noOrganization => strings.noActiveOrganization,
      AccessFailureReason.unknown => strings.couldNotVerifyAccess,
    };
  }

  @override
  String toString() =>
      'AccessFailure(${reason.name}, host: $host, endpoint: $endpoint, '
      'status: $statusCode)';
}
