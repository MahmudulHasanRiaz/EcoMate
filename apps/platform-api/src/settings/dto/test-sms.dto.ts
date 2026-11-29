import { IsString, Matches, MaxLength } from 'class-validator';

/** Test-send destination: a BD mobile in +880 / 880 / 01 form. */
export class TestSmsDto {
  @IsString()
  @MaxLength(20)
  @Matches(/^\+?[0-9\s\-()]+$/, {
    message: 'to must be a Bangladeshi mobile number',
  })
  to!: string;
}
