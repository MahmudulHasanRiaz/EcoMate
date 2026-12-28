import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart';

/// Native Android permission bridge (Boss round-5).
///
/// permission_handler/photo_manager plugin registration in the APK
/// was unverifiable (stale checked-in registrant + lockfile missing
/// the direct deps), and every plugin exception fell into a
/// denied/Allow/Open-settings loop even when Android settings showed
/// the permission granted. This talks straight to Android via
/// MainActivity's MethodChannel: granted -> proceed, denied ->
/// system dialog once, permanently denied -> app settings + recheck.
/// No plugin in the path, so registration can never break it.
enum InboxPermission { microphone, photos, camera }

/// [unknown] = the native channel itself failed (missing plugin /
/// platform exception). It is NOT a denial: coercing it to denied
/// was one masking path behind "granted in Settings, app says
/// denied" (Boss round-7). Callers fall back to the recorder /
/// picker prompt instead of showing a denied message.
enum InboxPermissionState {
  granted,
  limited,
  denied,
  permanentlyDenied,
  unknown,
}

/// Pure state-machine decision, unit-tested.
enum InboxPermissionAction { proceed, request, openSettings }

InboxPermissionAction permissionAction(InboxPermissionState state) =>
    switch (state) {
      InboxPermissionState.granted ||
      InboxPermissionState.limited => InboxPermissionAction.proceed,
      InboxPermissionState.denied => InboxPermissionAction.request,
      InboxPermissionState.permanentlyDenied =>
        InboxPermissionAction.openSettings,
      // Unknown: try the request path; the mic flow special-cases
      // it to the recorder fallback (see micDecision).
      InboxPermissionState.unknown => InboxPermissionAction.request,
    };

/// Mic gate decision (Boss round-7 root fix). On Android the
/// native channel (checkSelfPermission / requestPermissions in
/// MainActivity) is the ONLY authority:
/// - granted (incl. granted manually in Android Settings) ->
///   record straight, nothing else may veto it;
/// - denied / never asked (fresh install) -> the Android system
///   dialog directly, allow -> record;
/// - permanentlyDenied -> settings sheet, recheck on return;
/// - unknown (channel failure) -> recorder's own prompt fallback.
/// The old flow ran `AudioRecorder.hasPermission(request: true)`
/// AFTER native granted and coerced its false/exception to a
/// "permission denied" toast — the false-toast root.
enum MicDecision { record, requestSystemDialog, openSettings, recorderFallback }

MicDecision micDecision(InboxPermissionState state) => switch (state) {
  InboxPermissionState.granted ||
  InboxPermissionState.limited => MicDecision.record,
  InboxPermissionState.denied => MicDecision.requestSystemDialog,
  InboxPermissionState.permanentlyDenied => MicDecision.openSettings,
  InboxPermissionState.unknown => MicDecision.recorderFallback,
};

/// True only when the recorder plugin may decide the mic gate —
/// i.e. native state is unknown. A native grant is never vetoed.
bool micRecorderMayVeto(InboxPermissionState native) =>
    micDecision(native) == MicDecision.recorderFallback;

class InboxPermissions {
  const InboxPermissions();

  static const MethodChannel _channel = MethodChannel(
    'com.ecomate.ecomate_packing/permissions',
  );

  bool get _android => !kIsWeb && Platform.isAndroid;

  static InboxPermissionState _parse(Object? value) => switch (value) {
    'granted' => InboxPermissionState.granted,
    'limited' => InboxPermissionState.limited,
    'permanentlyDenied' => InboxPermissionState.permanentlyDenied,
    _ => InboxPermissionState.denied,
  };

  /// Current state without prompting. Non-Android: granted (desktop
  /// pickers/recorder handle their own OS prompts).
  Future<InboxPermissionState> check(InboxPermission permission) async {
    if (!_android) return InboxPermissionState.granted;
    try {
      return _parse(
        await _channel.invokeMethod<String>('check', permission.name),
      );
    } on MissingPluginException {
      return InboxPermissionState.unknown;
    } on PlatformException {
      return InboxPermissionState.unknown;
    }
  }

  /// Shows the system dialog (once per call) and returns the result.
  Future<InboxPermissionState> request(InboxPermission permission) async {
    if (!_android) return InboxPermissionState.granted;
    try {
      return _parse(
        await _channel.invokeMethod<String>('request', permission.name),
      );
    } on MissingPluginException {
      return InboxPermissionState.unknown;
    } on PlatformException {
      return InboxPermissionState.unknown;
    }
  }

  Future<void> openSettings() async {
    if (!_android) return;
    try {
      await _channel.invokeMethod<void>('openSettings');
    } on MissingPluginException {
      // Nothing else can open settings; caller rechecks state.
    } on PlatformException {
      // Same: caller rechecks and shows the rationale again.
    }
  }

  /// granted/limited -> true; denied -> one system dialog;
  /// permanentlyDenied/unknown -> false (caller offers settings
  /// + recheck, or its own fallback for unknown).
  Future<bool> ensure(InboxPermission permission) async {
    var state = await check(permission);
    if (permissionAction(state) == InboxPermissionAction.request) {
      state = await request(permission);
    }
    return permissionAction(state) == InboxPermissionAction.proceed;
  }
}
