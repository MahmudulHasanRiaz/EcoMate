import { IsNumber, Min } from 'class-validator';

export class ApplyCreditDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;
}
