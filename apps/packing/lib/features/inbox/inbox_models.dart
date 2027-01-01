/// EcoMate Inbox domain models.
///
/// Phase 2 wires the staging API/WS contract (Rust
/// `rust/crates/ecomate-api/src/inbox/mod.rs`:
/// `/api/inbox/conversations`, `.../{id}/messages`,
/// `/api/inbox/realtime-ticket`, Socket.IO namespace `/inbox`,
/// events `inbox.message|updated|typing|presence|read|reaction|
/// message-updated|viewer-request|viewer-evicted`). Models stay
/// UI-shaped; DTO mapping lives in `inbox_repository.dart`, never
/// in widgets. Seed data remains test-only.
library;

/// The five Unified Inbox channels (Boss, 2026-12-04). Feature keys
/// in the Rust catalogue: `inbox_facebook`, `inbox_instagram`,
/// `inbox_whatsapp`, `inbox_tiktok`, `inbox_website_chat`, all
/// depending on `admin_unified_inbox`.
/// Signed-in staff identity. Phase 2: the real session user id
/// (Better Auth `/get-session`) is injected into the page; the seed
/// name only labels test fixtures.
abstract final class InboxMe {
  static const String name = 'Rahim';
}

enum InboxChannel { messenger, instagram, whatsapp, tiktok, website }

enum InboxPriority { normal, high, urgent }

enum InboxFolder { all, unread, mine, unassigned, waiting }

/// Work-queue quick toggles that COMBINE (Boss 2026-12-27 staff
/// purposes: Mine+Unread, Unassigned+WhatsApp, Waiting+Mine).
/// Mine/Unassigned are one assignee dimension (mutually
/// exclusive); Unread and Waiting stack on top. All = none on.
class InboxQueueToggles {
  const InboxQueueToggles({
    this.unread = false,
    this.mine = false,
    this.unassigned = false,
    this.waiting = false,
  });

  final bool unread;
  final bool mine;
  final bool unassigned;
  final bool waiting;

  bool get isAll => !unread && !mine && !unassigned && !waiting;

  InboxQueueToggles copyWith({
    bool? unread,
    bool? mine,
    bool? unassigned,
    bool? waiting,
  }) {
    var nextMine = mine ?? this.mine;
    var nextUnassigned = unassigned ?? this.unassigned;
    // One assignee dimension: turning one on turns the other off.
    if (mine == true) nextUnassigned = false;
    if (unassigned == true) nextMine = false;
    return InboxQueueToggles(
      unread: unread ?? this.unread,
      mine: nextMine,
      unassigned: nextUnassigned,
      waiting: waiting ?? this.waiting,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is InboxQueueToggles &&
      other.unread == unread &&
      other.mine == mine &&
      other.unassigned == unassigned &&
      other.waiting == waiting;

  @override
  int get hashCode => Object.hash(unread, mine, unassigned, waiting);
}

/// Truthful delivery state (web messageStatusLabel parity, Boss
/// 2026-12-16/28): sending = QUEUED/not yet provider-accepted
/// (clock), sent = provider accepted (single tick), delivered =
/// double tick, seen = blue double tick, failed = retry.
enum InboxMessageStatus { sending, sent, delivered, seen, failed }

/// Customer-experienced response times for one conversation
/// (backend `responseTime`): each customer burst -> first human
/// reply. Powers the minimal list avg badge + the low-priority
/// profile response section (Boss 2027-01-01).
class InboxResponseStats {
  const InboxResponseStats({
    required this.count,
    required this.averageMs,
    required this.fastestMs,
    required this.slowestMs,
    required this.firstMs,
    this.pendingMs,
  });

  final int count;
  final int averageMs;
  final int fastestMs;
  final int slowestMs;

  /// First reply wait this customer ever had here.
  final int firstMs;
  final int? pendingMs;

  bool get hasReplies => count > 0;
}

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
    this.assigneeId,
    this.assigneeEmail,
    this.assigneeImageUrl,
    this.status = 'OPEN',
    this.accountName = '',
    this.customerReadThroughAt,
    this.lastMessageAt,
    this.entityName = '',
    this.entityUsername = '',
    this.entityPhone = '',
    this.avatarUrl,
    this.customerProfilePictureUrl,
    this.customerAvatarSeed,
    this.messagingWindow = 'none',
    this.lastInboundAt,
    this.customerId,
    this.summary,
    this.responseStats,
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

  /// Server assignee user id (Rust `assignedToUserId`); the row
  /// carries no assignee name, so the UI shows a generic marker
  /// unless this is the signed-in user.
  final String? assigneeId;

  /// Assignee email / manual photo when the payload carries them
  /// (StaffAvatar: manual -> Gravatar -> initials, web parity).
  final String? assigneeEmail;
  final String? assigneeImageUrl;

  /// OPEN / PENDING / RESOLVED (server truth).
  final String status;

  /// Connected account display name (`accountName`), when reported.
  final String accountName;

  /// Customer read watermark ISO time, when reported.
  final String? customerReadThroughAt;

  /// Last message time (server `lastMessageAt`), for the row clock.
  final DateTime? lastMessageAt;

  /// Source identity (web ChannelIdentityBadge parity):
  /// sales-channel entity name/username/phone — for Website Live
  /// Chat this is WHICH website; for Messenger/IG the Page/account.
  final String entityName;
  final String entityUsername;
  final String entityPhone;

  /// Customer real profile picture (Messenger/Instagram
  /// profile_pic, TikTok avatar, Live Chat photo/Gravatar —
  /// backend lane storing + refetching on expiry). Null/absent
  /// (WhatsApp API gives none) = gradient initials fallback.
  final String? avatarUrl;

  /// Backend canonical real-picture field (`customerProfilePictureUrl`);
  /// null on WhatsApp (API gives no photo).
  final String? customerProfilePictureUrl;

  /// Backend deterministic avatar seed (`customerAvatarSeed`) —
  /// same seed web/console use for the generated fallback avatar.
  final String? customerAvatarSeed;

  /// Meta messaging window: open | human_agent | closed |
  /// template_only | none (server-computed from last inbound).
  final String messagingWindow;
  final DateTime? lastInboundAt;

  /// Linked customer profile id (detail payload customerSummary),
  /// when the conversation resolved one.
  final String? customerId;

  /// Order-history summary from the detail payload; null on list
  /// rows / when no customer is linked (hidden, never faked).
  final InboxCustomerSummary? summary;

  /// Response-time aggregate; null = no reply yet / not sent.
  final InboxResponseStats? responseStats;

  /// Real (non-placeholder) customer name, or '' when the row
  /// only carries a generic label.
  String get realCustomerName {
    final name = customerName.trim();
    return switch (name.toLowerCase()) {
      '' || 'customer' || 'unknown' || 'unknown customer' ||
      'visitor' || 'guest' => '',
      _ => name,
    };
  }

  String? get realProfilePictureUrl {
    final url = customerProfilePictureUrl ?? avatarUrl;
    return (url == null || url.trim().isEmpty) ? null : url;
  }

  /// Identity heal merge (Boss 2027-01-01: existing name/photo
  /// disappeared): a fresher server/cache row must never erase a
  /// real name/photo we already had with a generic/empty one.
  /// Server truth wins when it actually carries identity.
  InboxConversation mergeIdentityFrom(InboxConversation? previous) {
    if (previous == null || previous.id != id) return this;
    final name = realCustomerName.isNotEmpty
        ? customerName
        : previous.realCustomerName.isNotEmpty
        ? previous.customerName
        : customerName;
    final picture = realProfilePictureUrl ?? previous.realProfilePictureUrl;
    if (name == customerName && picture == realProfilePictureUrl) {
      return this;
    }
    return InboxConversation(
      id: id,
      customerName: name,
      channel: channel,
      preview: preview,
      waitingMinutes: waitingMinutes,
      unread: unread,
      assigneeName: assigneeName,
      priority: priority,
      resolved: resolved,
      typing: typing,
      tags: tags,
      phone: phone.isNotEmpty ? phone : previous.phone,
      orderCount: orderCount,
      totalSpent: totalSpent,
      lastOrderLabel: lastOrderLabel,
      note: note,
      assigneeId: assigneeId,
      assigneeEmail: assigneeEmail,
      assigneeImageUrl: assigneeImageUrl,
      status: status,
      accountName: accountName,
      customerReadThroughAt: customerReadThroughAt,
      lastMessageAt: lastMessageAt,
      entityName: entityName,
      entityUsername: entityUsername,
      entityPhone: entityPhone,
      avatarUrl: picture,
      customerProfilePictureUrl: picture,
      customerAvatarSeed: customerAvatarSeed ?? previous.customerAvatarSeed,
      messagingWindow: messagingWindow,
      lastInboundAt: lastInboundAt,
      customerId: customerId ?? previous.customerId,
      summary: summary ?? previous.summary,
      responseStats: responseStats ?? previous.responseStats,
    );
  }

  bool get windowBlocked =>
      messagingWindow == 'closed' || messagingWindow == 'template_only';

  bool get isMine => assigneeName == InboxMe.name;

  bool isMineId(String? userId) =>
      userId != null && userId.isNotEmpty && assigneeId == userId;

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
    String? assigneeId,
    bool clearAssigneeId = false,
    String? assigneeEmail,
    String? assigneeImageUrl,
    String? messagingWindow,
    String? status,
    String? customerReadThroughAt,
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
      assigneeId: clearAssigneeId ? null : (assigneeId ?? this.assigneeId),
      assigneeEmail: clearAssignee
          ? null
          : (assigneeEmail ?? this.assigneeEmail),
      assigneeImageUrl: clearAssignee
          ? null
          : (assigneeImageUrl ?? this.assigneeImageUrl),
      messagingWindow: messagingWindow ?? this.messagingWindow,
      lastInboundAt: lastInboundAt,
      status: status ?? this.status,
      accountName: accountName,
      customerReadThroughAt:
          customerReadThroughAt ?? this.customerReadThroughAt,
      lastMessageAt: lastMessageAt,
      entityName: entityName,
      entityUsername: entityUsername,
      entityPhone: entityPhone,
      avatarUrl: avatarUrl,
      customerProfilePictureUrl: customerProfilePictureUrl,
      customerAvatarSeed: customerAvatarSeed,
      phone: phone,
      customerId: customerId,
      summary: summary,
      orderCount: orderCount,
      totalSpent: totalSpent,
      lastOrderLabel: lastOrderLabel,
      note: note ?? this.note,
      responseStats: responseStats,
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
    this.clientMessageId,
    this.createdAt,
    this.isNote = false,
    this.attachmentUrl,
    this.attachmentKind,
    this.deleted = false,
    this.replyToMessageId,
    this.attachmentName,
    this.attachmentMimeType,
    this.attachmentSizeBytes,
    this.catalogProducts = const <InboxCatalogProduct>[],
    this.lastError,
    this.attachments = const <InboxAttachment>[],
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

  /// Client idempotency key for optimistic sends; the server echoes
  /// it so the ack/WS copy replaces the optimistic bubble in place.
  final String? clientMessageId;

  /// Server creation time (ISO), when known.
  final DateTime? createdAt;

  /// Internal note (INTERNAL_NOTE) — never sent to the customer.
  final bool isNote;

  /// Real media URL/kind from the attachment object, when present.
  final String? attachmentUrl;
  final String? attachmentKind;
  final bool deleted;
  final String? replyToMessageId;

  /// Attachment display facts (name/mime/size), when reported.
  final String? attachmentName;
  final String? attachmentMimeType;
  final int? attachmentSizeBytes;

  /// Catalog snapshot cards on this message (server `catalog.products`).
  final List<InboxCatalogProduct> catalogProducts;

  /// Server failure reason when status is FAILED (e.g. 24h window).
  final String? lastError;

  /// ALL attachments on this message (Lane C, Boss 2026-12-28).
  /// Server contract today is a singular `attachment`, but some
  /// channels deliver `attachments[]`; both are merged here so the
  /// bubble renders every one (collage + file rows + voice rows)
  /// instead of the old else-if chain that showed exactly one kind
  /// and dropped the caption. Empty = fall back to the legacy
  /// singular fields below (seed/optimistic rows).
  final List<InboxAttachment> attachments;

  bool get isFile => attachmentKind == 'file' || attachmentKind == 'document';
  bool get isVideo => attachmentKind == 'video';

  /// The attachments to render: [attachments] when present, else
  /// one synthesised from the legacy singular fields.
  List<InboxAttachment> get effectiveAttachments {
    if (attachments.isNotEmpty) return attachments;
    final url = attachmentUrl;
    if (url == null || url.isEmpty) return const <InboxAttachment>[];
    return <InboxAttachment>[
      InboxAttachment(
        kind: attachmentKind ?? (isImage ? 'image' : 'file'),
        url: url,
        name: attachmentName,
        mimeType: attachmentMimeType,
        sizeBytes: attachmentSizeBytes,
        durationSeconds: isVoice ? voiceSeconds : null,
      ),
    ];
  }

  List<InboxAttachment> get visualAttachments => <InboxAttachment>[
    for (final a in effectiveAttachments)
      if (a.isVisual) a,
  ];

  /// Caption text, or null when [body] is only a server placeholder
  /// label for the media itself ("[image]", "Photo", ...).
  String? get caption {
    final text = body.trim();
    if (text.isEmpty) return null;
    const placeholders = <String>{
      '[image]',
      '[photo]',
      '[voice]',
      '[audio]',
      '[video]',
      '[file]',
      '[document]',
      '[sticker]',
      'photo',
      'image',
      'voice message',
      'video',
      'file',
      'document',
      'sticker',
    };
    if (effectiveAttachments.isNotEmpty &&
        placeholders.contains(text.toLowerCase())) {
      return null;
    }
    return body;
  }

  InboxMessage copyWith({
    String? id,
    String? body,
    InboxMessageStatus? status,
    List<String>? reactions,
    String? quote,
    bool? deleted,
    String? lastError,
    DateTime? createdAt,
  }) {
    return InboxMessage(
      id: id ?? this.id,
      conversationId: conversationId,
      body: body ?? this.body,
      fromCustomer: fromCustomer,
      timeLabel: timeLabel,
      status: status ?? this.status,
      quote: quote ?? this.quote,
      reactions: reactions ?? this.reactions,
      isVoice: isVoice,
      voiceSeconds: voiceSeconds,
      isImage: isImage,
      clientMessageId: clientMessageId,
      createdAt: createdAt ?? this.createdAt,
      isNote: isNote,
      attachmentUrl: attachmentUrl,
      attachmentKind: attachmentKind,
      deleted: deleted ?? this.deleted,
      replyToMessageId: replyToMessageId,
      attachmentName: attachmentName,
      attachmentMimeType: attachmentMimeType,
      attachmentSizeBytes: attachmentSizeBytes,
      catalogProducts: catalogProducts,
      lastError: lastError ?? this.lastError,
      attachments: attachments,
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
      // Waiting = customer awaiting a human reply (any age) —
      // ONE definition for chip count, list and seed filter
      // (Boss 2027-01-01: count 1, list empty).
      InboxFolder.waiting => c.waitingMinutes > 0,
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

  /// Seed-mode combined toggles (real mode is server params):
  /// every active toggle must hold (AND), like the Rust list.
  static List<InboxConversation> applyCombined(
    List<InboxConversation> all, {
    required InboxQueueToggles toggles,
    InboxChannel? channel,
    String query = '',
  }) {
    final q = query.trim().toLowerCase();
    return all
        .where((c) {
          if (c.resolved) return false;
          if (toggles.unread && c.unread == 0) return false;
          if (toggles.mine && !c.isMine) return false;
          if (toggles.unassigned && c.assigneeName != null) return false;
          if (toggles.waiting && c.waitingMinutes <= 0) return false;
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

/// One catalog snapshot card (message `catalog.products[]`).
class InboxCatalogProduct {
  const InboxCatalogProduct({
    required this.productId,
    required this.name,
    required this.price,
    this.variantName,
    this.imageUrl,
  });

  final String productId;
  final String name;
  final num price;
  final String? variantName;
  final String? imageUrl;
}

/// Uploaded media ready to attach to an outbound message. Shape is
/// the staff-upload response (`POST .../upload`: kind/url/filename/
/// size/mimeType/mediaId/durationSeconds), normalised like admin.
class InboxAttachment {
  const InboxAttachment({
    required this.kind,
    required this.url,
    this.mimeType,
    this.sizeBytes,
    this.durationSeconds,
    this.name,
    this.mediaId,
    this.stickerId,
  });

  /// image | voice | video | file (server kinds; document -> file).
  /// Inbound channels also send photo/sticker/audio/document and
  /// unknown kinds (location, template, ...): every kind must
  /// render something, never vanish (Lane C).
  final String kind;
  final String url;
  final String? mimeType;
  final int? sizeBytes;
  final int? durationSeconds;
  final String? name;
  final String? mediaId;
  final String? stickerId;

  String get normalizedKind => switch (kind.toLowerCase()) {
    'photo' => 'image',
    'audio' => 'voice',
    'document' => 'file',
    final other => other,
  };

  bool get isImage => normalizedKind == 'image';
  bool get isSticker => normalizedKind == 'sticker' || stickerId != null;
  bool get isVideo => normalizedKind == 'video';
  bool get isVoice => normalizedKind == 'voice';
  bool get isFile => normalizedKind == 'file';

  /// Shows in the collage / viewer / chat media gallery.
  bool get isVisual => isImage || isVideo;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'kind': kind,
    'url': url,
    'mimeType': ?mimeType,
    'sizeBytes': ?sizeBytes,
    'durationSeconds': ?durationSeconds,
    'name': ?name,
    'mediaId': ?mediaId,
    'stickerId': ?stickerId,
  };
}

/// Product option from `GET /api/products?search=&perPage=`
/// (admin product-search.ts shape).
class InboxProduct {
  const InboxProduct({
    required this.id,
    required this.name,
    required this.price,
    this.sku,
    this.barcode,
    this.variants = const <InboxProductVariant>[],
  });

  final String id;
  final String name;
  final num price;
  final String? sku;
  final String? barcode;
  final List<InboxProductVariant> variants;
}

class InboxProductVariant {
  const InboxProductVariant({
    required this.id,
    required this.name,
    required this.price,
    this.sku,
  });

  final String id;
  final String name;
  final num price;
  final String? sku;
}

/// One dispatch of a recent order (admin tracking link included).
class InboxOrderDispatch {
  const InboxOrderDispatch({
    required this.id,
    required this.courier,
    this.trackingCode,
    this.trackingUrl,
    this.status,
    this.courierStatus,
    this.createdAt,
  });

  final String id;
  final String courier;
  final String? trackingCode;

  /// Same tracking link the admin order/dispatch screens show.
  final String? trackingUrl;
  final String? status;
  final String? courierStatus;
  final DateTime? createdAt;
}

class InboxRecentOrder {
  const InboxRecentOrder({
    required this.id,
    required this.label,
    this.status,
    this.total,
    this.createdAt,
    this.dispatches = const <InboxOrderDispatch>[],
  });

  final String id;
  final String label;
  final String? status;
  final num? total;
  final DateTime? createdAt;
  final List<InboxOrderDispatch> dispatches;
}

class InboxSavedAddress {
  const InboxSavedAddress({
    required this.id,
    required this.addressLine,
    this.fullName,
    this.phone,
    this.isDefault = false,
  });

  final String id;
  final String addressLine;
  final String? fullName;
  final String? phone;
  final bool isDefault;
}

/// Customer order-history summary (backend customerSummary).
class InboxCustomerSummary {
  const InboxCustomerSummary({
    this.totalOrders,
    this.byStatus = const <String, int>{},
    this.successRatio,
    this.totalSpent,
    this.address,
    this.phones = const <String>[],
    this.addresses = const <InboxSavedAddress>[],
    this.names = const <String>[],
    this.recentOrders = const <InboxRecentOrder>[],
  });

  final int? totalOrders;
  final Map<String, int> byStatus;

  /// Delivered / (delivered + returned-cancelled-failed), 0..1.
  final double? successRatio;
  final num? totalSpent;
  final String? address;
  final List<String> phones;
  final List<InboxSavedAddress> addresses;
  final List<String> names;
  final List<InboxRecentOrder> recentOrders;
}

/// Courier history for one phone (GET /couriers/customer-history).
class InboxCourierHistory {
  const InboxCourierHistory({
    required this.courier,
    this.success = 0,
    this.cancel = 0,
    this.total = 0,
    this.successRatio,
  });

  final String courier;
  final int success;
  final int cancel;
  final int total;

  /// Percent 0..100 as the courier reports it; null = no history.
  final double? successRatio;
}

/// One create-order line (admin CreateOrderDialog CartLine).
class InboxOrderLine {
  const InboxOrderLine({
    required this.productId,
    required this.name,
    required this.quantity,
    required this.price,
    this.variantId,
  });

  final String productId;
  final String? variantId;
  final String name;
  final int quantity;
  final num price;

  InboxOrderLine copyWith({int? quantity, num? price}) => InboxOrderLine(
    productId: productId,
    variantId: variantId,
    name: name,
    quantity: quantity ?? this.quantity,
    price: price ?? this.price,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'productId': productId,
    'variantId': ?variantId,
    'name': name,
    'quantity': quantity,
    'price': price,
  };

  static InboxOrderLine? fromJson(Map<String, dynamic> json) {
    final productId = json['productId'];
    if (productId is! String || productId.isEmpty) return null;
    final quantity = json['quantity'];
    final price = json['price'];
    return InboxOrderLine(
      productId: productId,
      variantId: json['variantId'] is String
          ? json['variantId'] as String
          : null,
      name: json['name'] is String ? json['name'] as String : '',
      quantity: quantity is num ? quantity.toInt().clamp(1, 9999) : 1,
      price: price is num ? price : 0,
    );
  }
}
