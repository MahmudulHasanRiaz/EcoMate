import { IsString, MaxLength, MinLength } from 'class-validator';

export class RenameTenantMediaDto {
  /**
   * New file name. The rename is PHYSICAL (storage object + URL change,
   * extension kept) and is refused while the file is attached — see the
   * backend renameMedia. Change the alt label instead for attached files.
   */
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename!: string;
}
