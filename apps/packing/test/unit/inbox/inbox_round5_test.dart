import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_permissions.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';

InboxMessage _msg(String status, {String? external}) =>
    messageFromJson(<String, dynamic>{
      'id': 'm1',
      'conversationId': 'c1',
      'direction': 'OUTBOUND',
      'body': 'hi',
      'status': status,
      if (external != null) 'externalMessageId': external,
    });

void main() {
  group('round5 truthful send status (no fake double tick)', () {
    test('QUEUED/unknown = sending, SENT = sent, DELIVERED/READ own', () {
      expect(_msg('QUEUED').status, InboxMessageStatus.sending);
      expect(_msg('').status, InboxMessageStatus.sending);
      expect(_msg('WHATEVER').status, InboxMessageStatus.sending);
      expect(_msg('SENT').status, InboxMessageStatus.sent);
      expect(_msg('DELIVERED').status, InboxMessageStatus.delivered);
      expect(_msg('READ').status, InboxMessageStatus.seen);
      expect(_msg('FAILED').status, InboxMessageStatus.failed);
      // Provider id proves acceptance even if status lagged.
      expect(
        _msg('QUEUED', external: 'mid.123').status,
        InboxMessageStatus.sent,
      );
    });

    test('FAILED carries lastError; metadata attachment parses', () {
      final voice = messageFromJson(<String, dynamic>{
        'id': 'm2',
        'conversationId': 'c1',
        'direction': 'INBOUND',
        'body': '',
        'status': 'FAILED',
        'lastError': '24h window closed',
        'metadata': <String, dynamic>{
          'clientMessageId': 'app-1',
          'attachment': <String, dynamic>{
            'kind': 'voice',
            'url': '/api/files?key=v.m4a',
            'durationSeconds': 7,
          },
        },
      });
      expect(voice.status, InboxMessageStatus.failed);
      expect(voice.lastError, '24h window closed');
      expect(voice.isVoice, isTrue);
      expect(voice.voiceSeconds, 7);
      expect(voice.clientMessageId, 'app-1');
    });

    test('stale QUEUED delta never shadows FAILED/SENT', () {
      final failed = _msg('FAILED');
      final merged = applyMessageDelta(<InboxMessage>[failed], _msg('QUEUED'));
      expect(merged.single.status, InboxMessageStatus.failed);
      final sent = _msg('SENT');
      expect(
        applyMessageDelta(<InboxMessage>[sent], _msg('QUEUED')).single.status,
        InboxMessageStatus.sent,
      );
      // Forward progress still applies.
      expect(
        applyMessageDelta(<InboxMessage>[_msg('QUEUED')], _msg('FAILED'))
            .single
            .status,
        InboxMessageStatus.failed,
      );
    });

    test('read watermark never marks queued/failed as seen', () {
      final at = DateTime.utc(2026, 12, 28, 12);
      InboxMessage atTime(InboxMessageStatus s) => InboxMessage(
        id: 'x',
        conversationId: 'c1',
        body: 'hi',
        fromCustomer: false,
        timeLabel: '',
        status: s,
        createdAt: at,
      );
      final out = applyReadWatermark(
        <InboxMessage>[
          atTime(InboxMessageStatus.sending),
          atTime(InboxMessageStatus.failed),
          atTime(InboxMessageStatus.sent),
        ],
        '2026-12-28T13:00:00Z',
      );
      expect(out[0].status, InboxMessageStatus.sending);
      expect(out[1].status, InboxMessageStatus.failed);
      expect(out[2].status, InboxMessageStatus.seen);
    });
  });

  group('round5 permission state machine (no Allow loop)', () {
    test('granted/limited proceed, denied requests, permanent settings', () {
      expect(
        permissionAction(InboxPermissionState.granted),
        InboxPermissionAction.proceed,
      );
      expect(
        permissionAction(InboxPermissionState.limited),
        InboxPermissionAction.proceed,
      );
      expect(
        permissionAction(InboxPermissionState.denied),
        InboxPermissionAction.request,
      );
      expect(
        permissionAction(InboxPermissionState.permanentlyDenied),
        InboxPermissionAction.openSettings,
      );
    });
  });

  group('round5 upload payload shape', () {
    test('attachmentFromUpload maps document->file, keeps mediaId', () {
      final a = attachmentFromUpload(
        <String, dynamic>{
          'kind': 'document',
          'url': '/api/files?key=a.pdf',
          'filename': 'a.pdf',
          'size': 123,
          'mimeType': 'application/pdf',
          'mediaId': 'media-1',
        },
        fallbackMimeType: 'application/pdf',
        fallbackName: 'a.pdf',
        fallbackSize: 123,
      );
      expect(a?.kind, 'file');
      expect(a?.mediaId, 'media-1');
      expect(a?.toJson()['url'], '/api/files?key=a.pdf');
    });
  });
}
