import { IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Min, MinLength } from 'class-validator';

export const ENTITY_CHANNELS = ['MESSAGING', 'PHONE_CALL'] as const;
export const MESSAGING_PLATFORMS = ['facebook','instagram','whatsapp','tiktok','telegram','threads'] as const;
export const POS_ROLES = ['POS_ADMIN','POS_MANAGER','POS_CASHIER','POS_SALESMAN'] as const;
export type PosRole = (typeof POS_ROLES)[number];

export class CreateEntityDto {
  @IsIn([...ENTITY_CHANNELS]) channel: string;
  @IsOptional() @IsString() platform?: string;
  @IsString() @MinLength(1) name: string;
  @IsOptional() @IsString() username?: string;
  @IsOptional() @IsString() link?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() note?: string;
  @IsOptional() @IsString() logoUrl?: string;
  @IsOptional() @IsString() icon?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class UpdateEntityDto {
  @IsOptional() @IsString() platform?: string;
  @IsOptional() @IsString() @MinLength(1) name?: string;
  @IsOptional() @IsString() username?: string;
  @IsOptional() @IsString() link?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() note?: string;
  @IsOptional() @IsString() logoUrl?: string;
  @IsOptional() @IsString() icon?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class CreateShowroomDto {
  @IsString() @MinLength(1) name: string;
  @IsOptional() @IsString() warehouseId?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() hours?: string;
  @IsOptional() @IsString() logoUrl?: string;
}
export class UpdateShowroomDto {
  @IsOptional() @IsString() @MinLength(1) name?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() hours?: string;
  @IsOptional() @IsString() logoUrl?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class AssignStaffDto {
  @IsString() @MinLength(1) userId: string;
  @IsArray() @IsIn([...POS_ROLES], { each: true }) roles: string[];
}
export class TerminalDto {
  @IsString() @MinLength(1) name: string;
  @IsOptional() @IsString() device?: string;
  @IsOptional() @IsString() printer?: string;
  @IsOptional() @IsString() cashDrawer?: string;
  @IsOptional() @IsString() barcodeScanner?: string;
  @IsOptional() @IsString() cardMachine?: string;
  @IsOptional() @IsBoolean() offlineSelling?: boolean;
  @IsOptional() @IsString() shift?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class UpdateTerminalDto {
  @IsOptional() @IsString() @MinLength(1) name?: string;
  @IsOptional() @IsString() device?: string;
  @IsOptional() @IsString() printer?: string;
  @IsOptional() @IsString() cashDrawer?: string;
  @IsOptional() @IsString() barcodeScanner?: string;
  @IsOptional() @IsString() cardMachine?: string;
  @IsOptional() @IsBoolean() offlineSelling?: boolean;
  @IsOptional() @IsString() shift?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class TerminalHeartbeatDto {
  @IsOptional() @IsInt() @Min(0) offlineQueueCount?: number;
}
export class DayCloseDto {
  @IsOptional() @IsString() date?: string;
  @IsOptional() @IsNumber() closingBalance?: number;
  @IsOptional() @IsString() notes?: string;
}
