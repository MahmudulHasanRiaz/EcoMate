import {
  Module,
  forwardRef,
  MiddlewareConsumer,
  NestModule,
} from '@nestjs/common';
import { CourierManagerController } from './courier-manager.controller';
import { CourierManagerService } from './courier-manager.service';
import { CourierWebhookController } from './courier-webhook.controller';
import { CourierWebhookService } from './courier-webhook.service';
import { CourierWebhookConsumerService } from './courier-webhook-consumer.service';
import { CourierTrackingService } from './courier-tracking.service';
import { CourierTokenService } from './courier-token.service';
import { SteadfastCredentialSetsService } from './steadfast-credential-sets.service';
import { CourierAccountsService } from './courier-accounts.service';
import { EncryptionService } from '../common/utils/encryption';
import { CourierCustomerHistoryController } from './courier-customer-history.controller';
import { CourierCustomerHistoryService } from './courier-customer-history.service';
import { WebhookAttemptService } from './webhook-attempt.service';
import { WebhookRawBodyCapture } from './webhook-raw-body';
import { WebhookRateLimitCaptureMiddleware } from './webhook-rate-limit-capture.middleware';
import { OrdersModule } from '../orders/orders.module';
import { ReturnsModule } from '../returns/returns.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Module({
  controllers: [
    CourierManagerController,
    CourierWebhookController,
    CourierCustomerHistoryController,
  ],
  providers: [
    CourierManagerService,
    CourierWebhookService,
    CourierWebhookConsumerService,
    CourierTrackingService,
    CourierTokenService,
    CourierCustomerHistoryService,
    WebhookAttemptService,
    WebhookRateLimitCaptureMiddleware,
    WebhookRawBodyCapture,
    EncryptionService,
    SteadfastCredentialSetsService,
    CourierAccountsService,
  ],
  exports: [
    CourierManagerService,
    CourierWebhookService,
    CourierWebhookConsumerService,
    CourierTrackingService,
    CourierCustomerHistoryService,
    WebhookAttemptService,
    SteadfastCredentialSetsService,
    CourierAccountsService,
  ],
  // DatabaseModule + ClosureFlagsModule: 'courier-manager.reads'
  // dual-path (packet9 batch B). Safe while flag off: pool is lazy,
  // first withTenant only when closure enabled. Registry entry +
  // DRIZZLE_CLOSURE_COURIER_MANAGER_READS (+_TENANTS) companions in
  // docker-compose.yml, .env.example, apps/backend/.env.example and
  // portainer/portainer-stack.json land in the integration packet;
  // defaults off (fail-to-Prisma).
  imports: [
    forwardRef(() => OrdersModule),
    ReturnsModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
})
export class CourierManagerModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(WebhookRateLimitCaptureMiddleware)
      .forRoutes('webhooks/courier');
  }
}
