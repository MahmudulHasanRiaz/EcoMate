/// Typed API errors. Repositories and UI switch on these types only —
/// never on raw HTTP status codes or response strings.
library;

import '../l10n/locale_controller.dart';

class ApiException implements Exception {
  const ApiException(
    this.message, {
    this.statusCode,
    this.host,
    this.endpoint,
    this.isTimeout = false,
    this.code,
  });

  final String message;
  final int? statusCode;

  /// Host that was called (stamped by ApiClient) — diagnostics only.
  final String? host;

  /// Path that was called, e.g. `/api/auth/me` — diagnostics only.
  final String? endpoint;

  /// True when the whole-request timeout elapsed (vs a socket error).
  final bool isTimeout;

  /// Server error code (`code` in the BA error body), when sent —
  /// e.g. `INVALID_EMAIL_OR_PASSWORD` on a wrong-password 401.
  /// Lets callers tell a credential judgement from a dead session.
  final String? code;

  /// User-facing text in the active UI language. Client-generated
  /// default messages localize; server-provided text passes through
  /// verbatim (the server owns its wording).
  String get localizedMessage {
    final strings = LocaleController.instance.strings;
    return switch (message) {
      'Session expired. Please sign in again.' => strings.sessionExpired,
      'Invalid email or password.' => strings.invalidEmailOrPassword,
      'You do not have access.' => strings.noAccessError,
      'Conflict.' => strings.conflictError,
      'Invalid input.' => strings.invalidInput,
      'Not found.' => strings.notFoundError,
      'Server error. Please try again.' => strings.serverError,
      'You are offline.' => strings.offlineError,
      'Request timed out. Check your connection and try again.' =>
        strings.requestTimedOut,
      'Invalid response from server.' => strings.invalidServerResponse,
      'No active organization selected. Pick an organization first.' =>
        strings.noActiveOrganization,
      'Social sign-in failed. Please try again.' => strings.socialSignInFailed,
      'That social account uses a different email than your EcoMate account. Sign in with the social account for your EcoMate email, or use your password.' =>
        strings.socialAccountNotLinked,
      'Two-factor authentication is required for this account.' =>
        strings.twoFactorRequired,
      'No organization is assigned to this account yet.' =>
        strings.noOrganizationAssigned,
      'Could not load your session. Please sign in again.' =>
        strings.couldNotLoadSession,
      _ => message,
    };
  }

  @override
  String toString() => 'ApiException: $message';
}

/// 401 — the session is dead. The caller clears the stored session and
/// sends the user to the login screen. No silent re-login.
///
/// Diagnostic host/endpoint ride as optional positional parameters
/// after the message on every subclass: Dart cannot mix
/// optional-positional and named parameters in one constructor.
class UnauthorizedException extends ApiException {
  const UnauthorizedException([
    super.message = 'Session expired. Please sign in again.',
    String? host,
    String? endpoint,
    String? code,
  ]) : super(statusCode: 401, host: host, endpoint: endpoint, code: code);
}

/// 403 — authenticated but not allowed (e.g. wrong role).
class ForbiddenException extends ApiException {
  const ForbiddenException([
    super.message = 'You do not have access.',
    String? host,
    String? endpoint,
  ]) : super(statusCode: 403, host: host, endpoint: endpoint);
}

/// 409 — e.g. the order is locked by another packer.
class ConflictException extends ApiException {
  const ConflictException([
    super.message = 'Conflict.',
    String? host,
    String? endpoint,
  ]) : super(statusCode: 409, host: host, endpoint: endpoint);
}

/// 400 / 422 — the server rejected the input; [message] is server text.
class ValidationException extends ApiException {
  const ValidationException([
    super.message = 'Invalid input.',
    int? statusCode,
    String? host,
    String? endpoint,
  ]) : super(statusCode: statusCode, host: host, endpoint: endpoint);
}

/// 404 — the resource does not exist.
class NotFoundException extends ApiException {
  const NotFoundException([
    super.message = 'Not found.',
    String? host,
    String? endpoint,
  ]) : super(statusCode: 404, host: host, endpoint: endpoint);
}

/// 5xx / unexpected responses.
class ServerException extends ApiException {
  const ServerException([
    super.message = 'Server error. Please try again.',
    int? statusCode,
    String? host,
    String? endpoint,
    String? code,
  ]) : super(
         statusCode: statusCode,
         host: host,
         endpoint: endpoint,
         code: code,
       );
}

/// No connectivity (socket errors, incl. whole-request timeouts when
/// [ApiException.isTimeout]). Reads may fall back to cache; mutations
/// go through the outbox (packing feature slice).
class OfflineException extends ApiException {
  const OfflineException([
    super.message = 'You are offline.',
    String? host,
    String? endpoint,
    bool isTimeout = false,
  ]) : super(host: host, endpoint: endpoint, isTimeout: isTimeout);
}
