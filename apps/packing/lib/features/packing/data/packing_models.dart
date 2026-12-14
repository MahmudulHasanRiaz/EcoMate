/// Packing models, mirroring the admin `types.ts` shapes and the backend
/// packing payloads. Deliberately NO price fields anywhere: if the API
/// ever returns a price, the mappers below drop it.
library;

import 'package:equatable/equatable.dart';

String _asString(dynamic value, [String fallback = '']) {
  if (value == null) return fallback;
  if (value is String) return value;
  return value.toString();
}

int _asInt(dynamic value, [int fallback = 0]) {
  if (value == null) return fallback;
  if (value is int) return value;
  if (value is num) return value.toInt();
  return int.tryParse(value.toString()) ?? fallback;
}

List<Map<String, dynamic>> _asMapList(dynamic value) {
  if (value is! List) return const [];
  return value.whereType<Map<String, dynamic>>().toList();
}

/// One order line in the queue / detail payload.
class QueueItemProduct extends Equatable {
  const QueueItemProduct({
    required this.id,
    this.productId,
    this.variantId,
    required this.productName,
    required this.variantName,
    this.sku,
    required this.quantity,
    this.image,
    this.fallbackImage,
  });

  factory QueueItemProduct.fromJson(Map<String, dynamic> json) {
    return QueueItemProduct(
      id: _asString(json['id']),
      productId: json['productId'] as String?,
      variantId: json['variantId'] as String?,
      productName: _asString(json['productName'], 'Unknown'),
      variantName: _asString(json['variantName']),
      sku: json['sku'] as String?,
      quantity: _asInt(json['quantity'], 1),
      image: json['image'] as String?,
      fallbackImage: json['fallbackImage'] as String?,
    );
  }

  /// Order-item id.
  final String id;
  final String? productId;
  final String? variantId;
  final String productName;
  final String variantName;

  /// Variant SKU — the only matchable scan code (no barcode column).
  final String? sku;
  final int quantity;

  /// Variant image; fall back to [fallbackImage] (parent product image).
  final String? image;
  final String? fallbackImage;

  /// Best image to show, variant first, parent product second.
  String? get bestImage => image ?? fallbackImage;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'id': id,
        'productId': productId,
        'variantId': variantId,
        'productName': productName,
        'variantName': variantName,
        'sku': sku,
        'quantity': quantity,
        'image': image,
        'fallbackImage': fallbackImage,
      };

  @override
  List<Object?> get props => <Object?>[
        id,
        productId,
        variantId,
        productName,
        variantName,
        sku,
        quantity,
        image,
        fallbackImage,
      ];
}

/// Who holds an order's packing lock, if anyone.
class PackingLockInfo extends Equatable {
  const PackingLockInfo({
    required this.packerId,
    required this.packerName,
    required this.startedAt,
    this.expiresAt,
  });

  factory PackingLockInfo.fromJson(Map<String, dynamic> json) {
    return PackingLockInfo(
      packerId: _asString(json['packerId']),
      packerName: _asString(json['packerName']),
      startedAt: _asString(json['startedAt']),
      expiresAt: json['expiresAt'] as String?,
    );
  }

  final String packerId;
  final String packerName;
  final String startedAt;
  final String? expiresAt;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'packerId': packerId,
        'packerName': packerName,
        'startedAt': startedAt,
        'expiresAt': expiresAt,
      };

  @override
  List<Object?> get props => [packerId, packerName, startedAt, expiresAt];
}

/// One queue row: `Confirmed` + `Packing Hold`, oldest first.
class QueueItem extends Equatable {
  const QueueItem({
    required this.id,
    required this.displayId,
    required this.customerName,
    this.customerPhone,
    required this.items,
    required this.totalItems,
    this.packingLock,
    required this.statusName,
    required this.statusColor,
    required this.createdAt,
    this.paymentOption,
    this.address,
  });

  factory QueueItem.fromJson(Map<String, dynamic> json) {
    // Customer comes from the order snapshot: `customer: {name, phone}`
    // (admin types.ts); tolerate flat `customerName`/`customerPhone` too.
    final customer = json['customer'];
    String name = '';
    String? phone;
    if (customer is Map<String, dynamic>) {
      name = _asString(customer['name']);
      phone = customer['phone'] as String?;
    }
    if (name.isEmpty) name = _asString(json['customerName']);
    phone ??= json['customerPhone'] as String?;

    final items = _asMapList(json['items'])
        .map(QueueItemProduct.fromJson)
        .toList();

    // Sticker extras when the detail payload carries them. The address
    // snapshot may be a string or a JSON object; flatten it to one line.
    String? address;
    final rawAddress = json['shippingAddress'];
    if (rawAddress is String) {
      address = rawAddress;
    } else if (rawAddress is Map<String, dynamic>) {
      final parts = <String>[
        _asString(rawAddress['address']),
        // BD snapshots may carry thana/district instead of city/state.
        _asString(rawAddress['thana'] ?? rawAddress['upazila']),
        _asString(rawAddress['district']),
        _asString(rawAddress['city']),
        _asString(rawAddress['state']),
        _asString(rawAddress['zip'] ?? rawAddress['postalCode']),
        _asString(rawAddress['country']),
      ].where((part) => part.isNotEmpty).toList();
      if (parts.isNotEmpty) address = parts.toSet().join(', ');
    }
    address ??= json['address'] as String?;

    return QueueItem(
      id: _asString(json['id']),
      displayId: _asString(json['displayId']),
      customerName: name,
      customerPhone: phone,
      items: items,
      totalItems: _asInt(
        json['totalItems'],
        items.fold(0, (sum, item) => sum + item.quantity),
      ),
      packingLock: json['packingLock'] is Map<String, dynamic>
          ? PackingLockInfo.fromJson(
              json['packingLock'] as Map<String, dynamic>,
            )
          : null,
      statusName: _asString(json['statusName']),
      statusColor: _asString(json['statusColor']),
      createdAt: _asString(json['createdAt']),
      paymentOption: (json['paymentOption'] ?? json['paymentOptionType'])
          as String?,
      address: address,
    );
  }

  final String id;
  final String displayId;
  final String customerName;
  final String? customerPhone;
  final List<QueueItemProduct> items;
  final int totalItems;

  /// Null when nobody holds the lock.
  final PackingLockInfo? packingLock;
  final String statusName;
  final String statusColor;
  final String createdAt;

  /// Sticker data only (e.g. `CASH_ON_DELIVERY`); absent on queue rows.
  final String? paymentOption;

  /// Shipping-address snapshot flattened to one line; absent on queue rows.
  final String? address;

  /// True when the queue payload says another packer holds this order.
  /// The server is the authority on open (409); this is display only.
  bool get isLocked => packingLock != null;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'id': id,
        'displayId': displayId,
        'customer': <String, dynamic>{
          'name': customerName,
          'phone': customerPhone,
        },
        'items': items.map((item) => item.toJson()).toList(),
        'totalItems': totalItems,
        'packingLock': packingLock?.toJson(),
        'statusName': statusName,
        'statusColor': statusColor,
        'createdAt': createdAt,
        'paymentOption': paymentOption,
        'address': address,
      };

  @override
  List<Object?> get props => <Object?>[
        id,
        displayId,
        customerName,
        customerPhone,
        items,
        totalItems,
        packingLock,
        statusName,
        statusColor,
        createdAt,
        paymentOption,
        address,
      ];
}

/// Queue page: the orders plus the total count (total counts ALL matches,
/// the page is capped at 100 server-side).
class QueueResult extends Equatable {
  const QueueResult({
    required this.orders,
    required this.total,
    this.isStale = false,
    this.cachedAt,
  });

  factory QueueResult.fromJson(Map<String, dynamic> json) {
    final orders = _asMapList(json['orders']).map(QueueItem.fromJson).toList();
    return QueueResult(
      orders: orders,
      total: _asInt(json['total'], orders.length),
    );
  }

  final List<QueueItem> orders;
  final int total;

  /// True when this came from the offline cache because the online
  /// fetch failed. Must be labelled stale in the UI — cached data is
  /// never presented as live (online-first accuracy rule).
  final bool isStale;

  /// When the cached copy was stored; null for live results.
  final DateTime? cachedAt;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'orders': orders.map((order) => order.toJson()).toList(),
        'total': total,
      };

  @override
  List<Object?> get props => [orders, total, isStale, cachedAt];
}

/// Per-packer stats: `packed`/`held` are Dhaka-day scoped and
/// `pending` counts `Confirmed` orders assigned to this packer
/// (backend `getStats(userId)` filters `assignedToId`). The queue
/// list total is tenant-wide (Confirmed + Packing Hold), so the
/// two numbers legitimately differ — the stat is labelled
/// "Assigned to me", never "Queue".
class PackingStats extends Equatable {
  const PackingStats({
    required this.packed,
    required this.held,
    required this.pending,
    this.isStale = false,
  });

  factory PackingStats.fromJson(Map<String, dynamic> json) {
    return PackingStats(
      packed: _asInt(json['packed']),
      held: _asInt(json['held']),
      pending: _asInt(json['pending']),
    );
  }

  final int packed;
  final int held;
  final int pending;

  /// True when served from cache after an online failure.
  final bool isStale;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'packed': packed,
        'held': held,
        'pending': pending,
      };

  @override
  List<Object?> get props => [packed, held, pending, isStale];
}

/// One history row (`Packed` or `Packing Hold`), packer-scoped server-side.
class HistoryEntry extends Equatable {
  const HistoryEntry({
    required this.id,
    required this.displayId,
    required this.statusName,
    required this.statusColor,
    required this.packerName,
    required this.updatedAt,
  });

  factory HistoryEntry.fromJson(Map<String, dynamic> json) {
    return HistoryEntry(
      id: _asString(json['id']),
      displayId: _asString(json['displayId']),
      statusName: _asString(json['statusName']),
      statusColor: _asString(json['statusColor']),
      packerName: _asString(json['packerName'], 'N/A'),
      updatedAt: _asString(json['updatedAt']),
    );
  }

  final String id;
  final String displayId;
  final String statusName;
  final String statusColor;
  final String packerName;
  final String updatedAt;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'id': id,
        'displayId': displayId,
        'statusName': statusName,
        'statusColor': statusColor,
        'packerName': packerName,
        'updatedAt': updatedAt,
      };

  @override
  List<Object?> get props =>
      [id, displayId, statusName, statusColor, packerName, updatedAt];
}

/// Result of `GET /packing/check/:code`.
class CheckOrderResult extends Equatable {
  const CheckOrderResult({
    required this.exists,
    this.id,
    this.displayId,
    this.status,
  });

  factory CheckOrderResult.fromJson(Map<String, dynamic> json) {
    return CheckOrderResult(
      exists: json['exists'] == true,
      id: json['id'] as String?,
      displayId: json['displayId'] as String?,
      status: json['status'] as String?,
    );
  }

  final bool exists;
  final String? id;
  final String? displayId;
  final String? status;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'exists': exists,
        'id': id,
        'displayId': displayId,
        'status': status,
      };

  @override
  List<Object?> get props => [exists, id, displayId, status];
}

/// Result of `POST /packing/queue/:id/scan`.
class ScanResult extends Equatable {
  const ScanResult({
    required this.matched,
    required this.alreadyComplete,
    this.itemId,
    this.productName,
    required this.verifiedQty,
    required this.requiredQty,
    required this.allVerified,
    this.code,
  });

  factory ScanResult.fromJson(Map<String, dynamic> json) {
    return ScanResult(
      matched: json['matched'] == true,
      alreadyComplete: json['alreadyComplete'] == true,
      itemId: json['itemId'] as String?,
      productName: json['productName'] as String?,
      verifiedQty: _asInt(json['verifiedQty']),
      requiredQty: _asInt(json['requiredQty']),
      allVerified: json['allVerified'] == true,
      code: json['code'] as String?,
    );
  }

  /// A no-match is NOT an error — the app shows the wrong-SKU feedback.
  final bool matched;

  /// Matched, but the item was already fully verified (no new event).
  final bool alreadyComplete;
  final String? itemId;
  final String? productName;
  final int verifiedQty;
  final int requiredQty;

  /// True when every item in the order is now verified.
  final bool allVerified;

  /// The scanned value, verbatim, as echoed by the server.
  final String? code;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'matched': matched,
        'alreadyComplete': alreadyComplete,
        'itemId': itemId,
        'productName': productName,
        'verifiedQty': verifiedQty,
        'requiredQty': requiredQty,
        'allVerified': allVerified,
        'code': code,
      };

  @override
  List<Object?> get props => [
        matched,
        alreadyComplete,
        itemId,
        productName,
        verifiedQty,
        requiredQty,
        allVerified,
        code,
      ];
}
