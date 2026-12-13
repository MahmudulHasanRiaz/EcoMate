import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../auth/session_store.dart';
import '../l10n/locale_controller.dart';
import '../utils/logger.dart';
import 'api_exceptions.dart';
import 'network_error.dart';

/// Decoded response: the JSON body (a `Map`, a `List`, or `null` for an
/// empty body), the response headers, and the status code.
class ApiResponse {
  const ApiResponse({
    required this.body,
    required this.headers,
    required this.statusCode,
  });

  /// Decoded JSON body.
  final Object? body;

  final Map<String, String> headers;
  final int statusCode;

  /// The body as a map, or an empty map when the body is absent or not
  /// a JSON object (e.g. a top-level list from `/organization/list`).
  Map<String, dynamic> get bodyAsMap {
    final b = body;
    if (b is Map<String, dynamic>) return b;
    return <String, dynamic>{};
  }
}

/// Thin HTTP client. No business logic here.
///
/// - Sends the stored Better Auth session cookie as
///   `Cookie: <stored-name>=<value>` when the provider returns one
///   (ARCHITECTURE.md §4.2 — manual cookies, no jar). The name is the
///   one the server set (`__Secure-better-auth.session_token` on the
///   auth host); sending the value under any other name makes
///   `/get-session` answer "no session".
/// - Sends an `Origin` header when one is supplied (required on
///   cookie-bearing POSTs to the tenant host).
/// - Decodes JSON and maps HTTP statuses to typed [ApiException]s.
/// - A 401 becomes [UnauthorizedException]; the caller clears the
///   session and sends the user to login.
class ApiClient {
  ApiClient({
    http.Client? httpClient,
    this.sessionCookieProvider,
    this.timeout = const Duration(seconds: 30),
  }) : _httpClient = httpClient ?? http.Client();

  final http.Client _httpClient;

  /// Provides the stored session cookie (name + value), or null when
  /// signed out.
  final Future<SessionCookie?> Function()? sessionCookieProvider;
  final Duration timeout;

  /// Full request: status mapping + decoded body + headers.
  Future<ApiResponse> requestRaw({
    required String method,
    required Uri uri,
    Map<String, String>? headers,
    Object? body,
    String? origin,
  }) async {
    final requestHeaders = <String, String>{...?headers};
    if (body != null) {
      requestHeaders.putIfAbsent('Content-Type', () => 'application/json');
    }
    final cookie = await sessionCookieProvider?.call();
    if (cookie != null && cookie.value.isNotEmpty) {
      requestHeaders['Cookie'] = '${cookie.name}=${cookie.value}';
    }
    if (origin != null && origin.isNotEmpty) {
      requestHeaders['Origin'] = origin;
    }

    Logger.debug('ApiClient', '$method $uri');
    late http.Response response;
    try {
      final request = http.Request(method, uri);
      request.headers.addAll(requestHeaders);
      if (body != null) {
        request.body = jsonEncode(body);
      }
      final streamed = await _httpClient.send(request).timeout(timeout);
      response = await http.Response.fromStream(streamed);
    } on http.ClientException {
      throw const OfflineException();
    } on TimeoutException {
      // A timeout is a connectivity failure, not a server judgement:
      // online-first fallback (cache for reads, outbox for mutations)
      // keys off OfflineException. The message stays explicit.
      throw const OfflineException(
        'Request timed out. Check your connection and try again.',
      );
    } catch (e) {
      // dart:io socket/http errors (native only; see network_error.dart
      // conditional import so web builds stay dart:io-free).
      if (isNetworkIoError(e)) {
        throw const OfflineException();
      }
      rethrow;
    }

    final decoded = _decodeBody(response);
    _throwForStatus(response.statusCode, decoded, uri);
    return ApiResponse(
      body: decoded,
      headers: response.headers,
      statusCode: response.statusCode,
    );
  }

  /// Convenience for JSON-object responses. Throws [ServerException]
  /// when the body is not a JSON object.
  Future<Map<String, dynamic>> request({
    required String method,
    required Uri uri,
    Map<String, String>? headers,
    Object? body,
    String? origin,
  }) async {
    final response = await requestRaw(
      method: method,
      uri: uri,
      headers: headers,
      body: body,
      origin: origin,
    );
    final decoded = response.body;
    if (decoded == null) return <String, dynamic>{};
    if (decoded is Map<String, dynamic>) return decoded;
    throw ServerException(
        LocaleController.instance.strings.unexpectedResponse('$uri'),
      );
  }

  Object? _decodeBody(http.Response response) {
    if (response.body.isEmpty) return null;
    try {
      return jsonDecode(response.body);
    } on FormatException {
      throw const ServerException('Invalid response from server.');
    }
  }

  void _throwForStatus(int status, Object? body, Uri uri) {
    if (status >= 200 && status < 300) return;
    final message =
        _messageFromBody(body) ??
        LocaleController.instance.strings.requestFailed(status);
    Logger.debug('ApiClient', '$uri → $status: $message');
    switch (status) {
      case 401:
        throw const UnauthorizedException();
      case 403:
        throw ForbiddenException(message);
      case 404:
        throw NotFoundException(message);
      case 409:
        throw ConflictException(message);
      case 400:
      case 422:
        throw ValidationException(message);
      default:
        if (status >= 500) {
          throw ServerException(message);
        }
        throw ServerException(message);
    }
  }

  static String? _messageFromBody(Object? body) {
    if (body is Map<String, dynamic>) {
      final message = body['message'] ?? body['error'];
      if (message is String && message.isNotEmpty) return message;
    }
    return null;
  }
}
