/// Staff self-service attendance (HR) — same backend state the web
/// admin clock uses, so check-in/break on web shows here with the
/// same running timer and vice versa (Boss 2026-12-27). Census
/// (feat/rust-backend): `GET /api/hr/my/attendance/today` returns
/// `{state: none|before_work|working|on_break|checked_out,
/// checkInAt?, breakStartedAt?, checkOutAt?, workedSeconds,
/// breakSeconds, appAllowed, appBlockedReason?}`; actions are
/// empty-body POSTs `check-in|break/start|break/end|check-out`
/// under `/api/hr/my/attendance/`. Guard: feature `admin_hr`,
/// role superadmin/admin/employee/cashier, NO permission key;
/// linked employee resolved server-side (404 when unlinked).
/// Tenant session cookie — the same auth the app already sends.
library;

import '../../app/app_config.dart';
import '../auth/session_store.dart';
import 'api_client.dart';
import 'api_exceptions.dart';

abstract class AttendanceApi {
  Future<Map<String, dynamic>> today();
  Future<Map<String, dynamic>> checkIn();
  Future<Map<String, dynamic>> breakStart();
  Future<Map<String, dynamic>> breakEnd();
  Future<Map<String, dynamic>> checkOut();
}

class HttpAttendanceApi implements AttendanceApi {
  HttpAttendanceApi({required this.apiClient, required this.sessionStore});

  final ApiClient apiClient;
  final SessionStore sessionStore;

  Future<Map<String, dynamic>> _call(String method, String path) async {
    final org = await sessionStore.getActiveOrg();
    final host = AppConfig.selectTenantApiHost(
      slug: org?.slug ?? '',
      returnedHost: org?.host ?? '',
    );
    if (host.isEmpty) {
      throw const ApiException(
        'No active organization selected. Pick an organization first.',
      );
    }
    final origin = host.startsWith('http') ? host : 'https://$host';
    return apiClient.request(
      method: method,
      uri: Uri.parse('$origin/api$path'),
      origin: origin,
      body: method == 'POST' ? const <String, dynamic>{} : null,
    );
  }

  @override
  Future<Map<String, dynamic>> today() =>
      _call('GET', '/hr/my/attendance/today');

  @override
  Future<Map<String, dynamic>> checkIn() =>
      _call('POST', '/hr/my/attendance/check-in');

  @override
  Future<Map<String, dynamic>> breakStart() =>
      _call('POST', '/hr/my/attendance/break/start');

  @override
  Future<Map<String, dynamic>> breakEnd() =>
      _call('POST', '/hr/my/attendance/break/end');

  @override
  Future<Map<String, dynamic>> checkOut() =>
      _call('POST', '/hr/my/attendance/check-out');
}
