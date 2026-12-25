import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createCodexBridgeRuntime } from '../../../src/runtime/bootstrap.js';
import { OpenAINativeProviderPlugin } from '../../../src/providers/openai_native/plugin.js';
import { CodexAppClient } from '../../../src/providers/codex/app_client.js';
import { directCodexCommand } from '../../../src/providers/codex/cli_command.js';

export const realCli = process.env.CODEXBRIDGE_TEST_CODEX_BIN?.trim();

type Action = { name: string; args: object; id: string };

// The real app-server only sees an isolated home and a loopback Responses endpoint.
export async function localCodex(t: TestContext, transport: 'stdio' | 'websocket',
  respond: (request: { input: any[]; extra: string }) => Promise<Action | void> | Action | void) {
  const command = directCodexCommand(path.resolve(realCli!), []);
  assert.ok(command);
  const home = mkdtempSync(path.join(os.tmpdir(), 'bridge-local-'));
  const codexHome = path.join(home, '.codex');
  mkdirSync(codexHome);
  const cwd = path.join(home, 'project');
  const extra = path.join(home, 'ungranted');
  mkdirSync(cwd);
  mkdirSync(extra);
  let count = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const id = 'resp_' + ++count;
    const { tools, input } = JSON.parse(body);
    const call = await respond({ input, extra });
    const namespace = call && tools.find(tool => tool.type === 'namespace' && tool.tools?.some(child => child.name === call.name));
    const message = {
      id: 'msg_' + count, type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
      content: [{ type: 'output_text', text: 'fixture-ok', annotations: [] }],
    };
    const action = call && {
      type: 'function_call', id: 'fc_' + call.id, call_id: 'call_' + call.id, name: call.name,
      ...(namespace ? { namespace: namespace.name } : {}),
      arguments: JSON.stringify(call.args), status: 'completed',
    };
    const item = action || message;
    const events = action
      ? [{ type: 'response.output_item.added', output_index: 0, item: { ...action, status: 'in_progress', arguments: '' } }]
      : [
        { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'fixture-ok' },
      ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      ...events,
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
    ]) {
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  writeFileSync(path.join(codexHome, 'config.toml'), [
    'model_provider = "fixture"',
    'model = "gpt-5.4"',
    '[features]',
    'request_permissions_tool = true',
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
    codexCliBin: command.bin, codexCliArgs: command.args, cwd, env, appServerTransport: transport,
  });
  t.after(async () => {
    await client.stop();
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  await client.start();
  t.diagnostic('app-server ' + client.runningVersion);
  const provider = new OpenAINativeProviderPlugin({ clientFactory: () => client, readAuthState: () => null });
  const runtime = createCodexBridgeRuntime({
    defaultCwd: cwd, locale: 'en', defaultProviderProfileId: 'openai-default', providerPlugins: [provider],
    providerProfiles: [{
      id: 'openai-default', providerKind: 'openai-native', displayName: 'Test',
      config: { cliBin: command.bin, defaultModel: 'gpt-5.4' }, createdAt: 0, updatedAt: 0,
    }],
  });
  return { client, runtime, cwd };
}
