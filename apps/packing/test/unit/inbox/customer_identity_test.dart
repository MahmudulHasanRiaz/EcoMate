import 'package:flutter_test/flutter_test.dart';
import 'package:ecomate_packing/features/inbox/customer_identity.dart';

void main() {
  test(
    'identity payload: same customer, many accounts incl. same platform',
    () {
      final identity = parseCustomerIdentity(<String, dynamic>{
        'customerId': 'cust-1',
        'linked': true,
        'matchedBy': 'linked',
        'customer': <String, dynamic>{
          'id': 'cust-1',
          'name': 'Rahim Uddin',
          'phone': '+8801712345678',
        },
        'totalOrders': 4,
        'deliveredOrders': 3,
        'returnedCancelledFailed': 1,
        'totalSpent': 5200,
        'totalConversations': 3,
        'accounts': <dynamic>[
          <String, dynamic>{
            'conversationId': 'conv-msgr-1',
            'channel': 'MESSENGER',
            'customerName': 'Rahim Uddin',
            'linked': true,
            'isCurrent': true,
          },
          <String, dynamic>{
            'conversationId': 'conv-msgr-2',
            'channel': 'MESSENGER',
            'customerName': 'Rahim U.',
            'linked': true,
            'isCurrent': false,
          },
          <String, dynamic>{
            'conversationId': 'conv-wa-1',
            'channel': 'WHATSAPP',
            'customerPhone': '+8801712345678',
            'linked': true,
            'isCurrent': false,
          },
        ],
      });
      expect(identity.customerId, 'cust-1');
      expect(identity.linked, isTrue);
      expect(identity.name, 'Rahim Uddin');
      expect(identity.totalOrders, 4);
      expect(identity.accounts, hasLength(3));
      // Two Messenger accounts stay separate conversations.
      expect(
        identity.accounts.where((a) => a.channel == 'MESSENGER'),
        hasLength(2),
      );
      expect(identity.accounts.first.isCurrent, isTrue);
    },
  );

  test('new customer form requires a valid BD mobile', () {
    expect(validBdMobile('01712345678'), isTrue);
    expect(validBdMobile('+8801712345678'), isTrue);
    expect(validBdMobile(''), isFalse);
    expect(validBdMobile('123'), isFalse);
    expect(validBdMobile('01212345678'), isFalse);
  });

  test('phone-matched suggestion is not yet linked', () {
    final identity = parseCustomerIdentity(<String, dynamic>{
      'customerId': 'cust-9',
      'linked': false,
      'matchedBy': 'phone',
      'customer': <String, dynamic>{'id': 'cust-9', 'name': 'Karim'},
      'accounts': <dynamic>[
        <String, dynamic>{
          'conversationId': 'conv-1',
          'channel': 'INSTAGRAM',
          'linked': false,
          'isCurrent': true,
        },
      ],
    });
    expect(identity.linked, isFalse);
    expect(identity.matchedBy, 'phone');
    expect(identity.accounts.single.linked, isFalse);
  });
}
