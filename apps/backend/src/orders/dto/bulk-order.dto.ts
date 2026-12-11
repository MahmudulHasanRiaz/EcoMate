import { ArrayMaxSize, IsArray, IsString, ValidateIf } from 'class-validator';

export class BulkOrdersDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];
}

export class BulkStatusDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];

  @IsString()
  statusId: string;
}

export class BulkDispatchDto {
  @IsArray()
  @IsString({ each: true })
  ids: string[];

  @IsString()
  courier: string;
}

export class BulkAssignDto {
  // Slice C (2026-12-07): uncapped ids meant an unbounded findMany plus up
  // to 5 staff-ledger queries per order. 500 matches bulkOrders' cap.
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(500)
  ids: string[];

  @ValidateIf((o) => o.assignedToId !== null)
  @IsString()
  assignedToId: string | null;
}
