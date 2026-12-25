import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Windows launchers share the user state directory and avoid machine-specific paths', () => {
  for (const file of ['start-weixin-login.cmd', 'start-weixin-serve.cmd', 'install-weixin-service-after-login.cmd']) {
    const script = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(script, /[A-Za-z]:\\/);
    assert.match(script, /if not defined CODEXBRIDGE_STATE_DIR set "CODEXBRIDGE_STATE_DIR=%USERPROFILE%\\\.codexbridge"/i);
    assert.ok(script.includes('"%CODEXBRIDGE_STATE_DIR%"'));
  }
});

test('cmd forwards overrides and paths with spaces to local tsx', { skip: process.platform !== 'win32' }, t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wx launch '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const stub = path.join(cwd, 'node_modules/tsx/dist/cli.mjs');
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, 'console.log(JSON.stringify([process.env.CODEX_REAL_BIN,...process.argv.slice(3)]))');
  for (const verb of ['login', 'serve']) {
    const file = 'start-weixin-' + verb + '.cmd';
    fs.copyFileSync(file, path.join(cwd, file));
    const env = { ...process.env, NODE_EXE: process.execPath, CODEX_REAL_BIN: 'custom codex.cmd',
      CODEXBRIDGE_DEFAULT_CWD: cwd, CODEXBRIDGE_STATE_DIR: cwd };
    const result = spawnSync('cmd.exe', ['/d','/c',file], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [env.CODEX_REAL_BIN, 'weixin', verb, '--state-dir', cwd,
      ...(verb === 'serve' ? ['--cwd', cwd] : ['--timeout-sec','480'])]);
  }
});
