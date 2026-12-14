import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { InboxService } from './inbox.service';
import { signInboxSocketTicket } from './inbox-state';
import { requireTenantId } from '../tenancy/tenant-context';
import {
  AddConversationTagDto,
  CollectCustomerInfoDto,
  BulkConversationsDto,
  ConnectIntentDto,
  WhatsAppEmbeddedSignupDto,
  CreateInboxEntityDto,
  LinkConnectionEntityDto,
  CreateAutoReplyRuleDto,
  CreateSavedReplyDto,
  EditMessageDto,
  HandoverDto,
  PostMessageDto,
  StartConversationDto,
  ReactToMessageDto,
  TypingDto,
  UpdateAutoReplyRuleDto,
  UpdateConversationDto,
  UpdateSavedReplyDto,
} from './dto/inbox.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';

/**
 * Unified Inbox V1 (roadmap §7) — separate add-on feature
 * `admin_unified_inbox`; permission module `inbox`
 * (view/create/edit/delete_inbox + assign_inbox + manage_channels_inbox).
 * Superadmin/admin hold every catalogue key via the effective-permissions
 * loader, so owner/admin bypass is the existing pattern, not a special case.
 */
@RequiresFeature('admin_unified_inbox')
@Roles('superadmin', 'admin', 'employee')
@Controller('inbox')
export class InboxController {
  constructor(private readonly svc: InboxService) {}

  @Permissions('view_inbox')
  @Get('overview')
  overview(@CurrentUser() user: { userId: string }) {
    return this.svc.overview(user?.userId);
  }

  // ── Channels ────────────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('channels')
  listChannels() {
    return this.svc.listChannels();
  }

  @Permissions('manage_channels_inbox')
  @Post('channels/website/enable')
  enableWebsite() {
    return this.svc.enableWebsite();
  }

  @Permissions('manage_channels_inbox')
  @Post('channels/website/disable')
  disableWebsite() {
    return this.svc.disableWebsite();
  }

  @Permissions('view_inbox')
  @Get('channels/entities')
  listChannelEntities(@Query('channel') channel?: string) {
    return this.svc.listChannelEntities(channel);
  }

  @Permissions('manage_channels_inbox')
  @Post('channels/entities')
  createChannelEntity(@Body() dto: CreateInboxEntityDto) {
    return this.svc.createChannelEntity(dto);
  }

  @Permissions('manage_channels_inbox')
  @Patch('channels/connections/:id/entity')
  linkConnectionEntity(
    @Param('id') id: string,
    @Body() dto: LinkConnectionEntityDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.linkConnectionEntity(
      id,
      dto.salesChannelEntityId,
      user?.userId,
    );
  }

  @Permissions('manage_channels_inbox')
  @Delete('channels/connections/:id')
  disconnectConnection(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.disconnectConnection(id, user?.userId);
  }

  /**
   * Mint a 60s Socket.IO ticket. This endpoint carries the full HTTP
   * guard chain (tenant, subscription, feature, role, permission), so
   * the socket handshake itself only verifies the signed ticket.
   */
  @Permissions('view_inbox')
  @Post('realtime-ticket')
  realtimeTicket(
    @CurrentUser() user: { userId: string; permissions?: string[] },
  ) {
    return {
      ticket: signInboxSocketTicket({
        tenantId: requireTenantId(),
        actor: 'admin',
        userId: user.userId,
        permissions: user.permissions ?? [],
      }),
      expiresInSeconds: 60,
    };
  }

  @Permissions('manage_channels_inbox')
  @Post('channels/:channel/connect-intent')
  connectIntent(
    @Param('channel') channel: string,
    @Body() dto: ConnectIntentDto,
    @Req() req: any,
  ) {
    return this.svc.connectIntent(
      channel, dto?.salesChannelEntityId, req?.headers?.origin,
    );
  }

  @Permissions('manage_channels_inbox')
  @Post('channels/whatsapp/embedded-signup')
  whatsappEmbeddedSignup(@Body() dto: WhatsAppEmbeddedSignupDto) {
    return this.svc.whatsappEmbeddedSignup(dto);
  }

  // ── Staff ───────────────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('staff-candidates')
  staffCandidates() {
    return this.svc.staffCandidates();
  }

  @Permissions('view_inbox')
  @Get('staff-performance')
  staffPerformance() {
    return this.svc.staffPerformance();
  }

  // ── Tags ────────────────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('tags')
  listTags() {
    return this.svc.listTags();
  }

  // ── Saved replies ───────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('saved-replies')
  listSavedReplies(@Query('channel') channel?: string) {
    return this.svc.listSavedReplies(channel);
  }

  @Permissions('create_inbox')
  @Post('saved-replies')
  createSavedReply(
    @Body() dto: CreateSavedReplyDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.createSavedReply(dto, user?.userId);
  }

  @Permissions('edit_inbox')
  @Patch('saved-replies/:id')
  updateSavedReply(
    @Param('id') id: string,
    @Body() dto: UpdateSavedReplyDto,
  ) {
    return this.svc.updateSavedReply(id, dto);
  }

  @Permissions('delete_inbox')
  @Delete('saved-replies/:id')
  deleteSavedReply(@Param('id') id: string) {
    return this.svc.deleteSavedReply(id);
  }

  // ── Auto-reply rules ────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('auto-reply-rules')
  listAutoReplyRules() {
    return this.svc.listAutoReplyRules();
  }

  @Permissions('create_inbox')
  @Post('auto-reply-rules')
  createAutoReplyRule(@Body() dto: CreateAutoReplyRuleDto) {
    return this.svc.createAutoReplyRule(dto);
  }

  @Permissions('edit_inbox')
  @Patch('auto-reply-rules/:id')
  updateAutoReplyRule(
    @Param('id') id: string,
    @Body() dto: UpdateAutoReplyRuleDto,
  ) {
    return this.svc.updateAutoReplyRule(id, dto);
  }

  @Permissions('delete_inbox')
  @Delete('auto-reply-rules/:id')
  deleteAutoReplyRule(@Param('id') id: string) {
    return this.svc.deleteAutoReplyRule(id);
  }

  // ── Conversations ───────────────────────────────────────────────────

  @Permissions('view_inbox')
  @Get('conversations')
  listConversations(
    @Query() query: Record<string, string | undefined>,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.listConversations({
      search: query.search,
      channel: query.channel,
      connectionId: query.connectionId,
      salesChannelEntityId: query.salesChannelEntityId,
      entityId: query.entityId,
      status: query.status,
      assigned: query.assigned,
      queue: query.queue,
      unread: query.unread,
      tag: query.tag,
      tagId: query.tagId,
      activityFrom: query.activityFrom,
      activityTo: query.activityTo,
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      customerState: query.customerState,
      orderState: query.orderState,
      sort: query.sort,
      cursor: query.cursor,
      limit: query.limit ? parseInt(query.limit, 10) : undefined,
      currentUserId: user?.userId,
    });
  }

  @PermissionsAny('edit_inbox', 'assign_inbox')
  @Post('conversations/bulk')
  bulkConversations(@Body() dto: BulkConversationsDto) {
    return this.svc.bulkConversations(dto);
  }

  @Permissions('view_inbox')
  @Get('conversations/:id')
  getConversation(@Param('id') id: string) {
    return this.svc.getConversation(id);
  }

  // Assign and status live on one PATCH; either the edit grant or the
  // narrower assign grant may use it.
  @PermissionsAny('edit_inbox', 'assign_inbox')
  @Patch('conversations/:id')
  updateConversation(
    @Param('id') id: string,
    @Body() dto: UpdateConversationDto,
  ) {
    return this.svc.updateConversation(id, dto);
  }

  @Permissions('view_inbox')
  @Get('conversations/:id/messages')
  listMessages(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listMessages(
      id,
      cursor,
      limit ? parseInt(limit, 10) : undefined,
    );
  }

  @Permissions('create_inbox')
  @Post('conversations/start')
  startConversation(@Body() dto: StartConversationDto, @CurrentUser() user: { userId: string }) {
    return this.svc.startConversation(dto, user?.userId);
  }

  @Permissions('create_inbox')
  @Post('conversations/:id/messages')
  postMessage(
    @Param('id') id: string,
    @Body() dto: PostMessageDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.postMessage(id, dto, user?.userId);
  }

  /**
   * Staff chat-media upload for the admin composer. Same guardrails as
   * the visitor upload (allow-list, size/duration caps, magic bytes,
   * re-encode, rate limits). Multipart file + optional
   * durationSeconds field; returns the attachment to send.
   */
  @Permissions('create_inbox')
  @Post('conversations/:id/upload')
  async uploadChatMedia(
    @Param('id') id: string,
    @Req() req: any,
    @CurrentUser() user: { userId: string },
  ) {
    const file = await req.file();
    if (!file) throw new BadRequestException('No file uploaded');
    // Read fields only AFTER draining the file stream: file.fields is a
    // live view of the multipart body parsed so far, and fields appended
    // after the file part are not present when req.file() resolves (see
    // the visitor upload handler — same @fastify/multipart behaviour).
    const buffer = await file.toBuffer();
    const durationSeconds =
      file.fields?.durationSeconds && typeof file.fields.durationSeconds === 'object'
        ? Number((file.fields.durationSeconds as { value?: unknown }).value ?? NaN)
        : null;
    return this.svc.uploadChatMedia(
      id,
      {
        buffer,
        mimetype: file.mimetype ?? '',
        filename: file.filename ?? 'upload',
        size: buffer.length,
        durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
      },
      user?.userId,
    );
  }

  /**
   * Moderation: block or restore the media on one chat message.
   * Blocked media renders as 'removed by the store' in admin + widget.
   */
  @Permissions('edit_inbox')
  @Post('conversations/:id/messages/:messageId/media')
  setMessageMediaStatus(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() dto: { status?: string },
    @CurrentUser() user: { userId: string },
  ) {
    if (dto?.status !== 'blocked' && dto?.status !== 'ok') {
      throw new BadRequestException("status must be 'blocked' or 'ok'");
    }
    return this.svc.setMessageMediaStatus(id, messageId, dto.status, user?.userId);
  }

  /** Staff reaction; empty emoji removes it. */
  @Permissions('create_inbox')
  @Post('conversations/:id/messages/:messageId/reactions')
  reactToMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() dto: ReactToMessageDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.reactToMessage(id, messageId, dto, user?.userId);
  }

  /** Edit own message — website channel only (400 elsewhere, honest). */
  @Permissions('edit_inbox')
  @Patch('conversations/:id/messages/:messageId')
  editMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() dto: EditMessageDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.editMessage(id, messageId, dto, user?.userId);
  }

  /** Soft-delete own message — website channel only (400 elsewhere). */
  @Permissions('delete_inbox')
  @Delete('conversations/:id/messages/:messageId')
  deleteMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.deleteMessage(id, messageId, user?.userId);
  }

  /** Staff typing indicator (realtime + provider seam where present). */
  @Permissions('create_inbox')
  @Post('conversations/:id/typing')
  sendTyping(
    @Param('id') id: string,
    @Body() dto: TypingDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.sendTyping(id, dto ?? {}, user?.userId);
  }

  /** Internal reassignment and/or provider thread-control handover. */
  @PermissionsAny('edit_inbox', 'assign_inbox')
  @Post('conversations/:id/handover')
  handoverConversation(
    @Param('id') id: string,
    @Body() dto: HandoverDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.handoverConversation(id, dto ?? {}, user?.userId);
  }

  /** One-click collect: save an email/phone/address from a message to the customer profile. */
  @Permissions('edit_inbox')
  @Post('conversations/:id/collect')
  collectFromMessage(
    @Param('id') id: string,
    @Body() dto: CollectCustomerInfoDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.collectFromMessage(id, dto, user?.userId);
  }

  @Permissions('edit_inbox')
  @Post('conversations/:id/tags')
  addConversationTag(
    @Param('id') id: string,
    @Body() dto: AddConversationTagDto,
  ) {
    return this.svc.addConversationTag(id, dto);
  }

  @Permissions('edit_inbox')
  @Delete('conversations/:id/tags/:tagId')
  removeConversationTag(
    @Param('id') id: string,
    @Param('tagId') tagId: string,
  ) {
    return this.svc.removeConversationTag(id, tagId);
  }
}
