import { Global, Logger, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { EmailQueueModule } from './email-queue/email-queue.module';
import { ImportQueueModule } from './import-queue/import-queue.module';
import { MediaQueueModule } from '../media/media-queue/media-queue.module';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      useFactory: () => {
        let host = process.env['REDIS_HOST'] || 'localhost';
        let port = Number(process.env['REDIS_PORT']) || 6379;
        let password = process.env['REDIS_PASSWORD'] || undefined;
        let username: string | undefined;
        let db: number | undefined;
        let tls: Record<string, never> | undefined;
        const redisUrl = process.env['REDIS_URL'];
        if (redisUrl && !process.env['REDIS_HOST']) {
          try {
            const url = new URL(redisUrl);
            host = url.hostname || host;
            port = Number(url.port) || port;
            username = url.username
              ? decodeURIComponent(url.username)
              : undefined;
            password = url.password
              ? decodeURIComponent(url.password)
              : password;
            const parsedDb = Number(url.pathname.replace(/^\//, ''));
            db = Number.isInteger(parsedDb) && parsedDb >= 0
              ? parsedDb
              : undefined;
            tls = url.protocol === 'rediss:' ? {} : undefined;
          } catch (err) {
            // Malformed REDIS_URL must not silently fall back to
            // localhost — queues would connect nowhere (or to a local
            // dev Redis) with no trace.
            new Logger('QueueModule').error(
              `Malformed REDIS_URL, falling back to REDIS_HOST/localhost: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        return {
          connection: {
            host,
            port,
            username,
            password,
            db,
            tls,
          },
          // removeOnFail retention is 1000 everywhere (launch gaps
          // slice B): true/20/50 trimmed failed jobs before ops (or
          // the queue watcher's failed-increase alert) could see
          // them at launch volume. Bounded count, not age, so Redis
          // memory stays predictable under noeviction.
          defaultJobOptions: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: 100,
            removeOnFail: 1000,
          },
        };
      },
    }),
    EmailQueueModule,
    ImportQueueModule,
    MediaQueueModule,
  ],
  exports: [BullModule, EmailQueueModule, ImportQueueModule, MediaQueueModule],
})
export class QueueModule {}
