import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  ConsoleInboxService,
  type ProxyResult,
  type PublicLiveChatAction,
} from './console-inbox.service';

function clientIp(req: any): string {
  return (
    req?.ip ||
    req?.socket?.remoteAddress ||
    req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
    'unknown'
  );
}

/**
 * Public website live chat for the EcoMate landing/console sites.
 * No auth (the visitor session is issued by the tenant backend and
 * carried in the body/query); per-IP rate limited in
 * ConsoleInboxService.forwardPublic, following the public-leads
 * pattern. Forwards to the tenant backend's visitor routes under
 * `/internal/console-inbox/public/*`, scoped to the system tenant,
 * with NO operator identity headers. The backend answers
 * `{ enabled: false }`-style status when the website channel is off,
 * so the widget simply stays hidden.
 */
@Controller('public/live-chat')
export class PublicLiveChatController {
  constructor(private readonly inbox: ConsoleInboxService) {}

  private async send(reply: FastifyReply, result: ProxyResult) {
    return reply.code(result.status).send(result.body ?? undefined);
  }

  private proxy(
    reply: FastifyReply,
    req: any,
    action: PublicLiveChatAction,
    method: string,
    path: string,
    query?: Record<string, unknown>,
    body?: unknown,
  ) {
    return this.inbox
      .forwardPublic({ action, ip: clientIp(req), method, path, query, body })
      .then((result) => this.send(reply, result));
  }

  @Get('status')
  status(
    @Query() query: Record<string, unknown>,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(reply, req, 'status', 'GET', 'public/status', query);
  }

  @Post('conversations')
  start(
    @Body() body: unknown,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      req,
      'start',
      'POST',
      'public/conversations',
      undefined,
      body ?? {},
    );
  }

  @Post('conversations/:id/profile')
  profile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      req,
      'profile',
      'POST',
      `public/conversations/${encodeURIComponent(id)}/profile`,
      undefined,
      body ?? {},
    );
  }

  @Get('conversations/:id/messages')
  messages(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      req,
      'readMessages',
      'GET',
      `public/conversations/${encodeURIComponent(id)}/messages`,
      query,
    );
  }

  @Post('conversations/:id/messages')
  postMessage(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    return this.proxy(
      reply,
      req,
      'postMessage',
      'POST',
      `public/conversations/${encodeURIComponent(id)}/messages`,
      undefined,
      body ?? {},
    );
  }
}
