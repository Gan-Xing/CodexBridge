import crypto from 'node:crypto';
import { parseBridgeCommand } from '../../core/command_parser.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WeixinDeliveryJournal } from './delivery_journal.js';
import { WeixinAccountStore } from './account_store.js';
import {
  createWeixinOfficialTransport,
  type WeixinOfficialTransport,
} from './official/transport.js';
import {
  MessageItemType,
  type MessageItem,
  type WeixinMessage,
  type SendMessageResp,
} from './official/types.js';
import {
  findAccountIdsByContextToken,
  getContextToken as getStoredContextToken,
  restoreContextTokens as restoreStoredContextTokens,
  setContextToken as setStoredContextToken,
} from './official/context_tokens.js';
import {
  assertSessionActive,
  getRemainingPauseMs,
  isSessionPaused,
  pauseSession,
  SESSION_EXPIRED_ERRCODE,
} from './official/session_guard.js';
import { WeixinConfigManager } from './official/config_cache.js';
import { downloadMediaFromItem, readWeixinVoice } from './official/media/media_download.js';
import { maxVoiceMs } from './official/media/silk_transcode.js';
import { attachVoiceReader, literalVoiceText } from '../../core/weixin_voice.js';
import { getExtensionFromMime, getMimeFromFilename } from './official/media/mime.js';
import { buildTextMessageReq } from './official/send.js';
import { isWeixinSendResponseError } from './official/send.js';
import { loadWeixinConfig, validateWeixinConfig, type WeixinConfig } from './config.js';
import { formatWeixinText, splitWeixinText } from './formatting.js';
import { writeSequencedDebugLog } from '../../core/sequenced_stderr.js';
import { createI18n, type Translator } from '../../i18n/index.js';
import type {
  InboundAttachment,
  InboundTextEvent,
  PlatformDeliveryRequest,
  PlatformMediaDeliveryResult,
  PlatformStatusInfo,
  PlatformPluginContract,
} from '../../types/platform.js';

const TYPING_START = 1;
const TYPING_STOP = 2;
const WEIXIN_SEND_MESSAGE_TIMEOUT_MS = 30_000;
const WEIXIN_RATE_LIMIT_RETRY_STEP_MS = 5_000;

interface WeixinScope {
  chatType: 'group' | 'dm';
  externalScopeId: string;
}

interface WeixinInboundPayload extends WeixinMessage {
  room_id?: string;
  chat_room_id?: string;
  msg_type?: number;
}

interface WeixinInboundMetadata extends Record<string, unknown> {
  weixin: {
    accountId: string;
    senderId: string;
    roomId: string | null;
    chatType: 'group' | 'dm';
    messageId: string | null;
    contextTokenPresent: boolean;
    attachmentCount: number;
    attachmentErrors?: string[];
    voice?: 'transcript' | 'pending' | 'long' | 'invalid';
  };
}

interface WeixinNormalizedEvent extends InboundTextEvent {
  metadata: WeixinInboundMetadata;
}

interface WeixinTextDelivery extends PlatformDeliveryRequest {
  kind: 'weixin.sendmessage';
  payload: {
    msg: {
      from_user_id: string;
      to_user_id: string;
      client_id: string;
      message_type: number;
      message_state: number;
      item_list: Array<{ type: number; text_item: { text: string } }>;
      context_token?: string;
    };
  };
}

interface WeixinTypingDelivery extends PlatformDeliveryRequest {
  kind: 'weixin.sendtyping';
  payload: {
    ilink_user_id: string;
    typing_ticket: string;
    status: number;
  };
}

export type WeixinServiceActivity =
  | { kind: 'poll_ok' | 'poll_error' | 'reauthorization_required' }
  | { kind: 'inbound' | 'receipt'; messageId: string | null };

interface WeixinPlatformPluginOptions {
  beforePoll?: () => void;
  onActivity?: (activity: WeixinServiceActivity) => void;
  config?: WeixinConfig;
  accountStore?: WeixinAccountStore;
  chunkIntervalMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  locale?: string | null;
}

export class WeixinPlatformPlugin implements Pick<PlatformPluginContract, 'id' | 'displayName' | 'start' | 'stop' | 'normalizeInboundEvent' | 'buildTextDeliveries' | 'sendText' | 'sendTyping' | 'sendMedia'> {
  constructor({
    config,
    accountStore,
    beforePoll,
    onActivity,
    chunkIntervalMs = 3000,
    sleepImpl = sleep,
    nowFn = Date.now,
    locale = null,
  }: WeixinPlatformPluginOptions = {}) {
    this.i18n = createI18n(locale);
    this.beforePoll = beforePoll;
    this.onActivity = onActivity;
    this.id = 'weixin';
    this.displayName = 'WeChat';
    this.accountStore = accountStore ?? new WeixinAccountStore();
    this.config = config ?? loadWeixinConfig({
      accountStore: this.accountStore,
    });
    this.running = false;
    this.reauthorizationRequired = false;
    this.typingTickets = new Map();
    this.configManager = null;
    this.client = null;
    this.chunkIntervalMs = chunkIntervalMs;
    this.sleepImpl = sleepImpl;
    this.nowFn = nowFn;
    this.messageSendQueue = Promise.resolve();
    this.nextMessageSendAt = 0;
  }

  private readonly beforePoll?: () => void;
  private readonly onActivity?: (activity: WeixinServiceActivity) => void;
  id: string;
  displayName: string;
  accountStore: WeixinAccountStore;
  config: WeixinConfig;
  running: boolean;
  typingTickets: Map<string, string>;
  configManager: WeixinConfigManager | null;
  client: WeixinOfficialTransport | null;
  chunkIntervalMs: number;
  sleepImpl: (ms: number) => Promise<void>;
  nowFn: () => number;
  i18n: Translator;
  messageSendQueue: Promise<void>;
  nextMessageSendAt: number;
  reauthorizationRequired: boolean;

  private markSessionExpired(): void {
    this.reauthorizationRequired = true;
    pauseSession(this.config.accountId);
    this.onActivity?.({ kind: 'reauthorization_required' });
  }

  serviceHealth?: () => unknown;
  private journal?: WeixinDeliveryJournal;
  private readonly imageDownloads = new WeakMap<InboundAttachment, { path: string; dev: number; ino: number; mtimeMs: number }>();
  private activeDeliveries = new Map<number, Promise<{ success: boolean; error: string; errorCode?: number }>>();

  openDeliveryJournal() {
    if (!this.config.accountId) throw new Error('Missing WeChat account');
    return this.journal ??= new WeixinDeliveryJournal(this.config.accountsDir, this.config.accountId);
  }

  deliveryCommand(scope: string, text: string, locale?: string): string | null {
    const command = parseBridgeCommand(text);
    if (!this.journal || command?.name !== 'delivery' || command.helpRequested) return null;
    const i18n = locale ? createI18n(locale) : this.i18n;
    if (!command.args.length && !command.literal) return this.journal.status(scope, i18n);
    const action = command.action;
    const [, rawId, ...extra] = command.args;
    if (!extra.length && action === 'dismiss' && this.journal.dismiss(scope, rawId ?? '')) return i18n.t('weixin.delivery.dismissed');
    if (!extra.length && ['resend','confirm'].includes(action) && /^\d+$/.test(rawId ?? '')) {
      const updated = this.journal.resolve(scope, Number(rawId), action === 'confirm');
      return updated ? i18n.t('weixin.delivery.updated') : i18n.t('weixin.delivery.missing');
    }
    return i18n.t('weixin.delivery.usage');
  }

  markMediaPending(key: string, pending: boolean) {
    this.journal?.mediaPending(key, pending);
  }

  stageFinalReply(key: string, scope: string, content: string) {
    if (!content || !this.journal) return;
    this.journal.enqueue(key, 'final', scope, splitWeixinText(formatWeixinText(content), this.config.maxMessageLength));
  }

  async resumePendingReplies() {
    for (const id of this.journal?.due() ?? []) await this.deliverStoredReply(id);
  }

  async resumePendingNotifications(scope?: string) {
    for (const id of this.journal?.dueNotifications(scope) ?? []) {
      if (!this.running) break;
      // Another drain (timer or fresh DM) may have finished this row while we awaited earlier IDs.
      if (this.journal.isNotificationDue(id)) await this.deliverStoredReply(id);
    }
  }

  private deliverStoredReply(id: number) {
    const active = this.activeDeliveries.get(id);
    if (active) return active;
    const task = this.sendStoredChunks(id).finally(() => this.activeDeliveries.delete(id));
    this.activeDeliveries.set(id, task);
    return task;
  }

  private async sendStoredChunks(id: number): Promise<{ success: boolean; error: string; errorCode?: number }> {
    const reply = this.journal.read(id);
    for (const chunk of reply.chunks) {
      if (chunk.state === 'sent') continue;
      if (chunk.state !== 'pending') return { success: false, error: this.i18n.t('weixin.delivery.uncertain') };
      const token = getStoredContextToken(this.config.accountsDir, this.config.accountId, reply.scope);
      if (reply.notification && !this.isScopeAllowed({ chatType: 'dm', externalScopeId: reply.scope })) {
        for (const part of reply.chunks) part.text = '';
        this.journal.save(reply, 'failed');
        return { success: false, error: 'DM delivery disabled' };
      }
      if (reply.notification && !token) {
        this.journal.save(reply, 'waiting');
        return { success: false, error: 'Waiting for a fresh DM' };
      }
      if (!this.client || isSessionPaused(this.config.accountId)) {
        this.journal.save(reply, 'pending', 60_000);
        return { success: false, error: this.i18n.t('weixin.delivery.offline'), errorCode: SESSION_EXPIRED_ERRCODE };
      }
      // Claim this exact chunk before writing to the network. A crash leaves an uncertain receipt.
      chunk.state = 'sending';
      if (!this.journal.save(reply, 'sending')) return { success: false, error: 'Reply expired' };
      const delivery: WeixinTextDelivery = { kind: 'weixin.sendmessage', payload: buildTextMessageReq({
        to: reply.scope, text: chunk.text, contextToken: token, clientId: chunk.clientId,
      }) as WeixinTextDelivery['payload'] };
      const result = await this.sendDeliveryWithRetry({
        externalScopeId: reply.scope, delivery, maxAttempts: 1, requireReceipt: true,
        stillPending: () => this.journal?.isSending(id) ?? false,
      });
      if (!result.success) {
        chunk.state = result.uncertain ? 'unknown' : 'pending';
        if (reply.notification && !result.uncertain && result.errorCode === -2) {
          const current = getStoredContextToken(this.config.accountsDir, this.config.accountId, reply.scope);
          this.journal.save(reply, current && current !== token ? 'pending' : 'waiting');
        } else if (reply.notification && !result.uncertain && result.errorCode !== SESSION_EXPIRED_ERRCODE) {
          chunk.rejections = (chunk.rejections ?? 0) + 1;
          if (chunk.rejections >= 3) {
            for (const part of reply.chunks) part.text = '';
            this.journal.save(reply, 'failed');
          } else {
            this.journal.save(reply, 'pending', 60_000);
          }
        } else {
          this.journal.save(reply, chunk.state, 60_000);
        }
        return result;
      }
      chunk.state = 'sent';
      chunk.receipt = result.receipt ?? undefined;
      chunk.text = '';
      this.journal.save(reply, reply.chunks.every(c => c.state === 'sent') ? 'sent' : 'pending');
    }
    return { success: true, error: '' };
  }

  async start() {
    if (this.running && this.client) {
      return;
    }
    const errors = validateWeixinConfig(this.config, this.i18n.locale);
    if (errors.length > 0) {
      throw new Error(this.i18n.t('platform.weixin.plugin.startConfigError', { errors: errors.join('; ') }));
    }
    this.client = createWeixinOfficialTransport({
      baseUrl: this.config.baseUrl,
      token: this.config.token,
      locale: this.i18n.locale,
    });
    await this.notifyOnlineState('start');
    this.configManager = this.createConfigManager();
    restoreStoredContextTokens(this.config.accountsDir, this.config.accountId);
    this.running = true;
  }

  async stop() {
    this.running = false;
    await this.notifyOnlineState('stop');
    this.configManager?.clear();
    this.configManager = null;
    this.client = null;
  }

  async normalizeInboundEvent(payload: WeixinInboundPayload): Promise<WeixinNormalizedEvent | null> {
    const senderId = stringValue(payload.from_user_id);
    if (!senderId || senderId === this.config.accountId) {
      debugWeixin('drop_message', {
        reason: !senderId ? 'missing_sender' : 'self_message',
        messageId: stringValue(payload.message_id),
      });
      return null;
    }
    const scope = resolveWeixinScope(payload, this.config.accountId);
    if (!this.isScopeAllowed(scope)) {
      debugWeixin('drop_message', {
        reason: 'scope_not_allowed',
        scopeId: scope.externalScopeId,
        chatType: scope.chatType,
        messageId: stringValue(payload.message_id),
      });
      return null;
    }
    const items = payload.item_list ?? [];
    const voices = items.filter(item => Number(item.type) === MessageItemType.VOICE);
    const clip = voices[0]?.voice_item;
    const transcript = stringValue(clip?.text);
    let text = extractText(items);
    let voice: WeixinInboundMetadata['weixin']['voice'];
    if (voices.length) {
      if (voices.length !== 1 || items.some(i => isMediaItem(i) && Number(i.type) !== MessageItemType.VOICE)) voice = 'invalid';
      else if (transcript) {
        voice = 'transcript';
        text = literalVoiceText(text, transcript);
      } else if (!clip?.media?.aes_key || !(clip.media.full_url || clip.media.encrypt_query_param) || text) voice = 'invalid';
      else if (clip.playtime != null && (!Number.isFinite(clip.playtime) || clip.playtime < 0 || clip.playtime > maxVoiceMs)) voice = 'long';
      else voice = 'pending';
      if (voice !== 'transcript') text = '';
    }
    const { attachments, errors: attachmentErrors } = voice ? { attachments: [], errors: [] } : await this.downloadInboundAttachments(payload);
    if (!voice && !text && attachments.length === 0 && attachmentErrors.length === 0) {
      debugWeixin('drop_message', {
        reason: 'no_supported_content',
        scopeId: scope.externalScopeId,
        chatType: scope.chatType,
        messageId: stringValue(payload.message_id),
        itemTypes: Array.isArray(payload.item_list) ? payload.item_list.map((item) => Number(item?.type)) : [],
      });
      return null;
    }
    const contextToken = stringValue(payload.context_token);
    if (contextToken) {
      // A group token must never replace the sender's private reply context.
      setStoredContextToken(this.config.accountsDir, this.config.accountId, scope.externalScopeId, contextToken);
    }
    this.onActivity?.({ kind: 'inbound', messageId: stringValue(payload.message_id) });
    debugWeixin('accept_message', {
      scopeId: scope.externalScopeId,
      chatType: scope.chatType,
      messageId: stringValue(payload.message_id),
      text: voice ? '[voice]' : text,
      attachmentCount: attachments.length,
      attachmentErrors,
    });
    const event: WeixinNormalizedEvent = {
      platform: this.id,
      externalScopeId: scope.externalScopeId,
      text,
      attachments,
      metadata: {
        weixin: {
          accountId: this.config.accountId,
          senderId,
          roomId: scope.chatType === 'group' ? scope.externalScopeId : null,
          chatType: scope.chatType,
          messageId: stringValue(payload.message_id),
          contextTokenPresent: Boolean(contextToken),
          attachmentCount: attachments.length,
          attachmentErrors,
          ...(voice ? { voice } : {}),
        },
      },
    };
    if (voice === 'pending' && scope.chatType === 'dm') {
      const source = { ...clip, media: { ...clip.media } };
      attachVoiceReader(event.metadata.weixin, signal => readWeixinVoice(source, this.config.cdnBaseUrl, signal));
    }
    return event;
  }

  buildTextDeliveries({ externalScopeId, content }: { externalScopeId: string; content: string }): WeixinTextDelivery[] {
    const contextToken = getStoredContextToken(this.config.accountsDir, this.config.accountId, externalScopeId);
    return splitWeixinText(formatWeixinText(content), this.config.maxMessageLength).map((text) => ({
      kind: 'weixin.sendmessage',
      payload: buildTextMessageReq({
        to: externalScopeId,
        text,
        contextToken,
        clientId: `codexbridge-weixin-${crypto.randomUUID()}`,
      }) as WeixinTextDelivery['payload'],
    }));
  }

  loadSyncCursor() {
    return this.accountStore.loadSyncCursor(this.config.accountId);
  }

  async pollOnce({ syncCursor: requestedSyncCursor = null }: { syncCursor?: string | null } = {}) {
    if (!this.client) {
      throw new Error(this.i18n.t('platform.weixin.plugin.pollOnceNotStarted'));
    }
    this.beforePoll?.();
    const remainingPauseMs = getRemainingPauseMs(this.config.accountId);
    if (remainingPauseMs > 0) {
      await this.sleepImpl(Math.min(remainingPauseMs, 5000));
      return {
        syncCursor: stringValue(requestedSyncCursor) ?? this.loadSyncCursor(),
        events: [],
        raw: {
          ret: SESSION_EXPIRED_ERRCODE,
          errcode: SESSION_EXPIRED_ERRCODE,
        },
      };
    }
    const syncCursor = stringValue(requestedSyncCursor) ?? this.loadSyncCursor();
    debugWeixin('poll_start', {
      accountId: this.config.accountId,
      baseUrl: this.config.baseUrl,
      syncCursorLength: typeof syncCursor === 'string' ? syncCursor.length : 0,
      syncCursorPreview: previewCursor(syncCursor),
    });
    const response = await this.client.getUpdates({ syncCursor }).catch((error) => {
      this.onActivity?.({ kind: 'poll_error' });
      throw error;
    });
    if (isSessionExpiredResponse(response)) {
      this.markSessionExpired();
      return {
        syncCursor,
        events: [],
        raw: response,
      };
    }
    if (!response.ret && !response.errcode) this.reauthorizationRequired = false;
    this.onActivity?.({ kind: (response.ret || response.errcode) ? 'poll_error' : 'poll_ok' });
    const nextCursor = stringValue(response.get_updates_buf);
    const rawMessages = Array.isArray(response.msgs) ? response.msgs as WeixinInboundPayload[] : [];
    debugWeixin('poll_result', {
      ret: response?.ret ?? null,
      messageCount: rawMessages.length,
      nextCursorLength: typeof nextCursor === 'string' ? nextCursor.length : 0,
      nextCursorPreview: previewCursor(nextCursor),
      summaries: rawMessages.map(summarizeInboundPayload),
    });
    const events: WeixinNormalizedEvent[] = [];
    const seenInboundKeys = new Set<string>();
    for (const message of rawMessages) {
      const dedupeKey = buildInboundDedupeKey(message);
      if (dedupeKey && seenInboundKeys.has(dedupeKey)) {
        debugWeixin('drop_message', {
          reason: 'duplicate_batch_message',
          messageId: stringValue(message.message_id),
        });
        continue;
      }
      const event = await this.normalizeInboundEvent(message);
      if (!event) {
        continue;
      }
      if (dedupeKey) {
        seenInboundKeys.add(dedupeKey);
      }
      const senderId = event.metadata?.weixin?.senderId;
      if (typeof senderId === 'string' && senderId) {
        try {
          await this.ensureTypingTicket(senderId);
        } catch {
          // Typing indicators are optional; message delivery should continue.
        }
      }
      events.push(event);
    }
    debugWeixin('poll_events', {
      eventCount: events.length,
      events: events.map((event) => ({
        scopeId: event.externalScopeId,
        textPreview: event.metadata?.weixin?.voice ? '[voice]' : previewText(event.text),
        attachmentCount: Array.isArray(event.attachments) ? event.attachments.length : 0,
        senderId: event.metadata?.weixin?.senderId ?? null,
        chatType: event.metadata?.weixin?.chatType ?? null,
        messageId: event.metadata?.weixin?.messageId ?? null,
      })),
    });
    return {
      syncCursor: nextCursor ?? syncCursor,
      events,
      raw: response,
    };
  }

  async commitSyncCursor(syncCursor: string | null | undefined): Promise<string> {
    const normalized = stringValue(syncCursor) ?? '';
    this.accountStore.saveSyncCursor(this.config.accountId, normalized);
    return normalized;
  }

  async downloadInboundAttachments(payload: WeixinInboundPayload): Promise<{
    attachments: InboundAttachment[];
    errors: string[];
  }> {
    const itemList = Array.isArray(payload.item_list) ? payload.item_list : [];
    const attachments: InboundAttachment[] = [];
    const errors: string[] = [];
    for (const item of itemList) {
      if (!isMediaItem(item) || Number(item.type) === MessageItemType.VOICE) {
        continue;
      }
      try {
        const media = await downloadMediaFromItem(item, {
          cdnBaseUrl: this.config.cdnBaseUrl,
          saveMedia: async (buffer, contentType, subdir, maxBytes, originalFilename) =>
            this.saveInboundMedia(buffer, contentType, subdir, maxBytes, originalFilename),
          label: `weixin message ${stringValue(payload.message_id) ?? crypto.randomUUID()}`,
        });
        const downloaded = convertDownloadedMediaToAttachments(item, media);
        // An incomplete media descriptor can return an empty result without
        // throwing. Preserve the failure so Cloud never sends just its caption.
        if (!downloaded.length && Number(item.type) === MessageItemType.IMAGE) errors.push('Image content unavailable');
        for (const file of downloaded) {
          if (file.kind !== 'image') continue;
          const { dev, ino, mtimeMs } = await fs.lstat(file.localPath);
          this.imageDownloads.set(file, { path: file.localPath, dev, ino, mtimeMs });
        }
        attachments.push(...downloaded);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { attachments, errors };
  }

  // Cloud took an in-memory snapshot. Only unlink this plugin's original
  // download, never a path provided by a caller or a replacement file.
  async releaseCloudImages(event: InboundTextEvent) {
    for (const file of event.attachments ?? []) {
      const saved = this.imageDownloads.get(file);
      if (!saved || saved.path !== file.localPath) continue;
      this.imageDownloads.delete(file);
      try {
        const stat = await fs.lstat(saved.path);
        if (stat.isFile() && stat.dev === saved.dev && stat.ino === saved.ino && stat.mtimeMs === saved.mtimeMs) {
          await fs.unlink(saved.path);
        }
      } catch { debugWeixin('cloud_image_cleanup_failed', {}); }
    }
  }

  async saveInboundMedia(
    buffer: Buffer,
    contentType: string | undefined,
    subdir = 'inbound',
    maxBytes = 100 * 1024 * 1024,
    originalFilename?: string,
  ): Promise<{ path: string }> {
    if (buffer.length > maxBytes) {
      throw new Error(`inbound media exceeds max size: ${buffer.length} > ${maxBytes}`);
    }
    const dir = path.join(
      path.dirname(this.config.accountsDir),
      subdir,
      String(this.config.accountId ?? 'unknown-account'),
    );
    await fs.mkdir(dir, { recursive: true });
    const originalBase = typeof originalFilename === 'string' ? path.basename(originalFilename).trim() : '';
    const originalExt = originalBase ? path.extname(originalBase) : '';
    const fallbackExt = contentType ? getExtensionFromMime(contentType) : '.bin';
    const extension = originalExt || fallbackExt || '.bin';
    const originalStem = originalBase ? originalBase.slice(0, originalBase.length - originalExt.length) : 'media';
    const stem = sanitizeFilenameStem(originalStem);
    const filePath = path.join(dir, `${stem}-${crypto.randomUUID()}${extension}`);
    await fs.writeFile(filePath, buffer, { mode: 0o600, flag: 'wx' });
    return { path: filePath };
  }

  expireQuestion(key: string, part: string) {
    this.journal?.expireQuestion(key, part);
  }

  async sendText({ externalScopeId, content, replyKey, part = 'final' }: {
    externalScopeId: string; content: string; replyKey?: string; part?: string;
  }) {
    if (replyKey && this.journal) {
      const chunks = splitWeixinText(formatWeixinText(content), this.config.maxMessageLength);
      const id = this.journal.enqueue(replyKey, part, externalScopeId, chunks);
      const result = await this.deliverStoredReply(id);
      return { ...result, durable: true, deliveredCount: result.success ? chunks.length : 0,
        deliveredText: result.success ? content : '', failedIndex: result.success ? null : 0,
        failedText: result.success ? '' : content };
    }
    if (!this.client) {
      return {
        success: false,
        deliveredCount: 0,
        deliveredText: '',
        failedIndex: 0,
        failedText: String(content ?? '').trim(),
        error: this.i18n.t('platform.weixin.plugin.sendTextNotStarted'),
      };
    }
    try {
      assertSessionActive(this.config.accountId);
    } catch (error) {
      return {
        success: false,
        deliveredCount: 0,
        deliveredText: '',
        failedIndex: 0,
        failedText: String(content ?? '').trim(),
        error: error instanceof Error ? error.message : String(error),
        errorCode: SESSION_EXPIRED_ERRCODE,
      };
    }
    const deliveries = this.buildTextDeliveries({
      externalScopeId,
      content,
    });
    const deliveredTexts = [];
    for (let index = 0; index < deliveries.length; index += 1) {
      const delivery = deliveries[index];
      const chunkText = delivery.payload.msg.item_list[0].text_item.text;
      const outcome = await this.sendDeliveryWithRetry({
        externalScopeId,
        delivery,
      });
      if (!outcome.success) {
        return {
          success: false,
          deliveredCount: deliveredTexts.length,
          deliveredText: joinDeliveredTexts(deliveredTexts),
          failedIndex: index,
          failedText: chunkText,
          error: outcome.error,
          errorCode: outcome.errorCode ?? null,
        };
      }
      deliveredTexts.push(chunkText);
    }
    return {
      success: true,
      deliveredCount: deliveredTexts.length,
      deliveredText: joinDeliveredTexts(deliveredTexts),
      failedIndex: null,
      failedText: '',
      error: '',
      errorCode: null,
    };
  }

  async sendDeliveryWithRetry({ externalScopeId, delivery, maxAttempts = 4, requireReceipt = false, stillPending }: {
    stillPending?: () => boolean;
    requireReceipt?: boolean;
    externalScopeId: string;
    delivery: WeixinTextDelivery;
    maxAttempts?: number;
  }) {
    const chunkText = delivery.payload.msg.item_list[0].text_item.text;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      debugWeixin('send_text', {
        scopeId: externalScopeId,
        content: chunkText,
        attempt,
      });
      let upstreamRejected = false;
      try {
        const result: SendMessageResp | null = await this.runWithMessageSendGate(async () => {
          // A prompt can expire while waiting for another message or the rate limit.
          if (stillPending && !stillPending()) return null;
          return this.client?.sendMessage({
            toUserId: delivery.payload.msg.to_user_id,
            text: chunkText,
            contextToken: delivery.payload.msg.context_token ?? null,
            clientId: delivery.payload.msg.client_id,
            timeoutMs: WEIXIN_SEND_MESSAGE_TIMEOUT_MS,
          }) ?? { ret: -1 };
        });
        if (!result) return { success: false, error: 'Reply expired' };
        debugWeixin('send_text_result', {
          scopeId: externalScopeId,
          clientId: delivery.payload.msg.client_id,
          attempt,
          result,
        });
        if (isSessionExpiredResponse(result)) {
          this.markSessionExpired();
          return {
            success: false,
            error: `session expired (errcode ${SESSION_EXPIRED_ERRCODE})`,
            errorCode: SESSION_EXPIRED_ERRCODE,
          };
        }
        if (requireReceipt && result.ret == null && result.errcode == null && result.message_id == null) {
          return { success: false, error: this.i18n.t('weixin.delivery.invalidReceipt'), uncertain: true };
        }
        upstreamRejected = Boolean(result.ret || result.errcode);
        assertSuccessfulSendResult(
          result,
          this.i18n.t('platform.weixin.plugin.sendFailure', {
            externalScopeId,
            clientId: delivery.payload.msg.client_id,
          }),
        );
        this.onActivity?.({ kind: 'receipt', messageId: stringValue((result as { message_id?: unknown }).message_id) });
        return { success: true, error: '', receipt: stringValue(result.message_id) };
      } catch (error) {
        lastError = error;
        debugWeixin('send_text_failed', {
          scopeId: externalScopeId,
          clientId: delivery.payload.msg.client_id,
          attempt,
          error: error instanceof Error ? (error.stack || error.message) : String(error),
        });
        const errorCode = extractWeixinErrorCode(error);
        if (requireReceipt && !upstreamRejected) return { success: false, error: this.i18n.t('weixin.delivery.uncertain'), uncertain: true };
        if (errorCode === -2 && attempt < maxAttempts) {
          await this.sleepImpl(Math.max(
            this.chunkIntervalMs,
            attempt * WEIXIN_RATE_LIMIT_RETRY_STEP_MS,
          ));
        }
      }
    }
    return {
      success: false,
      error: lastError instanceof Error
        ? lastError.message
        : this.i18n.t('runtime.error.unknownDeliveryFailure'),
      errorCode: extractWeixinErrorCode(lastError),
    };
  }

  recordTypingTicket(externalScopeId: string, typingTicket: string | null | undefined): void {
    if (!externalScopeId || !typingTicket) {
      return;
    }
    this.typingTickets.set(externalScopeId, typingTicket);
  }

  buildTypingDelivery({ externalScopeId, status = 'start' }: { externalScopeId: string; status?: 'start' | 'stop' }): WeixinTypingDelivery | null {
    const typingTicket = this.typingTickets.get(externalScopeId);
    if (!typingTicket) {
      return null;
    }
    return {
      kind: 'weixin.sendtyping',
      payload: {
        ilink_user_id: externalScopeId,
        typing_ticket: typingTicket,
        status: status === 'stop' ? TYPING_STOP : TYPING_START,
      },
    };
  }

  async ensureTypingTicket(externalScopeId: string) {
    if (!this.client) {
      throw new Error(this.i18n.t('platform.weixin.plugin.typingTicketNotStarted'));
    }
    assertSessionActive(this.config.accountId);
    if (this.typingTickets.has(externalScopeId)) {
      return this.typingTickets.get(externalScopeId);
    }
    const contextToken = getStoredContextToken(this.config.accountsDir, this.config.accountId, externalScopeId);
    const typingTicket = (await this.getConfigManager().getForUser(externalScopeId, contextToken)).typingTicket;
    if (typingTicket) {
      this.recordTypingTicket(externalScopeId, typingTicket);
    }
    return typingTicket;
  }

  async sendTyping({ externalScopeId, status = 'start' as 'start' | 'stop' }: { externalScopeId: string; status?: 'start' | 'stop' }): Promise<void> {
    if (!this.client) {
      throw new Error(this.i18n.t('platform.weixin.plugin.sendTypingNotStarted'));
    }
    assertSessionActive(this.config.accountId);
    const delivery = this.buildTypingDelivery({ externalScopeId, status });
    if (!delivery) {
      return;
    }
    const response = await this.client.sendTyping({
      toUserId: delivery.payload.ilink_user_id,
      typingTicket: delivery.payload.typing_ticket,
      status: delivery.payload.status,
    });
    if (isSessionExpiredResponse(response)) {
      this.markSessionExpired();
    }
  }

  async sendMedia({
    externalScopeId,
    filePath,
    caption = null,
  }: {
    externalScopeId: string;
    filePath: string;
    caption?: string | null;
  }): Promise<PlatformMediaDeliveryResult> {
    if (!this.client) {
      return {
        success: false,
        messageId: null,
        sentPath: String(filePath ?? ''),
        sentCaption: String(caption ?? '').trim(),
        error: this.i18n.t('platform.weixin.plugin.sendTextNotStarted'),
        errorCode: null,
      };
    }
    try {
      assertSessionActive(this.config.accountId);
    } catch (error) {
      return {
        success: false,
        messageId: null,
        sentPath: String(filePath ?? ''),
        sentCaption: String(caption ?? '').trim(),
        error: error instanceof Error ? error.message : String(error),
        errorCode: extractWeixinErrorCode(error),
      };
    }

    const normalizedPath = String(filePath ?? '').trim();
    const normalizedCaption = String(caption ?? '').trim();
    const contextToken = getStoredContextToken(this.config.accountsDir, this.config.accountId, externalScopeId);
    if (!contextToken) {
      return {
        success: false,
        messageId: null,
        sentPath: normalizedPath,
        sentCaption: normalizedCaption,
        error: this.i18n.t('platform.weixin.plugin.contextTokenMissing', { externalScopeId }),
        errorCode: null,
      };
    }

    debugWeixin('send_media', {
      scopeId: externalScopeId,
      filePath: normalizedPath,
      caption: normalizedCaption,
      attempt: 1,
    });
    try {
      const result = await this.runWithMessageSendGate(async () => this.client?.sendMediaFile({
        filePath: normalizedPath,
        toUserId: externalScopeId,
        text: normalizedCaption,
        contextToken,
        cdnBaseUrl: this.config.cdnBaseUrl,
      }) ?? { messageId: null });
      const messageId = typeof result?.messageId === 'string' ? result.messageId.trim() : '';
      if (!messageId) {
        throw new Error('sendMediaFile returned no messageId');
      }
      this.onActivity?.({ kind: 'receipt', messageId: 'lastReceiptId' in result ? stringValue(result.lastReceiptId) : null });
      const captionError = typeof (result as { captionError?: unknown } | null)?.captionError === 'string'
        ? (result as { captionError: string }).captionError
        : '';
      const captionErrorCode = typeof (result as { captionErrorCode?: unknown } | null)?.captionErrorCode === 'number'
        ? (result as { captionErrorCode: number }).captionErrorCode
        : null;
      if (captionErrorCode === SESSION_EXPIRED_ERRCODE
        || (captionError && captionError.includes(String(SESSION_EXPIRED_ERRCODE)))) {
        this.markSessionExpired();
      }
      if (captionError) {
        debugWeixin('send_media_caption_failed', {
          scopeId: externalScopeId,
          filePath: normalizedPath,
          messageId,
          error: captionError,
        });
      }
      debugWeixin('send_media_result', {
        scopeId: externalScopeId,
        filePath: normalizedPath,
        messageId,
        sentCaption: captionError ? '' : normalizedCaption,
        captionError: captionError || null,
      });
      return {
        success: true,
        messageId,
        sentPath: normalizedPath,
        sentCaption: captionError ? '' : normalizedCaption,
        error: captionError,
        errorCode: captionErrorCode,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugWeixin('send_media_failed', {
        scopeId: externalScopeId,
        filePath: normalizedPath,
        attempt: 1,
        error: message,
      });
      if ((isWeixinSendResponseError(error) && error.code === SESSION_EXPIRED_ERRCODE)
        || message.includes(String(SESSION_EXPIRED_ERRCODE))) {
        this.markSessionExpired();
      }
      return {
        success: false,
        messageId: null,
        sentPath: normalizedPath,
        sentCaption: normalizedCaption,
        error: message || this.i18n.t('runtime.error.unknownDeliveryFailure'),
        errorCode: extractWeixinErrorCode(error),
      };
    }
  }

  getStatus({ externalScopeId = null }: { externalScopeId?: string | null } = {}): PlatformStatusInfo {
    const remainingPauseMs = getRemainingPauseMs(this.config.accountId);
    const normalizedScopeId = typeof externalScopeId === 'string' ? externalScopeId.trim() : '';
    const matchedAccountIds = normalizedScopeId
      ? findAccountIdsByContextToken(this.config.accountsDir, this.accountStore.listAccounts(), normalizedScopeId)
      : [];
    return {
      data: {
        accountId: this.config.accountId,
        running: this.running,
        connectionState: this.reauthorizationRequired ? 'reauthorization_required' : this.running ? 'connected' : 'stopped',
        reauthorizationRequired: this.reauthorizationRequired,
        sessionPaused: isSessionPaused(this.config.accountId),
        remainingPauseMs,
        remainingPauseMinutes: remainingPauseMs > 0 ? Math.ceil(remainingPauseMs / 60_000) : 0,
        hasContextToken: normalizedScopeId
          ? Boolean(getStoredContextToken(this.config.accountsDir, this.config.accountId, normalizedScopeId))
          : false,
        contextTokenMatchedAccountIds: matchedAccountIds,
        ...(this.serviceHealth ? { serviceHealth: this.serviceHealth() } : {}),
      },
    };
  }

  async runWithMessageSendGate<T>(task: () => Promise<T>): Promise<T> {
    let releaseCurrent: (() => void) | null = null;
    const previous = this.messageSendQueue;
    this.messageSendQueue = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    await previous.catch(() => {});
    try {
      const waitMs = Math.max(0, this.nextMessageSendAt - this.nowFn());
      if (waitMs > 0) {
        await this.sleepImpl(waitMs);
      }
      const result = await task();
      this.nextMessageSendAt = this.nowFn() + Math.max(0, this.chunkIntervalMs);
      return result;
    } finally {
      releaseCurrent?.();
    }
  }

  isScopeAllowed(scope: WeixinScope) {
    if (scope.chatType === 'group') {
      if (this.config.groupPolicy === 'disabled') {
        return false;
      }
      if (this.config.groupPolicy === 'allowlist') {
        return this.config.groupAllowFrom.includes(scope.externalScopeId);
      }
      return true;
    }
    if (this.config.dmPolicy === 'disabled') {
      return false;
    }
    if (this.config.dmPolicy === 'allowlist') {
      return this.config.allowFrom.includes(scope.externalScopeId);
    }
    return true;
  }

  createConfigManager() {
    return new WeixinConfigManager({
      fetchConfig: async ({ userId, contextToken }) => this.client?.getConfig({
        userId,
        contextToken,
      }) ?? { ret: -1 },
      nowFn: this.nowFn,
      onSessionExpired: () => this.markSessionExpired(),
      log: (message) => debugWeixin('config_cache', { message }),
    });
  }

  getConfigManager() {
    if (!this.configManager) {
      this.configManager = this.createConfigManager();
    }
    return this.configManager;
  }

  private async notifyOnlineState(state: 'start' | 'stop') {
    if (!this.client) {
      return;
    }
    try {
      const response = state === 'start'
        ? await this.client.notifyStart()
        : await this.client.notifyStop();
      if (Number(response?.ret ?? 0) !== 0 || Number(response?.errcode ?? 0) !== 0) {
        if (Number(response?.ret) === SESSION_EXPIRED_ERRCODE
          || Number(response?.errcode) === SESSION_EXPIRED_ERRCODE) {
          this.markSessionExpired();
        }
        debugWeixin('online_state_notification_failed', {
          state,
          ret: response?.ret ?? null,
          errcode: response?.errcode ?? null,
        });
        return;
      }
      debugWeixin('online_state_notification_succeeded', { state });
    } catch {
      debugWeixin('online_state_notification_failed', { state });
    }
  }
}

function debugWeixin(event: string, payload: unknown) {
  writeSequencedDebugLog('weixin-debug', event, payload);
}

function summarizeInboundPayload(payload: WeixinInboundPayload) {
  const itemList = Array.isArray(payload?.item_list) ? payload.item_list : [];
  return {
    messageId: stringValue(payload?.message_id),
    msgType: payload?.msg_type ?? null,
    fromUserId: stringValue(payload?.from_user_id),
    toUserId: stringValue(payload?.to_user_id),
    roomId: stringValue(payload?.room_id) ?? stringValue(payload?.chat_room_id),
    contextTokenPresent: Boolean(stringValue(payload?.context_token)),
    itemTypes: itemList.map((item) => Number(item?.type)),
    textPreview: itemList.some(item => Number(item?.type) === MessageItemType.VOICE)
      ? '[voice]' : previewText(extractText(itemList)),
  };
}

function isSessionExpiredResponse(response: unknown): boolean {
  const ret = Number((response as Record<string, unknown> | null)?.ret);
  const errcode = Number((response as Record<string, unknown> | null)?.errcode);
  return ret === SESSION_EXPIRED_ERRCODE || errcode === SESSION_EXPIRED_ERRCODE;
}

function previewText(value: unknown, maxLength = 80) {
  const text = stringValue(value);
  if (!text) {
    return null;
  }
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 3)}...`;
}

function previewCursor(value: unknown, maxLength = 24) {
  const cursor = stringValue(value);
  if (!cursor) {
    return null;
  }
  return cursor.length <= maxLength ? cursor : `${cursor.slice(0, 12)}...${cursor.slice(-8)}`;
}

export function resolveWeixinScope(message: WeixinInboundPayload, accountId: string | null): WeixinScope {
  const roomId = stringValue(message.room_id) ?? stringValue(message.chat_room_id);
  const toUserId = stringValue(message.to_user_id);
  const isGroup = Boolean(roomId)
    || Boolean(toUserId && accountId && toUserId !== accountId && Number(message.msg_type) === 1);
  if (isGroup) {
    return {
      chatType: 'group',
      externalScopeId: roomId ?? toUserId ?? stringValue(message.from_user_id) ?? '',
    };
  }
  return {
    chatType: 'dm',
    externalScopeId: stringValue(message.from_user_id) ?? '',
  };
}

export function extractText(itemList: MessageItem[]) {
  for (const item of itemList) {
    if (Number(item?.type) === MessageItemType.TEXT) {
      return stringValue(item?.text_item?.text) ?? '';
    }
  }
  for (const item of itemList) {
    if (Number(item?.type) === MessageItemType.VOICE) {
      return stringValue(item?.voice_item?.text) ?? '';
    }
  }
  return '';
}

function isMediaItem(item: MessageItem) {
  return Number(item?.type) === MessageItemType.IMAGE
    || Number(item?.type) === MessageItemType.VOICE
    || Number(item?.type) === MessageItemType.FILE
    || Number(item?.type) === MessageItemType.VIDEO;
}

function convertDownloadedMediaToAttachments(item: MessageItem, media: {
  decryptedPicPath?: string;
  decryptedFilePath?: string;
  fileMediaType?: string;
  decryptedVideoPath?: string;
}): InboundAttachment[] {
  const attachments: InboundAttachment[] = [];
  if (media.decryptedPicPath) {
    attachments.push({
      kind: 'image',
      localPath: media.decryptedPicPath,
      fileName: path.basename(media.decryptedPicPath),
      mimeType: inferMimeFromPath(media.decryptedPicPath),
    });
  }
  if (media.decryptedFilePath) {
    attachments.push({
      kind: 'file',
      localPath: media.decryptedFilePath,
      mimeType: media.fileMediaType ?? null,
      fileName: stringValue(item?.file_item?.file_name) ?? path.basename(media.decryptedFilePath),
    });
  }
  if (media.decryptedVideoPath) {
    attachments.push({
      kind: 'video',
      localPath: media.decryptedVideoPath,
      fileName: path.basename(media.decryptedVideoPath),
      mimeType: inferMimeFromPath(media.decryptedVideoPath),
      durationSeconds: typeof item?.video_item?.play_length === 'number'
        ? item.video_item.play_length
        : null,
    });
  }
  return attachments;
}

function sanitizeFilenameStem(value: string) {
  const normalized = String(value ?? '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
    .trim();
  return normalized || 'media';
}

function inferMimeFromPath(filePath: string): string | null {
  const base = path.basename(filePath);
  return base ? getMimeFromFilename(base) : null;
}

function assertSuccessfulSendResult(result: { ret?: number; errcode?: number }, messageTemplate: string, ) {
  const ret = Number(result?.ret || result?.errcode || 0);
  if (ret === 0) {
    return;
  }
  throw new Error(`${messageTemplate}: ${ret}`);
}

function extractWeixinErrorCode(error: unknown): number | null {
  if (isWeixinSendResponseError(error)) {
    return error.code;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  const labeledMatch = message.match(/\b(?:errcode|ret)\b[^-\d]*(-?\d+)\b/i);
  if (labeledMatch) {
    const code = Number(labeledMatch[1]);
    return Number.isFinite(code) ? code : null;
  }
  const trailingMatch = message.match(/:\s*(-?\d+)\s*$/);
  if (trailingMatch) {
    const code = Number(trailingMatch[1]);
    return Number.isFinite(code) ? code : null;
  }
  return null;
}

function joinDeliveredTexts(chunks: string[]) {
  return Array.isArray(chunks) ? chunks.filter(Boolean).join('\n\n').trim() : '';
}

function stringValue(value: unknown) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
}

function buildInboundDedupeKey(payload: WeixinInboundPayload) {
  const messageId = stringValue(payload?.message_id);
  if (messageId) {
    return `message:${messageId}`;
  }
  const senderId = stringValue(payload?.from_user_id) ?? '';
  const toUserId = stringValue(payload?.to_user_id) ?? '';
  const roomId = stringValue(payload?.room_id) ?? stringValue(payload?.chat_room_id) ?? '';
  const contextToken = stringValue(payload?.context_token) ?? '';
  const text = extractText(Array.isArray(payload?.item_list) ? payload.item_list : []);
  const itemFingerprints = Array.isArray(payload?.item_list)
    ? payload.item_list.map(buildInboundItemFingerprint).filter(Boolean).join('||')
    : '';
  if (!senderId && !toUserId && !roomId && !contextToken && !text && !itemFingerprints) {
    return null;
  }
  return [
    'fallback',
    senderId,
    toUserId,
    roomId,
    contextToken,
    String(Number(payload?.msg_type ?? 0)),
    text,
    itemFingerprints,
  ].join('|');
}

function buildInboundItemFingerprint(item: MessageItem): string {
  const type = Number(item?.type ?? 0);
  switch (type) {
    case MessageItemType.TEXT:
      return `text:${stringValue(item?.text_item?.text) ?? ''}`;
    case MessageItemType.IMAGE:
      return `image:${stringValue(item?.image_item?.media?.full_url)
        ?? stringValue(item?.image_item?.media?.encrypt_query_param)
        ?? stringValue(item?.image_item?.url)
        ?? ''}`;
    case MessageItemType.VOICE:
      return `voice:${stringValue(item?.voice_item?.media?.full_url)
        ?? stringValue(item?.voice_item?.media?.encrypt_query_param)
        ?? ''}:${stringValue(item?.voice_item?.text) ?? ''}`;
    case MessageItemType.FILE:
      return `file:${stringValue(item?.file_item?.file_name) ?? ''}:${
        stringValue(item?.file_item?.media?.full_url)
          ?? stringValue(item?.file_item?.media?.encrypt_query_param)
          ?? ''
      }`;
    case MessageItemType.VIDEO:
      return `video:${stringValue(item?.video_item?.media?.full_url)
        ?? stringValue(item?.video_item?.media?.encrypt_query_param)
        ?? ''}`;
    default:
      return `type:${type}`;
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
