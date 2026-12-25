import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexAppClient } from '../../../src/providers/codex/app_client.js';
import type { CodexTurnInput } from '../../../src/providers/codex/app_client.js';

test('CodexAppClient does not invent an active state for an incomplete thread goal', async () => {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  for (const status of [undefined, null, '  ', ['active']]) {
    client.request = async () => ({ goal: { threadId: 'thread-1', objective: 'test', status } });
    assert.equal((await client.getThreadGoal('thread-1'))?.status, 'unknown');
    assert.equal((await client.setThreadGoal({ threadId: 'thread-1', status: 'active' }))?.status, 'unknown');
  }
});

test('goal updates read the state after stopping the automatic turn, without repeating the mutation', async () => {
  for (const scenario of ['active', 'blocked', 'usageLimited', 'other-thread', 'replacement', 'unavailable', 'cleared']) {
    const client = new CodexAppClient({ codexCliBin: 'codex' });
    const calls: string[] = [];
    const goal = { threadId: 'thread-1', objective: 'test', status: 'active' };
    client.request = async (method, params) => {
      calls.push(method);
      assert.equal(params.threadId, 'thread-1');
      if (method === 'thread/goal/set') {
        client.handleMessage(JSON.stringify({
          method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'automatic' } },
        }));
        return { goal };
      }
      if (method === 'turn/interrupt') {
        assert.equal(params.turnId, 'automatic');
        if (scenario === 'blocked') throw new Error('already finished');
        return {};
      }
      assert.equal(method, 'thread/goal/get');
      if (scenario === 'unavailable') throw new Error('private transport error');
      if (scenario === 'other-thread') return { goal: { ...goal, threadId: 'thread-2' } };
      if (scenario === 'replacement') return { goal: { ...goal, objective: 'another goal' } };
      if (scenario === 'cleared') return { goal: null };
      return { goal: { ...goal, status: scenario } };
    };
    const result = await client.setThreadGoal({ threadId: 'thread-1', status: 'active', suppressAutoTurn: true });
    const expected = ['active', 'blocked', 'usageLimited'].includes(scenario) ? scenario : null;
    assert.equal(result?.status ?? null, expected, scenario);
    assert.deepEqual(calls, ['thread/goal/set', 'turn/interrupt', 'thread/goal/get']);
    assert.equal(client.listenerCount('notification'), 0);
  }
});

test('goals from a different thread or objective never confirm a change', async () => {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  client.request = async () => ({ goal: { threadId: 'other', objective: 'private', status: 'active' } });
  assert.equal(await client.getThreadGoal('thread-1'), null);
  assert.equal(await client.setThreadGoal({ threadId: 'thread-1', status: 'active' }), null);
  client.request = async () => ({ goal: { threadId: 'thread-1', objective: 'old', status: 'active' } });
  assert.equal(await client.setThreadGoal({ threadId: 'thread-1', objective: 'new' }), null);
});

function expectedProviderNativeImageArtifact(imagePath: string, sizeBytes: number) {
  return {
    kind: 'image',
    path: imagePath,
    displayName: path.basename(imagePath),
    mimeType: 'image/png',
    sizeBytes,
    caption: null,
    source: 'provider_native' as const,
    turnId: null,
  };
}

test('stdio decodes whole UTF-8 frames across chunks and handles adjacent JSON records', () => {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  const lines: string[] = [];
  client.handleMessage = (line) => { lines.push(JSON.parse(String(line)).text); };
  const first = JSON.stringify({ text: '微信🚧'.repeat(100) });
  const second = JSON.stringify({ text: '完成' });
  const payload = Buffer.from(first + '\r\n\n' + second + '\n');
  for (let start = 0; start < payload.length; start += 7) {
    client.handleStdioData(payload.subarray(start, start + 7));
  }
  assert.deepEqual(lines, ['微信🚧'.repeat(100), '完成']);
});

test('CodexAppClient listThreads returns preview rows and nextCursor', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method, params) => {
    assert.equal(method, 'thread/list');
    assert.equal(params.cursor, 'cursor-1');
    assert.equal(params.searchTerm, 'bridge');
    return {
      data: [{
        id: 'thread-1',
        name: 'Bridge thread',
        cwd: '/tmp/work',
        updatedAt: 123,
        preview: 'hello bridge',
      }],
      nextCursor: 'cursor-2',
    };
  };

  const result = await client.listThreads({
    limit: 5,
    cursor: 'cursor-1',
    searchTerm: 'bridge',
  });

  assert.deepEqual(result, {
    items: [{
      threadId: 'thread-1',
      title: 'Bridge thread',
      cwd: '/tmp/work',
      updatedAt: 123000,
      preview: 'hello bridge',
    }],
    nextCursor: 'cursor-2',
  });
});

test('CodexAppClient forwards archive filters and archive/unarchive RPCs', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const calls: Array<{ method: string; params: any }> = [];

  client.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/list') {
      return { data: [], nextCursor: null };
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      return {};
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  await client.listThreads({ archived: true });
  await client.archiveThread('thread-1');
  await client.unarchiveThread('thread-1');

  assert.equal(calls[0]?.method, 'thread/list');
  assert.equal(calls[0]?.params.archived, true);
  assert.deepEqual(calls[1], { method: 'thread/archive', params: { threadId: 'thread-1' } });
  assert.deepEqual(calls[2], { method: 'thread/unarchive', params: { threadId: 'thread-1' } });
});

test('CodexAppClient forwards thread title and ephemeral start requests', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  let seenParams: any = null;

  client.request = async (method, params) => {
    assert.equal(method, 'thread/start');
    seenParams = params;
    return {
      thread: { id: 'thread-1', name: 'Parser' },
      cwd: '/tmp/work',
    };
  };

  const started = await client.startThread({
    cwd: '/tmp/work',
    title: 'Assistant Record Command Skill',
    ephemeral: true,
  });

  assert.equal(seenParams.title, 'Assistant Record Command Skill');
  assert.equal(seenParams.ephemeral, true);
  assert.equal(started.threadId, 'thread-1');
});

test('CodexAppClient resumes an existing thread without returning its turn history', async () => {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  client.request = async (method, params) => {
    assert.equal(method, 'thread/resume');
    assert.equal(params.threadId, 'thread-1');
    assert.equal(params.excludeTurns, true);
    return { thread: { id: 'thread-1', turns: [] } };
  };

  const result = await client.resumeThread({ threadId: 'thread-1' });
  assert.deepEqual(result, { thread: { id: 'thread-1', turns: [] } });
});

test('CodexAppClient normalizes second-based thread timestamps to milliseconds', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Bridge thread',
          cwd: '/tmp/work',
          updatedAt: 1776425803,
          preview: 'hello bridge',
          turns: [],
        },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.readThread('thread-1', false);

  assert.equal(result?.updatedAt, 1776425803000);
});

test('CodexAppClient lists plugin marketplaces and featured plugin ids', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method, params) => {
    assert.equal(method, 'plugin/list');
    assert.deepEqual(params, { cwds: ['/tmp/work'] });
    return {
      featuredPluginIds: ['google-drive@openai-curated'],
      marketplaceLoadErrors: [],
      marketplaces: [{
        name: 'openai-curated',
        path: null,
        interface: { displayName: 'OpenAI Curated' },
        plugins: [{
          id: 'google-drive@openai-curated',
          name: 'google-drive',
          installed: true,
          enabled: false,
          installPolicy: 'AVAILABLE',
          authPolicy: 'ON_USE',
          interface: {
            displayName: 'Google Drive',
            shortDescription: 'Drive workflows',
            capabilities: ['app'],
          },
          source: {
            type: 'marketplace',
            marketplaceName: 'openai-curated',
          },
        }],
      }],
    };
  };

  const result = await client.listPlugins({ cwd: '/tmp/work' });

  assert.deepEqual(result.featuredPluginIds, ['google-drive@openai-curated']);
  assert.equal(result.marketplaces[0]?.displayName, 'OpenAI Curated');
  assert.equal(result.marketplaces[0]?.plugins[0]?.displayName, 'Google Drive');
  assert.equal(result.marketplaces[0]?.plugins[0]?.marketplaceName, 'openai-curated');
  assert.equal(result.marketplaces[0]?.plugins[0]?.sourceRemoteMarketplaceName, 'openai-curated');
});

test('CodexAppClient reads plugin detail and lists related app and MCP status entries', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method, params) => {
    if (method === 'plugin/read') {
      assert.equal(params.pluginName, 'google-drive');
      assert.equal(params.remoteMarketplaceName, 'openai-curated');
      return {
        plugin: {
          marketplaceName: 'openai-curated',
          marketplacePath: '/tmp/openai-curated.json',
          description: 'Google Drive plugin',
          summary: {
            id: 'google-drive@openai-curated',
            name: 'google-drive',
            installed: true,
            enabled: true,
            installPolicy: 'AVAILABLE',
            authPolicy: 'ON_USE',
            interface: {
              displayName: 'Google Drive',
              shortDescription: 'Drive workflows',
            },
            source: {
              type: 'marketplace',
              marketplaceName: 'openai-curated',
            },
          },
          apps: [{
            id: 'google-drive',
            name: 'Google Drive',
            needsAuth: true,
            description: 'Drive connector',
          }],
          mcpServers: ['openai-docs'],
          skills: [{
            name: 'drive-helper',
            path: '/tmp/skills/drive-helper/SKILL.md',
            description: 'Help with Drive',
            enabled: true,
            interface: {
              displayName: 'Drive Helper',
            },
          }],
        },
      };
    }
    if (method === 'app/list') {
      return {
        data: [{
          id: 'google-drive',
          name: 'Google Drive',
          isAccessible: true,
          isEnabled: true,
          pluginDisplayNames: ['Google Drive'],
          appMetadata: {
            categories: ['productivity'],
            developer: 'Google',
          },
        }],
        nextCursor: null,
      };
    }
    if (method === 'mcpServerStatus/list') {
      return {
        data: [{
          name: 'openai-docs',
          isEnabled: false,
          authStatus: 'bearerToken',
          tools: {
            search_openai_docs: {},
            fetch_openai_doc: {},
          },
          resources: [{ uri: 'doc://1', name: 'doc-1' }],
          resourceTemplates: [],
        }],
        nextCursor: null,
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const detail = await client.readPlugin({
    pluginName: 'google-drive',
    marketplaceName: 'openai-curated',
  });
  const apps = await client.listApps();
  const mcpStatuses = await client.listMcpServerStatuses();

  assert.equal(detail?.summary.displayName, 'Google Drive');
  assert.equal(detail?.apps[0]?.id, 'google-drive');
  assert.equal(detail?.mcpServers[0], 'openai-docs');
  assert.equal(detail?.skills[0]?.displayName, 'Drive Helper');
  assert.equal(apps[0]?.id, 'google-drive');
  assert.equal(apps[0]?.isAccessible, true);
  assert.deepEqual(apps[0]?.categories, ['productivity']);
  assert.equal(mcpStatuses[0]?.name, 'openai-docs');
  assert.equal(mcpStatuses[0]?.isEnabled, false);
  assert.equal(mcpStatuses[0]?.authStatus, 'bearerToken');
  assert.equal(mcpStatuses[0]?.toolCount, 2);
});

test('CodexAppClient treats missing app isEnabled as enabled unless explicitly disabled', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    assert.equal(method, 'app/list');
    return {
      data: [{
        id: 'slack',
        name: 'Slack',
        isAccessible: false,
        pluginDisplayNames: ['Slack'],
      }],
      nextCursor: null,
    };
  };

  const apps = await client.listApps();

  assert.equal(apps[0]?.id, 'slack');
  assert.equal(apps[0]?.isEnabled, true);
});

test('CodexAppClient installs and uninstalls plugins through native app-server RPCs', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls: Array<{ method: string; params: any }> = [];
  client.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'plugin/install') {
      return {
        authPolicy: 'ON_INSTALL',
        appsNeedingAuth: [{
          id: 'github',
          name: 'GitHub',
          needsAuth: true,
          description: 'GitHub connector',
        }],
      };
    }
    if (method === 'plugin/uninstall') {
      return {};
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const installResult = await client.installPlugin({
    pluginName: 'github',
    marketplaceName: 'openai-curated',
  });
  await client.uninstallPlugin({
    pluginId: 'github@openai-curated',
  });

  assert.equal(installResult.authPolicy, 'ON_INSTALL');
  assert.equal(installResult.appsNeedingAuth[0]?.id, 'github');
  assert.deepEqual(calls, [
    {
      method: 'plugin/install',
      params: {
        pluginName: 'github',
        remoteMarketplaceName: 'openai-curated',
      },
    },
    {
      method: 'plugin/uninstall',
      params: {
        pluginId: 'github@openai-curated',
      },
    },
  ]);
});

test('CodexAppClient writes app and MCP enabled flags via config/value/write', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls: Array<{ method: string; params: any }> = [];
  client.request = async (method, params) => {
    calls.push({ method, params });
    return {};
  };

  await client.setAppEnabled({
    appId: 'google-drive',
    enabled: false,
  });
  await client.setMcpServerEnabled({
    name: 'openai-docs',
    enabled: false,
  });

  assert.deepEqual(calls, [
    {
      method: 'config/value/write',
      params: {
        keyPath: 'apps.\"google-drive\".enabled',
        value: false,
        mergeStrategy: 'upsert',
        filePath: null,
        expectedVersion: null,
      },
    },
    {
      method: 'config/value/write',
      params: {
        keyPath: 'mcp_servers.\"openai-docs\".enabled',
        value: false,
        mergeStrategy: 'upsert',
        filePath: null,
        expectedVersion: null,
      },
    },
  ]);
});

test('CodexAppClient starts MCP OAuth login and reloads MCP server config through native RPCs', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls: Array<{ method: string; params: any }> = [];
  client.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'mcpServer/oauth/login') {
      return {
        authorizationUrl: 'https://example.com/oauth/openai-docs',
      };
    }
    if (method === 'config/mcpServer/reload') {
      return {};
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const authResult = await client.startMcpServerOauthLogin({
    name: 'openai-docs',
  });
  await client.reloadMcpServers();

  assert.equal(authResult.authorizationUrl, 'https://example.com/oauth/openai-docs');
  assert.deepEqual(calls, [
    {
      method: 'mcpServer/oauth/login',
      params: {
        name: 'openai-docs',
        scopes: null,
        timeoutSecs: null,
      },
    },
    {
      method: 'config/mcpServer/reload',
      params: {},
    },
  ]);
});

test('CodexAppClient startTurn sends explicit default collaboration settings payload', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: 'medium',
    approvalPolicy: 'on-request',
    sandboxMode: 'workspace-write',
    collaborationMode: 'default',
    timeoutMs: 10,
  });

  assert.equal(result.outputText, 'done');
  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.deepEqual(turnStart.collaborationMode, {
    mode: 'default',
    settings: {
      model: 'gpt-5.4',
      reasoning_effort: 'medium',
      developer_instructions: '',
    },
  });
  assert.deepEqual(turnStart.settings, {
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
    },
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
  });
  assert.deepEqual(turnStart.input, [{
    type: 'text',
    text: 'hello',
    text_elements: [],
  }]);
  assert.equal('personality' in turnStart, false);
});

test('CodexAppClient migrates a legacy reviewer to the native turn field and preserves other overrides', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/resume') {
      return { thread: { id: 'thread-1' }, approvalsReviewer: 'auto_review' };
    }
    if (method === 'turn/start') {
      return { turn: { id: 'turn-2' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-2',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    configOverrides: {
      approvals_reviewer: 'auto_review',
      other: true,
    },
    timeoutMs: 10,
  });

  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.equal('approvalPolicy' in turnStart, false);
  assert.equal('sandboxPolicy' in turnStart, false);
  assert.equal(turnStart.approvalsReviewer, 'auto_review');
  assert.deepEqual(turnStart.config, { other: true });
  assert.deepEqual(turnStart.settings, {
    model: 'gpt-5.4',
  });
});

test('CodexAppClient startTurn omits null collaboration setting strings', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-2' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-2',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    collaborationMode: 'default',
    timeoutMs: 10,
  });

  assert.equal(result.outputText, 'done');
  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.deepEqual(turnStart.collaborationMode, {
    mode: 'default',
    settings: {
      developer_instructions: '',
    },
  });
  assert.equal('model' in turnStart, false);
  assert.equal('effort' in turnStart, false);
});

test('CodexAppClient startTurn forwards explicit local-image input arrays unchanged', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const input: CodexTurnInput[] = [
    { type: 'text', text: 'inspect attachment', text_elements: [] },
    { type: 'localImage', path: '/tmp/example.png' },
  ];

  await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    input,
    model: 'gpt-5.4',
    effort: 'medium',
    collaborationMode: 'default',
    timeoutMs: 10,
  });

  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.deepEqual(turnStart.input, input);
});

test('CodexAppClient startServer inherits the default Codex feature config when spawning app-server', async () => {
  const calls = [];
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  child.stderr = new EventEmitter();
  child.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'codex',
    spawnImpl: ((command, args, options) => {
      calls.push({ command, args, options });
      return child as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    client.connected = true;
  };
  client.initialize = async () => {};

  await client.startServer();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'codex');
  assert.equal(calls[0]?.args?.[0], 'app-server');
  assert.deepEqual(calls[0]?.args?.slice(1, 3), ['--listen', 'stdio://']);
});

test('CodexAppClient startServer prepends configured Codex CLI args', async () => {
  const calls = [];
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  child.stderr = new EventEmitter();
  child.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'codex',
    codexCliArgs: ['-c', 'model_provider="deepseek"'],
    spawnImpl: ((command, args, options) => {
      calls.push({ command, args, options });
      return child as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    client.connected = true;
  };
  client.initialize = async () => {};

  await client.startServer();

  assert.deepEqual(calls[0]?.args?.slice(0, 3), ['-c', 'model_provider="deepseek"', 'app-server']);
});

test('CodexAppClient startServer honors explicit websocket transport', async () => {
  const calls = [];
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  child.stderr = new EventEmitter();
  child.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'codex',
    appServerTransport: 'websocket',
    spawnImpl: ((command, args, options) => {
      calls.push({ command, args, options });
      return child as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    client.connected = true;
    client.transportKind = 'websocket';
  };
  client.initialize = async () => {};

  await client.startServer();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'codex');
  assert.equal(calls[0]?.args?.[0], 'app-server');
  assert.deepEqual(calls[0]?.args?.slice(1, 2), ['--listen']);
  assert.match(String(calls[0]?.args?.[2]), /^ws:\/\/127\.0\.0\.1:\d+$/);
});

test('CodexAppClient startServer falls back to websocket when stdio auto-start fails', async () => {
  const calls = [];
  const stdioChild = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    stdout: EventEmitter;
    exitCode: number | null;
  };
  stdioChild.stderr = new EventEmitter();
  stdioChild.stdout = new EventEmitter();
  stdioChild.exitCode = 1;
  const websocketChild = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  websocketChild.stderr = new EventEmitter();
  websocketChild.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'codex',
    spawnImpl: ((command, args, options) => {
      calls.push({ command, args, options });
      return calls.length === 1 ? stdioChild as any : websocketChild as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    client.connected = true;
    client.transportKind = 'websocket';
  };
  client.initialize = async () => {};

  await client.startServer();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.args?.slice(1, 3), ['--listen', 'stdio://']);
  assert.deepEqual(calls[1]?.args?.slice(1, 2), ['--listen']);
  assert.match(String(calls[1]?.args?.[2]), /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(client.transportKind, 'websocket');
});

test('CodexAppClient startServer wraps Windows cmd launchers through cmd.exe', async () => {
  const calls = [];
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  child.stderr = new EventEmitter();
  child.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'C:\\Program Files\\Codex\\codex.cmd',
    platform: 'win32',
    spawnImpl: ((command, argsOrOptions, maybeOptions) => {
      calls.push({
        command,
        args: Array.isArray(argsOrOptions) ? argsOrOptions : null,
        options: Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions,
      });
      return child as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    client.connected = true;
  };
  client.initialize = async () => {};

  await client.startServer();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.args, null);
  assert.equal(calls[0]?.options?.shell, true);
  assert.equal(calls[0]?.options?.windowsHide, true);
  assert.match(String(calls[0]?.command), /^"C:\\Program Files\\Codex\\codex\.cmd" app-server --listen stdio:\/\/$/);
});

test('CodexAppClient startServer surfaces a helpful Windows Codex ENOENT error', async () => {
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    exitCode: number | null;
  };
  child.stderr = new EventEmitter();
  child.exitCode = null;

  const client = new CodexAppClient({
    codexCliBin: 'codex',
    platform: 'win32',
    spawnImpl: (() => {
      setImmediate(() => {
        const error = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
        child.emit('error', error);
      });
      return child as any;
    }) as any,
  });

  client.connectWebSocket = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    throw client.childStartError ?? new Error('missing child start error');
  };
  client.initialize = async () => {};

  await assert.rejects(
    client.startServer(),
    /Failed to launch Codex app-server with "codex": command not found\..*CODEX_REAL_BIN.*codex\.exe/u,
  );
});

test('CodexAppClient stores command approval requests emitted by the app-server', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const seen: any[] = [];
  client.on('approval_request', (request) => {
    seen.push(request);
  });

  client.handleMessage(JSON.stringify({
    jsonrpc: '2.0',
    id: 'approval-rpc-1',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'item-1',
      reason: 'command failed; retry without sandbox?',
      command: 'npm run build',
      cwd: '/home/ubuntu/dev/CodexBridge',
      availableDecisions: ['accept', 'acceptForSession', 'decline'],
    },
  }));

  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    requestId: 'approval-rpc-1',
    kind: 'command',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'item-1',
    reason: 'command failed; retry without sandbox?',
    command: 'npm run build',
    cwd: '/home/ubuntu/dev/CodexBridge',
    availableDecisionKeys: ['accept', 'acceptForSession', 'decline'],
    execPolicyAmendment: null,
    networkPermission: null,
    fileReadPermissions: [],
    fileWritePermissions: [],
  });
});

test('CodexAppClient responds to remembered command approvals with acceptForSession', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sent: any[] = [];
  client.send = (payload: any) => {
    sent.push(payload);
  };

  client.handleMessage(JSON.stringify({
    jsonrpc: '2.0',
    id: 'approval-rpc-2',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-2',
      turnId: 'turn-2',
      itemId: 'item-2',
      reason: 'command failed; retry without sandbox?',
      command: 'npm run build',
      cwd: '/home/ubuntu/dev/CodexBridge',
      availableDecisions: ['accept', 'acceptForSession', 'decline'],
    },
  }));

  await client.respondToApproval({
    requestId: 'approval-rpc-2',
    option: 2,
  });

  assert.deepEqual(sent, [{
    jsonrpc: '2.0',
    id: 'approval-rpc-2',
    result: {
      decision: 'acceptForSession',
    },
  }]);
});

test('CodexAppClient preserves numeric JSON-RPC ids when responding to approvals', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sent: any[] = [];
  client.send = (payload: any) => {
    sent.push(payload);
  };

  client.handleMessage(JSON.stringify({
    jsonrpc: '2.0',
    id: 0,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-numeric',
      turnId: 'turn-numeric',
      itemId: 'item-numeric',
      reason: 'command failed; retry without sandbox?',
      command: 'python3 update-record.py',
      cwd: '/home/ubuntu/dev/CodexBridge',
      availableDecisions: ['accept', 'decline'],
    },
  }));

  await client.respondToApproval({
    requestId: '0',
    option: 1,
  });

  assert.deepEqual(sent, [{
    jsonrpc: '2.0',
    id: 0,
    result: {
      decision: 'accept',
    },
  }]);
});

test('CodexAppClient delivers early approvals only to the exact turn after its startup callback', async () => {
  const client = new CodexAppClient({ codexCliBin: 'codex' });
  const approvals: string[] = [];
  const responses: any[] = [];
  client.send = payload => { responses.push(payload); };
  const ask = (id: number, threadId: string, turnId: string | null) => client.handleMessage(JSON.stringify({
    id, method: 'item/permissions/requestApproval',
    params: { threadId, turnId, itemId: 'item-' + id, permissions: { fileSystem: { write: ['/fixture'] } } },
  }));
  const resolve = (requestId: string | number, threadId: string) => client.handleMessage(JSON.stringify({
    method: 'serverRequest/resolved', params: { threadId, requestId },
  }));
  client.request = async method => {
    if (method === 'turn/start') {
      ask(0, 'thread-1', 'turn-1'); // Arrives alongside the start acknowledgement.
      return { turn: { id: 'turn-1' } };
    }
    assert.equal(method, 'thread/read');
    return { thread: { id: 'thread-1', turns: [{
      id: 'turn-1', status: 'completed', items: [{ type: 'assistant_message', text: 'done' }],
    }] } };
  };
  await client.startTurn({
    threadId: 'thread-1', inputText: 'fixture',
    onTurnStarted: async () => {
      ask(1, 'thread-2', 'turn-1');
      ask(2, 'thread-1', 'turn-2');
      ask(3, 'thread-1', null);
      ask(4, 'thread-1', 'turn-1');
      ask(5, 'thread-1', 'turn-1');
      resolve(0, 'thread-2');
      resolve('0', 'thread-1');
      resolve(4, 'thread-1');
      assert.deepEqual(approvals, []);
    },
    onApprovalRequest: async request => {
      approvals.push(request.requestId);
      await client.respondToApproval({ requestId: request.requestId, option: 3 });
    },
  });
  assert.deepEqual(approvals, ['0', '5']);
  assert.deepEqual(responses.map(response => response.id), [0, 5]);
  assert.ok(responses.every(response => Object.keys(response.result.permissions).length === 0));
  assert.deepEqual(client.getPendingApprovals().map(request => request.requestId), ['1', '2', '3']);
  assert.equal(client.listenerCount('approval_request'), 0);
});

test('CodexAppClient keeps waiting past the nominal timeout while an approval request is pending', async () => {
  let now = 0;
  let approvalSent = false;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => now,
    turnPollSleep: async (ms) => {
      now += ms;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      if (!approvalSent) {
        approvalSent = true;
        queueMicrotask(() => {
          client.handleMessage(JSON.stringify({
            jsonrpc: '2.0',
            id: 'approval-rpc-3',
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              itemId: 'item-3',
              reason: 'command failed; retry without sandbox?',
              command: 'npm run build',
              availableDecisions: ['accept', 'decline'],
            },
          }));
        });
      }
      const completed = now >= 150;
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: completed ? 'completed' : 'running',
            items: completed
              ? [{ type: 'assistant_message', text: 'done after approval wait' }]
              : [],
          }],
        },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    timeoutMs: 100,
  });

  assert.equal(result.outputText, 'done after approval wait');
  assert.equal(client.getPendingApprovals({ threadId: 'thread-1', turnId: 'turn-1' }).length, 1);
});

test('CodexAppClient fails when an accepted approval produces no follow-up signal for minutes', async () => {
  let now = 0;
  let approvalSent = false;
  const sent: any[] = [];
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => now,
    turnPollSleep: async (ms) => {
      now += ms;
    },
  });
  client.send = (payload: any) => {
    sent.push(payload);
  };

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      if (!approvalSent) {
        approvalSent = true;
        queueMicrotask(async () => {
          client.handleMessage(JSON.stringify({
            jsonrpc: '2.0',
            id: 'approval-rpc-4',
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              itemId: 'item-4',
              reason: 'retry without sandbox?',
              command: 'node resend-file.js',
              availableDecisions: ['accept', 'decline'],
            },
          }));
          await client.respondToApproval({
            requestId: 'approval-rpc-4',
            option: 1,
          });
        });
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'inProgress',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              text: 'waiting for the approved command to resume',
            }],
          }],
        },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  await assert.rejects(
    client.startTurn({
      threadId: 'thread-1',
      inputText: 'hello',
      timeoutMs: 900_000,
    }),
    /Approval was accepted, but the approved command \(node resend-file\.js\) produced no follow-up signal/,
  );

  assert.deepEqual(sent, [{
    jsonrpc: '2.0',
    id: 'approval-rpc-4',
    result: {
      decision: 'accept',
    },
  }]);
  assert.ok(now >= 300_000);
  assert.ok(now < 900_000);
});

test('CodexAppClient does not fail slow approved commands before the idle limit elapses', async () => {
  let now = 0;
  let approvalSent = false;
  let completionNotified = false;
  const sent: any[] = [];
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => now,
    turnPollSleep: async (ms) => {
      now += ms;
    },
  });
  client.send = (payload: any) => {
    sent.push(payload);
  };

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      if (!approvalSent) {
        approvalSent = true;
        queueMicrotask(async () => {
          client.handleMessage(JSON.stringify({
            jsonrpc: '2.0',
            id: 'approval-rpc-5',
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              itemId: 'item-5',
              reason: 'retry without sandbox?',
              command: 'node resend-file.js',
              availableDecisions: ['accept', 'decline'],
            },
          }));
          await client.respondToApproval({
            requestId: 'approval-rpc-5',
            option: 1,
          });
        });
      }
      if (now >= 240_000 && !completionNotified) {
        completionNotified = true;
        queueMicrotask(() => {
          client.handleMessage(JSON.stringify({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              item: {
                id: 'item-5',
              },
            },
          }));
        });
      }
      const completed = now >= 241_000;
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: completed ? 'completed' : 'inProgress',
            items: completed
              ? [{
                type: 'assistant_message',
                text: 'done after slow approved command',
              }]
              : [{
                type: 'message',
                role: 'assistant',
                phase: 'commentary',
                text: 'slow command still running',
              }],
          }],
        },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    timeoutMs: 900_000,
  });

  assert.equal(result.outputText, 'done after slow approved command');
  assert.deepEqual(sent, [{
    jsonrpc: '2.0',
    id: 'approval-rpc-5',
    result: {
      decision: 'accept',
    },
  }]);
  assert.ok(now >= 241_000);
  assert.ok(now < 300_000);
});

test('CodexAppClient startTurn returns generated image outputs when thread items include saved paths', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const imagePath = path.join(os.tmpdir(), `codexbridge-generated-${Date.now()}.png`);
  fs.writeFileSync(imagePath, 'png');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'assistant_message',
                text: '小狗图片已生成。',
              },
              {
                type: 'imageGeneration',
                savedPath: imagePath,
                result: 'https://cdn.example.com/generated-dog.png',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '画一只小狗',
    timeoutMs: 10,
  });

  assert.equal(result.outputText, '小狗图片已生成。');
  assert.deepEqual(result.outputArtifacts, [
    expectedProviderNativeImageArtifact(imagePath, 3),
  ]);
  assert.deepEqual(result.outputMedia, [
    expectedProviderNativeImageArtifact(imagePath, 3),
  ]);

  fs.unlinkSync(imagePath);
});

test('CodexAppClient startTurn materializes inline image payloads to the saved path when the file is not present yet', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const imagePath = path.join(os.tmpdir(), `codexbridge-inline-generated-${Date.now()}.png`);
  const inlinePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=';

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'imageGeneration',
              savedPath: imagePath,
              result: inlinePngBase64,
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '画一只小狗',
    timeoutMs: 10,
  });

  assert.equal(fs.existsSync(imagePath), true);
  assert.deepEqual(result.outputArtifacts, [
    expectedProviderNativeImageArtifact(imagePath, 68),
  ]);
  assert.deepEqual(result.outputMedia, [
    expectedProviderNativeImageArtifact(imagePath, 68),
  ]);

  fs.unlinkSync(imagePath);
});

test('CodexAppClient startTurn returns provider-native file artifacts when thread items expose saved paths', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const reportPath = path.join(os.tmpdir(), `codexbridge-generated-report-${Date.now()}.pdf`);
  fs.writeFileSync(reportPath, 'pdf-output');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'assistant_message',
                text: '报告已生成。',
              },
              {
                type: 'output_file',
                savedPath: reportPath,
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  try {
    const result = await client.startTurn({
      threadId: 'thread-1',
      inputText: '导出 PDF',
      timeoutMs: 10,
    });

    assert.equal(result.outputText, '报告已生成。');
    assert.deepEqual(result.outputArtifacts, [
      {
        kind: 'file',
        path: reportPath,
        displayName: path.basename(reportPath),
        mimeType: 'application/pdf',
        sizeBytes: 10,
        caption: null,
        source: 'provider_native',
        turnId: null,
      },
    ]);
    assert.deepEqual(result.outputMedia, []);
  } finally {
    fs.unlinkSync(reportPath);
  }
});

test('CodexAppClient omits null reasoning effort from default collaboration settings', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 10,
  });

  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.deepEqual(turnStart.collaborationMode, {
    mode: 'default',
    settings: {
      model: 'gpt-5.4',
      developer_instructions: '',
    },
  });
});

test('CodexAppClient forwards custom developer instructions into collaboration settings', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    developerInstructions: 'Always inspect the workspace.',
    timeoutMs: 10,
  });

  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.equal(
    turnStart.collaborationMode?.settings?.developer_instructions,
    'Always inspect the workspace.',
  );
});

test('CodexAppClient forwards personality into turn/start payload', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const calls = [];
  client.request = async (method, params) => {
    calls.push([method, params]);
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    personality: 'none',
    collaborationMode: 'default',
    timeoutMs: 10,
  });

  const turnStart = calls.find(([method]) => method === 'turn/start')?.[1];
  assert.equal(turnStart.personality, 'none');
});

test('CodexAppClient notifies onTurnStarted before waiting for turn completion', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const seen = [];

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: 'medium',
    onTurnStarted: async (meta) => {
      seen.push(meta);
    },
    timeoutMs: 10,
  });

  assert.equal(result.turnId, 'turn-1');
  assert.deepEqual(seen, [{
    turnId: 'turn-1',
    threadId: 'thread-1',
  }]);
});

test('CodexAppClient times out individual JSON-RPC requests and clears pending state', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.connected = true;
  client.transportKind = 'websocket';
  client.socket = {} as unknown as WebSocket;
  Object.defineProperty(client.socket, 'readyState', {
    value: WebSocket.OPEN,
  });
  client.send = (() => {}) as any;

  await assert.rejects(
    client.request('thread/read', { threadId: 'thread-1', includeTurns: true }, { timeoutMs: 20 }),
    /Timed out waiting for Codex JSON-RPC response to thread\/read/,
  );
  assert.equal(client.pending.size, 0);
});

test('CodexAppClient waits through thread materialization errors before reading turn output', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        throw new Error('thread thread-1 is not materialized yet; includeTurns is unavailable before first user message');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'done');
  assert.equal(readCount, 2);
});

test('CodexAppClient waits through transient empty session file errors before reading turn output', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        throw new Error('failed to load rollout `rollout.jsonl` for thread thread-1: empty session file');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'done');
  assert.equal(readCount, 2);
});

test('CodexAppClient retries thread reads that time out while waiting for turn completion', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        throw new Error('Timed out waiting for Codex JSON-RPC response to thread/read');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'assistant_message',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'done');
  assert.equal(readCount, 2);
});

test('CodexAppClient stays on the same WebSocket turn when list_turns is not supported yet', async () => {
  let now = 100;
  const client = new CodexAppClient({
    codexCliBin: 'codex', turnPollNow: () => now, turnPollSleep: async ms => { now += ms; },
  });
  const calls: string[] = [];
  client.request = async (method, params) => {
    calls.push(method);
    if (method === 'turn/start') return { turn: { id: 'turn' } };
    if (params.includeTurns) throw new Error('list_turns is not supported yet');
    const emit = (method: string, fields: object) => client.handleMessage(JSON.stringify({
      method, params: { threadId: 'thread', turnId: 'turn', ...fields },
    }));
    emit('item/started', { item: { id: 'result', type: 'agentMessage', phase: 'final_answer' } });
    emit('item/agentMessage/delta', { itemId: 'result', delta: 'done' });
    emit('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    return { thread: { id: 'thread' } };
  };
  const result = await client.startTurn({ threadId: 'thread', inputText: 'test', timeoutMs: 2000 });
  assert.equal(result.outputText, 'done');
  assert.equal(result.outputState, 'complete');
  assert.deepEqual(calls, ['turn/start', 'thread/read', 'thread/read']);
});

test('CodexAppClient falls back to progress text when ephemeral threads reject includeTurns', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const progress = [];
  let readCount = 0;
  client.request = async (method, params) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'item/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'agentMessage',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: '{"title":"测试"}',
          },
        });
        client.emit('notification', {
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: { id: 'item-1' },
          },
        });
        client.emit('notification', {
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
          },
        });
      }, 10);
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (params?.includeTurns) {
        throw new Error('ephemeral threads do not support includeTurns');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Ephemeral Planner',
          path: '/tmp/ephemeral-thread',
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'qwen-plus',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
    onProgress(update) {
      progress.push(update);
    },
  });

  assert.equal(result.outputText, '{"title":"测试"}');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'progress_only');
  assert.equal(result.title, 'Ephemeral Planner');
  assert.equal(readCount >= 2, true);
  assert.deepEqual(progress, [{
    text: '{"title":"测试"}',
    delta: '{"title":"测试"}',
    outputKind: 'final_answer',
  }]);
});

test('CodexAppClient stdio wait ignores intermediate item completion until turn completion', async () => {
  let nowMs = 0;
  let sentStartup = false;
  let sentFinal = false;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async (ms) => {
      nowMs += ms;
      if (!sentStartup) {
        sentStartup = true;
        client.emit('notification', {
          method: 'item/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'startup-item',
              type: 'agentMessage',
              phase: 'commentary',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'startup-item',
            phase: 'commentary',
            delta: 'Using startup workflow.',
          },
        });
        client.emit('notification', {
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'startup-item',
              type: 'agentMessage',
              phase: 'commentary',
              text: 'Using startup workflow.',
            },
          },
        });
      }
      if (!sentFinal && nowMs >= 750) {
        sentFinal = true;
        client.emit('notification', {
          method: 'item/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'final-item',
              type: 'agentMessage',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'final-item',
            phase: 'final_answer',
            delta: 'OK',
          },
        });
        client.emit('notification', {
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'final-item',
              type: 'agentMessage',
              phase: 'final_answer',
              text: 'OK',
            },
          },
        });
        client.emit('notification', {
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
          },
        });
      }
    },
  });
  client.transportKind = 'stdio';

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'OK');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'progress_only');
  assert.equal(sentFinal, true);
});

test('CodexAppClient waits for assistant output after a terminal turn initially contains no visible items', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'agentMessage',
              phase: 'final_answer',
              text: '补落盘的最终文本。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '补落盘的最终文本。');
  assert.equal(readCount, 2);
});

test('CodexAppClient waits for assistant output after a terminal turn initially contains only the user message', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [{
                type: 'userMessage',
                text: 'hello',
              }],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: 'hello',
              },
              {
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'done',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'done');
  assert.equal(readCount, 2);
});

test('CodexAppClient falls back to the session log task_complete message when thread output is still empty', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: 'turn-1',
      last_agent_message: '`611 /tmp/file`',
    },
  })}\n`, 'utf8');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: 'hello',
              },
              {
                type: 'agentMessage',
                phase: 'commentary',
                text: 'running command',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '`611 /tmp/file`');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'session_task_complete');
});

test('CodexAppClient falls back to a tool suggestion message when task_complete has no final text', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-tool-suggest-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, [
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'tool_suggest',
        arguments: JSON.stringify({
          tool_type: 'connector',
          suggest_reason: 'Gmail 还没有完成认证，暂时无法读取你的邮件。',
        }),
      },
    }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-1',
        last_agent_message: null,
      },
    }),
    '',
  ].join('\n'), 'utf8');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'userMessage',
              text: '查询最近发送的邮件',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '查询最近发送的邮件',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.match(result.outputText, /当前缺少所需连接/u);
  assert.match(result.outputText, /Gmail 还没有完成认证/u);
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'session_task_complete');
});

test('CodexAppClient falls back to session-log image generation artifacts when thread output stays empty', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-image-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  const imagePath = path.join(sessionDir, 'generated-dog.png');
  fs.writeFileSync(imagePath, 'png');
  fs.writeFileSync(sessionPath, [
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'task_started',
        turn_id: 'turn-1',
      },
    }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'image_generation_end',
        call_id: 'ig-1',
        status: 'generating',
        revised_prompt: 'a cute dog',
        result: 'inline-image',
        saved_path: imagePath,
      },
    }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-1',
        last_agent_message: null,
      },
    }),
  ].join('\n') + '\n', 'utf8');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'userMessage',
              text: '给我一张小狗图',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '给我一张小狗图',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'session_task_complete_media');
  assert.deepEqual(result.outputMedia, [expectedProviderNativeImageArtifact(imagePath, 3)]);
});

test('CodexAppClient keeps waiting for task_complete when turn status is completed early', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, '', 'utf8');

  let nowMs = 0;
  let readCount = 0;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async () => {
      nowMs += 15_000;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 4) {
        fs.writeFileSync(sessionPath, `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'turn-1',
            last_agent_message: '1395 data files',
          },
        })}\n`, 'utf8');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: 'hello',
              },
              {
                type: 'agentMessage',
                phase: 'commentary',
                text: 'still working',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 120_000,
  });

  assert.equal(result.outputText, '1395 data files');
  assert.equal(result.outputState, 'complete');
  assert.equal(readCount, 4);
});

test('CodexAppClient keeps waiting for imageGeneration after task_complete lands without final text', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: 'turn-1',
    },
  })}\n`, 'utf8');

  const imagePath = path.join(sessionDir, 'generated-dog.png');
  fs.writeFileSync(imagePath, 'png');

  let nowMs = 0;
  let readCount = 0;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async () => {
      nowMs += 15_000;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount < 4) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            path: sessionPath,
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [{
                type: 'userMessage',
                text: '画一只小狗',
              }],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: '画一只小狗',
              },
              {
                type: 'imageGeneration',
                savedPath: imagePath,
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '画一只小狗',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 120_000,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'thread_items_media');
  assert.deepEqual(result.outputMedia, [expectedProviderNativeImageArtifact(imagePath, 3)]);
  assert.equal(readCount, 4);
});

test('CodexAppClient keeps waiting for imageGeneration after task_complete lands with preview text', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-preview-image-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, '', 'utf8');

  const imagePath = path.join(sessionDir, 'generated-dog.png');
  fs.writeFileSync(imagePath, 'png');

  let nowMs = 0;
  let readCount = 0;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async () => {
      nowMs += 15_000;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        fs.writeFileSync(sessionPath, `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'turn-1',
            last_agent_message: '继续生成一张新的可爱小狗图片。',
          },
        })}\n`, 'utf8');
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: readCount >= 4
              ? [
                {
                  type: 'userMessage',
                  text: '画一只小狗',
                },
                {
                  type: 'imageGeneration',
                  savedPath: imagePath,
                },
              ]
              : [
                {
                  type: 'userMessage',
                  text: '画一只小狗',
                },
              ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '画一只小狗',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 120_000,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'thread_items_media');
  assert.deepEqual(result.outputMedia, [expectedProviderNativeImageArtifact(imagePath, 3)]);
  assert.equal(readCount, 4);
});

test('CodexAppClient forwards final-answer progress notifications before the final answer lands in thread history', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const progress = [];
  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            turnId: 'turn-1',
            itemId: 'item-1',
            phase: 'final_answer',
            delta: '先检查一下实现。',
          },
        });
      }, 10);
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'running',
              items: [],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'agentMessage',
              phase: 'final_answer',
              text: 'done',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
    onProgress(update) {
      progress.push(update);
    },
  });

  assert.equal(result.outputText, 'done');
  assert.deepEqual(progress, [{
    text: '先检查一下实现。',
    delta: '先检查一下实现。',
    outputKind: 'final_answer',
  }]);
});

test('CodexAppClient classifies agentMessage deltas using item/started phase metadata like the Telegram bridge', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const progress = [];
  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'item/started',
          params: {
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'agentMessage',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: '最终答案第一段。',
          },
        });
      }, 10);
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'running',
              items: [],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'agentMessage',
              phase: 'final_answer',
              text: '最终答案第一段。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
    onProgress(update) {
      progress.push(update);
    },
  });

  assert.equal(result.outputText, '最终答案第一段。');
  assert.deepEqual(progress, [{
    text: '最终答案第一段。',
    delta: '最终答案第一段。',
    outputKind: 'final_answer',
  }]);
});

test('CodexAppClient treats agentMessage items as final output when no assistant-prefixed item type is present', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: 'hello',
              },
              {
                type: 'agentMessage',
                text: '这是最终正文，不应该被吞掉。',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '这是最终正文，不应该被吞掉。');
});

test('CodexAppClient treats message role assistant items as final output when Codex returns generic message items', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'message',
                role: 'user',
                text: 'hello',
              },
              {
                type: 'message',
                role: 'assistant',
                phase: 'final_answer',
                text: '这是从 message/assistant 结构拿到的最终正文。',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '这是从 message/assistant 结构拿到的最终正文。');
});

test('CodexAppClient waits for final_answer instead of returning commentary-only agentMessage too early', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [
                {
                  type: 'userMessage',
                  text: '我的名字你找找记忆',
                },
                {
                  type: 'agentMessage',
                  phase: 'commentary',
                  text: '我先查一下已保存记忆里有没有你的名字记录，只看现有记忆，不会做额外猜测。',
                },
              ],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                text: '我的名字你找找记忆',
              },
              {
                type: 'agentMessage',
                phase: 'commentary',
                text: '我先查一下已保存记忆里有没有你的名字记录，只看现有记忆，不会做额外猜测。',
              },
              {
                type: 'agentMessage',
                phase: 'final_answer',
                text: '记忆里有你的名字记录：`甘星`。',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '我的名字你找找记忆',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '记忆里有你的名字记录：`甘星`。');
  assert.equal(readCount, 2);
});

test('CodexAppClient waits for final_answer when commentary and final output are both returned as message role assistant items', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [
                {
                  type: 'message',
                  role: 'user',
                  text: '为什么微信没回复',
                },
                {
                  type: 'message',
                  role: 'assistant',
                  phase: 'commentary',
                  text: '我先对照日志和 rollout，确认是哪一段丢了。',
                },
              ],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'message',
                role: 'user',
                text: '为什么微信没回复',
              },
              {
                type: 'message',
                role: 'assistant',
                phase: 'commentary',
                text: '我先对照日志和 rollout，确认是哪一段丢了。',
              },
              {
                type: 'message',
                role: 'assistant',
                phase: 'final_answer',
                text: '问题在 CodexBridge 没把最终答案从 message/assistant 结构里识别出来。',
              },
            ],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: '为什么微信没回复',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '问题在 CodexBridge 没把最终答案从 message/assistant 结构里识别出来。');
  assert.equal(readCount, 2);
});

test('CodexAppClient forwards final-answer progress when item notifications use message role assistant shape', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  const progress = [];
  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'item/started',
          params: {
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/message/delta',
          params: {
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: '这是流式最终答案。',
          },
        });
      }, 10);
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      if (readCount === 1) {
        return {
          thread: {
            id: 'thread-1',
            name: 'Thread 1',
            turns: [{
              id: 'turn-1',
              status: 'running',
              items: [],
            }],
          },
        };
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
              text: '这是流式最终答案。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
    onProgress(update) {
      progress.push(update);
    },
  });

  assert.equal(result.outputText, '这是流式最终答案。');
  assert.deepEqual(progress, [{
    text: '这是流式最终答案。',
    delta: '这是流式最终答案。',
    outputKind: 'final_answer',
  }]);
});


test('CodexAppClient marks thread-backed final output as complete', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
              text: '完整最终答案。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 100,
  });

  assert.equal(result.outputText, '完整最终答案。');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.previewText, '');
  assert.equal(result.finalSource, 'thread_items');
});

test('CodexAppClient returns partial when only progress final snapshots exist after terminal settle', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'item/started',
          params: {
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/message/delta',
          params: {
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: '半截最终答案',
          },
        });
      }, 5);
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              text: '我先看一下。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 12000,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'partial');
  assert.equal(result.previewText, '半截最终答案');
  assert.equal(result.finalSource, 'progress_only');
  assert.ok(readCount >= 3);
});

test('CodexAppClient returns missing when neither thread items nor progress expose a final answer', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  let readCount = 0;
  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 12000,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'missing');
  assert.equal(result.previewText, '');
  assert.equal(result.finalSource, 'none');
  assert.ok(readCount >= 3);
});

test('CodexAppClient waits for task_complete before returning missing for terminal turns backed by a session log', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-missing-wait-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, '', 'utf8');

  let nowMs = 0;
  let readCount = 0;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async () => {
      nowMs += 1000;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      readCount += 1;
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'userMessage',
              text: 'hello',
            }],
          }],
        },
      };
    }
    return {};
  };

  await assert.rejects(
    client.startTurn({
      threadId: 'thread-1',
      inputText: 'hello',
      model: 'gpt-5.4',
      effort: null,
      collaborationMode: 'default',
      timeoutMs: 2500,
    }),
    /Timed out waiting for Codex turn turn-1/,
  );

  assert.ok(readCount >= 2);
});

test('CodexAppClient does not treat inProgress turns as terminal task_complete waits', async () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-inprogress-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, '', 'utf8');

  let nowMs = 0;
  let commentarySent = false;
  const debugEntries: string[] = [];
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    logger: {
      debug(message) {
        debugEntries.push(String(message));
      },
    },
    turnPollNow: () => nowMs,
    turnPollSleep: async () => {
      nowMs += 1000;
    },
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      if (!commentarySent) {
        commentarySent = true;
        queueMicrotask(() => {
          client.handleMessage(JSON.stringify({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: {
              turnId: 'turn-1',
              itemId: 'item-1',
              phase: 'commentary',
              delta: 'still working',
            },
          }));
        });
      }
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'inProgress',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              text: 'still working',
            }],
          }],
        },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'partial');
  assert.equal(result.previewText, 'still working');
  assert.equal(result.finalSource, 'commentary_only');
  assert.equal(debugEntries.some((entry) => entry.includes('turn_terminal_state')), false);
  assert.equal(debugEntries.some((entry) => entry.includes('waiting_for_session_task_complete')), false);
});

test('CodexAppClient returns missing only after session task_complete lands without final text or artifacts', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-empty-complete-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: 'turn-1',
      last_agent_message: null,
    },
  })}\n`, 'utf8');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'userMessage',
              text: 'hello',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'missing');
  assert.equal(result.previewText, '');
  assert.equal(result.finalSource, 'session_task_complete_empty');
});

test('CodexAppClient surfaces exhausted subscription credits from session rate limit events', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-session-log-credits-empty-'));
  const sessionPath = path.join(sessionDir, 'rollout.jsonl');
  fs.writeFileSync(sessionPath, [
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
      },
    }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'premium',
          credits: {
            has_credits: false,
            unlimited: false,
            balance: '0',
          },
          plan_type: 'plus',
          rate_limit_reached_type: null,
        },
      },
    }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-1',
        last_agent_message: null,
      },
    }),
  ].join('\n') + '\n', 'utf8');

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          path: sessionPath,
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'userMessage',
              text: 'hello',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'provider_error');
  assert.equal(result.finalSource, 'session_runtime_error');
  assert.equal(result.errorMessage, 'Codex subscription credits are exhausted (premium balance 0).');
});

test('CodexAppClient returns provider_error immediately when an error notification arrives for the active stdio turn', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  client.transportKind = 'stdio';

  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'error',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            error: {
              message: 'HTTP 503 Service Unavailable',
            },
          },
        });
      }, 0);
      return { turn: { id: 'turn-1' } };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'provider_error');
  assert.equal(result.finalSource, 'notification_error');
  assert.equal(result.errorMessage, 'HTTP 503 Service Unavailable');
});

test('CodexAppClient extracts terminal error messages from codex event notifications', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  client.transportKind = 'stdio';

  client.request = async (method) => {
    if (method === 'turn/start') {
      setTimeout(() => {
        client.emit('notification', {
          method: 'codex/event/error',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            event: {
              type: 'error',
              message: 'HTTP 503 Service Unavailable',
            },
          },
        });
      }, 0);
      return { turn: { id: 'turn-1' } };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'provider_error');
  assert.equal(result.finalSource, 'notification_error');
  assert.equal(result.errorMessage, 'HTTP 503 Service Unavailable');
});

test('CodexAppClient ignores transient reconnect notifications and still returns the final answer for the active stdio turn', async () => {
  let nowMs = 0;
  let sleepCount = 0;
  let transientEmitted = false;
  let finalEmitted = false;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async (ms) => {
      nowMs += ms;
      sleepCount += 1;
      if (!transientEmitted) {
        transientEmitted = true;
        client.emit('notification', {
          method: 'codex/event/error',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            event: {
              type: 'error',
              message: 'Reconnecting... 1/5',
            },
          },
        });
      } else if (!finalEmitted && sleepCount >= 2) {
        finalEmitted = true;
        client.emit('notification', {
          method: 'item/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'agentMessage',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: '恢复后的最终回答',
          },
        });
        client.emit('notification', {
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'item-1',
            },
          },
        });
        client.emit('notification', {
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
          },
        });
      }
    },
  });
  client.transportKind = 'stdio';

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '恢复后的最终回答');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'progress_only');
  assert.equal(result.errorMessage, undefined);
});

test('CodexAppClient ignores message-less stream errors and waits for retry output', async () => {
  let nowMs = 0;
  let sleepCount = 0;
  let streamErrorEmitted = false;
  let transientEmitted = false;
  let finalEmitted = false;
  const client = new CodexAppClient({
    codexCliBin: 'codex',
    turnPollNow: () => nowMs,
    turnPollSleep: async (ms) => {
      nowMs += ms;
      sleepCount += 1;
      if (!streamErrorEmitted) {
        streamErrorEmitted = true;
        client.emit('notification', {
          method: 'codex/event/stream_error',
          params: {
            conversationId: 'thread-1',
            id: '1',
            msg: {
              type: 'stream_error',
            },
          },
        });
      } else if (!transientEmitted) {
        transientEmitted = true;
        client.emit('notification', {
          method: 'error',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            message: 'Reconnecting... 1/5',
          },
        });
      } else if (!finalEmitted && sleepCount >= 3) {
        finalEmitted = true;
        client.emit('notification', {
          method: 'item/started',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'item-1',
              type: 'agentMessage',
              phase: 'final_answer',
            },
          },
        });
        client.emit('notification', {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'item-1',
            delta: 'OK',
          },
        });
        client.emit('notification', {
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'item-1',
            },
          },
        });
        client.emit('notification', {
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
          },
        });
      }
    },
  });
  client.transportKind = 'stdio';

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, 'OK');
  assert.equal(result.outputState, 'complete');
  assert.equal(result.finalSource, 'progress_only');
  assert.equal(result.errorMessage, undefined);
});

test('CodexAppClient returns partial commentary instead of timing out when assistant activity exists without a final answer', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'completed',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              text: '我先看一下。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 2500,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'partial');
  assert.equal(result.previewText, '我先看一下。');
  assert.equal(result.finalSource, 'commentary_only');
});


test('CodexAppClient returns interrupted when terminal turn reports interruption without final output', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.request = async (method) => {
    if (method === 'turn/start') {
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: 'thread-1',
          name: 'Thread 1',
          turns: [{
            id: 'turn-1',
            status: 'interrupted',
            error: 'Conversation interrupted',
            items: [{
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              text: '我先看一下。',
            }],
          }],
        },
      };
    }
    return {};
  };

  const result = await client.startTurn({
    threadId: 'thread-1',
    inputText: 'hello',
    model: 'gpt-5.4',
    effort: null,
    collaborationMode: 'default',
    timeoutMs: 12000,
  });

  assert.equal(result.outputText, '');
  assert.equal(result.outputState, 'interrupted');
  assert.equal(result.previewText, '');
  assert.equal(result.finalSource, 'none');
});

test('CodexAppClient compacts a thread through thread/compact/start and returns the current thread summary', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });
  const calls: Array<{ method: string; params: any }> = [];

  client.captureNextTurnStartedForThread = async () => 'turn-compact-1';
  client.waitForTurnResult = async () => ({
    outputText: '',
    outputState: 'complete',
    turnId: 'turn-compact-1',
    finalSource: 'thread_read',
  });
  client.readThread = async (threadId: string) => ({
    threadId,
    cwd: '/tmp/work',
    title: 'Compacted thread',
    updatedAt: null,
    preview: null,
    turns: null,
  });
  client.request = async (method, params) => {
    calls.push({ method, params });
    return {};
  };

  const started: any[] = [];
  const result = await client.compactThread({
    threadId: 'thread-1',
    onTurnStarted: (meta) => {
      started.push(meta);
    },
  });

  assert.deepEqual(calls, [{
    method: 'thread/compact/start',
    params: { threadId: 'thread-1' },
  }]);
  assert.deepEqual(started, [{
    turnId: 'turn-compact-1',
    threadId: 'thread-1',
  }]);
  assert.deepEqual(result, {
    requestedThreadId: 'thread-1',
    threadId: 'thread-1',
    cwd: '/tmp/work',
    title: 'Compacted thread',
    turnId: 'turn-compact-1',
    status: 'completed',
  });
});

test('CodexAppClient adopts a replacement thread id when thread/compacted is emitted', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.captureNextTurnStartedForThread = async () => null;
  client.readThread = async (threadId: string) => ({
    threadId,
    cwd: `/tmp/${threadId}`,
    title: `Thread ${threadId}`,
    updatedAt: null,
    preview: null,
    turns: null,
  });
  client.request = async (method, params) => {
    assert.equal(method, 'thread/compact/start');
    assert.deepEqual(params, { threadId: 'thread-1' });
    queueMicrotask(() => {
      client.emit('notification', {
        method: 'thread/compacted',
        params: {
          sourceThreadId: 'thread-1',
          newThreadId: 'thread-2',
        },
      });
    });
    return {};
  };

  const result = await client.compactThread({
    threadId: 'thread-1',
  });

  assert.equal(result.requestedThreadId, 'thread-1');
  assert.equal(result.threadId, 'thread-2');
  assert.equal(result.cwd, '/tmp/thread-2');
  assert.equal(result.title, 'Thread thread-2');
  assert.equal(result.turnId, null);
  assert.equal(result.status, null);
});

test('CodexAppClient clears compact listeners when compaction fails with provider_error', async () => {
  const client = new CodexAppClient({
    codexCliBin: 'codex',
  });

  client.captureNextTurnStartedForThread = async () => 'turn-compact-error-1';
  client.waitForTurnResult = async () => ({
    outputText: '',
    outputState: 'provider_error',
    turnId: 'turn-compact-error-1',
    finalSource: 'thread_read',
    errorMessage: 'thread not found: thread-1',
  });
  client.request = async () => ({});

  await assert.rejects(
    client.compactThread({
      threadId: 'thread-1',
    }),
    /thread not found: thread-1/,
  );
  assert.equal(client.listenerCount('notification'), 0);
});

test('stdio respects the matching terminal turn even after a preview and ignores stale cancellations', async t => {
  for (const status of ['interrupted', 'failed', 'completed']) {
    await t.test(status, async () => {
      let now = 1000;
      let polls = 0;
      const client = new CodexAppClient({
        codexCliBin: 'codex',
        turnPollNow: () => now,
        turnPollSleep: async ms => {
          now += ms;
          polls++;
          if (polls === 1) {
            client.emit('notification', { method:'turn/completed', params: {
              threadId:'thread', turn:{ id:'old', status:'interrupted' },
            } });
            client.emit('notification', { method:'item/completed', params: {
              threadId:'thread', turnId:'current', item:{ id:'item', type:'agentMessage', phase:'final_answer', text:'preview' },
            } });
          }
          if (polls === 4) client.emit('notification', { method:'turn/completed', params: {
            threadId:'thread', turn:{ id:'current', status, error: status === 'failed' ? { message:'test failure' } : null },
          } });
        },
      });
      client.transportKind = 'stdio';
      client.request = async () => ({turn:{id:'current'}});
      const result = await client.startTurn({threadId:'thread', inputText:'hello', timeoutMs:10000});
      assert.equal(polls, 4);
      assert.equal(result.outputState, status === 'failed' ? 'provider_error' : status === 'completed' ? 'complete' : 'interrupted');
      assert.equal(result.outputText, status === 'completed' ? 'preview' : '');
      if (status === 'failed') assert.equal(result.errorMessage, 'test failure');
    });
  }
});

test('only blocking WeChat questions pause the same turn timeout, including on stdio', async () => {
  for (const isBlocking of [true, false]) {
    let now = 1000;
    const client = new CodexAppClient({
      codexCliBin: 'codex', turnPollNow: () => now,
      turnPollSleep: async ms => {
        now += ms;
        assert.ok(now < 12_000, 'turn should eventually finish or time out');
        const emit = (method: string, extra: object) => client.handleMessage(JSON.stringify({
          method, params: { threadId: 'thread', turnId: 'turn', ...extra },
        }));
        if (now === 1250) {
          emit('item/started', { item: { id: 'note', type: 'agentMessage', phase: 'commentary' } });
          emit('item/agentMessage/delta', { itemId: 'note', delta: 'preview' });
        }
        if (now === 5000) emit('serverRequest/resolved', { requestId: 'rpc' });
        if (now === 5500) {
          emit('item/started', { item: { id: 'final', type: 'agentMessage', phase: 'final_answer' } });
          emit('item/agentMessage/delta', { itemId: 'final', delta: 'done' });
          emit('turn/completed', { turn: { id: 'turn', status: 'completed' } });
        }
      },
    });
    client.transportKind = 'stdio';
    client.isTransportConnected = () => true;
    client.request = async method => {
      assert.equal(method, 'turn/start');
      client.handleMessage(JSON.stringify({
        id: 'rpc', method: 'item/tool/requestUserInput',
        params: { threadId: 'thread', turnId: 'turn', isBlocking,
          questions: [{ id: 'note', header: 'Note', question: 'Details?' }] },
      }));
      return { turn: { id: 'turn' } };
    };
    const result = await client.startTurn({ threadId: 'thread', interactive: true, inputText: 'test', timeoutMs: 2000 });
    assert.equal(result.outputState, isBlocking ? 'complete' : 'partial');
    assert.equal(result.outputText, isBlocking ? 'done' : 'preview');
    assert.equal(client.listenerCount('notification'), 0);
  }
});

test('a WeChat turn finishing during binding keeps its final answer and discards its obsolete question', async () => {
  for (const stage of ['start', 'binding']) {
    let now = 100;
    const client = new CodexAppClient({
      codexCliBin: 'codex', turnPollNow: () => now, turnPollSleep: async ms => { now += ms; },
    });
    client.transportKind = 'stdio';
    client.isTransportConnected = () => true;
    const ids = { threadId: 'local', turnId: 'fast' };
    const notify = (method: string, params: object) => client.handleMessage(JSON.stringify({ method, params: { ...ids, ...params } }));
    const complete = () => {
      notify('item/completed', { threadId: 'wrong', item: { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'foreign' } });
      notify('item/completed', { turnId: 'other', item: { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'stale' } });
      notify('item/started', { item: { type: 'agentMessage', id: 'c', phase: 'final_answer' } });
      notify('item/agentMessage/delta', { itemId: 'c', delta: 'fast result' });
      notify('item/completed', { item: { type: 'agentMessage', id: 'c', phase: 'final_answer', text: 'fast result' } });
      notify('turn/completed', { turn: { id: ids.turnId, status: 'completed' } });
    };
    client.request = async method => {
      assert.equal(method, 'turn/start');
      client.handleMessage(JSON.stringify({
        id: 0, method: 'item/tool/requestUserInput', params: { ...ids, isBlocking: true,
          questions: [{ id: 'q', header: 'Click', question: 'Which version?' }] },
      }));
      if (stage === 'start') complete();
      return { turn: { id: ids.turnId } };
    };
    const result = await client.startTurn({
      threadId: ids.threadId, interactive: true, inputText: 'test', timeoutMs: 2000,
      onTurnStarted: ({ control }: any) => {
        if (stage === 'binding') complete();
        assert.equal(control.isLive(), false);
        assert.deepEqual(control.questions(), []);
      },
    });
    assert.equal(result.outputText, 'fast result');
    assert.equal(result.outputState, 'complete');
    assert.equal(client.listenerCount('notification'), 0);
  }
});

test('only explicit goal activation restores the selected permissions and checks the server reply', async () => {
  const desired = { approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer:'user' as const };
  for (const [change, ok] of [
    [{}, true], [{ thread:{ id:'other' } }, false], [{ sandbox:{ type:'dangerFullAccess' } }, false],
    [{ approvalPolicy:'never' }, false], [{ sandbox:{ type:'readOnly' } }, false],
  ] as const) {
    const client = new CodexAppClient({ codexCliBin:'codex' });
    const calls: string[] = [];
    client.request = async (method, params) => {
      calls.push(method);
      if (method === 'thread/goal/get') {
        return { goal:{ threadId:'one', objective:'check', status:'active', tokensUsed:0, tokenBudget:100 } };
      }
      if (method === 'thread/loaded/list') return { data:['two'], nextCursor:null };
      assert.equal(method, 'thread/resume');
      assert.equal(params.threadId, 'one');
      assert.equal(params.sandbox, desired.sandboxMode);
      assert.equal(params.approvalPolicy, desired.approvalPolicy);
      assert.equal(params.approvalsReviewer, desired.approvalsReviewer);
      return { thread:{ id:'one' }, sandbox:{ type:'workspaceWrite' }, ...desired, ...change };
    };
    assert.equal((await client.getThreadGoal('one')).loaded, false);
    assert.deepEqual(calls,['thread/goal/get','thread/loaded/list']);
    assert.equal(await client.prepareGoalActivation('one', desired), ok);
    assert.equal(calls.length,3);
  }
});

test('an empty interrupted rollout during turn startup is rechecked without resending user input', async () => {
  for (const scenario of ['settles', 'real-interrupt', 'unchanged', 'notification'] as const) {
    let now = 0;
    let reads = 0;
    let starts = 0;
    const client = new CodexAppClient({
      codexCliBin:'fixture', turnPollNow: () => now,
      turnPollSleep: async ms => {
        now += ms;
        if (scenario === 'real-interrupt') client.handleMessage(JSON.stringify({
          method:'turn/completed', params:{ threadId:'t', turn:{ id:'one', status:'interrupted' } },
        }));
      },
    });
    client.request = async (method, params) => {
      if (method === 'turn/start') {
        starts++;
        return { turn:{ id:'one', status:'inProgress' } };
      }
      assert.equal(method,'thread/read');
      assert.equal(params.threadId,'t');
      const done = ++reads >= 3 && scenario === 'settles';
      if (scenario === 'notification') client.handleMessage(JSON.stringify({
        method:'turn/completed', params:{ threadId:'t', turn:{
          id:'one', status:'completed', items:[{ type:'agentMessage', phase:'final_answer', text:'kept' }],
        } },
      }));
      if (done) client.handleMessage(JSON.stringify({
        method:'turn/completed', params:{ threadId:'t', turn:{ id:'one', status:'completed' } },
      }));
      return { thread:{ id:'t', turns:[{
        id:'one', status:done ? 'completed' : 'interrupted', error:null,
        items:done ? [{ type:'agentMessage', phase:'final_answer', text:'kept' }] : [],
      }] } };
    };
    const result = await client.startTurn({ threadId:'t', inputText:'once', timeoutMs:5000 });
    assert.equal(starts, 1);
    const completed = scenario === 'settles' || scenario === 'notification';
    assert.equal(result.outputState, completed ? 'complete' : 'interrupted');
    assert.equal(result.outputText, completed ? 'kept' : '');
    assert.equal(reads, scenario === 'real-interrupt' || scenario === 'notification' ? 1 : 3);
    assert.ok(scenario === 'notification' ? now === 0 : now > 0 && now <= 1000);
  }
});
