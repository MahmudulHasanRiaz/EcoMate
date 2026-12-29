import apiClient from "../api-client";

export interface CreateOrderItem {
  productId?: string;
  variantId?: string;
  comboId?: string;
  comboSelection?: Record<string, string>;
  quantity: number;
  price: number;
}

export interface CreateOrderData {
  customerId?: string;
  items: CreateOrderItem[];
  shippingAddress?: Record<string, unknown>;
  customerNotes?: string;
  shippingCharge?: number;
  discount?: number;
  discountType?: string;
  couponCode?: string;
  guestName?: string;
  guestPhone?: string;
  guestEmail?: string;
  salesChannel?: string;
  sourcePlatform?: string;
  sourceType?: string;
  sourceEntity?: string;
  // Canonical attribution (optional; the storefront checkout never sends
  // these — website identity resolves server-side from salesChannel +
  // landing signals. Present only so typed callers CAN pass them).
  channel?: string;
  channelEntity?: string;
  sourceSlug?: string;
  acquisitionType?: string;
  // P8 canonical dimensions (§9, BR-18). Optional and normally omitted: the
  // backend dual-writes them via the single ChannelResolver (WEBSITE →
  // ONLINE, marketing from the landing session's utmSource). Sent only if a
  // caller has an authoritative value.
  salesChannelType?: 'ONLINE' | 'OFFLINE';
  showroomId?: string;
  marketingChannel?: string;
  attribution?: {
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
    utmContent?: string;
    utmTerm?: string;
    referrer?: string;
    fbclid?: string;
    gclid?: string;
    wbraid?: string;
    gbraid?: string;
    msclkid?: string;
    ttclid?: string;
    twclid?: string;
    igshid?: string;
    clickId?: string;
  };
  /** First-party device/technical context (analytics only). */
  device?: {
    screen?: string;
    viewport?: string;
    pixelRatio?: number;
    timezone?: string;
    language?: string;
    platform?: string;
    browser?: string;
    os?: string;
    deviceType?: string;
    touch?: boolean;
    connection?: string;
  };
  /** One key per checkout attempt, reused on retry: the backend
   * returns the first order instead of creating a duplicate. */
  idempotencyKey?: string;
  paymentOptionType?: 'FULL_PAYMENT' | 'PARTIAL_PAYMENT' | 'CASH_ON_DELIVERY';
  gatewayCode?: string;
  partialAmount?: number;
  district?: string;
  thana?: string;
}

export async function createOrder(data: CreateOrderData) {
  const { data: res } = await apiClient.post("/orders", data);
  return res;
}

export async function getOrders(params?: {
  page?: number;
  perPage?: number;
  statusId?: string;
}) {
  const { data } = await apiClient.get("/orders", { params });
  return data;
}

export async function getOrder(id: string) {
  const { data } = await apiClient.get(`/orders/${id}`);
  return data;
}

export async function validateCoupon(code: string) {
  const { data } = await apiClient.get("/coupons/validate", {
    params: { code },
  });
  return data;
}

export interface EvaluateDiscountItem {
  productId: string;
  /** Discount V2: narrows PRODUCT-scope rules with variantIds. */
  variantId?: string;
  quantity: number;
  unitPrice: number;
  addonAmount?: number;
}

// Automatic (campaign) discounts — display only. The backend recomputes
// the same evaluation at order creation, so this can never change what
// is charged; it only shows the customer the discount early.
// couponCode: when a coupon is applied at checkout, non-combining rules
// must disappear from the display too — otherwise the shown total would
// be lower than what order creation charges.
export async function evaluateDiscounts(
  items: EvaluateDiscountItem[],
  couponCode?: string,
) {
  const { data } = await apiClient.post("/discounts/evaluate", {
    items,
    ...(couponCode ? { couponCode } : {}),
  });
  return data as {
    subtotal: number;
    autoDiscount: number;
    lines: { productId: string; discountId: string; discountTitle: string; amount: number }[];
    byDiscount: { discountId: string; discountTitle: string; amount: number }[];
  };
}

export async function cancelOrderByToken(orderId: string, token: string) {
  const { data } = await apiClient.post(
    `/orders/${encodeURIComponent(orderId)}/cancel`,
    { token },
  );
  return data;
}

export interface BkashResumeResponse {
  paymentID?: string;
  bkashURL?: string;
  token?: string;
}

export async function resumeBkasPayment(
  orderId: string,
  opts?: { token?: string; partialAmount?: number; invoiceNo?: string },
): Promise<BkashResumeResponse> {
  const amount =
    typeof opts?.partialAmount === "number" && opts.partialAmount > 0
      ? opts.partialAmount
      : 0;
  const { data } = await apiClient.post<BkashResumeResponse>(
    "/payments/bkash/create",
    {
      orderId,
      invoiceNo: opts?.invoiceNo || orderId,
      ...(opts?.token ? { token: opts.token } : {}),
    },
  );
  return data;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () =>
      reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export async function submitManualPaymentProof(
  orderId: string,
  file: File,
  transactionId?: string,
  amount?: number,
  token?: string,
): Promise<unknown> {
  const screenshot = await fileToBase64(file);
  const { data } = await apiClient.post(
    `/payments/${encodeURIComponent(orderId)}`,
    {
      gatewayCode: 'manual',
      amount: typeof amount === "number" ? amount : 0,
      transactionId: transactionId || undefined,
      screenshot,
      ...(token ? { token } : {}),
    },
  );
  return data;
}

export async function getMyOrders(params?: {
  page?: number;
  perPage?: number;
  status?: string;
}) {
  const { data } = await apiClient.get("/orders/my", { params });
  return data;
}

export async function getMyOrderById(id: string) {
  const { data } = await apiClient.get(`/orders/my/${id}`);
  return data;
}
