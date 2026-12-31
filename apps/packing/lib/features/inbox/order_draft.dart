/// Persistent create-order draft, one per conversation (web
/// order-draft.ts parity). Staff leave mid-order and return — even
/// after an app restart — and the cart/checkout resume exactly.
/// Smart discard: an untouched prefill is never stored, a stale
/// draft (older than a week) is dropped, manual discard and a
/// successful order clear it.
library;

import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'inbox_models.dart';

class InboxOrderDraft {
  const InboxOrderDraft({
    this.step = 1,
    this.lines = const <InboxOrderLine>[],
    this.name = '',
    this.phone = '',
    this.address = '',
    this.addressId,
    this.shippingCharge = '0',
    this.deliverToOther = false,
    this.recipientName = '',
    this.recipientPhone = '',
    this.recipientAddress = '',
    this.recipientAddressId,
    this.savedAt,
  });

  final int step;
  final List<InboxOrderLine> lines;
  final String name;
  final String phone;
  final String address;
  final String? addressId;
  final String shippingCharge;
  final bool deliverToOther;
  final String recipientName;
  final String recipientPhone;
  final String recipientAddress;
  final String? recipientAddressId;
  final DateTime? savedAt;

  InboxOrderDraft copyWith({
    int? step,
    List<InboxOrderLine>? lines,
    String? name,
    String? phone,
    String? address,
    String? addressId,
    bool clearAddressId = false,
    String? shippingCharge,
    bool? deliverToOther,
    String? recipientName,
    String? recipientPhone,
    String? recipientAddress,
    String? recipientAddressId,
    bool clearRecipientAddressId = false,
  }) => InboxOrderDraft(
    step: step ?? this.step,
    lines: lines ?? this.lines,
    name: name ?? this.name,
    phone: phone ?? this.phone,
    address: address ?? this.address,
    addressId: clearAddressId ? null : (addressId ?? this.addressId),
    shippingCharge: shippingCharge ?? this.shippingCharge,
    deliverToOther: deliverToOther ?? this.deliverToOther,
    recipientName: recipientName ?? this.recipientName,
    recipientPhone: recipientPhone ?? this.recipientPhone,
    recipientAddress: recipientAddress ?? this.recipientAddress,
    recipientAddressId: clearRecipientAddressId
        ? null
        : (recipientAddressId ?? this.recipientAddressId),
    savedAt: savedAt,
  );

  /// True when staff changed something worth keeping vs the
  /// untouched linked-customer prefill.
  bool isMeaningfulAgainst(InboxOrderDraft prefill) {
    if (lines.isNotEmpty) return true;
    return name != prefill.name ||
        phone != prefill.phone ||
        address != prefill.address ||
        shippingCharge != prefill.shippingCharge ||
        deliverToOther != prefill.deliverToOther ||
        recipientName != prefill.recipientName ||
        recipientPhone != prefill.recipientPhone ||
        recipientAddress != prefill.recipientAddress;
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'version': 1,
    'savedAt': DateTime.now().toUtc().toIso8601String(),
    'step': step,
    'lines': <Map<String, dynamic>>[for (final l in lines) l.toJson()],
    'name': name,
    'phone': phone,
    'address': address,
    'addressId': ?addressId,
    'shippingCharge': shippingCharge,
    'deliverToOther': deliverToOther,
    'recipientName': recipientName,
    'recipientPhone': recipientPhone,
    'recipientAddress': recipientAddress,
    'recipientAddressId': ?recipientAddressId,
  };

  static InboxOrderDraft? fromJson(Map<String, dynamic> json) {
    if (json['version'] != 1) return null;
    String str(String key) => json[key] is String ? json[key] as String : '';
    String? strOrNull(String key) =>
        json[key] is String && (json[key] as String).isNotEmpty
        ? json[key] as String
        : null;
    final linesRaw = json['lines'];
    return InboxOrderDraft(
      step: json['step'] == 2 ? 2 : 1,
      lines: <InboxOrderLine>[
        if (linesRaw is List)
          for (final row in linesRaw)
            if (row is Map &&
                InboxOrderLine.fromJson(row.map((k, v) => MapEntry('$k', v))) !=
                    null)
              InboxOrderLine.fromJson(row.map((k, v) => MapEntry('$k', v)))!,
      ],
      name: str('name'),
      phone: str('phone'),
      address: str('address'),
      addressId: strOrNull('addressId'),
      shippingCharge: str('shippingCharge').isEmpty
          ? '0'
          : str('shippingCharge'),
      deliverToOther: json['deliverToOther'] == true,
      recipientName: str('recipientName'),
      recipientPhone: str('recipientPhone'),
      recipientAddress: str('recipientAddress'),
      recipientAddressId: strOrNull('recipientAddressId'),
      savedAt: DateTime.tryParse(str('savedAt')),
    );
  }
}

/// Storage seam so widget tests never touch the platform keystore.
abstract class OrderDraftStore {
  Future<InboxOrderDraft?> load(String conversationId);
  Future<void> save(
    String conversationId,
    InboxOrderDraft draft,
    InboxOrderDraft prefill,
  );
  Future<void> clear(String conversationId);
}

class SecureOrderDraftStore implements OrderDraftStore {
  SecureOrderDraftStore([FlutterSecureStorage? storage])
    : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  static const Duration maxAge = Duration(days: 7);

  String _key(String conversationId) => 'ecomate-order-draft:$conversationId';

  @override
  Future<InboxOrderDraft?> load(String conversationId) async {
    try {
      final raw = await _storage.read(key: _key(conversationId));
      if (raw == null || raw.isEmpty) return null;
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return null;
      final draft = InboxOrderDraft.fromJson(
        decoded.map((k, v) => MapEntry('$k', v)),
      );
      if (draft == null ||
          draft.savedAt == null ||
          DateTime.now().toUtc().difference(draft.savedAt!) > maxAge) {
        // Stale/corrupt: forgotten, not resumed.
        await clear(conversationId);
        return null;
      }
      return draft;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> save(
    String conversationId,
    InboxOrderDraft draft,
    InboxOrderDraft prefill,
  ) async {
    try {
      if (!draft.isMeaningfulAgainst(prefill)) {
        await clear(conversationId);
        return;
      }
      await _storage.write(
        key: _key(conversationId),
        value: jsonEncode(draft.toJson()),
      );
    } catch (_) {
      // Keystore unavailable: in-memory dialog state still works.
    }
  }

  @override
  Future<void> clear(String conversationId) async {
    try {
      await _storage.delete(key: _key(conversationId));
    } catch (_) {}
  }
}

/// In-memory store for tests / seed mode.
class MemoryOrderDraftStore implements OrderDraftStore {
  final Map<String, InboxOrderDraft> _drafts = <String, InboxOrderDraft>{};

  @override
  Future<InboxOrderDraft?> load(String conversationId) async =>
      _drafts[conversationId];

  @override
  Future<void> save(
    String conversationId,
    InboxOrderDraft draft,
    InboxOrderDraft prefill,
  ) async {
    if (!draft.isMeaningfulAgainst(prefill)) {
      _drafts.remove(conversationId);
      return;
    }
    _drafts[conversationId] = draft;
  }

  @override
  Future<void> clear(String conversationId) async {
    _drafts.remove(conversationId);
  }
}
