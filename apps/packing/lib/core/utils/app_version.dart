/// Build identity, shown on the login + OTP screens so a screenshot
/// proves which build is installed.
///
/// Bump BOTH this file and `pubspec.yaml` `version:` on every release
/// build — the CI workflow does not stamp a build number, so this
/// constant is the only build marker the app carries. (2026-11-30:
/// Build #3 and Build #4 were indistinguishable on device — same
/// `1.0.0+1`, no label anywhere — so a re-reported Build #3 bug could
/// not be told apart from a Build #4 regression.)
///
/// Build 5 = OTP body-token fallback (`{token, user}` shape) +
/// Change-email navigation + keyboard-safe auth layout.
class AppVersion {
  const AppVersion._();

  static const String version = '1.0.1';
  static const int buildNumber = 5;

  /// `EcoMate v1.0.1 (Build 5)` — shown muted under the auth card.
  static const String label = 'EcoMate v$version (Build $buildNumber)';
}
