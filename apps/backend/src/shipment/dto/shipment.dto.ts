import { IsString, IsOptional, IsIn } from 'class-validator';

export const SHIPMENT_STATUSES = [
  'pending',
  'shipped',
  'delivered',
  'cancelled',
] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

const ALLOWED_TRANSITIONS: Record<ShipmentStatus, ShipmentStatus[]> = {
  pending: ['shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: [],
};

export function isValidTransition(
  from: string | undefined | null,
  to: string,
): boolean {
  if (!from) return SHIPMENT_STATUSES.includes(to as ShipmentStatus);
  const next = ALLOWED_TRANSITIONS[from as ShipmentStatus];
  return next?.includes(to as ShipmentStatus) ?? false;
}

// Single source of truth for the API's `allowedTransitions` field —
// derived from the same table the service enforces in
// isValidTransition(), so the admin dialog can never drift from the
// backend rules. Unknown/empty statuses (legacy or corrupt rows) yield
// an empty list: the UI then offers only the current status and any
// change attempt is rejected by the service anyway.
export function getAllowedTransitions(
  status: string | undefined | null,
): ShipmentStatus[] {
  const next = ALLOWED_TRANSITIONS[status as ShipmentStatus];
  return next ? [...next] : [];
}

export class CreateOrUpdateShipmentDto {
  @IsOptional()
  @IsString()
  trackingNo?: string;

  @IsOptional()
  @IsString()
  courier?: string;

  @IsOptional()
  @IsString()
  @IsIn(SHIPMENT_STATUSES)
  status?: string;
}
