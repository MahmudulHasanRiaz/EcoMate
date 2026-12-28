import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:ecomate_packing/features/inbox/staff_avatar.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  group('round4 media URL resolution (voice/image dead root)', () {
    test('relative /api/files resolves against tenant origin', () {
      expect(
        resolveMediaUrl(
          '/api/files?key=chat%2Fvoice.m4a',
          'https://zammam.faah.net',
        ),
        'https://zammam.faah.net/api/files?key=chat%2Fvoice.m4a',
      );
      expect(
        resolveMediaUrl('api/files?key=x', 'https://a.example/'),
        'https://a.example/api/files?key=x',
      );
    });

    test('absolute and protocol-relative pass through', () {
      expect(
        resolveMediaUrl('https://cdn.example/a.jpg', 'https://a.example'),
        'https://cdn.example/a.jpg',
      );
      expect(resolveMediaUrl('//cdn.example/a.jpg', null),
          'https://cdn.example/a.jpg');
      expect(resolveMediaUrl('', 'https://a.example'), isNull);
      expect(resolveMediaUrl(null, 'https://a.example'), isNull);
    });
  });

  group('round4 staff avatar (web PersonAvatar parity)', () {
    test('gravatar is md5 of trimmed lower-cased email, d=404', () {
      // Known vector: md5("test@example.com").
      expect(
        gravatarUrl(' Test@Example.COM '),
        'https://www.gravatar.com/avatar/'
        '55502f40dc8b7c769880b10874abc9d0?s=144&d=404',
      );
      expect(gravatarUrl(''), isNull);
      expect(gravatarUrl(null), isNull);
      expect(gravatarUrl('not-an-email'), isNull);
    });

    test('initials first+last, email fallback', () {
      expect(staffInitials('Mahmudul Hasan Riaz', null), 'MR');
      expect(staffInitials('Zammam', null), 'Z');
      expect(staffInitials('', 'boss@example.com'), 'B');
      expect(staffInitials(null, null), '?');
    });

    testWidgets('no manual/gravatar source shows initials', (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: StaffAvatar(name: 'Ana Packer', radius: 17),
          ),
        ),
      );
      expect(find.text('AP'), findsOneWidget);
    });
  });

  group('round4 send status', () {
    test('QUEUED is sending, never a fake sent tick (round-5)', () {
      final message = messageFromJson(<String, dynamic>{
        'id': 'm1',
        'conversationId': 'c1',
        'direction': 'OUTBOUND',
        'body': '',
        'status': 'QUEUED',
        'attachment': <String, dynamic>{
          'kind': 'image',
          'url': '/api/files?key=x',
        },
      });
      expect(message.status, InboxMessageStatus.sending);
      expect(message.isImage, isTrue);
    });

    test('assignee email/image parse for StaffAvatar', () {
      final conversation = conversationFromJson(<String, dynamic>{
        'id': 'c1',
        'customerName': 'Customer',
        'channel': 'MESSENGER',
        'assignedToUserId': 'u1',
        'assignedTo': <String, dynamic>{
          'name': 'Ana Packer',
          'email': 'ana@example.com',
          'image': '/api/files?key=ana.jpg',
        },
      });
      expect(conversation.assigneeName, 'Ana Packer');
      expect(conversation.assigneeEmail, 'ana@example.com');
      expect(conversation.assigneeImageUrl, '/api/files?key=ana.jpg');
    });
  });
}
