import 'package:material_ui/material_ui.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/tenant_api.dart';
import '../../../core/auth/auth_repository.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../../../shared/widgets/desktop_content.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/error_view.dart';

/// Lists the user's orgs (tenants). Tap one to set it active, resolve
/// its tenant host, persist both, and go to `/app`.
///
/// The same page is reused for switching organizations: when [isSwitching]
/// is true the header reads "Switch organization" and the back button is shown.
class OrgPickerPage extends StatefulWidget {
  const OrgPickerPage({
    super.key,
    required this.authRepository,
    required this.tenantApi,
    this.isSwitching = false,
  });

  final AuthRepository authRepository;
  final TenantApi tenantApi;

  /// True when opened from inside the app to switch organizations.
  final bool isSwitching;

  @override
  State<OrgPickerPage> createState() => _OrgPickerPageState();
}

class _OrgPickerPageState extends State<OrgPickerPage> {
  late Future<List<OrgItem>> _orgsFuture;
  String? _activatingId;

  @override
  void initState() {
    super.initState();
    _orgsFuture = widget.authRepository.listOrganizations();
  }

  void _reload() {
    if (_activatingId != null) return;
    setState(() => _orgsFuture = widget.authRepository.listOrganizations());
  }

  Future<void> _pick(OrgItem org) async {
    // One activation at a time: every tile disables while any org
    // is activating, so two taps cannot race set-active.
    if (_activatingId != null) return;
    setState(() => _activatingId = org.id);
    try {
      final host = await widget.tenantApi.resolveTenantHost(org.id);
      await widget.authRepository.setActiveOrganization(org, host: host.host);
      if (!mounted) return;
      Navigator.of(context).pushReplacementNamed('/app');
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.localizedMessage)));
    } finally {
      if (mounted) setState(() => _activatingId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final strings = context.strings;
    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.isSwitching ? strings.switchOrganization : strings.chooseYourOrganization,
        ),
        automaticallyImplyLeading: widget.isSwitching,
      ),
      body: SafeArea(
        child: FutureBuilder<List<OrgItem>>(
          future: _orgsFuture,
          builder: (context, snapshot) {
            if (snapshot.connectionState == ConnectionState.waiting) {
              return const Center(
                child: EcoMateLoader(size: EcoMateLoader.large),
              );
            }
            if (snapshot.hasError) {
              final error = snapshot.error;
              return ErrorView(
                message: error is ApiException
                    ? error.localizedMessage
                    : strings.couldNotLoadOrganizations,
                onRetry: _reload,
              );
            }
            final orgs = snapshot.data ?? const <OrgItem>[];
            if (orgs.isEmpty) {
              return EmptyState(message: strings.noOrganizationAssigned);
            }
            return ListView.separated(
              padding: EdgeInsets.fromLTRB(
                16 + desktopGutter(context),
                16,
                16 + desktopGutter(context),
                16,
              ),
              itemCount: orgs.length,
              separatorBuilder: (_, _) => const SizedBox(height: 8),
              itemBuilder: (context, index) {
                final org = orgs[index];
                final activating = _activatingId == org.id;
                return Card(
                  child: ListTile(
                    title: Text(org.name),
                    subtitle: Text(org.slug),
                    trailing: activating
                        ? const EcoMateLoader(size: EcoMateLoader.small)
                        : const Icon(Icons.chevron_right),
                    onTap: _activatingId != null ? null : () => _pick(org),
                  ),
                );
              },
            );
          },
        ),
      ),
    );
  }
}
