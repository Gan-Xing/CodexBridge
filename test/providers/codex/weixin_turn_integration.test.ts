import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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

  for (const multi of [false, true]) {
    test('WeChat answers a real plan request over ' + transport + (multi ? ' in two parts' : ' with a number'),
      { skip: !realCli, timeout: 30_000 }, async t => {
        const questions = [
          { header: 'Scope', id: 'scope', question: 'Which scope?', options: [
            { label: 'Only backend', description: 'Keep the front end the same' },
            { label: 'Both', description: 'Include the front end as well' },
          ] },
        ];
        if (multi) questions.push({ ...questions[0], id: 'note', header: 'Notes', question: 'Any notes?' });
        const inputs: any[][] = [];
        const setup = await localCodex(t, transport, ({ input }) => {
          inputs.push(input);
          if (inputs.length === 1) return { name: 'request_user_input', id: 'plan', args: { questions } };
        });
        const { send, replies } = weixin(setup);
        await send('/new');
        await send('/plan on');
        const running = send('Plan the work');
        await waitFor(() => replies.some(r => r.content.includes('Which scope?')));
        const prompt = replies.find(r => r.content.includes('Which scope?'))!;
        assert.match(prompt.part!, /^question:/);
        assert.equal(prompt.replyKey, 'in-3');
        await send('/st');
        assert.match(replies.at(-1)!.content, /Waiting for your answer.*\/answer/);
        if (multi) {
          const keys = prompt.content.match(/\bq[a-f0-9]{8}\b/g)!;
          assert.equal(keys.length, 2);
          await send('/回答 ' + keys[0] + ' 1');
          assert.equal(inputs.length, 1);
          await send('/answer ' + keys[1] + ' leave docs alone');
        } else {
          await send('1');
        }
        await running;
        assert.equal(inputs.length, 2);
        const outputs = inputs[1].filter(i => i.type === 'function_call_output' && i.call_id === 'call_plan');
        assert.equal(outputs.length, 1);
        assert.deepEqual(JSON.parse(outputs[0].output).answers, {
          scope: { answers: ['Only backend'] },
          ...(multi ? { note: { answers: ['leave docs alone'] } } : {}),
        });
        for (const snippet of ['Which scope?', 'confirmed your answer', 'fixture-ok']) {
          assert.equal(replies.filter(r => r.content.includes(snippet)).length, 1, JSON.stringify(replies));
        }
      });
  }

  test('WeChat reads the plan from a running Codex turn over ' + transport, { skip: !realCli, timeout: 30_000 }, async t => {
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    const setup = await localCodex(t, transport, async () => {
      if (++requests === 1) {
        return { name: 'update_plan', id: 'progress', args: { plan: [
          { step: 'Inspect fixtures', status: 'completed' },
          { step: 'Check local examples', status: 'in_progress' },
        ] } };
      }
      await resume;
    }, { updatePlan: true });
    const { send, replies } = weixin(setup);
    const running = send('Show progress on a local task');
    try {
      await waitFor(() => requests === 2);
      assert.equal(replies.length, 0);
      await send('/st');
      const status = replies.at(-1)!.content;
      assert.match(status, /1\/2 steps complete/);
      assert.match(status, /Check local examples/);
    } finally {
      release();
      await running;
    }
    assert.equal(requests, 2);
    assert.equal(replies.filter(r => r.content.includes('fixture-ok')).length, 1);
    await send('/st');
    assert.doesNotMatch(replies.at(-1)!.content, /Check local examples|steps complete/);
  });

  test('WeChat reports only available MCP task progress over ' + transport, { skip: !realCli, timeout: 30_000 }, async t => {
    let released = false;
    let progress = false;
    let output = '';
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    const setup = await localCodex(t, transport, async ({ input }) => {
      const result = input.find(i => i.type === 'function_call_output' && i.call_id === 'call_scan');
      if (!result) return { name: 'fixture_scan', id: 'scan', args: {} };
      output = JSON.stringify(result.output);
      await resume;
    }, { mcpTaskReleased: () => released });
    setup.client.on('notification', message => {
      if (message.method === 'item/mcpToolCall/progress' && message.params.message === 'Checking samples 2/5') progress = true;
    });
    const { send, replies } = weixin(setup);
    const running = send('Inspect test samples');
    try {
      await waitFor(() => progress || !!output);
      assert.equal(replies.length, 0);
      if (progress) {
        await send('/st');
        assert.match(replies.at(-1)!.content, /MCP progress.*Checking samples 2\/5/);
        released = true;
        await waitFor(() => !!output);
        assert.match(output, /scan complete/);
      } else {
        // This version has the notification schema but cannot execute the task protocol.
        assert.equal(setup.client.runningVersion, '0.172.0-alpha.2');
        assert.match(output, /Unexpected response type/);
      }
      await send('/st');
      assert.doesNotMatch(replies.at(-1)!.content, /MCP progress|Checking samples/);
    } finally {
      released = true;
      release();
      await running;
    }
    assert.equal(replies.filter(r => r.content.includes('fixture-ok')).length, 1);
  });

  test('WeChat counts files changed by real Codex over ' + transport, { skip: !realCli, timeout: 30_000 }, async t => {
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    let changed = false;
    const setup = await localCodex(t, transport, async () => {
      if (++requests === 1) {
        return { name: 'apply_patch' as const, id: 'files', patch: [
          '*** Begin Patch', '*** Add File: one.txt', '+sample one',
          '*** Add File: two.txt', '+sample two', '*** End Patch', '',
        ].join('\n') };
      }
      await resume;
    }, { fileChanges: true });
    setup.client.on('notification', message => {
      if (message.method === 'turn/diff/updated') changed = true;
    });
    // A fixture must never obtain access beyond its own temporary workspace.
    setup.client.on('approval_request', request => {
      void setup.client.respondToApproval({ requestId: request.requestId, option: 3 });
    });
    const { send, replies } = weixin(setup);
    const running = send('Create two example files here');
    try {
      await waitFor(() => requests === 2 && changed);
      assert.equal(replies.length, 0);
      for (const name of ['one', 'two']) {
        assert.equal(readFileSync(path.join(setup.cwd, name + '.txt'), 'utf8').trim(), 'sample ' + name);
      }
      await send('/st');
      assert.match(replies.at(-1)!.content, /2 files changed/);
      assert.doesNotMatch(replies.at(-1)!.content, /one\.txt|two\.txt|sample one|sample two/);
    } finally {
      release();
      await running;
    }
    assert.equal(replies.filter(r => r.content.includes('fixture-ok')).length, 1);
  });
}
