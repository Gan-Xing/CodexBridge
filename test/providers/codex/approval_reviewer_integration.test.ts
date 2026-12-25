import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCodexPermissionRuntimeOverrides, buildPermissionsSettingsUpdate } from '../../../src/core/permissions_mode.js';
import { CodexAppClient } from '../../../src/providers/codex/app_client.js';
import { directCodexCommand } from '../../../src/providers/codex/cli_command.js';

const cli = process.env.CODEXBRIDGE_TEST_CODEX_BIN?.trim();

// Run the actual app-server against a loopback Responses fixture. No account,
// model credentials, production home directory or tool execution is involved.
for (const transport of ['stdio', 'websocket'] as const) {
  test('real Codex reviewer readback over ' + transport, { skip: !cli, timeout: 90_000 }, async t => {
    const command = directCodexCommand(path.resolve(cli!), []);
    assert.ok(command);
    const home = mkdtempSync(path.join(os.tmpdir(), 'bridge-reviewer-'));
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
    const codexHome = path.join(home, '.codex');
    mkdirSync(codexHome);
    let count = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.method !== 'POST' || req.url !== '/v1/responses') {
        res.writeHead(404).end();
        return;
      }
      const id = 'resp_' + ++count;
      const message = {
        id: 'msg_' + count, type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: 'fixture-ok', annotations: [] }],
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'fixture-ok' },
        { type: 'response.output_item.done', output_index: 0, item: message },
        { type: 'response.completed', response: { id, status: 'completed', output: [message] } },
      ]) {
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      }
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    writeFileSync(path.join(codexHome, 'config.toml'), [
      'model_provider = "fixture"',
      'model = "gpt-5.4"',
      '[model_providers.fixture]',
      'name = "fixture"',
      'base_url = "http://127.0.0.1:' + address.port + '/v1"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n'));
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      CODEX_HOME: codexHome, TMPDIR: home, TEMP: home, TMP: home,
    };
    const client = new CodexAppClient({
      codexCliBin: command.bin, codexCliArgs: command.args, cwd: home, env, appServerTransport: transport,
    });
    try {
      await client.start();
      t.diagnostic('app-server ' + client.runningVersion);
      const manual = buildCodexPermissionRuntimeOverrides(buildPermissionsSettingsUpdate('default-permissions'));
      const automatic = buildCodexPermissionRuntimeOverrides(buildPermissionsSettingsUpdate('auto-review'));
      for (const [first, second] of [[manual, automatic], [automatic, manual]]) {
        const { threadId } = await client.startThread({ cwd: home, ...first });
        const send = async (expected: typeof manual) => {
          const result = await client.startTurn({
            threadId, cwd: home, model: 'gpt-5.4', inputText: 'Reply with fixture-ok', ...expected, timeoutMs: 8000,
          });
          assert.equal(result.outputText, 'fixture-ok');
          const state = await client.resumeThread({ threadId }) as {
            approvalsReviewer: string; approvalPolicy: string; sandbox: { type: string };
          };
          assert.equal(state.approvalsReviewer, expected.approvalsReviewer);
          assert.equal(state.approvalPolicy, 'on-request');
          assert.equal(state.sandbox.type, 'workspaceWrite');
        };
        await send(second); // No history yet
        await send(first);
        await send(second);
        await send(second); // Unchanged
        await client.stop();
        await client.start();
        await send(first); // Cold resume
      }
      assert.equal(count, 10);
    } finally {
      await client.stop();
    }
  });
}
