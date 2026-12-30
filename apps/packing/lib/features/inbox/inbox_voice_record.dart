import 'package:flutter/services.dart'
    show MissingPluginException, PlatformException;
import 'package:record/record.dart';

/// Voice-note recorder start ladder (Boss 2026-12-29/30:
/// "Voice recording failed — try again" right after tapping
/// Allow on the mic permission dialog, still failing after the
/// mono-config fix).
///
/// Why a ladder instead of one config retried: the old code
/// retried the IDENTICAL config, so a device where that engine
/// cannot start failed twice and toasted. record_android's
/// default engine is the new advanced AudioRecord+MediaCodec
/// path (rebuilt in record_android 2.2.0); its own docs call
/// the legacy MediaRecorder path "stability oriented". A voice
/// note needs nothing advanced (AAC-LC .m4a, pause/resume and
/// amplitude all work on legacy), so legacy goes first, the
/// advanced engine is the fallback, and a low-rate legacy
/// config is the last resort for encoders that reject 44.1kHz.
///
/// manageBluetooth is off on every rung: the default (true)
/// makes start() wait for a Bluetooth SCO link (up to the
/// plugin's 2.5s timeout) and can route capture to a headset
/// mic; a voice note records fine on the phone mic and must
/// start the moment Allow is tapped.
List<RecordConfig> voiceRecordConfigs() => const <RecordConfig>[
  RecordConfig(
    encoder: AudioEncoder.aacLc,
    bitRate: 64000,
    sampleRate: 44100,
    numChannels: 1,
    androidConfig: AndroidRecordConfig(useLegacy: true, manageBluetooth: false),
  ),
  RecordConfig(
    encoder: AudioEncoder.aacLc,
    bitRate: 64000,
    sampleRate: 44100,
    numChannels: 1,
    androidConfig: AndroidRecordConfig(manageBluetooth: false),
  ),
  RecordConfig(
    encoder: AudioEncoder.aacLc,
    bitRate: 32000,
    sampleRate: 16000,
    numChannels: 1,
    androidConfig: AndroidRecordConfig(useLegacy: true, manageBluetooth: false),
  ),
];

/// Short truthful reason for the failure toast. The old toast
/// was generic, so neither Boss nor the log reader could tell
/// an encoder failure from a busy mic. Never invents a
/// permission claim: the native message is shown as-is.
String voiceFailureReason(Object error) {
  // Raw exception text never reaches the toast (Boss saw the
  // full MissingPluginException); it stays in the log. Only a
  // native PlatformException message is user-meaningful.
  if (error is MissingPluginException) return '';
  final raw = switch (error) {
    PlatformException(:final message, :final code) =>
      (message == null || message.trim().isEmpty) ? code : message.trim(),
    _ => '',
  };
  final oneLine = raw.replaceAll(RegExp(r'\s+'), ' ');
  if (oneLine.isEmpty) return '';
  return oneLine.length <= 90 ? oneLine : '${oneLine.substring(0, 90)}…';
}
