import { IsIn, IsOptional, IsString, Matches } from 'class-validator';

export class AddDomainDto {
  @IsString()
  @Matches(/^[a-z0-9](?:[a-z0-9.-]{1,251}[a-z0-9])$/, {
    message: 'host must be a valid lower-case hostname',
  })
  host!: string;

  @IsOptional()
  @IsIn(['SUBDOMAIN', 'CUSTOM'])
  type?: 'SUBDOMAIN' | 'CUSTOM';

  /**
   * What this host is for once verified: MAIN (become the main host),
   * REDIRECT (explicit alias to the main host), or STANDARD (serve as
   * an additional host). Omitted = STANDARD, except the first verified
   * custom host still becomes main for backward compatibility.
   */
  @IsOptional()
  @IsIn(['MAIN', 'REDIRECT', 'STANDARD'])
  purpose?: 'MAIN' | 'REDIRECT' | 'STANDARD';
}
