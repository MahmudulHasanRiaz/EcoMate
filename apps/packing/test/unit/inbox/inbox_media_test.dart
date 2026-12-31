import 'package:ecomate_packing/features/inbox/inbox_media.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';

InboxMessage msg(
  String id, {
  bool fromCustomer = true,
  String body = '',
  List<InboxAttachment> attachments = const <InboxAttachment>[],
  DateTime? createdAt,
  bool isNote = false,
  bool deleted = false,
}) => InboxMessage(
  id: id,
  conversationId: 'c1',
  body: body,
  fromCustomer: fromCustomer,
  timeLabel: '1:00 PM',
  attachments: attachments,
  createdAt: createdAt,
  isNote: isNote,
  deleted: deleted,
);

InboxAttachment img(String url) => InboxAttachment(kind: 'image', url: url);

void main() {
  group('messageAttachments (ALL attachments parse)', () {
    test('plural + singular merged, deduped, order kept', () {
      final out = messageAttachments(<String, dynamic>{
        'attachment': <String, dynamic>{
          'kind': 'image',
          'url': 'https://x/1.jpg',
        },
        'attachments': <dynamic>[
          <String, dynamic>{'kind': 'image', 'url': 'https://x/1.jpg'},
          <String, dynamic>{
            'kind': 'video',
            'url': 'https://x/2.mp4',
            'durationSeconds': 12,
            'size': 2048,
          },
          <String, dynamic>{
            'kind': 'document',
            'url': 'https://x/a.pdf',
            'filename': 'a.pdf',
          },
          <String, dynamic>{'kind': 'image'}, // no url: dropped
        ],
      }, const <String, dynamic>{});
      expect(out.map((a) => a.url), <String>[
        'https://x/1.jpg',
        'https://x/2.mp4',
        'https://x/a.pdf',
      ]);
      expect(out[1].isVideo, isTrue);
      expect(out[1].durationSeconds, 12);
      expect(out[2].isFile, isTrue);
      expect(out[2].name, 'a.pdf');
    });

    test('metadata attachments + unknown kind kept, never dropped', () {
      final m = messageFromJson(<String, dynamic>{
        'id': 'm1',
        'conversationId': 'c1',
        'direction': 'INBOUND',
        'body': 'dekhen',
        'metadata': <String, dynamic>{
          'attachments': <dynamic>[
            <String, dynamic>{'kind': 'sticker', 'url': 'https://x/s.png'},
            <String, dynamic>{'kind': 'location', 'url': 'https://x/loc'},
          ],
        },
      });
      expect(m.effectiveAttachments, hasLength(2));
      // Sticker is NOT a photo: no album/gallery, small render.
      expect(m.visualAttachments, isEmpty);
      expect(m.effectiveAttachments.first.isSticker, isTrue);
      expect(m.caption, 'dekhen');
    });

    test('one like once: image+sticker copies dedupe by stickerId', () {
      final out = messageAttachments(<String, dynamic>{
        'attachment': <String, dynamic>{
          'kind': 'image',
          'url': 'https://x/like.png',
          'stickerId': '369239263222822',
        },
        'attachments': <dynamic>[
          <String, dynamic>{
            'kind': 'sticker',
            'url': 'https://x/like.png',
            'stickerId': '369239263222822',
          },
        ],
      }, const <String, dynamic>{});
      expect(out, hasLength(1));
      expect(out.single.isSticker, isTrue);
      expect(out.single.isVisual, isFalse);
    });

    test('caption: placeholder body hidden, real caption kept', () {
      expect(
        msg('a', body: '[image]', attachments: [img('u')]).caption,
        isNull,
      );
      expect(msg('b', body: 'Photo', attachments: [img('u')]).caption, isNull);
      expect(
        msg('c', body: 'ei color ta?', attachments: [img('u')]).caption,
        'ei color ta?',
      );
      // No attachment: "Photo" is a real typed word, kept.
      expect(msg('d', body: 'Photo').caption, 'Photo');
    });
  });

  group('groupThreadEntries (Messenger album collage)', () {
    final t0 = DateTime(2026, 12, 28, 22, 0);

    test('consecutive photos same sender within 120s = one entry', () {
      final entries = groupThreadEntries(<InboxMessage>[
        msg('1', body: 'hi'),
        msg('2', attachments: [img('a')], createdAt: t0),
        msg(
          '3',
          attachments: [img('b')],
          createdAt: t0.add(const Duration(seconds: 5)),
          body: 'ei 2 ta',
        ),
        msg(
          '4',
          attachments: [img('c')],
          createdAt: t0.add(const Duration(seconds: 9)),
        ),
        msg('5', body: 'ok', fromCustomer: false),
      ]);
      expect(entries, hasLength(3));
      expect(entries[1].isAlbum, isTrue);
      expect(entries[1].media.map((e) => e.url), <String>['a', 'b', 'c']);
      expect(entries[1].caption, 'ei 2 ta');
      expect(entries[1].anchor.id, '4');
    });

    test('sender change / >120s gap / file part breaks the album', () {
      final entries = groupThreadEntries(<InboxMessage>[
        msg('1', attachments: [img('a')], createdAt: t0),
        msg(
          '2',
          attachments: [img('b')],
          createdAt: t0.add(const Duration(minutes: 10)),
        ),
        msg(
          '3',
          attachments: [img('c')],
          createdAt: t0.add(const Duration(minutes: 10, seconds: 3)),
          fromCustomer: false,
        ),
        msg(
          '4',
          attachments: <InboxAttachment>[
            img('d'),
            const InboxAttachment(kind: 'file', url: 'f.pdf'),
          ],
          createdAt: t0.add(const Duration(minutes: 10, seconds: 6)),
          fromCustomer: false,
        ),
      ]);
      expect(entries, hasLength(4));
      expect(entries.every((e) => !e.isAlbum), isTrue);
    });

    test('one message with attachments[] is a collage entry', () {
      final entries = groupThreadEntries(<InboxMessage>[
        msg('1', attachments: [img('a'), img('b'), img('c'), img('d')]),
      ]);
      expect(entries.single.media, hasLength(4));
    });

    test('structural: 5000 messages group in one pass, count kept', () {
      final messages = <InboxMessage>[
        for (var i = 0; i < 5000; i++)
          i % 10 == 0
              ? msg('$i', attachments: [img('u$i')], createdAt: t0)
              : msg('$i', body: 'm$i'),
      ];
      final sw = Stopwatch()..start();
      final entries = groupThreadEntries(messages);
      sw.stop();
      // Host number only (never device fps): single O(n) pass.
      // ignore: avoid_print
      print('group 5000 msgs: ${sw.elapsedMicroseconds}us');
      expect(entries.fold<int>(0, (sum, e) => sum + e.messages.length), 5000);
      expect(sw.elapsedMilliseconds, lessThan(100));
    });
  });

  group('collectChatMedia (gallery/viewer list)', () {
    test('visual only, notes/deleted excluded, order kept', () {
      final media = collectChatMedia(<InboxMessage>[
        msg('1', attachments: [img('a')]),
        msg(
          '2',
          attachments: const <InboxAttachment>[
            InboxAttachment(kind: 'voice', url: 'v.ogg'),
            InboxAttachment(kind: 'video', url: 'v.mp4'),
          ],
        ),
        msg('3', attachments: [img('note')], isNote: true),
        msg('4', attachments: [img('gone')], deleted: true),
      ]);
      expect(media.map((e) => e.url), <String>['a', 'v.mp4']);
    });

    test('empty-url and duplicate photos never become tiles', () {
      final media = collectChatMedia(<InboxMessage>[
        msg('1', attachments: [img('a'), img('')]),
        msg('2', attachments: [img('a'), img('b')]),
      ]);
      expect(media.map((e) => e.url), <String>['a', 'b']);
    });
  });

  group('collage plan + decode caps (numbers)', () {
    test('rows per count, cap 9 tiles +N', () {
      expect(collageRows(0), isEmpty);
      expect(collageRows(1), <int>[1]);
      expect(collageRows(2), <int>[2]);
      expect(collageRows(3), <int>[1, 2]);
      expect(collageRows(4), <int>[2, 2]);
      expect(collageRows(5), <int>[2, 3]);
      expect(collageRows(6), <int>[3, 3]);
      expect(collageRows(9), <int>[3, 3, 3]);
      expect(collageRows(14), <int>[3, 3, 3]);
      expect(maxCollageTiles, 9);
    });

    test('tileCacheWidth = logical x dpr clamped 96..1024', () {
      expect(tileCacheWidth(86, 2), 172); // 3-across album tile
      expect(tileCacheWidth(264, 3), 792); // single photo
      expect(tileCacheWidth(20, 1), 96);
      expect(tileCacheWidth(900, 3), 1024);
    });

    test('formatAttachmentSize', () {
      expect(formatAttachmentSize(null), '');
      expect(formatAttachmentSize(512), '512 B');
      expect(formatAttachmentSize(1536), '1.5 KB');
      expect(formatAttachmentSize(2 * 1024 * 1024), '2.0 MB');
    });
  });

  group('profile media preview + thumbnails (Boss 2026-12-31)', () {
    InboxMediaItem item(String url) => InboxMediaItem(
      messageId: url,
      attachment: img(url),
      fromCustomer: true,
    );

    test('preview is newest 6 (3x2), newest first', () {
      final items = <InboxMediaItem>[for (var i = 0; i < 10; i++) item('u$i')];
      expect(profileMediaPreview(items).map((e) => e.url), <String>[
        'u9',
        'u8',
        'u7',
        'u6',
        'u5',
        'u4',
      ]);
      expect(
        profileMediaPreview(items.sublist(0, 2)).map((e) => e.url),
        <String>['u1', 'u0'],
      );
      expect(profileMediaPreview(const <InboxMediaItem>[]), isEmpty);
    });

    test('thumbnailUrl adds w=320 only for our /api/files', () {
      expect(
        thumbnailUrl('https://t.example/api/files?key=tenants%2Fx%2Fa.jpg'),
        'https://t.example/api/files?key=tenants%2Fx%2Fa.jpg&w=320',
      );
      // Existing w is replaced, signed params preserved.
      expect(
        thumbnailUrl('/api/files?key=k&w=640&exp=9&sig=abc'),
        '/api/files?key=k&w=320&exp=9&sig=abc',
      );
      // External provider CDN: unchanged (signed, CDN-sized).
      const fb = 'https://scontent.xx.fbcdn.net/v/photo.jpg?oh=zz&oe=11';
      expect(thumbnailUrl(fb), fb);
      expect(thumbnailUrl(''), '');
    });

    test('thumbCacheKey ignores exp/sig churn, keeps key + w', () {
      expect(
        thumbCacheKey('/api/files?key=k&w=320&exp=1&sig=a'),
        thumbCacheKey('/api/files?key=k&w=320&exp=2&sig=b'),
      );
      expect(
        thumbCacheKey('/api/files?key=k&w=320'),
        isNot(thumbCacheKey('/api/files?key=k&w=640')),
      );
    });
  });
}
