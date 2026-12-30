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

/// Whether the staff-performance report entry shows: owner/admin
/// checking the team, with view_inbox. Hidden otherwise — never a
/// locked row (Boss rule). Null permissions/role = unknown, hide.
bool inboxCanViewStaffPerformance(Set<String>? permissions, String? role) {
  if (permissions == null || !permissions.contains('view_inbox')) {
    return false;
  }
  return role == 'owner' || role == 'admin' || role == 'superadmin';
}
