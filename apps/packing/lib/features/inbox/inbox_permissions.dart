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

enum InboxPermissionState { granted, limited, denied, permanentlyDenied }

/// Pure state-machine decision, unit-tested.
enum InboxPermissionAction { proceed, request, openSettings }

InboxPermissionAction permissionAction(InboxPermissionState state) =>
    switch (state) {
      InboxPermissionState.granted ||
      InboxPermissionState.limited => InboxPermissionAction.proceed,
      InboxPermissionState.denied => InboxPermissionAction.request,
      InboxPermissionState.permanentlyDenied =>
        InboxPermissionAction.openSettings,
    };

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
      return InboxPermissionState.denied;
    } on PlatformException {
      return InboxPermissionState.denied;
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
      return InboxPermissionState.denied;
    } on PlatformException {
      return InboxPermissionState.denied;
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
  /// permanentlyDenied -> false (caller offers settings + recheck).
  Future<bool> ensure(InboxPermission permission) async {
    var state = await check(permission);
    if (permissionAction(state) == InboxPermissionAction.request) {
      state = await request(permission);
    }
    return permissionAction(state) == InboxPermissionAction.proceed;
  }
}
