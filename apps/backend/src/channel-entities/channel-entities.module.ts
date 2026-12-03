import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ChannelEntitiesController } from './channel-entities.controller';
import { ChannelEntitiesService } from './channel-entities.service';
@Module({ imports: [PrismaModule], controllers: [ChannelEntitiesController], providers: [ChannelEntitiesService], exports: [ChannelEntitiesService] })
export class ChannelEntitiesModule {}
