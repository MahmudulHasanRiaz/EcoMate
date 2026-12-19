import '../../app/app_config.dart';
import '../api/api_client.dart';
import '../api/api_exceptions.dart';
import '../auth/session_store.dart';

/// Tenant-host packing calls (ARCHITECTURE.md §6).
///
/// Base: `https://<tenant-host>/api`. Every call sends the BA session
/// cookie + `Origin: https://<tenant-host>` (the backend guard
/// forwards Origin; a missing Origin on a cookie-bearing POST has
/// 403'd before).
///
/// The tenant host comes from [SessionStore.activeOrg] — set after org
/// pick via [TenantApi]. No call takes a `tenantId`: the tenant comes
/// from the request Host.
///
/// Methods return decoded JSON maps; packing models live in the packing
/// feature slice (`features/packing/data/`), which programs against
/// this interface.
///
/// NOTE: the `/scan` endpoint is being built in parallel in
/// `apps/backend`; this client codes against the ARCHITECTURE §2.2/§6
/// contract.
abstract class PackingApi {
  /// `GET /packing/queue?search=` — Scan tab.
  Future<Map<String, dynamic>> getQueue({String? search});

  /// `GET /packing/queue/:id` — open + lock. 409 when another packer
  /// holds the lock.
  Future<Map<String, dynamic>> openOrder(String id);

  /// `GET /packing/queue/:id/detail` — full detail in the queue envelope.
  Future<Map<String, dynamic>> getOrderDetail(String id);

  /// `GET /packing/check/:code` — `{ exists, id?, displayId?, status? }`.
  Future<Map<String, dynamic>> checkOrder(String code);

  /// `POST /packing/queue/:id/scan {code}` — server-side scan verify.
  Future<Map<String, dynamic>> scanOrder(String id, String code);

  /// `POST /packing/queue/:id/done {verificationMode}`.
  Future<Map<String, dynamic>> markDone(String id, String verificationMode);

  /// `POST /packing/queue/:id/hold {reason, notes?}`.
  Future<Map<String, dynamic>> markHold(String id, String reason, String? notes);

  /// `DELETE /packing/queue/:id/lock`.
  Future<Map<String, dynamic>> releaseLock(String id);

  /// `GET /packing/stats` — per-packer today stats.
  Future<Map<String, dynamic>> getStats();

  /// `GET /packing/history?packerId=me` — Packed + My Hold.
  Future<Map<String, dynamic>> getHistory();

  /// `GET /system-settings/branding` — the tenant's `login_methods`
  /// JSON (which login methods to show, and the default).
  Future<Map<String, dynamic>> getLoginMethods();
}

class HttpPackingApi implements PackingApi {
  HttpPackingApi({required this.apiClient, required this.sessionStore});

  final ApiClient apiClient;
  final SessionStore sessionStore;

  /// Resolves the tenant endpoint: (uri, origin) for one call.
  Future<(Uri, String)> _tenantEndpoint(
    String path, {
    Map<String, String>? query,
  }) async {
    final org = await sessionStore.getActiveOrg();
    final host = AppConfig.selectTenantApiHost(
      slug: org?.slug ?? '',
      returnedHost: org?.host ?? '',
    );
    if (host.isEmpty) {
      throw const ApiException(
        'No active organization selected. Pick an organization first.',
      );
    }
    final origin = host.startsWith('http') ? host : 'https://$host';
    var uri = Uri.parse('$origin/api$path');
    if (query != null && query.isNotEmpty) {
      uri = uri.replace(queryParameters: query);
    }
    return (uri, origin);
  }

  /// Tenant origin (`https://<tenant-host>`) for the active
  /// organization — the Socket.IO gateway lives on the same origin
  /// (`/tenant` namespace, `/api/socket.io` path).
  Future<String> tenantOrigin() async {
    final (_, origin) = await _tenantEndpoint('/realtime/ticket');
    return origin;
  }

  /// `POST /realtime/ticket` — mints the 60 s `/tenant` Socket.IO
  /// ticket behind the staff session. Called on every socket
  /// connect/reconnect; never cached (60 s TTL).
  Future<String> fetchRealtimeTicket() async {
    final (uri, origin) = await _tenantEndpoint('/realtime/ticket');
    final json = await apiClient.request(
      method: 'POST',
      uri: uri,
      origin: origin,
    );
    final ticket = json['ticket'];
    if (ticket is! String || ticket.isEmpty) {
      throw const ApiException('Realtime ticket response had no ticket.');
    }
    return ticket;
  }

  @override
  Future<Map<String, dynamic>> getQueue({String? search}) async {
    final (uri, origin) = await _tenantEndpoint(
      '/packing/queue',
      query: search == null || search.isEmpty ? null : {'search': search},
    );
    return apiClient.request(method: 'GET', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> openOrder(String id) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id');
    return apiClient.request(method: 'GET', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> getOrderDetail(String id) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id/detail');
    return apiClient.request(method: 'GET', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> checkOrder(String code) async {
    final (uri, origin) = await _tenantEndpoint('/packing/check/$code');
    return apiClient.request(method: 'GET', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> scanOrder(String id, String code) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id/scan');
    return apiClient.request(
      method: 'POST',
      uri: uri,
      origin: origin,
      body: {'code': code},
    );
  }

  @override
  Future<Map<String, dynamic>> markDone(String id, String verificationMode) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id/done');
    return apiClient.request(
      method: 'POST',
      uri: uri,
      origin: origin,
      body: {'verificationMode': verificationMode},
    );
  }

  @override
  Future<Map<String, dynamic>> markHold(String id, String reason, String? notes) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id/hold');
    return apiClient.request(
      method: 'POST',
      uri: uri,
      origin: origin,
      body: {'reason': reason, 'notes': ?notes},
    );
  }

  @override
  Future<Map<String, dynamic>> releaseLock(String id) async {
    final (uri, origin) = await _tenantEndpoint('/packing/queue/$id/lock');
    return apiClient.request(method: 'DELETE', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> getStats() async {
    final (uri, origin) = await _tenantEndpoint('/packing/stats');
    return apiClient.request(method: 'GET', uri: uri, origin: origin);
  }

  @override
  Future<Map<String, dynamic>> getHistory() async {
    final (uri, origin) = await _tenantEndpoint(
      '/packing/history',
      query: const {'packerId': 'me'},
    );
    // The backend returns a bare JSON list, and `ApiClient.request`
    // only accepts a JSON object — a bare list threw
    // 'Unexpected response from .../api/packing/history?packerId=me.'
    // on the Packing screen (2026-12-01, Build #6). Read the raw body
    // and normalise both shapes to `{ history: [...] }` for the
    // repository, which reads `json['history'] ?? json['entries']`.
    final response = await apiClient.requestRaw(
      method: 'GET',
      uri: uri,
      origin: origin,
    );
    final body = response.body;
    if (body is List) return {'history': body};
    if (body is Map<String, dynamic>) return body;
    return const {'history': <Object?>[]};
  }

  @override
  Future<Map<String, dynamic>> getLoginMethods() async {
    final (uri, origin) = await _tenantEndpoint('/system-settings/branding');
    final json = await apiClient.request(method: 'GET', uri: uri, origin: origin);
    final methods = json['login_methods'];
    if (methods is Map<String, dynamic>) return methods;
    return json;
  }
}
