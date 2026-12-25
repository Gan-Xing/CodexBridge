import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalsReviewer } from '../../../src/types/core.js';
import { CodexAppClient } from '../../../src/providers/codex/app_client.js';

function reviewerFixture() {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  const calls: Array<{ method: string; params: any }> = [];
  const notify = (threadId: string, reviewer: string) => client.handleMessage(JSON.stringify({
    method: 'thread/settings/updated',
    params: { threadId, threadSettings: { approvalsReviewer: reviewer } },
  }));
  const reviewers = new Map<string, string>();
  const server = {
    update: async (threadId: string, reviewer: string) => {
      reviewers.set(threadId, reviewer);
      notify(threadId, reviewer);
    },
  };
  client.request = async (method, params) => {
    calls.push({ method, params });
    switch (method) {
      case 'thread/start':
        reviewers.set('t', params.approvalsReviewer ?? 'user');
        return { thread: { id: 't' }, approvalsReviewer: reviewers.get('t') };
      case 'thread/resume':
        assert.equal(params.excludeTurns, true);
        // Loaded threads ignore overrides on resume.
        return { thread: { id: params.threadId }, approvalsReviewer: reviewers.get(params.threadId) };
      case 'thread/settings/update':
        await server.update(params.threadId, params.approvalsReviewer);
        return {};
      case 'turn/start':
        return { turn: { id: 'turn-1' } };
      default:
        throw new Error('Unexpected request ' + method);
    }
  };
  client.waitForTurnResult = async () => ({ outputText: 'ok' });
  const turn = (approvalsReviewer: ApprovalsReviewer | null, threadId = 't') => client.startTurn({
    threadId, approvalsReviewer, approvalPolicy: 'on-request', sandboxMode: 'workspace-write', inputText: 'test',
  });
  const submitted = () => calls.filter(call => call.method === 'turn/start').map(call => call.params);
  return { client, calls, reviewers, server, notify, turn, submitted };
}

test('reviewer is explicit on both thread and turn, switching both ways before any further input', async () => {
  const { client, calls, reviewers, turn, submitted } = reviewerFixture();
  await client.startThread({ approvalsReviewer: 'user' });
  assert.equal(calls[0].params.approvalsReviewer, 'user');
  await turn('user');
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start']);
  await turn('auto_review');
  assert.equal(reviewers.get('t'), 'auto_review');
  await turn('user');
  assert.equal(reviewers.get('t'), 'user');
  assert.deepEqual(submitted().map(turn => turn.approvalsReviewer), ['user', 'auto_review', 'user']);
  for (const turn of submitted()) {
    assert.equal(turn.config?.approvals_reviewer, undefined);
    assert.equal(turn.approvalPolicy, 'on-request');
    assert.deepEqual(turn.sandboxPolicy, { type: 'workspaceWrite' });
  }
});

test('reviewer changes on a fresh thread work before a rollout exists, including async notifications', async () => {
  const { client, calls, server, notify, turn } = reviewerFixture();
  await client.startThread({ approvalsReviewer: 'auto_review' });
  server.update = async (id, reviewer) => {
    notify('unrelated', reviewer);
    setImmediate(() => notify(id, reviewer));
  };
  await turn('user');
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'thread/settings/update', 'turn/start']);
  assert.equal(client.listenerCount('notification'), 0);
});

test('reviewer changes survive reconnect and a missing notification via a scoped readback', async () => {
  const { client, reviewers, server, turn, calls, submitted } = reviewerFixture();
  await client.startThread({ approvalsReviewer: 'user' });
  await client.stop();
  reviewers.set('t', 'auto_review');
  server.update = async (id, reviewer) => { reviewers.set(id, reviewer); };
  await turn('user');
  assert.equal(reviewers.get('t'), 'user');
  assert.deepEqual(calls.map(c => c.method), [
    'thread/start', 'thread/resume', 'thread/settings/update', 'thread/resume', 'turn/start',
  ]);
  assert.equal(submitted().length, 1);
  assert.equal(client.listenerCount('notification'), 0);
});

test('unconfirmed reviewers block the turn on missing or conflicting data and failed updates', async () => {
  for (const failure of ['unsupported', 'unchanged', 'denied', 'cross-thread', 'legacy-name']) {
    const { client, server, reviewers, notify, turn, submitted } = reviewerFixture();
    if (failure !== 'unsupported') reviewers.set('t', failure === 'legacy-name' ? 'guardian_subagent' : 'auto_review');
    server.update = async () => {
      if (failure === 'denied') throw new Error('policy details must not leak');
      if (failure === 'cross-thread') notify('other', 'user');
    };
    await assert.rejects(turn('user'), { code: 'CODEX_REVIEWER_UNCONFIRMED' }, failure);
    assert.equal(submitted().length, 0);
    assert.equal(client.listenerCount('notification'), 0);
  }
});

test('a change outside the bridge invalidates the previous reviewer for that thread', async () => {
  const { client, notify, turn, submitted, calls } = reviewerFixture();
  await client.startThread({ approvalsReviewer: 'user' });
  notify('t', 'auto_review');
  await turn('user');
  assert.equal(calls[1].method, 'thread/settings/update');
  assert.equal(submitted()[0].approvalsReviewer, 'user');
});

test('turns without an explicit reviewer do not override or probe reviewer settings', async () => {
  const { calls, turn, submitted } = reviewerFixture();
  await turn(null);
  assert.deepEqual(calls.map(c => c.method), ['turn/start']);
  assert.equal('approvalsReviewer' in submitted()[0], false);
});

test('closing a thread or disconnecting during verification never resumes it to submit the prompt', async () => {
  for (const scenario of ['disconnect', 'thread/closed', 'thread/archived']) {
    const { client, server, reviewers, turn, calls, submitted } = reviewerFixture();
    await client.startThread({ approvalsReviewer: 'auto_review' });
    server.update = async (threadId, reviewer) => {
      reviewers.set(threadId, reviewer);
      if (scenario === 'disconnect') await client.stop();
      else client.handleMessage(JSON.stringify({ method: scenario, params: { threadId } }));
    };
    await assert.rejects(turn('user'), { code: 'CODEX_REVIEWER_UNCONFIRMED' });
    assert.deepEqual(calls.map(call => call.method), ['thread/start', 'thread/settings/update']);
    assert.equal(submitted().length, 0);
  }
});

test('a subsequent explicit request can recover from missing or malformed reviewer evidence', async () => {
  const { client, reviewers, turn, submitted } = reviewerFixture();
  await client.startThread({ approvalsReviewer: 'user' });
  client.handleMessage(JSON.stringify({
    method: 'thread/settings/updated',
    params: { threadId: 't', threadSettings: { approvalsReviewer: ['user'] } },
  }));
  await assert.rejects(turn('user'), { code: 'CODEX_REVIEWER_UNCONFIRMED' });
  assert.equal(submitted().length, 0);
  reviewers.set('t', 'user');
  await turn('user');
  assert.equal(submitted().length, 1);
});
