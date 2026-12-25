import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { cloudLoginEnv, readCloudIdentity } from '../../../src/providers/codex/cloud_identity.js';
import { checkCodexCli, CloudTurnError, runCloudTurn } from '../../../src/providers/codex/cloud_exec.js';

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
    ['old CLI', `console.error("error: unexpected argument '--cloud' found secret-value");process.exitCode=2`, 'unsupported_cli'],
    ['missing env option', "console.error('unknown option --env secret-value');process.exitCode=2", 'unsupported_cli'],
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

function personalFixture(t: TestContext, script: string) {
  const options = fixture(t, script);
  const codexHome = path.join(options.cwd, 'personal');
  mkdirSync(codexHome, { mode: 0o700 });
  const authPath = path.join(codexHome, 'auth.json');
  const save = (email: string) => writeFileSync(authPath, JSON.stringify({
    email, auth_mode: 'chatgpt', tokens: { account_id: 'tenant-workspace', access_token: 'test-access' },
  }), { mode: 0o600 });
  save('Personal@Example.test');
  return { ...options, codexHome, authPath, expectedIdentity: readCloudIdentity(authPath), save };
}

test('runs personal CLI with a private home, file login and no inherited credentials or executable hooks', async t => {
  const opts = personalFixture(t, `
fs.writeFileSync('observed', JSON.stringify({home: process.env.HOME, codex: process.env.CODEX_HOME}));
` + success);
  const env = cloudLoginEnv(opts.codexHome, {
    PATH: '/usr/bin', LC_ALL: 'C', HTTPS_PROXY: 'https://proxy.invalid',
    CODEX_HOME: '/host', HOME: '/host', OPENAI_API_KEY: 'stub', CODEX_API_KEY: 'stub',
    CODEX_ACCESS_TOKEN: 'stub', CODEX_CLOUD_BACKEND_URL: 'https://host.invalid',
    OPENAI_BASE_URL: 'https://host.invalid', NODE_OPTIONS: '--inspect', SSH_AUTH_SOCK: '/host/ssh',
    GITHUB_TOKEN: 'stub', GIT_CONFIG_GLOBAL: '/host/gitconfig', CODEX_CLI_PATH: '/host/bin',
  });
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_CLOUD_BACKEND_URL',
    'OPENAI_BASE_URL', 'NODE_OPTIONS', 'SSH_AUTH_SOCK', 'GITHUB_TOKEN', 'GIT_CONFIG_GLOBAL', 'CODEX_CLI_PATH']) {
    assert.equal(env[key], undefined, key);
  }
  assert.deepEqual([env.PATH, env.HTTPS_PROXY, env.HOME, env.CODEX_HOME], ['/usr/bin', 'https://proxy.invalid', opts.codexHome, opts.codexHome]);
  assert.equal(opts.expectedIdentity, JSON.stringify(['tenant-workspace', 'personal@example.test']));
  assert.deepEqual(await runCloudTurn(opts), { threadId, text: '回答 🌧️' });
  assert.deepEqual(JSON.parse(readFileSync(path.join(opts.cwd, 'observed'), 'utf8')), { home: opts.codexHome, codex: opts.codexHome });
  assert.deepEqual(JSON.parse(readFileSync(path.join(opts.cwd, 'invocation'), 'utf8')).args,
    ['exec', '-c', 'cli_auth_credentials_store="file"', '--cloud', '--json', '-']);
});

test('personal credential context must be complete, correctly located and match the current member', async t => {
  const opts = personalFixture(t, success);
  for (const override of [{ codexHome: undefined }, { expectedIdentity: undefined }, { authPath: undefined },
    { authPath: path.join(opts.cwd, 'auth.json') }, { expectedIdentity: 'different' }, { codexHome: '.' }]) {
    await assert.rejects(runCloudTurn({ ...opts, ...override }), { code: 'auth' });
  }
  opts.save('another-member@example.test');
  await assert.rejects(runCloudTurn(opts), { code: 'auth' });
  assert.equal(existsSync(path.join(opts.cwd, 'invocation')), false);
});

test('suppresses binding and final reply if the private login changes after spawn', async t => {
  const overwriteAuth = "fs.writeFileSync(require('node:path').join(process.env.CODEX_HOME,'auth.json'),'{}');";
  let bound = false;
  await assert.rejects(runCloudTurn({ ...personalFixture(t, overwriteAuth + success), onThreadStarted: () => { bound = true; } }), { code: 'auth' });
  assert.equal(bound, false);
  const options = personalFixture(t, success);
  await assert.rejects(runCloudTurn({ ...options, onThreadStarted: () => options.save('changed@example.test') }), { code: 'auth' });
});

test('a personal auth file linked to a different credential store is rejected', { skip: process.platform === 'win32' }, async t => {
  const options = personalFixture(t, success);
  const other = path.join(options.cwd, 'other-auth');
  writeFileSync(other, readFileSync(options.authPath));
  rmSync(options.authPath);
  symlinkSync(other, options.authPath);
  assert.equal(readCloudIdentity(options.authPath), null);
  await assert.rejects(runCloudTurn(options), { code: 'auth' });
});

test('members without email require a stable user claim in addition to the workspace ID', t => {
  const opts = personalFixture(t, success);
  function writeLogin(claims: object) {
    writeFileSync(opts.authPath, JSON.stringify({auth_mode:'chatgpt', tokens: {
      account_id: 'work', access_token: 'hdr.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig',
    }}));
  }
  writeLogin({});
  assert.equal(readCloudIdentity(opts.authPath), null);
  writeLogin({'https://api.openai.com/auth': {chatgpt_user_id:'member-1'}});
  const member = readCloudIdentity(opts.authPath);
  assert.ok(member);
  writeLogin({'https://api.openai.com/auth': {chatgpt_user_id:'member-2'}});
  assert.notEqual(readCloudIdentity(opts.authPath), member);
});

test('CLI check detects Cloud support independently when a schema export is unavailable', async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'codex cli check '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'mock.cjs');
  for (const cloud of [true, false]) {
    writeFileSync(bin, `
      const help = {
        '--version': 'codex-cli 0.180.0',
        'app-server --help': '--listen',
        'login --help': '--device-auth',
        'exec --help': 'resume --json --environment ${cloud ? '--cloud --env' : ''}',
      };
      const key = process.argv.slice(2).join(' ');
      if (!(key in help)) process.exit(1);
      console.log(help[key]);
    `);
    assert.deepEqual(await checkCodexCli(bin), {
      version: '0.180.0', appServer: true, deviceLogin: true, cloud, cloudEnvironment: cloud,
      cloudImages: false, cloudResumeImages: false, cloudModel: false, cloudEffort: false, cloudResumeEffort: false, protocol: null,
    });
  }
  assert.equal((await checkCodexCli(path.join(cwd, 'missing'))).version, null);
});

test('CLI passes explicit Cloud settings only as separate flags, and only permits model selection at creation', async t => {
  const options = fixture(t, success);
  const args = () => JSON.parse(readFileSync(path.join(options.cwd, 'invocation'), 'utf8')).args;
  await assert.rejects(runCloudTurn({ ...options, threadId, model: 'example' }), { code: 'selection' });
  await assert.rejects(runCloudTurn({ ...options, model: '--env=other' }), { code: 'selection' });
  await assert.rejects(runCloudTurn({ ...options, effort: 'high --another-option' }), { code: 'selection' });
  assert.equal(existsSync(path.join(options.cwd, 'invocation')), false);
  await runCloudTurn({ ...options, model: 'example-model', effort: 'high', environmentId: 'env-id' });
  assert.deepEqual(args(), ['exec', '--cloud', '--json', '--model', 'example-model', '--effort', 'high', '--env', 'env-id', '-']);
  await runCloudTurn({ ...options, threadId, effort: 'low' });
  assert.deepEqual(args(), ['exec', '--cloud', '--json', '--effort', 'low', 'resume', threadId, '-']);
  await runCloudTurn({ ...options, threadId });
  assert.deepEqual(args(), ['exec', '--cloud', '--json', 'resume', threadId, '-']);
});
