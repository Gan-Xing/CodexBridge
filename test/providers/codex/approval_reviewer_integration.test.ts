import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { localCodex, realCli } from './loopback.js';

for (const transport of ['stdio', 'websocket'] as const) {
  test('real Codex reviewer readback over ' + transport, { skip: !realCli, timeout: 90_000 }, async t => {
    let count = 0;
    let askPermission = false;
    let permissionResult: string | undefined;
    const { client, runtime, cwd } = await localCodex(t, transport, ({ input, extra }) => {
      count++;
      const output = input.find(item => item.type === 'function_call_output' && item.call_id === 'call_permission');
      if (output) permissionResult = output.output;
      if (askPermission) {
        askPermission = false;
        return { id: 'permission', name: 'request_permissions',
          args: { permissions: { file_system: { write: [extra] } }, reason: 'Reject this test request' } };
      }
    });
    const dispatch = (text: string, externalScopeId = 'test-dm', options = {}) =>
      runtime.services.bridgeCoordinator.handleInboundEvent({ platform: 'weixin', externalScopeId, text, cwd }, options);
    const manual = 'default-permissions', automatic = 'auto-review';
    for (const [first, second] of [[manual, automatic], [automatic, manual]]) {
      if (first === automatic) await dispatch('/perm auto-review');
      const { session } = await dispatch('/new');
      const threadId = session.codexThreadId;
      const send = async (mode: string, change = true) => {
        if (change) await dispatch('/perm ' + mode);
        const result = await dispatch('Reply with fixture-ok');
        assert.equal(result.messages[0]?.text, 'fixture-ok', result.meta?.codexTurn?.errorMessage);
        assert.equal(result.session.codexThreadId, threadId);
        const state = await client.resumeThread({ threadId }) as {
          approvalsReviewer: string; approvalPolicy: string; sandbox: { type: string };
        };
        assert.equal(state.approvalsReviewer, mode === manual ? 'user' : 'auto_review');
        assert.equal(state.approvalPolicy, 'on-request');
        assert.equal(state.sandbox.type, 'workspaceWrite');
      };
      await send(second); // No history yet
      await send(first);
      await send(second);
      await send(second, false); // Unchanged
      await client.stop();
      await client.start();
      await send(first); // Cold resume
    }
    assert.equal(count, 10);

    // Switch back to manual and force the request to arrive during turn
    // binding. A different chat must not be able to deny this request.
    await dispatch('/perm ' + manual);
    askPermission = true;
    let prompts = 0;
    let stillPending = 0;
    let decision: Promise<unknown> | undefined;
    const reply = await dispatch('Request the test permission', 'test-dm', {
      onTurnStarted: async () => {
        if (!client.getPendingApprovals().length) {
          await once(client, 'approval_request', { signal: AbortSignal.timeout(8_000) });
        }
      },
      onApprovalRequest: () => {
        prompts++;
        decision = dispatch('/deny', 'another-dm').then(() => {
          stillPending = client.getPendingApprovals().length;
          return dispatch('/deny');
        });
      },
    });
    await decision;
    assert.equal(prompts, 1);
    assert.equal(stillPending, 1);
    assert.equal(client.getPendingApprovals().length, 0);
    assert.equal(reply.messages[0]?.text, 'fixture-ok');
    assert.equal(count, 12);
    assert.deepEqual(JSON.parse(permissionResult!), {
      permissions: { network: null, file_system: null }, scope: 'turn',
    });
  });
}
