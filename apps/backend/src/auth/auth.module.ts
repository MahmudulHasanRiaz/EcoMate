import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

// Identity collapse (2026-12-07): no JwtModule/PassportModule — legacy
// JWT login is deleted with the UserProfile password column; sessions
// are verified against the central auth service by CentralSessionAuthGuard.
@Module({
  imports: [EmailModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [AuthController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
