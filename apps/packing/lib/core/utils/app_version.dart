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
/// Build 6 = history bare-list fix (backend returns a bare JSON list;
/// `ApiClient.request` only accepts objects, so the Packing screen
/// showed 'Unexpected response from .../api/packing/history') +
/// version bump so the label distinguishes this build from Build 5/6.
class AppVersion {
  const AppVersion._();

  static const String version = '1.0.1';
  static const int buildNumber = 6;

  /// `EcoMate v1.0.1 (Build 6)` — shown muted under the auth card.
  static const String label = 'EcoMate v$version (Build $buildNumber)';
}
