/// EcoChat action permissions — pure logic, no widgets.
///
/// Module entry (module_registry) opens Inbox for view / create /
/// edit / assign. Sending is narrower: only `create_inbox` or
/// `edit_inbox` may compose/send. A view-only (or assign-only)
/// user reads the thread with no composer — never a composer
/// that fails on send (EcoChat lane C).
library;

/// Whether [permissions] may compose/send in EcoChat.
/// Null means unknown (seed/test mode, no gate wired): sending
/// stays enabled there so previews keep working; the real app
/// always passes the gate's effective keys.
bool inboxCanSend(Set<String>? permissions) {
  if (permissions == null) return true;
  return permissions.contains('create_inbox') ||
      permissions.contains('edit_inbox');
}

/// Whether the performance report entry shows (Boss 2027-01-01):
/// EVERY staff member with view_inbox sees it — owner/admin get
/// the whole team, each other staff member gets their OWN
/// response analytics in their own inbox to self-monitor
/// (backend scope-enforced). Hidden without view_inbox — never
/// a locked row. Null permissions = unknown, hide; a customer
/// role never sees it.
bool inboxCanViewStaffPerformance(Set<String>? permissions, String? role) {
  if (permissions == null || !permissions.contains('view_inbox')) {
    return false;
  }
  return role != 'customer';
}

/// Whether the viewer sees the whole team (owner/admin) rather
/// than only their own analytics.
bool inboxCanViewTeamPerformance(String? role) =>
    role == 'owner' || role == 'admin' || role == 'superadmin';
