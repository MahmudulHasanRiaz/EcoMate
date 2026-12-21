import {
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { CentralSessionAuthGuard } from './central-session-auth.guard';
import { CurrentPlatformUser } from './current-platform-user.decorator';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateMeDto } from './dto/update-me.dto';

/**
 * Better Auth only: sign-in (password, email code, social, TOTP)
 * happens against the central auth service directly. This controller
 * is the console shim for the operator profile, change-password and
 * a script logout — there are no login/refresh/MFA endpoints here.
 */
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('logout')
  @HttpCode(200)
  logout(@Req() req: any) {
    return this.auth.logout(req?.headers?.cookie, req?.headers?.host);
  }

  @Get('me')
  @UseGuards(CentralSessionAuthGuard)
  me(@CurrentPlatformUser() user: { id: string; role: string }, @Req() req: any) {
    // The guard stashed the verified BA session on the request; /me
    // reads `twoFactorEnabled` from it — BA is the MFA source of truth.
    const twoFactorEnabled = req?.centralSession?.user?.twoFactorEnabled;
    return this.auth.me(
      user.id,
      typeof twoFactorEnabled === 'boolean' ? twoFactorEnabled : undefined,
      { id: user.id, role: user.role },
    );
  }

  @Patch('me')
  @UseGuards(CentralSessionAuthGuard)
  updateMe(
    @CurrentPlatformUser() user: { id: string; role: string },
    @Body() dto: UpdateMeDto,
  ) {
    return this.auth.updateMe(user.id, dto, {
      id: user.id,
      role: user.role,
    });
  }

  @Post('change-password')
  @HttpCode(200)
  @UseGuards(CentralSessionAuthGuard)
  changePassword(
    @CurrentPlatformUser() user: { id: string; role: string },
    @Body() dto: ChangePasswordDto,
    @Req() req: any,
  ) {
    return this.auth.changePassword(
      user.id,
      dto,
      req?.headers?.cookie,
      req?.headers?.host,
      { id: user.id, role: user.role },
    );
  }
}
