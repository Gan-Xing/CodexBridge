import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBridgeCommand } from '../../src/core/command_parser.js';
import { goalIntent, goalBudget } from '../../src/core/thread_goals.js';

const parse = (s: string) => goalIntent(parseBridgeCommand(s)!);

test('only start and resume request continuous execution, budget and pause never imply a start', () => {
  assert.deepEqual(parse('/goal fix the tests'), { action: 'save', objective: 'fix the tests' });
  assert.deepEqual(parse('/goal -- start the app'), { action: 'save', objective: 'start the app' });
  assert.deepEqual(parse('/gl -go -b 1000 first\n  next'), { action: 'start', objective: 'first\n  next', tokenBudget: 1000 });
  assert.deepEqual(parse('/goal start'), { action:'start' });
  assert.deepEqual(parse('/goal start --budget 5000'), { action:'start', tokenBudget:5000 });
  assert.deepEqual(parse('/goal start -- --budget 50'), { action:'start', objective:'--budget 50' });
  assert.deepEqual(parse('/goal resume -b 5000'), { action: 'resume', tokenBudget: 5000 });
  assert.deepEqual(parse('/gl -b 8'), { action: 'budget', tokenBudget: 8 });
  assert.deepEqual(parse('/goal budget off'), { action:'budget', tokenBudget: null });
  assert.deepEqual(parse('/goal stop'), { action:'clear' });
  for (const c of ['budget -2','budget 0','budget 2.2','budget 9007199254740992','budget 4x','budget 3 4',
    'resume with text','start --budget=60 task','start -b','start -b 0','start -b -1','start -b 5 -b 6 test','pause extra','clear extra']) {
    assert.equal(parse('/goal ' + c), null, c);
  }
});

test('goal usage never assumes a missing total, elapsed time or budget is zero', () => {
  const goal = { threadId:'t', objective:'m', status:'active' };
  const say = (_zh:string, en:string) => en;
  assert.equal(goalBudget(goal, say), '');
  assert.match(goalBudget({ ...goal, tokenBudget: 800, tokensUsed: 820 }, say), /820.*800.*0 remaining/);
  assert.match(goalBudget({ ...goal, tokenBudget: null, tokensUsed: 0 }, say), /0.*no token limit/);
  assert.doesNotMatch(goalBudget({ ...goal, tokenBudget: 80, tokensUsed: null }, say), /0 used|remaining/);
  assert.equal(goalBudget({ ...goal, tokensUsed: -5 }, say), '');
});
