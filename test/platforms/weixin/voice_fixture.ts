import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { encode } from 'silk-wasm';
import { WeixinPlatformPlugin } from '../../../src/platforms/weixin/plugin.js';
import { WeixinAccountStore } from '../../../src/platforms/weixin/account_store.js';
import { loadWeixinConfig } from '../../../src/platforms/weixin/config.js';
import { encryptAesEcb } from '../../../src/platforms/weixin/official/cdn/aes_ecb.js';

export function voiceFixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wx-voice-'));
  const cleanup: Array<() => void> = [];
  t.after(() => {
    for (const close of cleanup) close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const store = new WeixinAccountStore({ rootDir: path.join(dir, 'weixin', 'accounts') });
  const config = loadWeixinConfig({ stateDir: dir, accountStore: store, env: {
    WEIXIN_ACCOUNT_ID: 'test-bot', WEIXIN_TOKEN: 'fixture', WEIXIN_ALLOWED_USERS: 'alice,bob',
  } });
  const wx = new WeixinPlatformPlugin({ accountStore: store, config });
  const key = Buffer.alloc(16, 1);
  let seq = 0;
  const media = { full_url: 'https://cdn.invalid/recording', aes_key: key.toString('base64') };
  const event = async (text?: string, transcript?: string, peer = 'alice', duration = 1000) => {
    const result = await wx.normalizeInboundEvent({
      from_user_id: peer, to_user_id: 'test-bot', msg_type: 0, message_id: 'test-' + ++seq,
      item_list: [
        ...(text ? [{ type: 1, text_item: { text } }] : []),
        ...(transcript !== undefined ? [{ type: 3, voice_item: { text: transcript, media, playtime: duration } }] : []),
      ],
    });
    assert.ok(result);
    return result;
  };
  const state = { downloads: 0, audio: true, login: 'test-login', fail: false, data: null as Buffer | null };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(String(url), media.full_url);
    state.downloads++;
    const bytes = state.data ?? Buffer.from((await encode(Buffer.alloc(48000), 24_000)).data);
    return new Response(new Uint8Array(encryptAesEcb(bytes, key)));
  });
  return { event, state, dir, cleanup };
}
