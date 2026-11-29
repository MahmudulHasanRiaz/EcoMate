/// Build the canonical (core) [OrderStickerData] from a [QueueItem].
///
/// The sticker is built locally from the order-detail payload the app
/// already has (ARCHITECTURE.md §2.6) — there is no dedicated sticker
/// endpoint in v1. This lives in the feature (not core) because only the
/// feature knows [QueueItem]; core's `OrderStickerData` stays UI-agnostic.
library;

import '../../../core/printing/sticker_printer.dart';
import 'packing_models.dart';

OrderStickerData orderStickerDataFromQueueItem(QueueItem order) {
  return OrderStickerData(
    displayId: order.displayId,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    items: order.items
        .map(
          (item) => StickerItem(
            name: item.productName,
            variant: item.variantName,
            sku: item.sku,
            qty: item.quantity,
          ),
        )
        .toList(),
    paymentOption: order.paymentOption,
    address: order.address,
  );
}
