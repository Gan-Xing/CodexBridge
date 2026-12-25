import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexAppClient } from '../../../src/providers/codex/app_client.js';
import { renderThreadUsage, selectUsageWindows } from '../../../src/core/usage.js';

const make = () => new CodexAppClient({ codexCliBin: 'codex' });
const english = (_zh: string, en: string) => en;
const tokens = (client: CodexAppClient, threadId: string, totalTokens: unknown) =>
  client.handleMessage(JSON.stringify({ method: 'thread/tokenUsage/updated',
    params:{ threadId, turnId:'turn', tokenUsage:{ total:{ totalTokens }, last:{ totalTokens: 77 } } } }));

test('thread usage requests one id and only uses a complete breakdown of that thread', async () => {
  const client = make();
  const threadUsage: any = {
    threadId: 'one', groups:[{ totalTokens:123 }, { totalTokens:55 }],
    estimatedUsageCreditsMicros:1, estimatedUsageUsdMicros:1200000, nativeUsageUsdMicros:0,
  };
  client.request = async (method, params) => {
    assert.equal(method, 'account/usage/read');
    assert.deepEqual(params, { threadId:'one' });
    return { summary:{ lifetimeTokens:999999 }, threadUsage };
  };
  const usage = await client.readThreadUsage('one');
  assert.deepEqual(usage, { threadId:'one', totalTokens:178, tokenSource:'groups',
    estimatedUsageCreditsMicros:1, estimatedUsageUsdMicros:1200000, nativeUsageUsdMicros:0 });
  assert.deepEqual(renderThreadUsage(usage, english), [
    'Thread total (usage groups) · 178 tokens',
    'Thread cost estimate · 0.000001 credits / USD 1.2',
    'Native USD usage (separate) · USD 0',
  ]);
  threadUsage.groups.push({ totalTokens: null });
  assert.equal((await client.readThreadUsage('one')).totalTokens, undefined);
  threadUsage.threadId = 'other';
  assert.equal(await client.readThreadUsage('one'), null);
  client.request = async () => ({ summary:{ lifetimeTokens:999999 } });
  assert.equal(await client.readThreadUsage('one'), null);
  client.request = async () => ({ threadUsage:{ threadId:'one', groups:[{ totalTokens:Number.MAX_SAFE_INTEGER },{ totalTokens:1 }],
    estimatedUsageCreditsMicros:null, nativeUsageUsdMicros:-2, estimatedUsageUsdMicros:'12' } });
  assert.equal(await client.readThreadUsage('one'), null);
});

test('live usage is scoped by thread, replaced by the latest total and invalidated on account change or stop', async () => {
  const client = make();
  client.request = async () => { throw new Error('unsupported'); };
  tokens(client, 'a', 86);
  tokens(client, 'a', 86);
  tokens(client, 'b', 0);
  assert.deepEqual(await client.readThreadUsage('a'), { threadId:'a', totalTokens:86, tokenSource:'notification' });
  assert.equal((await client.readThreadUsage('b')).totalTokens, 0);
  assert.equal(await client.readThreadUsage('other'), null);
  client.handleMessage(JSON.stringify({ method:'thread/closed', params:{ threadId:'b' } }));
  assert.equal(await client.readThreadUsage('b'), null);
  client.handleMessage(JSON.stringify({ method:'account/updated', params:{} }));
  assert.equal(await client.readThreadUsage('a'), null);
  tokens(client, 'a', 44);
  tokens(client, 'a', null);
  assert.equal(await client.readThreadUsage('a'), null);
  tokens(client, 'a', 45);
  await client.stop();
  assert.equal(await client.readThreadUsage('a'), null);
  client.request = async () => {
    client.handleMessage(JSON.stringify({ method:'account/updated', params:{} }));
    return { threadUsage:{ threadId:'a', estimatedUsageCreditsMicros:100 } };
  };
  assert.equal(await client.readThreadUsage('a'), null);
});

test('unreported percentages and reset times never become a full quota or an immediate reset', async () => {
  const client = make();
  const week = { usedPercent:22, windowDurationMins:10080 };
  const first = { usedPercent:5, windowDurationMins:300, resetsAt:Math.floor(Date.now()/1000)+3600 };
  let payload: any = { rateLimitsByLimitId:{
    another:{ limitId:'addon', primary:first },
    codex:{ limitId:'codex', primary:{ usedPercent:null, windowDurationMins:300 }, secondary:week },
  } };
  client.request = async (method, params) => {
    if (method === 'account/read') {
      assert.deepEqual(params, { refreshToken:false });
      return { account:{ type:'chatgpt', email:'native@example.test', planType:'pro' } };
    }
    assert.equal(method, 'account/rateLimits/read');
    return payload;
  };
  const report = await client.readUsage();
  assert.equal(report.email, 'native@example.test');
  const [missing, weekly] = selectUsageWindows(report);
  assert.equal(missing, undefined);
  assert.equal(weekly.usedPercent, 22);
  assert.equal(weekly.resetAfterSeconds, null);
  assert.equal(weekly.resetAtUnix, null);
  payload = { rateLimitsByLimitId:{}, rateLimits:{ primary:first, secondary:week } };
  const [five] = selectUsageWindows(await client.readUsage());
  assert.ok(five.resetAfterSeconds > 3500 && five.resetAfterSeconds <= 3600);
  for (const reset of [0, -2, null, '3800000000', NaN, Infinity, Date.now(), 10]) {
    payload = { rateLimits:{ primary:{...first, resetsAt:reset} } };
    assert.equal(selectUsageWindows(await client.readUsage())[0].resetAfterSeconds,null);
  }
  payload = { rateLimits:{ primary:{ usedPercent:50 }, secondary:{ usedPercent:10, windowDurationMins:1440 } } };
  assert.deepEqual(selectUsageWindows(await client.readUsage()), [undefined, undefined]);
});
