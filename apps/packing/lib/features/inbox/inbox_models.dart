/// EcoMate Inbox domain models (Phase 1 UI shell).
///
/// Phase 2 swaps [InboxSeedData] for the staging API/WS contract
/// (Rust `rust/crates/ecomate-api/src/inbox/mod.rs`:
/// `/api/inbox/conversations`, `.../{id}/messages`,
/// `/api/inbox/realtime-ticket`, Socket.IO namespace `/inbox`,
/// events `inbox.message|updated|typing|presence|read|reaction|
/// message-updated`). Models stay UI-shaped; DTO mapping lives in
/// the Phase 2 repository, never in widgets.
library;

/// The five Unified Inbox channels (Boss, 2026-12-04). Feature keys
/// in the Rust catalogue: `inbox_facebook`, `inbox_instagram`,
/// `inbox_whatsapp`, `inbox_tiktok`, `inbox_website_chat`, all
/// depending on `admin_unified_inbox`.
/// Signed-in staff member (seed identity; Phase 2 = session user).
abstract final class InboxMe {
  static const String name = 'Rahim';
}

enum InboxChannel { messenger, instagram, whatsapp, tiktok, website }

enum InboxPriority { normal, high, urgent }

enum InboxFolder { all, unread, mine, unassigned, waiting }

enum InboxMessageStatus { sending, sent, seen, failed }

class InboxConversation {
  const InboxConversation({
    required this.id,
    required this.customerName,
    required this.channel,
    required this.preview,
    required this.waitingMinutes,
    required this.unread,
    this.assigneeName,
    this.priority = InboxPriority.normal,
    this.resolved = false,
    this.typing = false,
    this.tags = const <String>[],
    this.phone = '',
    this.orderCount = 0,
    this.totalSpent = '',
    this.lastOrderLabel = '',
    this.note = '',
  });

  final String id;
  final String customerName;
  final InboxChannel channel;

  /// One-line last-message preview (server text, never localized).
  final String preview;

  /// Minutes since the customer last wrote and is still waiting.
  final int waitingMinutes;
  final int unread;

  /// Null = unassigned queue.
  final String? assigneeName;
  final InboxPriority priority;
  final bool resolved;
  final bool typing;
  final List<String> tags;

  // Customer-panel facts (seed now, API in Phase 2/3).
  final String phone;
  final int orderCount;
  final String totalSpent;
  final String lastOrderLabel;
  final String note;

  bool get isMine => assigneeName == InboxMe.name;

  InboxConversation copyWith({
    String? preview,
    int? waitingMinutes,
    int? unread,
    String? assigneeName,
    bool clearAssignee = false,
    InboxPriority? priority,
    bool? resolved,
    bool? typing,
    List<String>? tags,
    String? note,
  }) {
    return InboxConversation(
      id: id,
      customerName: customerName,
      channel: channel,
      preview: preview ?? this.preview,
      waitingMinutes: waitingMinutes ?? this.waitingMinutes,
      unread: unread ?? this.unread,
      assigneeName: clearAssignee ? null : (assigneeName ?? this.assigneeName),
      priority: priority ?? this.priority,
      resolved: resolved ?? this.resolved,
      typing: typing ?? this.typing,
      tags: tags ?? this.tags,
      phone: phone,
      orderCount: orderCount,
      totalSpent: totalSpent,
      lastOrderLabel: lastOrderLabel,
      note: note ?? this.note,
    );
  }
}

class InboxMessage {
  const InboxMessage({
    required this.id,
    required this.conversationId,
    required this.body,
    required this.fromCustomer,
    required this.timeLabel,
    this.status = InboxMessageStatus.sent,
    this.quote,
    this.reactions = const <String>[],
    this.isVoice = false,
    this.voiceSeconds = 0,
    this.isImage = false,
  });

  final String id;
  final String conversationId;
  final String body;
  final bool fromCustomer;

  /// Display time (seed label now; Phase 2 formats server time).
  final String timeLabel;
  final InboxMessageStatus status;

  /// Quoted message body, when this message replies to one.
  final String? quote;
  final List<String> reactions;
  final bool isVoice;
  final int voiceSeconds;
  final bool isImage;

  InboxMessage copyWith({InboxMessageStatus? status, List<String>? reactions}) {
    return InboxMessage(
      id: id,
      conversationId: conversationId,
      body: body,
      fromCustomer: fromCustomer,
      timeLabel: timeLabel,
      status: status ?? this.status,
      quote: quote,
      reactions: reactions ?? this.reactions,
      isVoice: isVoice,
      voiceSeconds: voiceSeconds,
      isImage: isImage,
    );
  }
}

/// Folder/channel filtering — pure, unit-tested, shared by the list
/// and the chip badge counts so counts can never disagree with rows.
abstract final class InboxFilter {
  static bool inFolder(InboxConversation c, InboxFolder folder) {
    if (c.resolved) return false;
    return switch (folder) {
      InboxFolder.all => true,
      InboxFolder.unread => c.unread > 0,
      InboxFolder.mine => c.isMine,
      InboxFolder.unassigned => c.assigneeName == null,
      // Waiting long = customer waiting 30+ minutes (work queue).
      InboxFolder.waiting => c.waitingMinutes >= 30,
    };
  }

  static List<InboxConversation> apply(
    List<InboxConversation> all, {
    required InboxFolder folder,
    InboxChannel? channel,
    String query = '',
  }) {
    final q = query.trim().toLowerCase();
    return all
        .where((c) {
          if (!inFolder(c, folder)) return false;
          if (channel != null && c.channel != channel) return false;
          if (q.isNotEmpty &&
              !c.customerName.toLowerCase().contains(q) &&
              !c.preview.toLowerCase().contains(q) &&
              !c.phone.contains(q)) {
            return false;
          }
          return true;
        })
        .toList(growable: false);
  }

  static int count(
    List<InboxConversation> all, {
    required InboxFolder folder,
    InboxChannel? channel,
  }) => apply(all, folder: folder, channel: channel).length;
}
