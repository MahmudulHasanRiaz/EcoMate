/// Header attendance widget (Boss 2026-12-27): replaces the plain
/// "Live" pill when HR attendance applies to this staff member.
/// Fully server-state: `GET /hr/my/attendance/today` is the truth
/// (check-in on web admin shows here with the same timer; break
/// here shows on web), polled every 60 s like the web clock, on
/// app resume, and refetched after every action — never a
/// local-only timer state. The 1 s tick only advances the display
/// from the server's own seconds/timestamps between polls.
///
/// Gating (standing Boss rule): caller only mounts this when the
/// tenant package has `admin_hr`; the probe then hides it when
/// the user has no linked employee (404), app attendance is not
/// allowed (`appAllowed == false`), or the call fails — the
/// [fallback] (Live pill) shows instead. Never a fake clock.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/api/attendance_api.dart';
import '../../core/l10n/app_strings.dart';

enum AttendanceState { none, working, onBreak, checkedOut }

class AttendanceSnapshot {
  const AttendanceSnapshot({
    required this.state,
    required this.workedSeconds,
    required this.breakSeconds,
    required this.appAllowed,
    this.checkInAt,
    this.breakStartedAt,
    this.fetchedAt,
  });

  factory AttendanceSnapshot.fromJson(
    Map<String, dynamic> json, {
    DateTime? fetchedAt,
  }) {
    int seconds(Object? v) => v is num ? v.toInt() : 0;
    return AttendanceSnapshot(
      state: switch (json['state']) {
        'working' => AttendanceState.working,
        'on_break' => AttendanceState.onBreak,
        'checked_out' => AttendanceState.checkedOut,
        _ => AttendanceState.none,
      },
      workedSeconds: seconds(json['workedSeconds']),
      breakSeconds: seconds(json['breakSeconds']),
      appAllowed: json['appAllowed'] != false,
      checkInAt: DateTime.tryParse('${json['checkInAt'] ?? ''}'),
      breakStartedAt: DateTime.tryParse('${json['breakStartedAt'] ?? ''}'),
      fetchedAt: fetchedAt,
    );
  }

  final AttendanceState state;
  final int workedSeconds;
  final int breakSeconds;
  final bool appAllowed;
  final DateTime? checkInAt;
  final DateTime? breakStartedAt;
  final DateTime? fetchedAt;

  /// Worked seconds right now: server total at fetch, advanced
  /// locally only while the server says "working".
  int workedAt(DateTime now) {
    if (state != AttendanceState.working || fetchedAt == null) {
      return workedSeconds;
    }
    final delta = now.difference(fetchedAt!).inSeconds;
    return workedSeconds + (delta > 0 ? delta : 0);
  }

  /// Current break length right now (from server break start).
  int breakAt(DateTime now) {
    if (state != AttendanceState.onBreak) return breakSeconds;
    final started = breakStartedAt;
    if (started != null) {
      final delta = now.difference(started).inSeconds;
      if (delta >= 0) return delta;
    }
    if (fetchedAt == null) return breakSeconds;
    final delta = now.difference(fetchedAt!).inSeconds;
    return breakSeconds + (delta > 0 ? delta : 0);
  }
}

String formatClock(int totalSeconds) {
  final s = totalSeconds < 0 ? 0 : totalSeconds;
  final h = s ~/ 3600;
  final m = (s % 3600) ~/ 60;
  final sec = s % 60;
  String two(int v) => v.toString().padLeft(2, '0');
  return h > 0 ? '$h:${two(m)}:${two(sec)}' : '${two(m)}:${two(sec)}';
}

class AttendancePill extends StatefulWidget {
  const AttendancePill({
    super.key,
    required this.api,
    required this.fallback,
    this.live = true,
    this.pollInterval = const Duration(seconds: 60),
  });

  final AttendanceApi api;

  /// Shown until/unless attendance applies (the Live pill).
  final Widget fallback;

  /// Realtime connection state — dot colour only.
  final bool live;
  final Duration pollInterval;

  @override
  State<AttendancePill> createState() => _AttendancePillState();
}

class _AttendancePillState extends State<AttendancePill>
    with WidgetsBindingObserver {
  AttendanceSnapshot? _snapshot;
  bool _unavailable = false;
  bool _busy = false;
  Timer? _poll;
  Timer? _tick;
  final ValueNotifier<int> _tickCount = ValueNotifier<int>(0);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_refresh());
    _poll = Timer.periodic(widget.pollInterval, (_) => unawaited(_refresh()));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _poll?.cancel();
    _tick?.cancel();
    _tickCount.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Back from background / web check-in meanwhile: resync now.
    if (state == AppLifecycleState.resumed) unawaited(_refresh());
  }

  Future<void> _refresh() async {
    try {
      final json = await widget.api.today();
      if (!mounted) return;
      final snapshot = AttendanceSnapshot.fromJson(
        json,
        fetchedAt: DateTime.now(),
      );
      setState(() {
        _snapshot = snapshot;
        _unavailable = !snapshot.appAllowed;
      });
      _syncTicker(snapshot);
    } catch (_) {
      // No linked employee (404), no entitlement, offline at
      // probe: hide the clock, keep the Live pill. A later poll
      // can still surface it once the seam answers.
      if (mounted && _snapshot == null) {
        setState(() => _unavailable = true);
      }
    }
  }

  void _syncTicker(AttendanceSnapshot snapshot) {
    final ticking =
        snapshot.state == AttendanceState.working ||
        snapshot.state == AttendanceState.onBreak;
    if (ticking && _tick == null) {
      _tick = Timer.periodic(
        const Duration(seconds: 1),
        (_) => _tickCount.value++,
      );
    } else if (!ticking) {
      _tick?.cancel();
      _tick = null;
    }
  }

  Future<void> _act(Future<Map<String, dynamic>> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
      await _refresh();
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(context.strings.attendanceFailed)),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final snapshot = _snapshot;
    if (_unavailable || snapshot == null) return widget.fallback;
    final strings = context.strings;
    final theme = Theme.of(context);
    return ValueListenableBuilder<int>(
      valueListenable: _tickCount,
      builder: (context, _, _) {
        final now = DateTime.now();
        final (label, color) = switch (snapshot.state) {
          AttendanceState.none => (
            strings.attendanceCheckIn,
            theme.colorScheme.primary,
          ),
          AttendanceState.working => (
            strings.digits(formatClock(snapshot.workedAt(now))),
            Colors.green.shade700,
          ),
          AttendanceState.onBreak => (
            '${strings.attendanceOnBreak} · '
                '${strings.digits(formatClock(snapshot.breakAt(now)))}',
            Colors.amber.shade800,
          ),
          AttendanceState.checkedOut => (
            strings.attendanceCheckedOut,
            theme.colorScheme.onSurfaceVariant,
          ),
        };
        return Material(
          color: color.withValues(alpha: 0.12),
          borderRadius: BorderRadius.circular(999),
          child: InkWell(
            borderRadius: BorderRadius.circular(999),
            onTap: _busy ? null : () => _sheet(snapshot),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(
                    Icons.circle,
                    size: 8,
                    color: widget.live ? color : theme.colorScheme.error,
                  ),
                  const SizedBox(width: 6),
                  Text(
                    label,
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w700,
                      color: color,
                      fontFeatures: const <FontFeature>[
                        FontFeature.tabularFigures(),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  void _sheet(AttendanceSnapshot snapshot) {
    final strings = context.strings;
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (sheetContext) {
        final theme = Theme.of(sheetContext);
        Widget action(
          String label,
          IconData icon,
          Future<Map<String, dynamic>> Function() run, {
          bool primary = false,
        }) {
          return Expanded(
            child: primary
                ? FilledButton.icon(
                    onPressed: () {
                      Navigator.of(sheetContext).pop();
                      unawaited(_act(run));
                    },
                    icon: Icon(icon, size: 18),
                    label: Text(label),
                  )
                : OutlinedButton.icon(
                    onPressed: () {
                      Navigator.of(sheetContext).pop();
                      unawaited(_act(run));
                    },
                    icon: Icon(icon, size: 18),
                    label: Text(label),
                  ),
          );
        }

        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  strings.attendanceTitle,
                  style: const TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 6),
                ValueListenableBuilder<int>(
                  valueListenable: _tickCount,
                  builder: (context, _, _) {
                    final now = DateTime.now();
                    return Text(
                      '${strings.attendanceWorked}: '
                      '${strings.digits(formatClock(snapshot.workedAt(now)))}'
                      '${snapshot.state == AttendanceState.onBreak ? ' · ${strings.attendanceOnBreak} ${strings.digits(formatClock(snapshot.breakAt(now)))}' : ''}',
                      style: TextStyle(
                        fontSize: 14,
                        color: theme.colorScheme.onSurfaceVariant,
                        fontFeatures: const <FontFeature>[
                          FontFeature.tabularFigures(),
                        ],
                      ),
                    );
                  },
                ),
                const SizedBox(height: 16),
                Row(
                  children: switch (snapshot.state) {
                    AttendanceState.none => <Widget>[
                      action(
                        strings.attendanceCheckIn,
                        Icons.login,
                        widget.api.checkIn,
                        primary: true,
                      ),
                    ],
                    AttendanceState.working => <Widget>[
                      action(
                        strings.attendanceBreak,
                        Icons.coffee_outlined,
                        widget.api.breakStart,
                      ),
                      const SizedBox(width: 10),
                      action(
                        strings.attendanceCheckOut,
                        Icons.logout,
                        widget.api.checkOut,
                        primary: true,
                      ),
                    ],
                    AttendanceState.onBreak => <Widget>[
                      action(
                        strings.attendanceResume,
                        Icons.play_arrow,
                        widget.api.breakEnd,
                        primary: true,
                      ),
                    ],
                    AttendanceState.checkedOut => <Widget>[
                      Expanded(
                        child: Text(
                          strings.attendanceCheckedOut,
                          style: TextStyle(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
