import 'dart:io';

import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/features/inbox/inbox_background_send.dart';
import 'package:ecomate_packing/features/inbox/inbox_send_outbox.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('inbox send outbox (background send survives leaving the app)', () {
    test('pending send round-trips through JSON with its upload file', () {
      const pending = PendingInboxSend(
        orgKey: 'org-1',
        conversationId: 'conv-1',
        clientMessageId: 'app-123',
        body: 'caption',
        internalNote: false,
        replyToMessageId: 'msg-9',
        attachment: <String, dynamic>{
          'kind': 'voice',
          'url': '/api/files?key=v',
        },
        uploadFilePath: '/tmp/voice.m4a',
        uploadFilename: 'voice.m4a',
        uploadMimeType: 'audio/x-m4a',
        uploadDurationSeconds: 12,
        createdAtMs: 1000,
        attempts: 2,
      );
      final restored = PendingInboxSend.fromJson(pending.toJson());
      expect(restored, isNotNull);
      expect(restored!.orgKey, 'org-1');
      expect(restored.conversationId, 'conv-1');
      expect(restored.clientMessageId, 'app-123');
      expect(restored.body, 'caption');
      expect(restored.replyToMessageId, 'msg-9');
      expect(restored.attachment?['kind'], 'voice');
      expect(restored.uploadFilePath, '/tmp/voice.m4a');
      expect(restored.uploadDurationSeconds, 12);
      expect(restored.attempts, 2);
      // Malformed rows are dropped, never crash the retry loop.
      expect(PendingInboxSend.fromJson(const <String, dynamic>{}), isNull);
    });

    test('store persists per org and removes only the settled entry', () async {
      final dir = await Directory.systemTemp.createTemp('inbox-outbox-test');
      addTearDown(() => dir.delete(recursive: true));
      final store = InboxSendOutbox(directoryProvider: () async => dir);
      PendingInboxSend entry(String org, String id) => PendingInboxSend(
        orgKey: org,
        conversationId: 'conv-$id',
        clientMessageId: id,
        body: 'hi $id',
        createdAtMs: 1,
      );
      await store.upsert(entry('org-a', 'app-1'));
      await store.upsert(entry('org-a', 'app-2'));
      await store.upsert(entry('org-b', 'app-3'));
      // Upsert by clientMessageId replaces, never duplicates.
      await store.upsert(entry('org-a', 'app-1').copyWith(attempts: 3));

      final a = await store.load('org-a');
      expect(a.map((e) => e.clientMessageId), <String>['app-1', 'app-2']);
      expect(a.first.attempts, 3);
      expect((await store.load('org-b')).single.clientMessageId, 'app-3');

      await store.remove('org-a', 'app-1');
      expect((await store.load('org-a')).single.clientMessageId, 'app-2');
      // Another org's entry is untouched by the removal.
      expect((await store.load('org-b')).single.clientMessageId, 'app-3');
    });

    test('network/server failures retry, terminal rejections do not', () {
      expect(isRetryableInboxSendError(const OfflineException()), isTrue);
      expect(
        isRetryableInboxSendError(const ServerException('x', 503)),
        isTrue,
      );
      expect(
        isRetryableInboxSendError(const ApiException('slow', statusCode: 429)),
        isTrue,
      );
      expect(
        isRetryableInboxSendError(const ApiException('slow', statusCode: 408)),
        isTrue,
      );
      expect(
        isRetryableInboxSendError(const ValidationException('bad', 400)),
        isFalse,
      );
      expect(isRetryableInboxSendError(const ForbiddenException()), isFalse);
      expect(isRetryableInboxSendError(const NotFoundException()), isFalse);
    });

    test('retry backoff grows and caps (no battery-burning loop)', () {
      expect(inboxSendBackoff(0), const Duration(seconds: 2));
      expect(inboxSendBackoff(1), const Duration(seconds: 5));
      expect(inboxSendBackoff(3), const Duration(seconds: 20));
      expect(inboxSendBackoff(99), const Duration(seconds: 60));
    });
  });

  group('background link state (leaving the app is not "offline")', () {
    test('disconnect while backgrounded shows reconnecting, not offline', () {
      expect(
        inboxLinkStateOnDisconnect(appResumed: false),
        InboxLinkState.reconnecting,
      );
      expect(
        inboxLinkStateOnDisconnect(appResumed: true),
        InboxLinkState.offline,
      );
    });

    test('resume forces a fresh socket only when it may be half-open', () {
      expect(
        inboxReconnectAction(
          connected: true,
          backgroundDuration: const Duration(seconds: 3),
        ),
        InboxReconnectAction.none,
      );
      expect(
        inboxReconnectAction(
          connected: true,
          backgroundDuration: const Duration(minutes: 2),
        ),
        InboxReconnectAction.forceReconnect,
      );
      expect(
        inboxReconnectAction(
          connected: false,
          backgroundDuration: Duration.zero,
        ),
        InboxReconnectAction.connect,
      );
    });
  });
}
