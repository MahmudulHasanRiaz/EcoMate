import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../app/app_config.dart';

/// Social providers, in canonical display order. Only configured
/// providers ever render — the UI is always built, unconfigured
/// providers hide at runtime (Boss's never-skip rule).
enum SocialProviderId {
  google,
  github,
  facebook;

  String get label => switch (this) {
    google => 'Google',
    github => 'GitHub',
    facebook => 'Facebook',
  };

  /// Provider mark asset. GitHub ships in two inks: near-black on
  /// light surfaces, white on dark.
  String asset({required bool isDark}) => switch (this) {
    google => 'assets/social/provider_google.svg',
    github => isDark
        ? 'assets/social/provider_github_white.svg'
        : 'assets/social/provider_github.svg',
    facebook => 'assets/social/provider_facebook.svg',
  };

  static SocialProviderId? fromId(String id) => switch (id) {
    'google' => google,
    'github' => github,
    'facebook' => facebook,
    _ => null,
  };

  /// Canonical order (google, github, facebook), de-duplicated,
  /// unknown ids dropped.
  static List<SocialProviderId> parseList(Object? value) {
    if (value is! List) return const [];
    final seen = <SocialProviderId>{};
    final out = <SocialProviderId>[];
    for (final raw in value) {
      if (raw is! String) continue;
      final id = fromId(raw);
      if (id != null && seen.add(id)) out.add(id);
    }
    out.sort((a, b) => a.index.compareTo(b.index));
    return out;
  }
}

/// The enabled providers + central auth host, from the platform public
/// endpoint (`GET {consoleHost}/api/public/oauth-providers`) — the same
/// source the console login uses. Provider ids + public host only,
/// never secrets.
class SocialProvidersResult {
  const SocialProvidersResult({
    required this.providers,
    required this.centralAuthHost,
    this.loaded = true,
  });

  final List<SocialProviderId> providers;
  final String centralAuthHost;

  /// False when the fetch itself failed (offline / timeout / non-200 /
  /// malformed): [providers] is empty because nothing is KNOWN, not
  /// because nothing is configured. Callers must retry a not-loaded
  /// result instead of caching it — caching it hid the Google button
  /// for the whole app session on phones whose first fetch was slow
  /// (Boss report, build 11301).
  final bool loaded;
}

/// Fetches the enabled social providers. Fail-closed for display: ANY
/// failure (offline, non-200, malformed body) yields an empty provider
/// list, so the login page simply shows no social row — never an
/// error. The failure is marked [SocialProvidersResult.loaded] false
/// so the caller retries instead of treating it as "none configured".
class SocialProvidersApi {
  SocialProvidersApi({http.Client? client, String? consoleHost})
    : _client = client ?? http.Client(),
      _consoleHost = consoleHost ?? AppConfig.consoleHost;

  final http.Client _client;
  final String _consoleHost;

  Future<SocialProvidersResult> fetchProviders() async {
    try {
      final uri = Uri.parse(_consoleHost).resolve('api/public/oauth-providers');
      final response = await _client
          .get(uri, headers: {'Accept': 'application/json'})
          .timeout(const Duration(seconds: 15));
      if (response.statusCode != 200) return _empty();
      final body = jsonDecode(response.body);
      if (body is! Map<String, dynamic>) return _empty();
      final host = body['centralAuthHost'];
      return SocialProvidersResult(
        providers: SocialProviderId.parseList(body['providers']),
        centralAuthHost: host is String && host.isNotEmpty
            ? host
            : AppConfig.authHost,
      );
    } catch (_) {
      return _empty();
    }
  }

  SocialProvidersResult _empty() => const SocialProvidersResult(
    providers: [],
    centralAuthHost: '',
    loaded: false,
  );
}
