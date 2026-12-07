import { IsString, MaxLength, MinLength } from 'class-validator';

export class InternalMediaRenameDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename!: string;
}
