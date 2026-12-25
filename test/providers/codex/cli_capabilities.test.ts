import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  checkCodexCli, missingCodexCapabilities, readCodexProtocol, supportsReviewerSwitching,
} from '../../../src/providers/codex/cli_capabilities.js';

function mockCli(t: TestContext, missing = '') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'codex cli protocol '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'mock.cjs');
  const generated = path.join(cwd, 'generated');
  writeFileSync(bin, `
    const fs = require('node:fs'), path = require('node:path');
    const args = process.argv.slice(2);
    const help = {
      '--version': 'codex-cli 0.180.0-beta.2',
      'app-server --help': '--listen',
      'login --help': '--device-auth-code',
      'exec --help': 'resume --json --cloud-preview --env-file',
    };
    const key = args.join(' ');
    if (key in help) { console.log(help[key]); process.exit(0); }
    if (args.slice(0,4).join(' ') !== 'app-server generate-json-schema --experimental --out') process.exit(1);
    const dir = args[4], missing = ${JSON.stringify(missing)};
    fs.writeFileSync(${JSON.stringify(generated)}, dir);
    if (missing === 'error') { console.error('private cli error'); process.exit(2); }
    if (missing === 'malformed') { fs.writeFileSync(path.join(dir,'ClientRequest.json'), '{'); process.exit(0); }
    const methods = ['thread/start', 'thread/resume', 'turn/start', 'thread/settings/update',
      'thread/goal/get', 'thread/goal/set', 'thread/goal/clear'].filter(x => x !== missing);
    if (missing === 'full') methods.push('thread/loaded/list', 'account/usage/read');
    const fields = name => ({ properties: name === missing ? {} : { approvalsReviewer: {} } });
    const requests = {
      oneOf: methods.map(value => ({ properties: { method: { enum: [value] } } })),
      definitions: {
        ApprovalsReviewer: { enum: ['user', 'auto_review'].filter(x => x !== missing) },
        ThreadStartParams: fields('ThreadStartParams'),
        TurnStartParams: fields('TurnStartParams'),
        ThreadSettingsUpdateParams: fields('ThreadSettingsUpdateParams'),
        UserInput: { oneOf: [{
          properties: { type: { enum: ['audio'] } },
          anyOf: [{ properties: missing === 'full' ? { url: {} } : { fileId: {} } }],
        }] },
        ThreadGoalSetParams: { properties: { tokenBudget:{}, origin:{} } },
        ThreadGoalMutationOrigin: { enum: ['user'] },
        ThreadGoalStatus: { enum: ['active','paused'] },
        GetAccountTokenUsageParams: { properties: { threadId:{} } },
      },
    };
    fs.mkdirSync(path.join(dir, 'v2'));
    fs.writeFileSync(path.join(dir, 'ClientRequest.json'), JSON.stringify(requests));
    for (const name of ['ThreadStartResponse','ThreadResumeResponse']) {
      fs.writeFileSync(path.join(dir, 'v2', name + '.json'), JSON.stringify(fields(name)));
    }
  `);
  return { bin, generated };
}

test('local capabilities do not depend on version, optional goals or similar-looking Cloud options', async t => {
  const { bin, generated } = mockCli(t, 'thread/goal/clear');
  const report = await checkCodexCli(bin);
  assert.equal(report.version, '0.180.0-beta.2');
  assert.deepEqual(report.protocol, { approvalsReviewer: true, reviewerUpdate: true, goals: false,
    audioInput: false, goalBudget: false, threadUsage: false });
  assert.deepEqual(missingCodexCapabilities(report, true), []);
  assert.deepEqual(missingCodexCapabilities(report, false), [
    'login --device-auth', 'exec --cloud --json with resume', 'exec --env',
  ]);
  assert.equal(existsSync(readFileSync(generated, 'utf8')), false);
});

test('optional WeChat capabilities require the audio URL, goal budget and thread usage request shapes', async t => {
  const { bin } = mockCli(t, 'full');
  assert.deepEqual(await readCodexProtocol(bin), {
    approvalsReviewer:true, reviewerUpdate:true, goals:true, audioInput:true, goalBudget:true, threadUsage:true,
  });
});

test('schema checks cover the request, both response paths and switching on loaded threads', async t => {
  for (const missing of ['ThreadStartParams', 'TurnStartParams', 'ThreadStartResponse', 'ThreadResumeResponse',
    'auto_review', 'thread/settings/update', 'ThreadSettingsUpdateParams']) {
    const { bin } = mockCli(t, missing);
    const protocol = await readCodexProtocol(bin);
    assert.equal(protocol?.goals, true, missing);
    assert.equal(supportsReviewerSwitching(protocol), false, missing);
  }
});

test('a failed or malformed export reports unknown capabilities and cleans temporary output', async t => {
  for (const missing of ['error', 'malformed']) {
    const { bin, generated } = mockCli(t, missing);
    const report = await checkCodexCli(bin);
    assert.equal(report.protocol, null);
    assert.deepEqual(missingCodexCapabilities(report, true), ['app-server schema unavailable']);
    assert.equal(existsSync(readFileSync(generated, 'utf8')), false);
    assert.doesNotMatch(JSON.stringify(report), /private cli error/);
  }
});
