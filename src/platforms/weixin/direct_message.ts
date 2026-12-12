import type { InboundTextEvent } from '../../types/platform.js';

export function weixinDirectMessageSender(event: InboundTextEvent): string | null {
  const wx = event.metadata?.weixin as {chatType?: unknown; senderId?: unknown; messageId?: unknown} | undefined;
  const messageId = wx?.messageId || event.metadata?.weixinDeliveryKey;
  if (event.platform !== 'weixin' || event.metadata?.codexbridge || wx?.chatType !== 'dm' ||
    !event.externalScopeId || wx.senderId !== event.externalScopeId ||
    typeof messageId !== 'string' || !messageId.trim()) return null;
  return event.externalScopeId;
}
