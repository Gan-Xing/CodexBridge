import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WeixinBridgeRuntime } from '../../../src/runtime/weixin_bridge_runtime.js';
import { localCodex, realCli } from './loopback.js';

function weixin({ runtime, cwd }: Awaited<ReturnType<typeof localCodex>>) {
  let seq = 0;
  const replies: { content: string; replyKey?: string; part?: string }[] = [];
  const bridge = new WeixinBridgeRuntime({
    bridgeCoordinator: runtime.services.bridgeCoordinator, locale: 'en',
    platformPlugin: {
      async start() {}, async stop() {}, async pollOnce() { return { events: [] }; },
      async sendText(payload) {
        replies.push(payload);
        return { success: true, deliveredCount: 1, deliveredText: payload.content, failedIndex: null, failedText: '', error: '' };
      },
    },
  });
  const send = async (text: string) => {
    const messageId = String(++seq);
    const outcome = await bridge.dispatchInboundEvent({
      platform: 'weixin', externalScopeId: 'dm', text, cwd,
      metadata: { weixinDeliveryKey: 'in-' + messageId, weixin: {
        accountId: 'bot', chatType: 'dm', senderId: 'dm', messageId,
      } },
    });
    await outcome?.completion;
  };
  return { send, replies };
}

async function waitFor(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for the app-server fixture');
}

for (const transport of ['stdio', 'websocket'] as const) {
  test('WeChat steers a running real Codex turn over ' + transport, { skip: !realCli, timeout: 30_000 }, async t => {
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    const inputs: string[] = [];
    const setup = await localCodex(t, transport, async ({ input }) => {
      inputs.push(JSON.stringify(input));
      if (inputs.length === 1) await resume;
    });
    const { send, replies } = weixin(setup);
    const running = send('Start a local task');
    try {
      await waitFor(() => inputs.length === 1);
      await send('/补充 extra-instruction-042');
      assert.ok(replies.some(r => /Added to this turn/.test(r.content)), JSON.stringify(replies));
    } finally {
      release();
    }
    await running;
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1].split('extra-instruction-042').length, 2);
    assert.equal(replies.filter(r => r.content.includes('fixture-ok')).length, 1);
    await send('/steer too late');
    assert.equal(inputs.length, 2);
  });
}
