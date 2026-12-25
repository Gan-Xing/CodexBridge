import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { localCodex, realCli } from './loopback.js';
import { WeixinDeliveryJournal } from '../../../src/platforms/weixin/delivery_journal.js';

function sender(runtime: Awaited<ReturnType<typeof localCodex>>['runtime'], cwd: string) {
  let order = 0;
  return async (text: string) => (await runtime.services.bridgeCoordinator.handleInboundEvent({
    platform: 'weixin', externalScopeId: 'dm', cwd, text,
    metadata: { weixin: { accountId: 'test', senderId: 'dm', chatType: 'dm', messageId: String(++order) } },
  })).messages.map(m => m.text).join('\n');
}

for (const transport of ['stdio', 'websocket'] as const) {
  test('WeChat goals stay paused, resume after restart and reach a native limit over ' + transport,
    { skip: !realCli, timeout: 45_000 }, async t => {
      let count = 0;
      let finish = false;
      let journal: WeixinDeliveryJournal;
      t.after(() => journal?.close());
      const { client, runtime, cwd } = await localCodex(t, transport, ({ input }) => {
        count++;
        if (count > 12) throw new Error('Unexpected goal loop');
        if (finish && !input.some(i => i.call_id === 'call_finish' && i.type === 'function_call_output')) {
          return { id:'finish', name:'update_goal', args:{ status:'complete' } };
        }
      }, { goals:true, tokenUsage:true });
      journal = new WeixinDeliveryJournal(cwd, 'test');
      const monitor = runtime.services.bridgeCoordinator.attachGoalJournal(journal);
      const send = sender(runtime, cwd);
      await send('/n');
      assert.match(await send('/goal validate the fixture'), /paused/i);
      assert.match(await send('/goal budget 50'), /paused.*50/is);
      const session = runtime.services.bridgeSessions.resolveScopeSession({ platform:'weixin', externalScopeId:'dm' });
      const read = () => client.getThreadGoal(session.codexThreadId);
      const wait = async (status: string) => {
        for (let i = 0; i < 80; i++) {
          const goal = await read();
          if (goal?.status === status) return goal;
          await delay(60);
        }
        assert.fail(await send('/goal'));
      };
      assert.equal(count, 0);
      const start = await send('/gl -go');
      assert.match(start, /Goal status: (?:active|budget limited)/i);
      const limited = await wait('budgetLimited');
      assert.ok(limited.tokensUsed >= 50);
      assert.equal(limited.tokenBudget, 50);
      await monitor.check();
      assert.equal(journal.outbox('dm').length + Number(/Goal status: budget limited/i.test(start)), 1);
      assert.equal(runtime.services.bridgeCoordinator.hasRunningGoals(), false);
      const used = count;
      assert.ok(used >= 1);
      assert.match(await send('/goal resume'), /budget/i);
      await delay(100);
      assert.equal(count, used);
      assert.match(await send('/goal budget 8000'), /budget limited.*8000/is);
      await client.stop();
      await client.start();
      assert.match(await send('/goal'), /budget limited.*8000/is);
      assert.equal(count, used);
      finish = true;
      const resumed = await send('/goal resume');
      assert.match(resumed, /Goal status: (?:active|complete)/i);
      const completed = await wait('complete');
      assert.equal(completed.tokenBudget, 8000);
      assert.ok(count > used);
      await Promise.all([monitor.check(), monitor.check()]);
      await monitor.check();
      const notices = journal.outbox('dm').map(row => journal.read(row.id).chunks[0].text);
      assert.equal([resumed, ...notices].filter(s => /Goal status: complete/i.test(s)).length, 1);
      assert.ok(notices.every(s => !s.includes('fixture')));
      assert.equal(runtime.services.bridgeCoordinator.hasRunningGoals(), false);
      assert.match(await send('/goal stop'), /cleared/i);
      assert.equal(await read(), null);
    });

  test('a user pause stops native continuation without retrying or losing the objective over ' + transport,
    { skip: !realCli, timeout: 45_000 }, async t => {
      let release: () => void;
      let ready: () => void;
      let calls = 0;
      const response = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { ready = resolve; });
      const { runtime, cwd } = await localCodex(t, transport, async () => {
        calls++;
        ready();
        await response;
      }, { goals:true, tokenUsage:true });
      const send = sender(runtime, cwd);
      await send('/n');
      try {
        assert.match(await send('/goal start -b 1500 inspect the fixture'), /active.*1500/is);
        await Promise.race([started, delay(5000, undefined, { ref: false })]);
        assert.equal(calls, 1);
        assert.match(await send('/goal pause'), /inspect the fixture.*paused/is);
      } finally { release(); }
      await delay(300);
      assert.match(await send('/goal budget off'), /paused.*no token limit/is);
      assert.match(await send('/goal'), /inspect the fixture.*paused/is);
      assert.equal(calls, 1);
      assert.match(await send('/goal stop'), /cleared/i);
    });

  test('a cold active goal remains dormant on status and budget reads over ' + transport,
    { skip: !realCli, timeout: 45_000 }, async t => {
      let release: () => void;
      let calls = 0;
      const response = new Promise<void>(resolve => { release = resolve; });
      const { client, runtime, cwd } = await localCodex(t, transport, async () => {
        if (++calls === 1) await response;
      }, { goals:true, tokenUsage:true });
      const send = sender(runtime, cwd);
      await send('/n');
      try {
        assert.match(await send('/goal start -b 50 pending task'), /active/i);
        for (let i = 0; i < 80 && !calls; i++) await delay(60);
        assert.equal(calls, 1);
        await client.stop();
      } finally { release(); }
      await client.start();
      assert.match(await send('/goal'), /not loaded.*resume/is);
      assert.match(await send('/goal budget 100'), /100.*not loaded/is);
      await delay(150);
      assert.equal(calls, 1);
      assert.match(await send('/goal resume'), /Goal status: (?:active|budget limited)/i);
      for (let i = 0; i < 80 && calls < 2; i++) await delay(60);
      assert.equal(calls, 2);
      assert.match(await send('/goal stop'), /cleared/i);
    });
}
