import 'package:ecomate_packing/features/inbox/customer_avatar.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  group('customerAvatarTraits', () {
    test('matches the shared Flutter/web/console golden vectors', () {
      expect(
        customerAvatarTraits('customer-1'),
        const CustomerAvatarTraits(
          style: 7,
          background: 3,
          skin: 2,
          hair: 0,
          shirt: 2,
          accessory: 3,
        ),
      );
      expect(
        customerAvatarTraits('customer-2'),
        const CustomerAvatarTraits(
          style: 4,
          background: 6,
          skin: 4,
          hair: 3,
          shirt: 1,
          accessory: 0,
        ),
      );
      expect(
        customerAvatarTraits('whatsapp:+8801712345678'),
        const CustomerAvatarTraits(
          style: 4,
          background: 0,
          skin: 4,
          hair: 5,
          shirt: 2,
          accessory: 1,
        ),
      );
    });

    test('is deterministic per customer and varied across customers', () {
      expect(customerAvatarTraits('seed-a'), customerAvatarTraits('seed-a'));
      final styles = <int>{
        for (final seed in <String>['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
          customerAvatarTraits(seed).style,
      };
      expect(styles.length, greaterThanOrEqualTo(6));
    });
  });

  group('conversationFromJson customer avatar', () {
    test('keeps real profile picture and deterministic seed', () {
      final conversation = conversationFromJson(<String, dynamic>{
        'id': 'c1',
        'channel': 'MESSENGER',
        'customerName': 'Rahim',
        'customerProfilePictureUrl': 'https://cdn.example.test/rahim.jpg',
        'customerAvatarSeed': 'seed-1',
      });
      expect(
        conversation.customerProfilePictureUrl,
        'https://cdn.example.test/rahim.jpg',
      );
      expect(conversation.customerAvatarSeed, 'seed-1');
    });

    test('WhatsApp row has no picture, seed still present', () {
      final conversation = conversationFromJson(<String, dynamic>{
        'id': 'c2',
        'channel': 'WHATSAPP',
        'customerName': 'Rahim',
        'customerProfilePictureUrl': null,
        'customerAvatarSeed': 'seed-2',
      });
      expect(conversation.customerProfilePictureUrl, isNull);
      expect(conversation.customerAvatarSeed, 'seed-2');
    });
  });

  testWidgets('generated avatar renders without a real photo', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Center(
          child: CustomerAvatar(
            name: 'Rahim',
            radius: 28,
            avatarSeed: 'customer-1',
          ),
        ),
      ),
    );
    expect(find.byType(GeneratedCustomerAvatar), findsOneWidget);
    expect(find.byType(CustomPaint), findsWidgets);
    expect(find.text('R'), findsNothing);
  });

  group('identity heal merge', () {
    test('generic server row never erases real name/photo', () {
      const previous = InboxConversation(
        id: 'c1',
        customerName: 'Rahim Uddin',
        channel: InboxChannel.messenger,
        preview: 'hi',
        waitingMinutes: 0,
        unread: 0,
        customerProfilePictureUrl: 'https://cdn.example.test/rahim.jpg',
      );
      const fresh = InboxConversation(
        id: 'c1',
        customerName: 'Unknown customer',
        channel: InboxChannel.messenger,
        preview: 'hello',
        waitingMinutes: 5,
        unread: 1,
      );
      final merged = fresh.mergeIdentityFrom(previous);
      expect(merged.customerName, 'Rahim Uddin');
      expect(
        merged.customerProfilePictureUrl,
        'https://cdn.example.test/rahim.jpg',
      );
      expect(merged.preview, 'hello');
      // Real server identity still wins.
      const healed = InboxConversation(
        id: 'c1',
        customerName: 'Karim',
        channel: InboxChannel.messenger,
        preview: 'x',
        waitingMinutes: 0,
        unread: 0,
      );
      expect(healed.mergeIdentityFrom(previous).customerName, 'Karim');
    });
  });
}
