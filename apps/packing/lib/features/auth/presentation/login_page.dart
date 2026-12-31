import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/social_providers_api.dart';
import '../../../core/api/tenant_api.dart';
import '../../../core/auth/auth_repository.dart';
import '../../../core/auth/social_auth_service.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/l10n/locale_controller.dart';
import '../../../core/theme/design_tokens.dart';
import '../../../core/utils/app_version.dart';
import '../../../shared/widgets/app_button.dart';
import '../../../shared/widgets/app_text_field.dart';
import '../../../shared/widgets/language_switch.dart';
import 'auth_layout.dart';
import 'post_login.dart';
import 'social_sign_in.dart';

/// Which sign-in methods the tenant allows, from
/// `GET /system-settings/branding` → `login_methods`.
///
/// The exact key shape is not pinned in the repo mirror, so parsing is
/// defensive: `password` / `emailOtp` (or `email_otp`) / `default` (or
/// `defaultMethod`). Phone is parsed but NEVER shown — the server
/// forces `phoneOtp: false` until the SMS gateway is live.
class LoginMethods {
  const LoginMethods({
    this.password = true,
    this.emailOtp = true,
    this.defaultMethod = 'password',
  });

  factory LoginMethods.fromJson(Map<String, dynamic> json) {
    bool asBool(Object? value, bool fallback) {
      if (value is bool) return value;
      if (value is String) return value.toLowerCase() == 'true';
      return fallback;
    }

    final defaultMethod = json['default'] as String? ?? json['defaultMethod'] as String?;
    return LoginMethods(
      password: asBool(json['password'], true),
      emailOtp: asBool(json['emailOtp'] ?? json['email_otp'], true),
      defaultMethod: defaultMethod == 'emailOtp' ? 'emailOtp' : 'password',
    );
  }

  final bool password;
  final bool emailOtp;

  /// `'password'` or `'emailOtp'` — which method opens by default.
  final String defaultMethod;
}

enum _LoginStep { email, password, forgot }

/// Email-first login, mirroring the redesigned admin widget's behaviour:
/// one step at a time, minimal text, compact floating card, logo + name
/// inside the card, Terms/Privacy as footer text BELOW the card.
///
/// Only enabled methods show; the default method opens first. Phone OTP
/// is never shown.
class LoginPage extends StatefulWidget {
  const LoginPage({
    super.key,
    required this.authRepository,
    required this.tenantApi,
    this.loginMethods = const LoginMethods(),
    this.initialEmail,
    this.initialMessage,
    this.socialAuthService,
  });

  final AuthRepository authRepository;
  final TenantApi tenantApi;
  final LoginMethods loginMethods;

  /// Email to pre-fill (e.g. coming back from the OTP screen to fix a
  /// typo, or after a password reset) — survives a rebuild of this
  /// page, unlike the controller state of a previous instance.
  final String? initialEmail;

  /// Message shown on arrival (e.g. session expired at the gate).
  final String? initialMessage;

  /// Social sign-in (optional: null keeps the login email-only, e.g.
  /// in tests). When present, the enabled providers load once and
  /// render below the email step — configured only, never an error.
  final SocialAuthService? socialAuthService;

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  _LoginStep _step = _LoginStep.email;
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  final _newPasswordController = TextEditingController();
  bool _busy = false;
  String? _error;
  String? _progress;

  bool get _anyBusy => _busy || _socialBusy != null;
  List<SocialProviderId> _socialProviders = const [];
  SocialProviderId? _socialBusy;

  @override
  void initState() {
    super.initState();
    final initial = widget.initialEmail;
    if (initial != null && initial.isNotEmpty) {
      _emailController.text = initial;
    }
    _error = widget.initialMessage;
    _loadSocialProviders();
  }

  /// Enabled providers load once, in the background. A failed load
  /// yields an empty list — the social row simply stays hidden.
  Future<void> _loadSocialProviders() async {
    final service = widget.socialAuthService;
    if (service == null) return;
    final loaded = await service.loadProviders();
    if (mounted) {
      setState(() => _socialProviders = loaded.providers);
    }
  }

  Future<void> _signInWithSocial(SocialProviderId provider) async {
    final service = widget.socialAuthService;
    if (service == null || _anyBusy) return;
    setState(() {
      _socialBusy = provider;
      _error = null;
    });
    try {
      await service.signInWithProvider(provider);
      if (!mounted) return;
      await handlePostLogin(
        context,
        widget.authRepository,
        widget.tenantApi,
        onProgress: (message) {
          if (mounted) setState(() => _progress = message);
        },
      );
    } on SocialSignInCancelled {
      // The user backed out of the browser — stay on the login page
      // with no error text.
    } on ApiException catch (e) {
      setState(() => _error = e.localizedMessage);
    } finally {
      if (mounted) {
        setState(() {
          _socialBusy = null;
          _progress = null;
        });
      }
    }
  }

  @override
  void dispose() {
    _emailController.dispose();
    _passwordController.dispose();
    _newPasswordController.dispose();
    super.dispose();
  }

  String get _email => _emailController.text.trim();

  bool get _emailValid => _email.contains('@') && _email.length > 3;

  Future<void> _continueFromEmail() async {
    // Busy guard: Enter re-firing while a code send is in flight
    // must not send a second OTP (Build 11 duplicate-send bug).
    if (_anyBusy) return;
    if (!_emailValid) {
      setState(() => _error = LocaleController.instance.strings.enterValidEmail);
      return;
    }
    setState(() => _error = null);
    final methods = widget.loginMethods;
    if (!methods.password && methods.emailOtp) {
      await _sendCode();
      return;
    }
    if (methods.defaultMethod == 'emailOtp' && methods.emailOtp) {
      await _sendCode();
      return;
    }
    setState(() => _step = _LoginStep.password);
  }

  Future<void> _sendCode() async {
    if (_anyBusy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.authRepository.sendEmailOtp(_email);
      if (!mounted) return;
      Navigator.of(
        context,
      ).pushNamed('/otp', arguments: {'email': _email, 'mode': 'sign-in'});
    } on ApiException catch (e) {
      setState(() => _error = e.localizedMessage);
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _progress = null;
        });
      }
    }
  }

  Future<void> _signInWithPassword() async {
    if (_anyBusy) return;
    if (_passwordController.text.isEmpty) {
      setState(() => _error = LocaleController.instance.strings.enterYourPassword);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.authRepository.signInWithPassword(_email, _passwordController.text);
      if (!mounted) return;
      await handlePostLogin(
        context,
        widget.authRepository,
        widget.tenantApi,
        onProgress: (message) {
          if (mounted) setState(() => _progress = message);
        },
      );
    } on ApiException catch (e) {
      setState(() => _error = e.localizedMessage);
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _progress = null;
        });
      }
    }
  }

  Future<void> _sendResetCode() async {
    if (_anyBusy) return;
    if (_newPasswordController.text.length < 8) {
      setState(
        () => _error = LocaleController.instance.strings.newPasswordTooShort,
      );
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.authRepository.requestPasswordReset(_email);
      if (!mounted) return;
      Navigator.of(context).pushNamed(
        '/otp',
        arguments: {
          'email': _email,
          'mode': 'reset',
          'newPassword': _newPasswordController.text,
        },
      );
    } on ApiException catch (e) {
      setState(() => _error = e.localizedMessage);
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _progress = null;
        });
      }
    }
  }

  /// Back to the email step with the typed email kept and editable —
  /// e.g. a typo spotted on the password step. (The password step's
  /// email field is disabled, so without this the email could not be
  /// fixed without restarting the app.)
  void _changeEmail() {
    _passwordController.clear();
    _newPasswordController.clear();
    setState(() {
      _step = _LoginStep.email;
      _error = null;
    });
    // Returning to the email step re-checks the social providers: if
    // the first load failed on a slow connection, the Google button
    // gets another chance to appear instead of staying hidden.
    if (_socialProviders.isEmpty) _loadSocialProviders();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final strings = context.strings;
    final methods = widget.loginMethods;
    return Scaffold(
      body: AuthScrollLayout(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 400),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(DesignTokens.cardPadding),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _BrandHeader(),
                      const SizedBox(height: 16),
                      if (_step == _LoginStep.email) ...[
                            AppTextField(
                              controller: _emailController,
                              labelText: strings.email,
                              keyboardType: TextInputType.emailAddress,
                              textInputAction: TextInputAction.done,
                              autofocus: true,
                              onSubmitted: (_) => _continueFromEmail(),
                            ),
                            const SizedBox(height: 12),
                            AppButton(
                              label: strings.continueLabel,
                              loading: _busy,
                              onPressed: _continueFromEmail,
                            ),
                          ] else if (_step == _LoginStep.password) ...[
                            AppTextField(
                              controller: _emailController,
                              labelText: strings.email,
                              enabled: false,
                            ),
                            const SizedBox(height: 12),
                            AppTextField(
                              controller: _passwordController,
                              labelText: strings.password,
                              obscureText: true,
                              textInputAction: TextInputAction.done,
                              autofocus: true,
                              onSubmitted: (_) => _signInWithPassword(),
                            ),
                            const SizedBox(height: 12),
                            AppButton(
                              label: strings.signIn,
                              loading: _busy,
                              onPressed: _signInWithPassword,
                            ),
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 8,
                              alignment: WrapAlignment.spaceBetween,
                              children: [
                                if (methods.emailOtp)
                                  TextButton(
                                    onPressed: _busy ? null : _sendCode,
                                    child: Text(strings.useEmailCodeInstead),
                                  ),
                                TextButton(
                                  onPressed: _busy
                                      ? null
                                      : () => setState(() => _step = _LoginStep.forgot),
                                  child: Text(strings.forgotPassword),
                                ),
                              ],
                            ),
                            Align(
                              alignment: Alignment.center,
                              child: TextButton(
                                onPressed: _busy ? null : _changeEmail,
                                child: Text(strings.changeEmail),
                              ),
                            ),
                          ] else ...[
                            AppTextField(
                              controller: _emailController,
                              labelText: strings.email,
                              enabled: false,
                            ),
                            const SizedBox(height: 12),
                            AppTextField(
                              controller: _newPasswordController,
                              labelText: strings.newPassword,
                              obscureText: true,
                              textInputAction: TextInputAction.done,
                              autofocus: true,
                              onSubmitted: (_) => _sendResetCode(),
                            ),
                            const SizedBox(height: 12),
                            AppButton(
                              label: strings.sendCode,
                              loading: _busy,
                              onPressed: _sendResetCode,
                            ),
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 8,
                              alignment: WrapAlignment.spaceBetween,
                              children: [
                                TextButton(
                                  onPressed: _busy
                                      ? null
                                      : () => setState(() => _step = _LoginStep.password),
                                  child: Text(strings.backToSignIn),
                                ),
                                TextButton(
                                  onPressed: _busy ? null : _changeEmail,
                                  child: Text(strings.changeEmail),
                                ),
                              ],
                            ),
                          ],
                          if (_progress != null) ...[
                            const SizedBox(height: 8),
                            Text(
                              _progress!,
                              style: theme.textTheme.bodySmall,
                            ),
                          ],
                          if (_error != null) ...[
                            const SizedBox(height: 8),
                            Text(
                              _error!,
                              style: TextStyle(color: theme.colorScheme.error, fontSize: 13),
                            ),
                          ],
                          if (_socialProviders.isNotEmpty) ...[
                            const SizedBox(height: 16),
                            const _OrDivider(),
                            const SizedBox(height: 12),
                            SocialSignInRow(
                              providers: _socialProviders,
                              busyProvider: _socialBusy,
                              onSignIn: _signInWithSocial,
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  strings.termsNotice,
                  style: theme.textTheme.bodySmall,
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 8),
                Text(
                  AppVersion.label,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 12),
                const Center(child: LanguageSwitch()),
              ],
            ),
          ),
        );
      }
}

/// Logo + name INSIDE the card area (never above it).
///
/// The mark is the official V2 Polished three-leaf "E" from
/// brand/01_Main-Icon (blue on light, white on dark) — never a generic
/// icon and never a recoloured mark.
class _BrandHeader extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    return Row(
      mainAxisSize: MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        SvgPicture.asset(
          isDark
              ? 'assets/brand/ecomate_mark_white.svg'
              : 'assets/brand/ecomate_mark.svg',
          width: 36,
          height: 36,
          semanticsLabel: 'EcoMate',
        ),
        const SizedBox(width: 10),
        Text(
          'EcoMate',
          style: theme.textTheme.titleMedium?.copyWith(fontSize: 18),
        ),
      ],
    );
  }
}

/// "or" divider between the email flow and the social buttons.
class _OrDivider extends StatelessWidget {
  const _OrDivider();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      children: [
        const Expanded(child: Divider()),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Text(
            context.strings.orDivider,
            style: theme.textTheme.bodySmall,
          ),
        ),
        const Expanded(child: Divider()),
      ],
    );
  }
}
