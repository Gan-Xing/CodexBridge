import type { ProviderApprovalRequest, ProviderQuestionSet, ProviderTurnControl } from '../../types/provider.js';
import { CodexUserInputs } from './user_input.js';
import { CodexTurnProgress } from './turn_progress.js';

interface LiveTransport {
  isTransportConnected(): boolean;
  send(message: unknown): void;
  request(method: string, params: unknown, options: { timeoutMs: number }): Promise<any>;
}

/** Owned by startTurn, including the gap between the RPC and binding a chat. */
export class CodexTurnControl implements ProviderTurnControl {
  private closed = false;
  private lost = false;
  private id = '';
  private readonly inputs = new CodexUserInputs();
  private readonly early: any[] = [];
  private readonly progressByTurn = new Map<string, CodexTurnProgress>();
  private resolved?: (requestId: string) => void;

  constructor(readonly threadId: string, private readonly transport: LiveTransport) {}

  get turnId() { return this.id; }
  get disconnected() { return this.lost || !this.transport.isTransportConnected(); }

  bind(turnId: string) {
    this.id = turnId;
    for (const key of this.progressByTurn.keys()) {
      if (key !== turnId) this.progressByTurn.delete(key);
    }
    for (const message of this.early.splice(0)) this.handle(message);
  }

  isLive() {
    return !this.closed && Boolean(this.id) && this.transport.isTransportConnected();
  }

  close() {
    this.closed = true;
    this.early.length = 0;
    this.progressByTurn.clear();
    this.resolved = undefined;
    this.inputs.close();
  }

  disconnect() {
    this.lost = true;
    this.close();
  }

  questions() { return this.isLive() ? this.inputs.list() : []; }

  progress() { return this.isLive() ? this.progressByTurn.get(this.id)?.snapshot() ?? {} : {}; }

  onApprovalResolved(notify: (requestId: string) => void) {
    if (this.isLive()) this.resolved = notify;
  }

  approvalResolved(request: ProviderApprovalRequest) {
    if (request.threadId === this.threadId && request.turnId === this.id) this.resolved?.(request.requestId);
  }

  onQuestions(notify: (set: ProviderQuestionSet) => void) {
    if (this.isLive()) this.inputs.subscribe(notify);
  }

  async answer(key: string, text: string): ReturnType<ProviderTurnControl['answer']> {
    if (!this.isLive()) return 'expired';
    return this.inputs.answer(key, text, message => this.transport.send(message));
  }

  handle(message: any) {
    const { method, params } = message;
    if (this.closed || params?.threadId !== this.threadId) return;
    if (method === 'thread/closed' || method === 'thread/archived') return this.disconnect();
    if (CodexTurnProgress.accepts(method, params)) {
      const id = params.turnId;
      if (typeof id !== 'string' || !id || (this.id && this.id !== id)) return;
      const progress = this.progressByTurn.get(id) ?? new CodexTurnProgress();
      progress.update(method, params);
      this.progressByTurn.set(id, progress);
      return;
    }
    const question = method === 'item/tool/requestUserInput' && 'id' in message;
    if (!this.id) {
      if (question || method === 'serverRequest/resolved' || method === 'turn/completed') {
        this.early.push(message);
      }
      return question;
    }
    if (method === 'serverRequest/resolved') return this.inputs.resolve(params.requestId);
    if ((method === 'turn/completed' ? params.turn?.id ?? params.turnId : params.turnId) !== this.id) return;
    if (method === 'turn/completed') return this.close();
    if (question) {
      this.inputs.add(message.id, params);
      return true;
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
