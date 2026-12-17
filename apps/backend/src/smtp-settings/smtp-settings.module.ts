import { Module } from '@nestjs/common';
import { EncryptionService } from '../common/utils/encryption';
import { SmtpSettingsController } from './smtp-settings.controller';
import { SmtpSettingsService } from './smtp-settings.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [SmtpSettingsController],
  // EncryptionService is provided per-module here (same as
  // attendance-devices): there is no shared encryption module.
  providers: [SmtpSettingsService, EncryptionService],
  exports: [SmtpSettingsService],
})
export class SmtpSettingsModule {}
