import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/tenant_api.dart';
import '../../../core/auth/auth_repository.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/l10n/locale_controller.dart';
import '../../../core/theme/design_tokens.dart';
import '../../../core/utils/app_version.dart';
import '../../../shared/widgets/app_button.dart';
import '../../../shared/widgets/app_text_field.dart';
import 'auth_layout.dart';
import 'post_login.dart';

/// 6-digit code entry inside the auth flow.
///
/// - mode `'sign-in'`: verify via [AuthRepository.signInWithEmailOtp],
///   then the shared post-login flow.
/// - mode `'reset'`: verify via [AuthRepository.resetPassword] with the
///   new password, then back to login to sign in with it.
/// Resend has a 60s cooldown. Codes are 6 digits, valid 15 minutes.
/// "Change email" pops back to the login screen with the typed email
/// kept, so a typo does not force an app restart.
class OtpPage extends StatefulWidget {
  const OtpPage({
    super.key,
    required this.email,
    required this.mode,
    this.newPassword,
    required this.authRepository,
    required this.tenantApi,
  });

  /// The email the code was sent to.
  final String email;

  /// `'sign-in'` or `'reset'`.
  final String mode;

  /// New password for mode `'reset'`.
  final String? newPassword;

  final AuthRepository authRepository;
  final TenantApi tenantApi;

  @override
  State<OtpPage> createState() => _OtpPageState();
}

class _OtpPageState extends State<OtpPage> {
  final _codeController = TextEditingController();
  Timer? _timer;
  int _secondsLeft = 60;
  bool _busy = false;
  String? _error;
  String? _progress;

  bool get _isReset => widget.mode == 'reset';

  @override
  void initState() {
    super.initState();
    _startCooldown();
  }

  @override
  void dispose() {
    _timer?.cancel();
    _codeController.dispose();
    super.dispose();
  }

  void _startCooldown() {
    _timer?.cancel();
    setState(() => _secondsLeft = 60);
    _timer = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      if (_secondsLeft <= 1) {
        timer.cancel();
        setState(() => _secondsLeft = 0);
      } else {
        setState(() => _secondsLeft -= 1);
      }
    });
  }

  Future<void> _verify() async {
    // Busy guard: Enter re-firing must not verify twice.
    if (_busy) return;
    final code = _codeController.text.trim();
    if (code.length != 6) {
      setState(() => _error = LocaleController.instance.strings.enterSixDigitCode);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (_isReset) {
        await widget.authRepository.resetPassword(
          widget.email,
          code,
          widget.newPassword ?? '',
        );
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(LocaleController.instance.strings.passwordChanged),
          ),
        );
        Navigator.of(
          context,
        ).pushReplacementNamed('/login', arguments: {'email': widget.email});
        return;
      }
      await widget.authRepository.signInWithEmailOtp(widget.email, code);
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

  Future<void> _resend() async {
    if (_busy || _secondsLeft > 0) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (_isReset) {
        await widget.authRepository.requestPasswordReset(widget.email);
      } else {
        await widget.authRepository.sendEmailOtp(widget.email);
      }
      if (!mounted) return;
      _startCooldown();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(
        SnackBar(content: Text(LocaleController.instance.strings.newCodeSent)),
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

  /// Back to the login screen to fix the email (e.g. a typo) — a
  /// FRESH login page at the email step, with the typed email
  /// pre-filled and editable. A bare pop used to land on whatever
  /// step the login page was on — after "Use email code instead" that
  /// is the password step, whose email field is disabled, so a typo
  /// could not be fixed without restarting the app.
  void _changeEmail() {
    if (_busy) return;
    Navigator.of(context).pushReplacementNamed(
      '/login',
      arguments: {'email': widget.email},
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final strings = context.strings;
    return Scaffold(
      appBar: AppBar(
        title: Text(_isReset ? strings.resetPassword : strings.enterCode),
      ),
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
                      Text(
                        strings.codeSentTo(widget.email),
                        style: theme.textTheme.bodyMedium,
                      ),
                      const SizedBox(height: 16),
                      AppTextField(
                        controller: _codeController,
                        labelText: strings.code,
                        keyboardType: TextInputType.number,
                        textInputAction: TextInputAction.done,
                        autofocus: true,
                        maxLength: 6,
                        maxLengthEnforcement: MaxLengthEnforcement.enforced,
                        inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                        onSubmitted: (_) => _verify(),
                      ),
                      const SizedBox(height: 12),
                      AppButton(label: strings.verify, loading: _busy, onPressed: _verify),
                      const SizedBox(height: 8),
                      Align(
                        alignment: Alignment.centerRight,
                        child: TextButton(
                          onPressed: (_secondsLeft > 0 || _busy) ? null : _resend,
                          child: Text(
                            _secondsLeft > 0
                                ? strings.resendCodeIn(_secondsLeft)
                                : strings.resendCode,
                          ),
                        ),
                      ),
                      Align(
                        alignment: Alignment.center,
                        child: TextButton(
                          onPressed: _busy ? null : _changeEmail,
                          child: Text(strings.changeEmail),
                        ),
                      ),
                      if (_progress != null) ...[
                        const SizedBox(height: 8),
                        Text(_progress!, style: theme.textTheme.bodySmall),
                      ],
                      if (_error != null) ...[
                        const SizedBox(height: 8),
                        Text(
                          _error!,
                          style: TextStyle(color: theme.colorScheme.error, fontSize: 13),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
            const SizedBox(height: 12),
            Text(
              AppVersion.label,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}
