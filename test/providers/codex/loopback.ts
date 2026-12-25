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

type Action = { name: string; args: object; id: string } | { name: 'apply_patch'; patch: string; id: string };

// One read-only MCP task. The test releases it after reading the live status.
function fixtureMcpResult(method: string, released: boolean) {
  const task = {
    taskId: 'fixture', status: 'working', createdAt: new Date(0).toISOString(),
    lastUpdatedAt: new Date().toISOString(), ttlMs: null, pollIntervalMs: 100,
  };
  switch (method) {
    case 'server/discover':
      return {
        supportedVersions: ['2026-07-28'], cacheScope: 'private', ttlMs: 0,
        capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'progress', version: '0.1.0' } },
      };
    case 'tools/list':
      return { tools: [{
        name: 'fixture_scan', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true },
      }] };
    case 'tools/call':
      return { ...task, resultType: 'task', statusMessage: 'Starting example' };
    case 'tasks/get':
      return released ? { ...task, status: 'completed', result: {
        content: [{ type: 'text', text: 'scan complete' }], isError: false,
      } } : { ...task, statusMessage: 'Checking samples 2/5' };
  }
}

// The real app-server only sees an isolated home and a loopback Responses endpoint.
export async function localCodex(t: TestContext, transport: 'stdio' | 'websocket',
  respond: (request: { input: any[]; extra: string }) => Promise<Action | void> | Action | void,
  options: {
    updatePlan?: boolean; mcpTaskReleased?: () => boolean; fileChanges?: boolean;
    audio?: boolean; goals?: boolean; tokenUsage?: boolean; hostPeer?: string;
  } = {}) {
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
    if (options.mcpTaskReleased && req.url === '/mcp') {
      const { method, id } = JSON.parse(body || '{}');
      const result = fixtureMcpResult(method, options.mcpTaskReleased());
      if (!result) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, jsonrpc: '2.0', result: { resultType: 'complete', ...result } }));
      return;
    }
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
    const action = call && ('patch' in call ? {
      type: 'custom_tool_call', id: 'ctc_' + call.id, call_id: 'ctc_' + call.id,
      name: call.name, input: call.patch, status: 'completed',
    } : {
      type: 'function_call', id: 'fc_' + call.id, call_id: 'call_' + call.id, name: call.name,
      ...(namespace ? { namespace: namespace.name } : {}),
      arguments: JSON.stringify(call.args), status: 'completed',
    });
    const item = action || message;
    const events = action
      ? [{ type: 'response.output_item.added', output_index: 0, item: {
        ...action, status: 'in_progress', ...(action.type === 'custom_tool_call' ? { input: '' } : { arguments: '' }),
      } }]
      : [
        { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'fixture-ok' },
      ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      ...events,
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item],
        ...(options.tokenUsage ? { usage: {
          input_tokens: 200, input_tokens_details: { cached_tokens: 0 },
          output_tokens: 100, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 300,
        } } : {}),
      } },
    ]) {
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const catalog = path.join(codexHome, 'models.json');
  if (options.fileChanges || options.audio) {
    // The fallback catalog for a loopback provider omits apply_patch.
    const instructions = 'Use only the isolated temporary test workspace.';
    writeFileSync(catalog, JSON.stringify({ models: [{
      slug: 'gpt-5.4', display_name: 'Fixture', default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'medium', description: 'Test' }],
      visibility: 'list', priority: 1, supported_in_api: true, shell_type: 'shell_command',
      apply_patch_tool_type: 'freeform', truncation_policy: { mode: 'tokens', limit: 10000 },
      supports_parallel_tool_calls: true, supports_reasoning_summaries: false, support_verbosity: false,
      base_instructions: instructions, model_messages: { instructions_template: instructions },
      ...(options.audio ? { input_modalities: ['text', 'image', 'audio'] } : {}),
      experimental_supported_tools: [],
    }] }));
  }
  writeFileSync(path.join(codexHome, 'config.toml'), [
    ...(options.fileChanges || options.audio ? ['model_catalog_json = ' + JSON.stringify(catalog)] : []),
    'model_provider = "fixture"',
    'model = "gpt-5.4"',
    ...(options.updatePlan ? ['tools.update_plan.enabled = true'] : []),
    '[features]',
    'request_permissions_tool = true',
    ...(options.goals ? ['goals = true'] : []),
    ...(options.mcpTaskReleased ? [
      'mcp_2026_07_28 = true', '[mcp_servers.progress]', 'required = true',
      'url = "http://127.0.0.1:' + address.port + '/mcp"',
    ] : []),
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
    ...(options.goals ? { codexExperimentalFeaturesManager: {
      listFeatures: async () => [{ name: 'goals', maturity: 'stable', enabled: true }],
    } } : {}),
    defaultCwd: cwd, locale: 'en', defaultProviderProfileId: 'openai-default', providerPlugins: [provider],
    weixinHostLoginPeer: options.hostPeer ?? null,
    providerProfiles: [{
      id: 'openai-default', providerKind: 'openai-native', displayName: 'Test',
      config: { cliBin: command.bin, defaultModel: 'gpt-5.4' }, createdAt: 0, updatedAt: 0,
    }],
  });
  return { client, runtime, cwd };
}
