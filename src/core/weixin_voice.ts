import { randomBytes } from 'node:crypto';
import { weixinDirectMessageIdentity } from '../platforms/weixin/direct_message.js';
import type { InboundTextEvent } from '../types/platform.js';
import type { VoiceInput, VoiceTargetResolution } from '../types/provider.js';

type Reader = (signal: AbortSignal) => Promise<Buffer>;
export class VoiceTargetChanged extends Error {}
type Binding = { sessionId: string; threadId: string; current(): boolean };
type Pending = {
  source: string;
  until: number;
  timer: NodeJS.Timeout;
  controller: AbortController;
  code?: string;
  input?: VoiceInput;
};

// CDN credentials are held by a private loader. They cannot be serialized
// with a message, queued as a retry, or supplied by a path in a command.
const recordings = new WeakMap<object, Reader>();
export function attachVoiceReader(metadata: object, read: Reader) {
  recordings.set(metadata, read);
}

export function voiceKind(event: InboundTextEvent) {
  return event.platform === 'weixin' && (event.metadata?.weixin as { voice?: string })?.voice;
}

export function literalVoiceText(text: string, transcript: string) {
  const body = text.trim() && text.trim() !== transcript ? text.trim() + '\n' + transcript : transcript;
  // Speech recognition must never dispatch commands or approve a pending choice.
  return /^(?:\/|\d+\s*$)/u.test(body) ? '🎙 ' + body : body;
}

// Older journals may contain voice attachments. Never reuse a recorded path
// or pass it to the model as an attachment hint, including through /uploads.
export function restoreVoiceText(event: InboundTextEvent): InboundTextEvent {
  if (event.platform !== 'weixin' || !event.attachments?.some(a => a.kind === 'voice')) return event;
  const first = event.attachments[0];
  const transcript = event.attachments.length === 1 && first.transcriptText?.trim();
  return {
    ...event, attachments: [], text: transcript ? literalVoiceText(event.text, transcript) : '',
    metadata: { ...event.metadata, weixin: { ...(event.metadata?.weixin as object), attachmentCount: 0,
      voice: transcript ? 'transcript' : 'invalid' } },
  };
}

function chat(event: InboundTextEvent) {
  const id = weixinDirectMessageIdentity(event);
  return id && JSON.stringify([id.accountId, id.sender]);
}

export class WeixinVoiceRequests {
  private readonly pending = new Map<string, Pending>();

  cancel(event: InboundTextEvent) {
    const scope = chat(event);
    const draft = scope && this.pending.get(scope);
    if (!draft) return;
    this.pending.delete(scope);
    clearTimeout(draft.timer);
    draft.controller.abort();
  }

  async offer(event: InboundTextEvent, binding: Binding, lookup: () => Promise<VoiceTargetResolution>) {
    const scope = chat(event);
    const read = recordings.get(event.metadata?.weixin as object);
    if (!scope || !read) return null;
    recordings.delete(event.metadata.weixin as object);
    this.cancel(event);
    const ttl = 120_000;
    const draft: Pending = {
      source: weixinDirectMessageIdentity(event)!.messageId, until: Date.now() + ttl, controller: new AbortController(),
      timer: setTimeout(() => this.cancel(event), ttl).unref(),
    };
    this.pending.set(scope, draft);
    const current = () => this.pending.get(scope) === draft && draft.until > Date.now() && binding.current();
    const target = await lookup().catch(() => null);
    const valid = current();
    if (!target || !valid || target === 'threadUnavailable' || target.connectionSignal?.aborted) {
      if (this.pending.get(scope) === draft) this.cancel(event);
      return valid && target === 'threadUnavailable' ? target : null;
    }
    const signal = target.connectionSignal
      ? AbortSignal.any([draft.controller.signal, target.connectionSignal])
      : draft.controller.signal;
    draft.code = randomBytes(4).toString('hex');
    draft.input = {
      ...target, sessionId: binding.sessionId, threadId: binding.threadId,
      isCurrent: () => !signal.aborted && current(), read: () => read(signal),
    };
    return { model: target.model, code: draft.code };
  }

  take(event: InboundTextEvent, code: string) {
    const scope = chat(event);
    const draft = scope && this.pending.get(scope);
    if (!draft?.input || !draft.code || draft.code !== code || draft.source === weixinDirectMessageIdentity(event)?.messageId) return null;
    draft.code = undefined;
    const voice = draft.input;
    draft.input = undefined;
    const finish = () => { if (this.pending.get(scope) === draft) this.cancel(event); };
    if (!voice.isCurrent()) { finish(); return null; }
    return { voice, finish };
  }
}
