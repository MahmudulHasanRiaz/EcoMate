import { IsString, IsOptional, IsIn } from 'class-validator';
import { SHIPMENT_STATUSES } from '../shipment-transitions';

export {
  SHIPMENT_STATUSES,
  isValidTransition,
  getAllowedTransitions,
  type ShipmentStatus,
} from '../shipment-transitions';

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
