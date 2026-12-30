import 'package:ecomate_packing/features/inbox/inbox_voice_record.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:record/record.dart';

void main() {
  group('voice record start ladder (Boss voice-failed after Allow)', () {
    test('legacy MediaRecorder first, advanced fallback, low-rate last', () {
      final configs = voiceRecordConfigs();
      expect(configs, hasLength(3));
      // Stability-oriented legacy engine first.
      expect(configs[0].androidConfig.useLegacy, isTrue);
      expect(configs[0].sampleRate, 44100);
      // Advanced engine is a real fallback, not the same retry.
      expect(configs[1].androidConfig.useLegacy, isFalse);
      // Last resort drops the sample rate encoders may reject.
      expect(configs[2].androidConfig.useLegacy, isTrue);
      expect(configs[2].sampleRate, 16000);
    });

    test('every rung is mono AAC-LC with no Bluetooth SCO wait', () {
      for (final config in voiceRecordConfigs()) {
        expect(config.encoder, AudioEncoder.aacLc);
        expect(config.numChannels, 1);
        expect(config.androidConfig.manageBluetooth, isFalse);
      }
    });

    test('failure reason is truthful and never invents permission', () {
      expect(
        voiceFailureReason(
          PlatformException(code: 'record', message: 'PCM reader failed'),
        ),
        'PCM reader failed',
      );
      expect(voiceFailureReason(PlatformException(code: 'record')), 'record');
      // Raw exceptions never reach the toast (Boss saw the full
      // MissingPluginException text); generic failure line only.
      expect(voiceFailureReason(StateError('did not start')), isEmpty);
      expect(
        voiceFailureReason(
          MissingPluginException(
            'No implementation found for method create on channel '
            'com.llfbandit.record/messages',
          ),
        ),
        isEmpty,
      );
      expect(voiceFailureReason(Exception('x' * 200)), isEmpty);
    });
  });
}
