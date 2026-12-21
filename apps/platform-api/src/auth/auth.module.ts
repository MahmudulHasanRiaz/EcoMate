import { Global, Module } from '@nestjs/common';
import { PlatformDatabaseModule } from '../database';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CentralAuthClient } from './central-auth.client';
import { CentralSessionAuthGuard } from './central-session-auth.guard';
import { RolesGuard } from './roles.guard';

@Global()
@Module({
  imports: [PlatformDatabaseModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    RolesGuard,
    CentralAuthClient,
    CentralSessionAuthGuard,
  ],
  exports: [
    AuthService,
    RolesGuard,
    CentralAuthClient,
    CentralSessionAuthGuard,
  ],
})
export class AuthModule {}
