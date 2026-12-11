import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mocktail/mocktail.dart';

class _MockSessionStore extends Mock implements SessionStore {}

/// History-shape regression tests (2026-12-01, Build #6).
///
/// The backend `GET /packing/history` returns a bare JSON list
/// (`packing.service.ts getHistory` returns `visible.map(...)`),
/// while `ApiClient.request` only accepts a JSON object and throws
/// 'Unexpected response from .../api/packing/history?packerId=me.'
/// for anything else — so the Packing screen showed a red error
/// right after a successful login. `getHistory` now reads the raw
/// body and normalises both shapes to `{ history: [...] }`.
void main() {
  group('HttpPackingApi.getHistory', () {
    Future<Map<String, dynamic>> callWithBody(String body) async {
      final store = _MockSessionStore();
      when(() => store.getActiveOrg()).thenAnswer(
        (_) async => const ActiveOrg(
          id: 'org-1',
          name: 'Features Test Store',
          host: 'features-test-store.staging.ecomate.bd',
        ),
      );
      final client = ApiClient(
        httpClient: MockClient((request) async {
          expect(
            request.url.toString(),
            'https://features-test-store.staging.ecomate.bd/api/packing/history?packerId=me',
          );
          return http.Response(body, 200);
        }),
      );
      final api = HttpPackingApi(apiClient: client, sessionStore: store);
      return api.getHistory();
    }

    test('bare list is wrapped as { history: [...] }', () async {
      final json = await callWithBody(
        '[{"id":"o1","displayId":"ORD-1","statusName":"Packed",'
        '"statusColor":"#00A651","packerName":"Test Packer",'
        '"updatedAt":"2026-12-01T00:00:00.000Z"}]',
      );
      final history = json['history'];
      expect(history, isA<List>());
      expect((history as List).length, 1);
      expect((history.first as Map)['displayId'], 'ORD-1');
    });

    test('object envelope passes through unchanged', () async {
      final json = await callWithBody('{"history":[]}');
      expect(json, {'history': []});
    });

    test('entries envelope passes through unchanged', () async {
      final json = await callWithBody('{"entries":[{"id":"o2"}]}');
      expect((json['entries'] as List).length, 1);
    });
  });
}
