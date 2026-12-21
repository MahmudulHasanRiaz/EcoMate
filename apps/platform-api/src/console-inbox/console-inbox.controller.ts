import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  CurrentPlatformUser,
  type PlatformRequestUser,
} from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import {
  ConsoleInboxService,
  type ProxyResult,
} from './console-inbox.service';

/**
 * Console (sales & support) inbox proxy.
 *
 * Explicit routes only — there is no wildcard-route pattern anywhere
 * in platform-api, and an explicit table is what keeps the role
 * matrix honest: reads follow READ_ROLES, conversation/tag/reply
 * writes are SUPERADMIN + SUPPORT (BILLING reads but never replies
 * to a customer), and channel connect/disconnect + the website
 * live-chat toggle are SUPERADMIN only (they bind external accounts
 * to the platform). Every handler forwards method/path/query/body
 * verbatim to the tenant backend's `/internal/console-inbox/*`
 * surface, scoped to the system tenant by ConsoleInboxService; the
 * upstream status/body are sent back as-is via @Res().
 */

const WRITE_ROLES = ['SUPERADMIN', 'SUPPORT'] as const;
const CHANNEL_ADMIN_ROLES = ['SUPERADMIN'] as const;

@Controller('console-inbox')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class ConsoleInboxController {
  constructor(private readonly inbox: ConsoleInboxService) {}

  private async send(reply: FastifyReply, result: ProxyResult) {
    return reply.code(result.status).send(result.body ?? undefined);
  }

  private proxy(
    reply: FastifyReply,
    operator: PlatformRequestUser | undefined,
    method: string,
    path: string,
    query?: Record<string, unknown>,
    body?: unknown,
  ) {
    return this.inbox
      .forwardOperator({ method, path, query, body, operator })
      .then((result) => this.send(reply, result));
  }

  @Get('overview')
  @Roles(...READ_ROLES)
  overview(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'overview', query);
  }

  @Get('channels')
  @Roles(...READ_ROLES)
  channels(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'channels', query);
  }

  @Post('channels/website/enable')
  @Roles(...CHANNEL_ADMIN_ROLES)
  enableWebsite(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'POST', 'channels/website/enable', undefined, body ?? {});
  }

  @Post('channels/website/disable')
  @Roles(...CHANNEL_ADMIN_ROLES)
  disableWebsite(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'POST', 'channels/website/disable', undefined, body ?? {});
  }

  @Post('channels/:channel/connect-intent')
  @Roles(...CHANNEL_ADMIN_ROLES)
  connectIntent(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('channel') channel: string,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'POST',
      `channels/${encodeURIComponent(channel)}/connect-intent`,
      undefined,
      body ?? {},
    );
  }

  @Delete('channels/connections/:id')
  @Roles(...CHANNEL_ADMIN_ROLES)
  disconnect(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'DELETE',
      `channels/connections/${encodeURIComponent(id)}`,
    );
  }

  @Get('conversations')
  @Roles(...READ_ROLES)
  conversations(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'conversations', query);
  }

  @Post('conversations/start')
  @Roles(...WRITE_ROLES)
  startConversation(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'POST', 'conversations/start', undefined, body ?? {});
  }

  @Get('conversations/:id')
  @Roles(...READ_ROLES)
  conversation(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'GET',
      `conversations/${encodeURIComponent(id)}`,
      query,
    );
  }

  @Patch('conversations/:id')
  @Roles(...WRITE_ROLES)
  updateConversation(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'PATCH',
      `conversations/${encodeURIComponent(id)}`,
      undefined,
      body ?? {},
    );
  }

  @Get('conversations/:id/messages')
  @Roles(...READ_ROLES)
  messages(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'GET',
      `conversations/${encodeURIComponent(id)}/messages`,
      query,
    );
  }

  @Post('conversations/:id/messages')
  @Roles(...WRITE_ROLES)
  sendMessage(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'POST',
      `conversations/${encodeURIComponent(id)}/messages`,
      undefined,
      body ?? {},
    );
  }

  @Get('tags')
  @Roles(...READ_ROLES)
  tags(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'tags', query);
  }

  @Post('tags')
  @Roles(...WRITE_ROLES)
  createTag(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'POST', 'tags', undefined, body ?? {});
  }

  @Patch('tags/:id')
  @Roles(...WRITE_ROLES)
  updateTag(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'PATCH',
      `tags/${encodeURIComponent(id)}`,
      undefined,
      body ?? {},
    );
  }

  @Delete('tags/:id')
  @Roles(...WRITE_ROLES)
  deleteTag(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'DELETE', `tags/${encodeURIComponent(id)}`);
  }

  @Get('saved-replies')
  @Roles(...READ_ROLES)
  savedReplies(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'saved-replies', query);
  }

  @Post('saved-replies')
  @Roles(...WRITE_ROLES)
  createSavedReply(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'POST', 'saved-replies', undefined, body ?? {});
  }

  @Patch('saved-replies/:id')
  @Roles(...WRITE_ROLES)
  updateSavedReply(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'PATCH',
      `saved-replies/${encodeURIComponent(id)}`,
      undefined,
      body ?? {},
    );
  }

  @Delete('saved-replies/:id')
  @Roles(...WRITE_ROLES)
  deleteSavedReply(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      user,
      'DELETE',
      `saved-replies/${encodeURIComponent(id)}`,
    );
  }

  @Get('staff-candidates')
  @Roles(...READ_ROLES)
  staffCandidates(
    @CurrentPlatformUser() user: PlatformRequestUser | undefined,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, user, 'GET', 'staff-candidates', query);
  }
}
