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
    this.cookieHostsProvider,
    this.timeout = const Duration(seconds: 30),
  }) : _httpClient = httpClient ?? http.Client();

  final http.Client _httpClient;

  /// Provides the stored session cookie (name + value), or null when
  /// signed out.
  final Future<SessionCookie?> Function()? sessionCookieProvider;

  /// Hosts the session cookie may be sent to (Build 12): the env
  /// auth/platform/console hosts plus the active organization's
  /// tenant host. Custom tenant domains stay legitimate — they are
  /// the active org's host, so they are in the set — but a resolved
  /// host that is neither an env host nor the active org's host
  /// never receives the cookie. Null (tests) keeps the old
  /// send-everywhere behaviour.
  final Future<Set<String>> Function()? cookieHostsProvider;

  /// Default whole-request timeout (send + response body). Auth and
  /// access calls pass a tighter 15s per-request timeout.
  final Duration timeout;

  /// Auth/access chain timeout: no single sign-in or gate call may
  /// hang longer than this, body included.
  static const Duration authTimeout = Duration(seconds: 15);

  /// Full request: status mapping + decoded body + headers.
  Future<ApiResponse> requestRaw({
    required String method,
    required Uri uri,
    Map<String, String>? headers,
    Object? body,
    String? origin,
    Duration? timeout,
  }) async {
    final requestHeaders = <String, String>{...?headers};
    if (body != null) {
      requestHeaders.putIfAbsent('Content-Type', () => 'application/json');
    }
    final cookie = await sessionCookieProvider?.call();
    if (cookie != null && cookie.value.isNotEmpty) {
      var allowed = true;
      final hostsProvider = cookieHostsProvider;
      if (hostsProvider != null) {
        final hosts = await hostsProvider();
        allowed = hosts
            .map((h) => h.toLowerCase())
            .contains(uri.host.toLowerCase());
        if (!allowed) {
          Logger.debug(
            'ApiClient',
            'session cookie withheld from unlisted host ${uri.host}',
          );
        }
      }
      if (allowed) {
        requestHeaders['Cookie'] = '${cookie.name}=${cookie.value}';
      }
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
      // Whole-request timeout: send AND body stream under one bound.
      // Timing out only the send left a stalled body hanging forever
      // (Build 11's ~2-minute sign-in).
      response = await () async {
        final streamed = await _httpClient.send(request);
        return http.Response.fromStream(streamed);
      }().timeout(timeout ?? this.timeout);
    } on http.ClientException {
      throw OfflineException('You are offline.', host: uri.host, endpoint: uri.path);
    } on TimeoutException {
      // A timeout is a connectivity failure, not a server judgement:
      // online-first fallback (cache for reads, outbox for mutations)
      // keys off OfflineException. The message stays explicit, and
      // isTimeout lets diagnostics tell it from a socket failure.
      throw OfflineException(
        'Request timed out. Check your connection and try again.',
        host: uri.host,
        endpoint: uri.path,
        isTimeout: true,
      );
    } catch (e) {
      // dart:io socket/http errors (native only; see network_error.dart
      // conditional import so web builds stay dart:io-free).
      if (isNetworkIoError(e)) {
        throw OfflineException(
          'You are offline.',
          host: uri.host,
          endpoint: uri.path,
        );
      }
      rethrow;
    }

    final decoded = _decodeBody(response, uri);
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
    Duration? timeout,
  }) async {
    final response = await requestRaw(
      method: method,
      uri: uri,
      headers: headers,
      body: body,
      origin: origin,
      timeout: timeout,
    );
    final decoded = response.body;
    if (decoded == null) return <String, dynamic>{};
    if (decoded is Map<String, dynamic>) return decoded;
    throw ServerException(
      LocaleController.instance.strings.unexpectedResponse('$uri'),
      statusCode: response.statusCode,
      host: uri.host,
      endpoint: uri.path,
    );
  }

  Object? _decodeBody(http.Response response, Uri uri) {
    if (response.body.isEmpty) return null;
    try {
      return jsonDecode(response.body);
    } on FormatException {
      throw ServerException(
        'Invalid response from server.',
        statusCode: response.statusCode,
        host: uri.host,
        endpoint: uri.path,
      );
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
        throw UnauthorizedException(host: uri.host, endpoint: uri.path);
      case 403:
        throw ForbiddenException(message, host: uri.host, endpoint: uri.path);
      case 404:
        throw NotFoundException(message, host: uri.host, endpoint: uri.path);
      case 409:
        throw ConflictException(message, host: uri.host, endpoint: uri.path);
      case 400:
      case 422:
        throw ValidationException(
          message,
          statusCode: status,
          host: uri.host,
          endpoint: uri.path,
        );
      default:
        throw ServerException(
          message,
          statusCode: status,
          host: uri.host,
          endpoint: uri.path,
        );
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
