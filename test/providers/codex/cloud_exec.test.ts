import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CloudTurnError, runCloudTurn } from '../../../src/providers/codex/cloud_exec.js';

const threadId = '12345678-1234-1234-1234-123456789012';

function fixture(t: TestContext, script: string) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'codex-cloud-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'fake-cli.cjs');
  writeFileSync(bin, `
const fs = require('node:fs');
const log = event => process.stdout.write(JSON.stringify(event) + '\\n');
const threadId = ${JSON.stringify(threadId)};
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync('invocation', JSON.stringify({ args: process.argv.slice(2), prompt }));
${script}
`);
  return { bin, cwd, prompt: '--model ; "$HOME" 中文\nsecond line' };
}

const success = `
log({type:'thread.started',thread_id:threadId});
log({type:'turn.started'});
log({type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'intermediate'}});
log({type:'item.completed',item:{type:'agent_message',phase:'final_answer',text:'回答 🌧️'}});
process.stdout.write(JSON.stringify({type:'turn.completed'}));
`;

test('starts and resumes official Cloud turns, preserving prompt bytes and announced UUID', async t => {
  for (const resume of [false, true]) {
    const options = fixture(t, success);
    const observed: string[] = [];
    const result = await runCloudTurn({
      ...options,
      ...(resume ? { threadId } : { environmentId: 'env_012' }),
      onThreadStarted: id => observed.push(id),
    });
    assert.deepEqual(observed, [threadId]);
    assert.deepEqual(result, { threadId, text: '回答 🌧️' });
    const invocation = JSON.parse(readFileSync(path.join(options.cwd, 'invocation'), 'utf8'));
    assert.deepEqual(invocation, {
      args: ['exec', '--cloud', '--json', ...(resume ? ['resume', threadId] : ['--env', 'env_012']), '-'],
      prompt: options.prompt,
    });
  }
});

test('never accepts a partial or failed Cloud turn as a successful reply', async t => {
  const failures = [
    ['missing final answer', "log({type:'thread.started',thread_id:threadId});log({type:'turn.completed'})", 'protocol'],
    ['unexpected thread', "log({type:'thread.started',thread_id:'00000000-1234-1234-1234-123456789012'})", 'protocol'],
    ['missing completion', "log({type:'thread.started',thread_id:threadId});log({type:'item.completed',item:{type:'agent_message',text:'partial'}})", 'protocol'],
    ['approval', "console.error('Cloud thread is waiting for approval or user input. secret-value');process.exitCode=1", 'needs_input'],
    ['authentication', "log({type:'turn.failed',error:{message:'401 Unauthorized: secret-value'}})", 'auth'],
    ['wrong environment', "console.error('Cloud environment not found: secret-value');process.exitCode=1", 'environment'],
    ['bounded event', "process.stdout.write('x'.repeat(4*1024*1024+1))", 'output_limit'],
  ] as const;
  for (const [label, script, code] of failures) {
    await t.test(label, async child => {
      await assert.rejects(runCloudTurn({ ...fixture(child, script), threadId }), (e: CloudTurnError) => {
        assert.equal(e.code, code);
        assert.doesNotMatch(e.message, /secret-value/);
        return true;
      });
    });
  }
});

test('aborts or times out the local CLI and rejects bad arguments before starting it', async t => {
  const options = fixture(t, "log({type:'thread.started',thread_id:threadId});setInterval(()=>{},3000);");
  const controller = new AbortController();
  await assert.rejects(runCloudTurn({
    ...options,
    signal: controller.signal,
    onThreadStarted: () => controller.abort(),
  }), { code: 'interrupted' });
  await assert.rejects(runCloudTurn({ ...options, timeoutMs: 20 }), { code: 'timeout' });
  await assert.rejects(runCloudTurn({ ...options, threadId: '' }), { code: 'protocol' });
  await assert.rejects(runCloudTurn({ ...options, threadId: '-invalid' }), { code: 'protocol' });
  await assert.rejects(runCloudTurn({ ...options, threadId, environmentId: 'env_1' }), { code: 'environment' });
  await assert.rejects(runCloudTurn({ ...options, bin: path.join(options.cwd, 'missing') }), { code: 'launch' });
});

test('stops the local CLI if the initial thread binding cannot be saved', async t => {
  await assert.rejects(runCloudTurn({
    ...fixture(t, "log({type:'thread.started',thread_id:threadId});setInterval(()=>{},3000);"),
    onThreadStarted: () => { throw new Error('private database error'); },
  }), { code: 'protocol' });
});
