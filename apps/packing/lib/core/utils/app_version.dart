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
/// Build 7 = Packing UI v2 (dual entry: list-first prints at finish,
/// sticker-first does not + Reprint; full-screen real scanner; Home hub
/// with Orders + POS as upcoming module slots; full error handling).
/// Build 8 = foundation hardening: tenant-scoped offline outbox/cache,
/// explicit staging APP_ENV in CI, Windows title/min-size, web-safe
/// network error mapping, corrected production platform-api host.
/// Build 9 = online-first offline wiring: mutations attempt online
/// first and queue only on network failure (tenant-scoped outbox,
/// ordered replay, conflict surfacing); reads fall back to
/// stale-labelled cache only on connectivity failure.
/// Build 10 = desktop polish: pane leave-veto + resize-safe order
/// pane, single wedge listener in master-detail, compact desktop
/// scan area, max-width content, theme radius completion.
/// Build 11 = Home/My Hold open in the desktop pane, customer address
/// in the order pane, arrow-key queue nav, window frame restore,
/// close-with-pending-sync warning, full EN/BN dual language
/// (268 tests).
class AppVersion {
  const AppVersion._();

  static const String version = '1.0.5';
  static const int buildNumber = 11;

  /// `EcoMate v1.0.3 (Build 9)` — shown muted under the auth card.
  static const String label = 'EcoMate v$version (Build $buildNumber)';
}
