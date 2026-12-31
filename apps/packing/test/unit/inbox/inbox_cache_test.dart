import 'package:ecomate_packing/features/inbox/inbox_cache.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('thread cache round-trips messages, media and status', () {
    final messages = <InboxMessage>[
      InboxMessage(
        id: 'm1',
        conversationId: 'c1',
        body: 'hello',
        fromCustomer: true,
        timeLabel: '10:00',
        createdAt: DateTime.utc(2027),
        attachments: const <InboxAttachment>[
          InboxAttachment(kind: 'image', url: 'https://x/y.jpg'),
          InboxAttachment(kind: 'sticker', url: 'https://x/like.png', stickerId: 's1'),
        ],
      ),
      const InboxMessage(
        id: 'm2',
        conversationId: 'c1',
        body: 'reply',
        fromCustomer: false,
        timeLabel: '10:01',
        status: InboxMessageStatus.seen,
        clientMessageId: 'cm1',
      ),
    ];
    final restored = InboxCache.decodeThread(
      InboxCache.encodeThread(messages),
    );
    expect(restored.map((m) => m.id), <String>['m1', 'm2']);
    expect(restored.first.attachments.length, 2);
    expect(restored.first.attachments.last.stickerId, 's1');
    expect(restored.last.status, InboxMessageStatus.seen);
    expect(restored.last.clientMessageId, 'cm1');
  });

  test('thread cache keeps only the newest window', () {
    final messages = <InboxMessage>[
      for (var i = 0; i < InboxCache.maxCachedMessages + 5; i++)
        InboxMessage(
          id: 'm$i',
          conversationId: 'c1',
          body: '$i',
          fromCustomer: true,
          timeLabel: '',
        ),
    ];
    final restored = InboxCache.decodeThread(
      InboxCache.encodeThread(messages),
    );
    expect(restored.length, InboxCache.maxCachedMessages);
    expect(restored.first.id, 'm5');
  });

  test('corrupt cache payload decodes empty, never throws', () {
    expect(InboxCache.decodeThread('not json'), isEmpty);
    expect(InboxCache.decodeThread('{"x":1}'), isEmpty);
  });

  test('waiting = awaiting reply at any age (count/list parity)', () {
    InboxConversation row(int waitingMinutes) => InboxConversation(
      id: 'c$waitingMinutes',
      customerName: 'A',
      channel: InboxChannel.messenger,
      preview: '',
      waitingMinutes: waitingMinutes,
      unread: 0,
    );
    expect(InboxFilter.inFolder(row(1), InboxFolder.waiting), isTrue);
    expect(InboxFilter.inFolder(row(0), InboxFolder.waiting), isFalse);
  });
}
