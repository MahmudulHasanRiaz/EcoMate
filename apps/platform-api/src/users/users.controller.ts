import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import type { PlatformRequestUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AcceptInviteDto } from './dto/accept-invite.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { InviteUserDto } from './dto/invite-user.dto';
import { ResetMfaDto } from './dto/reset-mfa.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UsersService } from './users.service';

// Guards are per-method (auth.controller precedent): the invite-accept
// endpoint is public, everything else needs a session.
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('roles')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  roles() {
    return this.users.getRoles();
  }

  @Get()
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  list(
    @Query()
    query: {
      page?: string;
      limit?: string;
      role?: string;
      status?: string;
      search?: string;
    },
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.list(query, { id: user.id, role: user.role });
  }

  @Get('invites')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  invites(@CurrentPlatformUser() user: PlatformRequestUser) {
    return this.users.listInvites({ id: user.id, role: user.role });
  }

  @Get(':id')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  detail(
    @Param('id') id: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.detail(id, { id: user.id, role: user.role });
  }

  @Post()
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  create(
    @Body() dto: CreateUserDto,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.create(dto, user.id, { id: user.id, role: user.role });
  }

  @Patch(':id')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.update(id, dto, user.id, {
      id: user.id,
      role: user.role,
    });
  }

  @Delete(':id')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  remove(
    @Param('id') id: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.remove(id, user.id, { id: user.id, role: user.role });
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  resetPassword(
    @Param('id') id: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.resetPassword(id, user.id, { id: user.id, role: user.role });
  }

  @Post(':id/mfa/reset')
  @HttpCode(200)
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  resetMfa(
    @Param('id') id: string,
    @Body() dto: ResetMfaDto,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.resetMfa(id, user.id, dto ?? {}, { id: user.id, role: user.role });
  }

  @Get(':id/sessions')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  listSessions(
    @Param('id') id: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.listSessions(id, { id: user.id, role: user.role });
  }

  @Delete(':id/sessions/:sessionId')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  revokeSession(
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.revokeSession(id, sessionId, user.id, {
      id: user.id,
      role: user.role,
    });
  }

  @Post('invite')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  invite(
    @Body() dto: InviteUserDto,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.invite(dto, user.id, { id: user.id, role: user.role });
  }

  @Delete('invites/:id')
  @UseGuards(CentralSessionAuthGuard, RolesGuard)
  @Roles('SUPERADMIN')
  revokeInvite(
    @Param('id') id: string,
    @CurrentPlatformUser() user: PlatformRequestUser,
  ) {
    return this.users.revokeInvite(id, user.id, {
      id: user.id,
      role: user.role,
    });
  }

  @Post('invite/accept')
  @HttpCode(200)
  accept(@Body() dto: AcceptInviteDto) {
    return this.users.acceptInvite(dto);
  }
}
