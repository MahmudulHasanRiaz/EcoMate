import 'package:ecomate_packing/features/update/app_update.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final info = AppUpdateInfo.parse({
    'buildNumber': 10001,
    'version': '1.0.9',
    'assets': {
      'EcoMate-Inbox-arm64.apk': 'https://x/arm64.apk',
      'EcoMate-Inbox-armeabi-v7a.apk': 'https://x/v7a.apk',
      'EcoMate-Inbox-Windows.zip': 'https://x/win.zip',
    },
  })!;

  test('parse + newer compare', () {
    expect(info.buildNumber, 10001);
    expect(info.isNewerThan(9901), isTrue);
    expect(info.isNewerThan(10001), isFalse);
    expect(AppUpdateInfo.parse({'buildNumber': 'x'}), isNull);
    expect(AppUpdateInfo.parse(null), isNull);
  });

  test('asset selection per platform and ABI', () {
    expect(
      info.assetUrl(platform: TargetPlatform.android, abi: 'arm64'),
      'https://x/arm64.apk',
    );
    expect(
      info.assetUrl(platform: TargetPlatform.android, abi: 'armeabi-v7a'),
      'https://x/v7a.apk',
    );
    expect(
      info.assetUrl(platform: TargetPlatform.windows),
      'https://x/win.zip',
    );
    expect(info.assetUrl(platform: TargetPlatform.macOS), isNull);
  });

  test('universal apk fallback', () {
    final universal = AppUpdateInfo.parse({
      'buildNumber': 2,
      'version': '1',
      'assets': {'EcoMate.apk': 'https://x/app.apk'},
    })!;
    expect(
      universal.assetUrl(platform: TargetPlatform.android, abi: 'x86_64'),
      'https://x/app.apk',
    );
  });
}
