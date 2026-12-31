import '../../app/app_config.dart';
import '../auth/session_store.dart';
import 'api_client.dart';
import 'api_exceptions.dart';

/// Tenant-host Unified Inbox calls (Phase 2, staging first).
///
/// Contract read from the branch, never invented:
/// Rust `rust/crates/ecomate-api/src/inbox/mod.rs` (39 admin routes)
/// + `dto.rs` + admin `apps/admin/src/features/inbox/api.ts`.
/// Base: `https://<tenant-host>/api`, session cookie + Origin, the
/// same shape as [HttpPackingApi]. Tenant comes from the Host; no
/// call takes a tenantId.
///
/// Methods return decoded JSON; DTO mapping lives in
/// `features/inbox/inbox_repository.dart`.
abstract class InboxApi {
  /// `GET /auth/me` on the tenant host — tenant profile id is the
  /// canonical assignee identity (get-session id is central).
  Future<Map<String, dynamic>> me();

  /// `GET /inbox/overview` — queues/byChannel counts.
  Future<Map<String, dynamic>> overview();

  /// `GET /inbox/conversations?<query>` — `{data,total,nextCursor,limit}`.
  /// Query keys are the Rust `ListConversationsQuery` fields
  /// (search/channel/status/assigned/queue/unread/tag/sort/cursor/limit).
  Future<Map<String, dynamic>> conversationsPage(Map<String, String> query);

  /// `GET /inbox/conversations/{id}` — detail + latest thread page.
  Future<Map<String, dynamic>> conversation(String id);

  /// `GET /inbox/conversations/{id}/messages?cursor=&limit=` —
  /// `{items,nextCursor}`, newest-first.
  Future<Map<String, dynamic>> messagesPage(
    String id, {
    String? cursor,
    int limit = 50,
  });

  /// `POST /inbox/conversations/{id}/messages` — HTTP send leg.
  /// [clientMessageId] is the idempotency key shared with the
  /// socket `message:send` attempt, so a fallback never double-sends.
  Future<Map<String, dynamic>> sendMessageHttp({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
    Map<String, dynamic>? attachment,
    List<String>? catalogProductIds,
  });

  /// `POST /inbox/conversations/{id}/upload` (multipart `file`,
  /// optional `durationSeconds` field first) — staff media upload,
  /// same guardrails as visitor upload. Returns
  /// `{kind,url,filename,size,mimeType,mediaId?,durationSeconds?}`.
  Future<Map<String, dynamic>> uploadMedia({
    required String conversationId,
    required List<int> bytes,
    required String filename,
    required String mimeType,
    int? durationSeconds,
  });

  /// `GET /inbox/products?search=&perPage=` — staff-only product
  /// picker lookup (view_inbox; public /products forces active-only)
  /// (admin product-search.ts). Bare list or `{data|items|results}`.
  Future<List<dynamic>> products({String search = '', int perPage = 20});

  /// `POST /orders` — create order from chat (admin
  /// CreateOrderDialog body). Returns `{id,displayId,...}`.
  Future<Map<String, dynamic>> createOrder(Map<String, dynamic> body);

  /// `GET /couriers/customer-history?phone=` — per-courier delivery
  /// history for a phone number (same source as the admin card).
  Future<Map<String, dynamic>> courierCustomerHistory(String phone);

  /// `PATCH /inbox/conversations/{id}` — assignedToUserId (null
  /// unassigns), status OPEN/PENDING/RESOLVED, markRead.
  Future<Map<String, dynamic>> updateConversation(
    String id,
    Map<String, dynamic> patch,
  );

  /// `POST /inbox/conversations/bulk` — action assign/status/markRead.
  Future<Map<String, dynamic>> bulkConversations({
    required List<String> ids,
    required String action,
    String? assignedToUserId,
    bool includeAssignee = false,
    String? status,
  });

  /// `GET /inbox/tags` — bare list of `{id,name,color}`.
  Future<List<dynamic>> tags();

  /// `POST /inbox/conversations/{id}/tags {name}`.
  Future<Map<String, dynamic>> addTag(String conversationId, String name);

  /// `DELETE /inbox/conversations/{id}/tags/{tagId}`.
  Future<Map<String, dynamic>> removeTag(String conversationId, String tagId);

  /// `GET /inbox/saved-replies?channel=MESSENGER|...` — bare list.
  Future<List<dynamic>> savedReplies({String? channel});

  /// `POST /inbox/conversations/{id}/typing {typing}`.
  Future<void> typing(String conversationId, bool typing);

  /// `POST .../messages/{messageId}/reactions {emoji}` ('' removes).
  Future<Map<String, dynamic>> react({
    required String conversationId,
    required String messageId,
    required String emoji,
  });

  /// `POST /inbox/realtime-ticket` — 60 s Socket.IO `/inbox` ticket.
  Future<String> fetchRealtimeTicket();

  /// Tenant origin for the Socket.IO gateway (same host as REST).
  Future<String> tenantOrigin();

  /// `GET /inbox/channels` — connection rows (account filter).
  Future<List<dynamic>> channels();

  /// `GET /inbox/channels/entities` — sales-channel entities
  /// (Page/account/website filter options).
  Future<List<dynamic>> channelEntities();

  /// `GET /inbox/staff-candidates` — assignee filter options
  /// (currently a Rust stub returning [], kept honest).
  Future<List<dynamic>> staffCandidates();

  /// `GET /inbox/staff-performance?from=&to=` — {range, team, staff}
  /// medians credited to the actual responder/resolver.
  /// `GET /inbox/conversations/{id}/customer` — organized
  /// customer identity: profile + report + every linked account.
  Future<Map<String, dynamic>> customerIdentity(String conversationId);

  /// `POST /inbox/conversations/{id}/customer/link`
  /// body: {customerId} | {conversationId} | {create:true,...}
  Future<Map<String, dynamic>> linkCustomer(
    String conversationId,
    Map<String, dynamic> body,
  );

  /// `DELETE /inbox/conversations/{id}/customer/link`
  Future<Map<String, dynamic>> unlinkCustomer(String conversationId);

  /// `GET /inbox/customer-search?q=&excludeConversationId=`
  Future<Map<String, dynamic>> customerSearch(
    String query, {
    required String excludeConversationId,
  });

  Future<Map<String, dynamic>> staffPerformance({
    required String from,
    required String to,
  });

  /// `GET /inbox/staff-performance/conversations?userId=&from=&to=&cursor=`
  /// — {rows, nextCursor}, cap 50/page.
  Future<Map<String, dynamic>> staffPerformanceConversations({
    required String userId,
    required String from,
    required String to,
    String? cursor,
  });
}

class HttpInboxApi implements InboxApi {
  HttpInboxApi({required this.apiClient, required this.sessionStore});

  final ApiClient apiClient;
  final SessionStore sessionStore;

  Future<(Uri, String)> _endpoint(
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

  Future<Map<String, dynamic>> _call(
    String method,
    String path, {
    Map<String, String>? query,
    Object? body,
  }) async {
    final (uri, origin) = await _endpoint(path, query: query);
    return apiClient.request(
      method: method,
      uri: uri,
      origin: origin,
      body: body,
    );
  }

  Future<List<dynamic>> _callList(
    String path, {
    Map<String, String>? query,
  }) async {
    final (uri, origin) = await _endpoint(path, query: query);
    final response = await apiClient.requestRaw(
      method: 'GET',
      uri: uri,
      origin: origin,
    );
    final body = response.body;
    if (body is List) return body;
    if (body is Map<String, dynamic>) {
      for (final key in const [
        'data',
        'items',
        'results',
        'tags',
        'savedReplies',
        'channels',
        'entities',
        'staff',
        'candidates',
        'users',
      ]) {
        final value = body[key];
        if (value is List) return value;
      }
    }
    return const <dynamic>[];
  }

  static String _id(String value) => Uri.encodeComponent(value);

  @override
  Future<Map<String, dynamic>> me() => _call('GET', '/auth/me');

  @override
  Future<Map<String, dynamic>> overview() => _call('GET', '/inbox/overview');

  @override
  Future<Map<String, dynamic>> conversationsPage(Map<String, String> query) =>
      _call('GET', '/inbox/conversations', query: query);

  @override
  Future<Map<String, dynamic>> conversation(String id) =>
      _call('GET', '/inbox/conversations/${_id(id)}');

  @override
  Future<Map<String, dynamic>> messagesPage(
    String id, {
    String? cursor,
    int limit = 50,
  }) => _call(
    'GET',
    '/inbox/conversations/${_id(id)}/messages',
    query: <String, String>{
      'limit': '$limit',
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
    },
  );

  @override
  Future<Map<String, dynamic>> sendMessageHttp({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
    Map<String, dynamic>? attachment,
    List<String>? catalogProductIds,
  }) => _call(
    'POST',
    '/inbox/conversations/${_id(conversationId)}/messages',
    body: <String, dynamic>{
      'body': body,
      'direction': internalNote ? 'INTERNAL_NOTE' : 'OUTBOUND',
      'clientMessageId': clientMessageId,
      'replyToMessageId': ?replyToMessageId,
      'attachment': ?attachment,
      if (catalogProductIds != null && catalogProductIds.isNotEmpty)
        'catalogProductIds': catalogProductIds,
    },
  );

  @override
  Future<Map<String, dynamic>> uploadMedia({
    required String conversationId,
    required List<int> bytes,
    required String filename,
    required String mimeType,
    int? durationSeconds,
  }) async {
    final (uri, origin) = await _endpoint(
      '/inbox/conversations/${_id(conversationId)}/upload',
    );
    return apiClient.requestMultipart(
      uri: uri,
      fields: <String, String>{
        if (durationSeconds != null) 'durationSeconds': '$durationSeconds',
      },
      fileField: 'file',
      fileBytes: bytes,
      filename: filename,
      mimeType: mimeType,
      origin: origin,
    );
  }

  @override
  Future<List<dynamic>> products({String search = '', int perPage = 20}) =>
      _callList(
        '/inbox/products',
        query: <String, String>{
          'perPage': '$perPage',
          if (search.trim().isNotEmpty) 'search': search.trim(),
        },
      );

  @override
  Future<Map<String, dynamic>> createOrder(Map<String, dynamic> body) =>
      _call('POST', '/orders', body: body);

  @override
  Future<Map<String, dynamic>> courierCustomerHistory(String phone) => _call(
    'GET',
    '/couriers/customer-history',
    query: <String, String>{'phone': phone},
  );

  @override
  Future<Map<String, dynamic>> updateConversation(
    String id,
    Map<String, dynamic> patch,
  ) => _call('PATCH', '/inbox/conversations/${_id(id)}', body: patch);

  @override
  Future<Map<String, dynamic>> bulkConversations({
    required List<String> ids,
    required String action,
    String? assignedToUserId,
    bool includeAssignee = false,
    String? status,
  }) => _call(
    'POST',
    '/inbox/conversations/bulk',
    body: <String, dynamic>{
      'ids': ids,
      'action': action,
      if (includeAssignee) 'assignedToUserId': assignedToUserId,
      'status': ?status,
    },
  );

  @override
  Future<List<dynamic>> tags() => _callList('/inbox/tags');

  @override
  Future<Map<String, dynamic>> addTag(String conversationId, String name) =>
      _call(
        'POST',
        '/inbox/conversations/${_id(conversationId)}/tags',
        body: <String, dynamic>{'name': name},
      );

  @override
  Future<Map<String, dynamic>> removeTag(String conversationId, String tagId) =>
      _call(
        'DELETE',
        '/inbox/conversations/${_id(conversationId)}/tags/${_id(tagId)}',
      );

  @override
  Future<List<dynamic>> savedReplies({String? channel}) => _callList(
    '/inbox/saved-replies',
    query: channel == null ? null : <String, String>{'channel': channel},
  );

  @override
  Future<void> typing(String conversationId, bool typing) async {
    await _call(
      'POST',
      '/inbox/conversations/${_id(conversationId)}/typing',
      body: <String, dynamic>{'typing': typing},
    );
  }

  @override
  Future<Map<String, dynamic>> react({
    required String conversationId,
    required String messageId,
    required String emoji,
  }) => _call(
    'POST',
    '/inbox/conversations/${_id(conversationId)}'
        '/messages/${_id(messageId)}/reactions',
    body: <String, dynamic>{'emoji': emoji},
  );

  @override
  Future<String> fetchRealtimeTicket() async {
    final json = await _call('POST', '/inbox/realtime-ticket');
    final ticket = json['ticket'];
    if (ticket is! String || ticket.isEmpty) {
      throw const ApiException('Realtime ticket response had no ticket.');
    }
    return ticket;
  }

  @override
  Future<String> tenantOrigin() async {
    final (_, origin) = await _endpoint('/inbox/overview');
    return origin;
  }

  @override
  Future<List<dynamic>> channels() => _callList('/inbox/channels');

  @override
  Future<List<dynamic>> channelEntities() =>
      _callList('/inbox/channels/entities');

  @override
  Future<List<dynamic>> staffCandidates() =>
      _callList('/inbox/staff-candidates');

  @override
  Future<Map<String, dynamic>> customerIdentity(String conversationId) =>
      _call('GET', '/inbox/conversations/${_id(conversationId)}/customer');

  @override
  Future<Map<String, dynamic>> linkCustomer(
    String conversationId,
    Map<String, dynamic> body,
  ) => _call(
    'POST',
    '/inbox/conversations/${_id(conversationId)}/customer/link',
    body: body,
  );

  @override
  Future<Map<String, dynamic>> unlinkCustomer(String conversationId) => _call(
    'DELETE',
    '/inbox/conversations/${_id(conversationId)}/customer/link',
  );

  @override
  Future<Map<String, dynamic>> customerSearch(
    String query, {
    required String excludeConversationId,
  }) => _call(
    'GET',
    '/inbox/customer-search',
    query: {'q': query, 'excludeConversationId': excludeConversationId},
  );

  @override
  Future<Map<String, dynamic>> staffPerformance({
    required String from,
    required String to,
  }) => _call(
    'GET',
    '/inbox/staff-performance',
    query: <String, String>{'from': from, 'to': to},
  );

  @override
  Future<Map<String, dynamic>> staffPerformanceConversations({
    required String userId,
    required String from,
    required String to,
    String? cursor,
  }) => _call(
    'GET',
    '/inbox/staff-performance/conversations',
    query: <String, String>{
      'userId': userId,
      'from': from,
      'to': to,
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
    },
  );
}
