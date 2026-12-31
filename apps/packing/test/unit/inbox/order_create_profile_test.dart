import 'package:flutter_test/flutter_test.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:ecomate_packing/features/inbox/order_draft.dart';

void main() {
  group('customerSummary parse', () {
    test('count, byStatus, success ratio, recent + dispatches, saved', () {
      final summary = customerSummaryFromJson(<String, dynamic>{
        'totalOrders': 10,
        'byStatus': <String, dynamic>{
          'Delivered': 6,
          'Cancelled': 2,
          'Pending': 2,
        },
        'successRatio': 0.75,
        'totalSpent': '12500',
        'address': 'House 5, Mirpur',
        'phones': <dynamic>[
          <String, dynamic>{'phone': '01712345678', 'source': 'primary'},
          <String, dynamic>{'phone': '01812345678', 'source': 'secondary'},
        ],
        'addresses': <dynamic>[
          <String, dynamic>{
            'id': 'a1',
            'fullName': 'Abdul Karim',
            'phone': '01712345678',
            'addressLine': 'House 5, Mirpur',
            'isDefault': true,
          },
        ],
        'names': <dynamic>['Abdul Karim', 'Karim Bhai'],
        'recentOrders': <dynamic>[
          <String, dynamic>{
            'id': 'o1',
            'displayId': 'ORD-1',
            'status': 'Shipped',
            'total': '990',
            'createdAt': '2026-12-30T10:00:00Z',
            'dispatches': <dynamic>[
              <String, dynamic>{
                'id': 'd1',
                'courier': 'steadfast',
                'trackingCode': 'SF123',
                'trackingUrl': 'https://steadfast.com.bd/t/SF123',
                'status': 'SHIPPED',
              },
              <String, dynamic>{
                'id': 'd2',
                'courier': 'pathao',
                'trackingUrl': 'https://pathao.example/t/9',
              },
            ],
          },
        ],
      });
      expect(summary, isNotNull);
      expect(summary!.totalOrders, 10);
      expect(summary.byStatus['Delivered'], 6);
      expect(summary.successRatio, 0.75);
      expect(summary.phones, hasLength(2));
      expect(summary.addresses.single.isDefault, isTrue);
      expect(summary.names, contains('Karim Bhai'));
      final order = summary.recentOrders.single;
      expect(order.label, 'ORD-1');
      expect(order.dispatches, hasLength(2));
      expect(order.dispatches.first.trackingUrl, contains('SF123'));
    });

    test('absent summary stays null', () {
      expect(customerSummaryFromJson(const <String, dynamic>{}), isNull);
    });
  });

  group('courier history parse', () {
    test('rows with reports only', () {
      final rows = courierHistoryFromJson(<String, dynamic>{
        'steadfast': <String, dynamic>{
          'report': <String, dynamic>{
            'success': 8,
            'cancel': 2,
            'total': 10,
            'successRatio': 80.0,
          },
        },
        'pathao': <String, dynamic>{'report': null},
      });
      expect(rows, hasLength(1));
      expect(rows.single.courier, 'steadfast');
      expect(rows.single.successRatio, 80.0);
    });
  });

  group('order draft', () {
    const prefill = InboxOrderDraft(
      name: 'Abdul Karim',
      phone: '01712345678',
      address: 'House 5, Mirpur',
    );

    test('meaningful only after a real change', () {
      expect(prefill.isMeaningfulAgainst(prefill), isFalse);
      expect(
        prefill
            .copyWith(
              lines: const <InboxOrderLine>[
                InboxOrderLine(
                  productId: 'p1',
                  name: 'Panjabi',
                  quantity: 2,
                  price: 990,
                ),
              ],
            )
            .isMeaningfulAgainst(prefill),
        isTrue,
      );
    });

    test('json round-trip keeps cart and checkout', () {
      final draft = prefill.copyWith(
        step: 2,
        deliverToOther: true,
        recipientName: 'Rahim',
        recipientPhone: '01912345678',
        recipientAddress: 'Gulshan 1',
        lines: const <InboxOrderLine>[
          InboxOrderLine(
            productId: 'p1',
            variantId: 'v1',
            name: 'Panjabi (L)',
            quantity: 2,
            price: 990,
          ),
        ],
      );
      final back = InboxOrderDraft.fromJson(draft.toJson());
      expect(back, isNotNull);
      expect(back!.step, 2);
      expect(back.deliverToOther, isTrue);
      expect(back.recipientName, 'Rahim');
      expect(back.lines.single.quantity, 2);
      expect(back.lines.single.variantId, 'v1');
    });

    test('memory store smart-discards untouched prefill', () async {
      final store = MemoryOrderDraftStore();
      await store.save('c1', prefill, prefill);
      expect(await store.load('c1'), isNull);
      await store.save('c1', prefill.copyWith(phone: '01812345678'), prefill);
      expect((await store.load('c1'))?.phone, '01812345678');
      await store.clear('c1');
      expect(await store.load('c1'), isNull);
    });
  });

  group('createOrderBody', () {
    const conversation = InboxConversation(
      id: 'c1',
      customerName: 'Abdul Karim',
      channel: InboxChannel.messenger,
      preview: '',
      waitingMinutes: 0,
      unread: 0,
      phone: '01712345678',
      customerId: 'cust-1',
    );
    const lines = <InboxOrderLine>[
      InboxOrderLine(productId: 'p1', name: 'Panjabi', quantity: 1, price: 990),
    ];

    test('linked customer + saved address ride along', () {
      final body = createOrderBody(
        conversation: conversation,
        lines: lines,
        name: 'Abdul Karim',
        phone: '01812345678',
        address: 'House 6, Mirpur',
        addressId: 'a1',
        idempotencyKey: 'k1',
      );
      expect(body['customerId'], 'cust-1');
      expect(body['guestPhone'], '01812345678');
      expect(body['idempotencyKey'], 'k1');
      final ship = body['shippingAddress'] as Map<String, dynamic>;
      expect(ship['addressId'], 'a1');
      expect(ship['fullName'], 'Abdul Karim');
    });

    test('delivery to other keeps customer identity, recipient ships', () {
      final body = createOrderBody(
        conversation: conversation,
        lines: lines,
        name: 'Abdul Karim',
        phone: '01712345678',
        address: 'House 5, Mirpur',
        deliverToOther: true,
        recipientName: 'Rahim',
        recipientPhone: '01912345678',
        recipientAddress: 'Gulshan 1',
      );
      expect(body['guestName'], 'Abdul Karim');
      expect(body['guestPhone'], '01712345678');
      final ship = body['shippingAddress'] as Map<String, dynamic>;
      expect(ship['fullName'], 'Rahim');
      expect(ship['phone'], '01912345678');
      expect(ship['address'], 'Gulshan 1');
    });
  });
}
