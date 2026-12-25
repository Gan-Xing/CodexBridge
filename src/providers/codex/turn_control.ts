import type { ProviderTurnControl } from '../../types/provider.js';

interface LiveTransport {
  isTransportConnected(): boolean;
  request(method: string, params: unknown, options: { timeoutMs: number }): Promise<any>;
}

/** Owned by startTurn, including the gap between the RPC and binding a chat. */
export class CodexTurnControl implements ProviderTurnControl {
  private closed = false;
  private id = '';
  private readonly earlyCompletions = new Set<string>();

  constructor(readonly threadId: string, private readonly transport: LiveTransport) {}

  get turnId() { return this.id; }

  bind(turnId: string) {
    this.id = turnId;
    if (this.earlyCompletions.has(turnId)) this.close();
    this.earlyCompletions.clear();
  }

  isLive() {
    return !this.closed && Boolean(this.id) && this.transport.isTransportConnected();
  }

  close() { this.closed = true; }

  handle(message: any) {
    if (this.closed || message.params?.threadId !== this.threadId) return;
    if (message.method === 'thread/closed' || message.method === 'thread/archived') this.close();
    if (message.method === 'turn/completed') {
      const id = message.params.turn?.id ?? message.params.turnId;
      if (!this.id) this.earlyCompletions.add(id);
      else if (id === this.id) this.close();
    }
  }

  async steer(text: string): ReturnType<ProviderTurnControl['steer']> {
    if (!this.isLive() || !text.trim()) return 'unavailable';
    try {
      // No await between checking the transport and submitting the guarded RPC.
      const response = await this.transport.request('turn/steer', {
        threadId: this.threadId, expectedTurnId: this.id,
        input: [{ type: 'text', text, text_elements: [] }],
      }, { timeoutMs: 10_000 });
      return response?.turnId === this.id ? 'accepted' : 'uncertain';
    } catch (error) {
      return (error as { code?: string })?.code === 'CODEX_RPC_REJECTED' ? 'rejected' : 'uncertain';
    }
  }
}
