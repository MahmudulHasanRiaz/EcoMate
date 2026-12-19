import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:ecomate_packing/core/realtime/tenant_realtime_client.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mocktail/mocktail.dart';

class _MockSessionStore extends Mock implements SessionStore {}

/// WS-first packing slice: `tenant.invalidate` envelope handling and
/// the `POST /realtime/ticket` mint the socket auth callback uses.
void main() {
  group('isPackingInvalidation', () {
    test('packing topic envelope refreshes the queue', () {
      expect(
        isPackingInvalidation({
          'id': 'evt-1',
          'tenantId': 't1',
          'topic': 'packing',
          'type': 'packing.updated',
          'data': {'orderId': 'o1'},
          'at': '2026-12-19T00:00:00.000Z',
        }),
        isTrue,
      );
    });

    test('orders topic also refreshes (queue is order-derived)', () {
      expect(isPackingInvalidation({'topic': 'orders'}), isTrue);
    });

    test('other topics and malformed payloads are ignored', () {
      expect(isPackingInvalidation({'topic': 'payments'}), isFalse);
      expect(isPackingInvalidation({'topic': 'entitlements'}), isFalse);
      expect(isPackingInvalidation(null), isFalse);
      expect(isPackingInvalidation('packing'), isFalse);
      expect(isPackingInvalidation({'topic': 42}), isFalse);
      expect(isPackingInvalidation(const {}), isFalse);
    });
  });

  group('tenantSocketUrl', () {
    test('appends /tenant namespace, trims trailing slashes', () {
      expect(
        tenantSocketUrl('https://shop.faah.net'),
        'https://shop.faah.net/tenant',
      );
      expect(
        tenantSocketUrl('https://shop.faah.net///'),
        'https://shop.faah.net/tenant',
      );
    });
  });

  group('HttpPackingApi.fetchRealtimeTicket', () {
    HttpPackingApi apiWith(MockClient client) {
      final store = _MockSessionStore();
      when(() => store.getActiveOrg()).thenAnswer(
        (_) async => const ActiveOrg(
          id: 'org-1',
          name: 'Shop',
          host: 'shop.staging.faah.net',
        ),
      );
      return HttpPackingApi(
        apiClient: ApiClient(httpClient: client),
        sessionStore: store,
      );
    }

    test('POSTs /api/realtime/ticket on the tenant host with Origin',
        () async {
      final api = apiWith(
        MockClient((request) async {
          expect(request.method, 'POST');
          expect(
            request.url.toString(),
            'https://shop.staging.faah.net/api/realtime/ticket',
          );
          expect(request.headers['Origin'], 'https://shop.staging.faah.net');
          return http.Response(
            '{"ticket":"t-123","topics":["packing","orders"],'
            '"namespace":"/tenant","expiresInSeconds":60}',
            200,
          );
        }),
      );
      expect(await api.fetchRealtimeTicket(), 't-123');
      expect(await api.tenantOrigin(), 'https://shop.staging.faah.net');
    });

    test('missing ticket in response throws instead of connecting', () async {
      final api = apiWith(
        MockClient((_) async => http.Response('{"topics":[]}', 200)),
      );
      expect(api.fetchRealtimeTicket(), throwsA(isA<Exception>()));
    });
  });
}
