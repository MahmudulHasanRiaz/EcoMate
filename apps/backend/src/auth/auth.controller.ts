import {
  Controller,
  Post,
  Get,
  Put,
  Body,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { Public } from '../common/decorators/public.decorator';
import { OwnScoped } from '../common/decorators/own-scoped.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { assertNotImpersonated } from '../common/utils/impersonation';

/**
 * Identity collapse (2026-12-07): registration, login, admin-login,
 * token refresh, logout and the OTP password reset are deleted — they
 * live on the central auth service (they answered 410 in Better Auth
 * mode since Phase 3) and the tenant DB no longer holds the password /
 * role columns they needed. This controller keeps the thin-profile
 * surface: me / updateProfile / changePassword (central) and the
 * email-verification OTP flow.
 */
@SkipSubscription()
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @RateLimitPolicy('auth')
  @OwnScoped()
  @Get('me')
  async me(@CurrentUser() user: any) {
    // The role is the guard-resolved org role on the request user —
    // the profile stores none anymore.
    const profile = await this.authService.me(user.userId, user.role);
    // Include permissions from the guard when present, else compute
    // them with the shared loader. Shared computation lives in
    // AuthService.
    let permissions = user.permissions;
    if (!permissions || !Array.isArray(permissions)) {
      permissions = await this.authService.computePermissionsForUser(user);
    }
    return { ...profile, permissions };
  }

  @RateLimitPolicy('auth')
  @OwnScoped()
  @Put('me')
  @HttpCode(HttpStatus.OK)
  async updateProfile(
    @CurrentUser() user: { userId: string },
    @Body() dto: UpdateProfileDto,
  ) {
    return this.authService.updateProfile(user.userId, dto);
  }

  @RateLimitPolicy('auth')
  @OwnScoped()
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser() user: { userId: string },
    @Body() dto: ChangePasswordDto,
    @Req() req: { headers?: Record<string, string | string[] | undefined> },
  ) {
    // An impersonated platform operator must never be able to change the
    // tenant owner's password — that would lock the owner out of their
    // own account. Owner password resets go through the platform console
    // (audited there) instead.
    assertNotImpersonated(user, 'Password changes');
    // Central-ba mode needs the session cookie + tenant Host so the
    // service can authenticate the change-password call (H9/H10).
    const cookie = req?.headers?.['cookie'];
    const host = req?.headers?.['host'];
    return this.authService.changePassword(user.userId, dto, {
      cookie: typeof cookie === 'string' ? cookie : undefined,
      host: typeof host === 'string' ? host : undefined,
    });
  }

  @Public()
  @RateLimitPolicy('auth')
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto.token);
  }
}
