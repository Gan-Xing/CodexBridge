import { lstatSync } from 'node:fs';
import path from 'node:path';
import { decodeJwtPayload, extractCodexTokenIdentity, readCodexAuthState, type CodexAuthState } from './auth_state.js';

export const cloudFileAuthArgs = ['-c', 'cli_auth_credentials_store="file"'] as const;

export function cloudIdentityFromAuth(state: CodexAuthState | null): string | null {
  const identity = state?.identity;
  if (identity?.authMode !== 'chatgpt' || !identity.accountId || !state.tokens.accessToken) return null;
  const tokenIdentity = extractCodexTokenIdentity({ accessToken: state.tokens.accessToken });
  if ((state.tokens.accountId && state.tokens.accountId !== identity.accountId)
    || (tokenIdentity.accountId && tokenIdentity.accountId !== identity.accountId)) return null;
  const email = identity.email?.trim().toLowerCase();
  if (tokenIdentity.email && email && tokenIdentity.email.trim().toLowerCase() !== email) return null;
  const claimsList = [state.tokens.idToken, state.tokens.accessToken].map(decodeJwtPayload);
  const profileEmails = claimsList.map(claims => claims?.['https://api.openai.com/profile']?.email)
    .filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase());
  const memberEmail = email || profileEmails[0];
  if (memberEmail) {
    if (profileEmails.some(v => v !== memberEmail)) return null;
    return JSON.stringify([identity.accountId, memberEmail]);
  }
  // A workspace ID alone cannot distinguish its different ChatGPT users.
  for (const claims of claimsList) {
    const auth = claims?.['https://api.openai.com/auth'];
    const user = auth?.chatgpt_user_id || auth?.user_id || claims?.sub;
    if (typeof user === 'string' && user.trim()) return JSON.stringify([identity.accountId, { user }]);
  }
  return null;
}

export function readCloudAuth(authPath: string): CodexAuthState | null {
  if (!authPath || !path.isAbsolute(authPath) || path.basename(authPath) !== 'auth.json') return null;
  try {
    if (!lstatSync(path.dirname(authPath)).isDirectory() || !lstatSync(authPath).isFile()) return null;
    return readCodexAuthState(authPath);
  } catch { return null; }
}

export function readCloudIdentity(authPath: string): string | null {
  return cloudIdentityFromAuth(readCloudAuth(authPath));
}

// Do not inherit host API keys, account/endpoint overrides, keyrings, SSH agents,
// node preload scripts or shell hooks. Keep system executable lookup and TLS routing.
export function cloudLoginEnv(codexHome: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!codexHome || !path.isAbsolute(codexHome)) throw new Error('An absolute personal Codex home is required.');
  const env: NodeJS.ProcessEnv = {};
  const system = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+|TZ|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  for (const [name, value] of Object.entries(source)) {
    if (system.test(name) && value != null) env[name] = value;
  }
  const home = path.resolve(codexHome);
  return Object.assign(env, {
    CODEX_HOME: home, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'),
  });
}
