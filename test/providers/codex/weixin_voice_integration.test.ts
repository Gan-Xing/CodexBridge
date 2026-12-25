import assert from 'node:assert/strict';
import test from 'node:test';
import { WeixinBridgeRuntime } from '../../../src/runtime/weixin_bridge_runtime.js';
import { voiceFixture } from '../../platforms/weixin/voice_fixture.js';
import { localCodex, realCli } from './loopback.js';

for (const transport of ['stdio', 'websocket'] as const) {
  test('WeChat transcript and one consented WAV reach real Codex over ' + transport, { skip: !realCli, timeout: 35_000 }, async t => {
    const users: any[] = [];
    const { runtime, cwd } = await localCodex(t, transport, ({ input }) => {
      users.push(input.findLast(i => i.role === 'user')?.content);
    }, { audio: true });
    const { event, state } = voiceFixture(t);
    const replies: string[] = [];
    const bridge = new WeixinBridgeRuntime({
      bridgeCoordinator: runtime.services.bridgeCoordinator, locale: 'en',
      platformPlugin: {
        async start() {}, async stop() {}, async pollOnce() { return { events: [] }; },
        async sendText(payload) {
          replies.push(payload.content);
          return { success: true, deliveredCount: 1, deliveredText: payload.content, failedIndex: null, failedText: '', error: '' };
        },
      },
    });
    const send = async (text?: string, transcript?: string) => {
      const result = await bridge.dispatchInboundEvent({ ...await event(text, transcript), cwd });
      await result?.completion;
      return replies.at(-1);
    };
    await send('/n');
    assert.match(await send(undefined, 'voice-text-fixture'), /fixture-ok/);
    assert.equal(state.downloads, 0);
    assert.deepEqual(users[0], [{ type: 'input_text', text: 'voice-text-fixture' }]);
    const preview = await send(undefined, '');
    const confirm = preview.match(/\/vc -ok [0-9a-f]{8}/)?.[0];
    assert.ok(confirm, preview);
    assert.equal(users.length, 1);
    assert.equal(state.downloads, 0);
    assert.match(await send(confirm), /fixture-ok/);
    assert.equal(state.downloads, 1);
    assert.equal(users[1]?.length, 2);
    assert.equal(users[1][1]?.type, 'input_audio');
    assert.ok(users[1][1]?.audio_url?.startsWith('data:audio/wav;base64,UklGR'));
    assert.equal(Buffer.from(users[1][1].audio_url.split(',')[1], 'base64').length, 48_044);
    await send(confirm);
    assert.equal(users.length, 2);
    assert.equal(state.downloads, 1);
    assert.doesNotMatch(replies.join('\n'), /base64|cdn.invalid|aes_key|\.wav/);
    await bridge.waitForIdle();
  });
}
