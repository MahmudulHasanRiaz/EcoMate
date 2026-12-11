import { Global, Module } from '@nestjs/common';
import { SMS_FETCH, SmsGatewayService } from './sms-gateway.service';

// Global like SettingsModule: the SMS balance service, the internal
// relay controller and the settings controller all need the gateway
// without importing this module everywhere.
@Global()
@Module({
  providers: [
    SmsGatewayService,
    { provide: SMS_FETCH, useValue: fetch },
  ],
  exports: [SmsGatewayService],
})
export class SmsGatewayModule {}
