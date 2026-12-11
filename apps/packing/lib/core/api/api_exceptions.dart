/// Typed API errors. Repositories and UI switch on these types only —
/// never on raw HTTP status codes or response strings.
class ApiException implements Exception {
  const ApiException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  @override
  String toString() => 'ApiException: $message';
}

/// 401 — the session is dead. The caller clears the stored session and
/// sends the user to the login screen. No silent re-login.
class UnauthorizedException extends ApiException {
  const UnauthorizedException([
    super.message = 'Session expired. Please sign in again.',
  ]) : super(statusCode: 401);
}

/// 403 — authenticated but not allowed (e.g. wrong role).
class ForbiddenException extends ApiException {
  const ForbiddenException([super.message = 'You do not have access.'])
    : super(statusCode: 403);
}

/// 409 — e.g. the order is locked by another packer.
class ConflictException extends ApiException {
  const ConflictException([super.message = 'Conflict.']) : super(statusCode: 409);
}

/// 400 / 422 — the server rejected the input; [message] is server text.
class ValidationException extends ApiException {
  const ValidationException([super.message = 'Invalid input.']);
}

/// 404 — the resource does not exist.
class NotFoundException extends ApiException {
  const NotFoundException([super.message = 'Not found.']) : super(statusCode: 404);
}

/// 5xx / unexpected responses / timeouts.
class ServerException extends ApiException {
  const ServerException([super.message = 'Server error. Please try again.']);
}

/// No connectivity (socket errors). Reads may fall back to cache;
/// mutations go through the outbox (packing feature slice).
class OfflineException extends ApiException {
  const OfflineException([super.message = 'You are offline.']);
}
