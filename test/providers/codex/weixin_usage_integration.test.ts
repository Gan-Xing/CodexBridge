import assert from 'node:assert/strict';
import test from 'node:test';
import { localCodex, realCli } from './loopback.js';

for (const transport of ['stdio', 'websocket'] as const) {
  test('local thread usage survives unavailable account billing and stays in one DM over ' + transport,
    { skip: !realCli, timeout: 45_000 }, async t => {
      let calls = 0;
      const { runtime, cwd, client } = await localCodex(t, transport, () => { calls++; },
        { goals:true, tokenUsage:true, hostPeer:'host' });
      let sequence = 0;
      const send = async (text: string, peer = 'host') => (await runtime.services.bridgeCoordinator.handleInboundEvent({
        platform: 'weixin', externalScopeId: peer, cwd, text,
        metadata:{ weixin:{ accountId:'bot', senderId:peer, chatType:'dm', messageId:String(++sequence) } },
      })).messages.map(m => m.text).join('\n');
      await send('Count this turn');
      assert.equal(calls, 1);
      assert.match(await send('/goal check the fixture'), /paused/i);
      assert.match(await send('/goal budget 9000'), /9000/);
      const reply = await send('/us');
      assert.match(reply, /Local account quota.*did not report.*local report.*300 tokens.*estimate.*unavailable.*Goal budget.*9000/is);
      assert.doesNotMatch(reply, /credits|USD|resets|check the fixture|100%/);
      await send('/n', 'different');
      const other = await send('/usage', 'different');
      assert.match(other, /quota is private/);
      assert.doesNotMatch(other, /300 tokens|9000|@/);
      assert.equal(await send('/usage'), reply);
      await client.stop();
      await client.start();
      const cold = await send('/usage');
      assert.match(cold, /Goal budget.*9000/is);
      assert.doesNotMatch(cold, /300 tokens|USD|credits|resets/);
      assert.equal(calls, 1);
    });
}
