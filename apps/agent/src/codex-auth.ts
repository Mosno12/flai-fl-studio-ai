// Official OpenAI Codex OAuth (ChatGPT subscription / Codex CLI auth.json)
// + token refresh + PKCE browser login on http://localhost:1455/auth/callback.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback';
export const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
export const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models?client_version=99.0.0';
export const CODEX_MODELS = [
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.1-codex',
  'gpt-5.1-codex-mini',
  'gpt-5.2',
  'gpt-5',
] as const;

const LOGIN_TIMEOUT_MS = 3 * 60_000;
const REFRESH_SKEW_SEC = 120;

interface CodexTokens {
  id_token?: string;
  access_token: string;
  refresh_token?: string;
  account_id?: string;
}

interface CodexAuthFile {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens?: Partial<CodexTokens>;
  last_refresh?: string;
}

export interface CodexStatus {
  connected: boolean;
  source: 'flai' | 'codex_cli' | 'none';
  email?: string;
  accountId?: string;
  expiresAt?: number;
}

export interface CodexCredentials {
  accessToken: string;
  accountId: string;
  email?: string;
}

let activeLoginServer: Server | null = null;
let activeLoginTimer: ReturnType<typeof setTimeout> | null = null;

function flaiCodexPath(home: string): string {
  return join(home, 'codex-auth.json');
}

function cliCodexPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim();
  return join(codexHome || join(homedir(), '.codex'), 'auth.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
    const json = Buffer.from(base64 + pad, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractClaims(tokens: Partial<CodexTokens>): { email?: string; accountId?: string; expiresAt?: number } {
  const idClaims = typeof tokens.id_token === 'string' ? decodeJwtPayload(tokens.id_token) : null;
  const accessClaims = typeof tokens.access_token === 'string' ? decodeJwtPayload(tokens.access_token) : null;
  const email =
    (typeof idClaims?.email === 'string' ? idClaims.email : undefined) ??
    (typeof accessClaims?.email === 'string' ? accessClaims.email : undefined);
  const authClaim =
    (accessClaims && isRecord(accessClaims['https://api.openai.com/auth'])
      ? accessClaims['https://api.openai.com/auth']
      : null) ??
    (idClaims && isRecord(idClaims['https://api.openai.com/auth'])
      ? idClaims['https://api.openai.com/auth']
      : null);
  const accountId =
    (typeof tokens.account_id === 'string' && tokens.account_id.trim() ? tokens.account_id.trim() : undefined) ??
    (typeof authClaim?.chatgpt_account_id === 'string' ? authClaim.chatgpt_account_id : undefined);
  const exp = typeof accessClaims?.exp === 'number' && Number.isFinite(accessClaims.exp) ? accessClaims.exp : undefined;
  return {
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
    ...(exp !== undefined ? { expiresAt: exp } : {}),
  };
}

async function readAuthFile(path: string): Promise<CodexAuthFile | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as CodexAuthFile) : null;
  } catch {
    return null;
  }
}

async function writeAuthFile(path: string, data: CodexAuthFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await chmod(temp, 0o600);
  } catch {
    // ignore on Windows
  }
  await rename(temp, path);
}

async function loadBestAuth(home: string): Promise<{ source: 'flai' | 'codex_cli'; data: CodexAuthFile } | null> {
  const flaiData = await readAuthFile(flaiCodexPath(home));
  if (flaiData?.tokens && typeof flaiData.tokens.access_token === 'string' && flaiData.tokens.access_token.trim()) {
    return { source: 'flai', data: flaiData };
  }
  const cliData = await readAuthFile(cliCodexPath());
  if (cliData?.tokens && typeof cliData.tokens.access_token === 'string' && cliData.tokens.access_token.trim()) {
    return { source: 'codex_cli', data: cliData };
  }
  return null;
}

export async function getCodexStatus(home: string): Promise<CodexStatus> {
  const loaded = await loadBestAuth(home);
  if (!loaded || !loaded.data.tokens) {
    return { connected: false, source: 'none' };
  }
  const claims = extractClaims(loaded.data.tokens);
  return {
    connected: true,
    source: loaded.source,
    ...claims,
  };
}

export async function importFromCodexCli(home: string): Promise<CodexStatus> {
  const cliData = await readAuthFile(cliCodexPath());
  const access = cliData?.tokens?.access_token;
  if (typeof access !== 'string' || !access.trim()) {
    throw new Error('Файл ~/.codex/auth.json не найден или не содержит токена Codex CLI');
  }
  const claims = extractClaims(cliData!.tokens!);
  const saved: CodexAuthFile = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      ...(typeof cliData?.tokens?.id_token === 'string' ? { id_token: cliData.tokens.id_token } : {}),
      access_token: access.trim(),
      ...(typeof cliData?.tokens?.refresh_token === 'string' ? { refresh_token: cliData.tokens.refresh_token } : {}),
      ...(claims.accountId ? { account_id: claims.accountId } : {}),
    },
    last_refresh: cliData?.last_refresh ?? new Date().toISOString(),
  };
  await writeAuthFile(flaiCodexPath(home), saved);
  return getCodexStatus(home);
}

async function refreshCodexTokens(home: string, current: CodexAuthFile): Promise<CodexAuthFile> {
  const refreshToken = current.tokens?.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
    throw new Error('Токен Codex истёк и отсутствует refresh_token — войди заново');
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CODEX_CLIENT_ID,
    refresh_token: refreshToken.trim(),
  });
  const res = await fetch(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Не удалось обновить токен Codex (HTTP ${res.status}) — выполни вход заново`);
  }
  const json: unknown = await res.json();
  if (!isRecord(json) || typeof json.access_token !== 'string' || !json.access_token.trim()) {
    throw new Error('OpenAI вернул некорректный ответ при обновлении токена Codex');
  }
  const nextIdToken = typeof json.id_token === 'string' ? json.id_token : current.tokens?.id_token;
  const nextRefreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : refreshToken;
  const mergedTokens: CodexTokens = {
    access_token: json.access_token.trim(),
    ...(nextIdToken ? { id_token: nextIdToken } : {}),
    ...(nextRefreshToken ? { refresh_token: nextRefreshToken } : {}),
    ...(current.tokens?.account_id ? { account_id: current.tokens.account_id } : {}),
  };
  const claims = extractClaims(mergedTokens);
  if (claims.accountId) mergedTokens.account_id = claims.accountId;
  const next: CodexAuthFile = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: mergedTokens,
    last_refresh: new Date().toISOString(),
  };
  await writeAuthFile(flaiCodexPath(home), next);
  return next;
}

export async function getCodexCredentials(home: string): Promise<CodexCredentials> {
  const loaded = await loadBestAuth(home);
  if (!loaded || !loaded.data.tokens?.access_token) {
    throw new Error('OpenAI Codex не подключён: войди через Настройки → OpenAI Codex');
  }
  let data = loaded.data;
  const claims = extractClaims(data.tokens!);
  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.expiresAt !== undefined && claims.expiresAt - nowSec <= REFRESH_SKEW_SEC && data.tokens?.refresh_token) {
    data = await refreshCodexTokens(home, data);
  }
  const updatedClaims = extractClaims(data.tokens!);
  return {
    accessToken: data.tokens!.access_token!.trim(),
    accountId: updatedClaims.accountId ?? '',
    ...(updatedClaims.email ? { email: updatedClaims.email } : {}),
  };
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function openBrowserUrl(url: string): void {
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // User can still copy authUrl if browser launch is blocked
  }
}

function stopActiveLoginServer(): void {
  if (activeLoginTimer) {
    clearTimeout(activeLoginTimer);
    activeLoginTimer = null;
  }
  if (activeLoginServer) {
    try {
      activeLoginServer.close();
    } catch {
      // ignore
    }
    activeLoginServer = null;
  }
}

function htmlPage(title: string, body: string, ok: boolean): string {
  const accent = ok ? '#34d399' : '#f87171';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121519;color:#e6e9ef;font:15px/1.5 "Segoe UI",system-ui,sans-serif;}
.box{max-width:420px;padding:24px;border:1px solid #2a303b;border-radius:12px;background:#181b20;border-top:3px solid ${accent};}
h1{margin:0 0 8px;font-size:18px;color:${accent};}p{margin:0;color:#9aa3b2;}</style></head>
<body><div class="box"><h1>${title}</h1><p>${body}</p></div></body></html>`;
}

export async function startCodexOAuthLogin(home: string): Promise<{ ok: true; authUrl: string }> {
  stopActiveLoginServer();
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  const state = randomBytes(16).toString('hex');

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CODEX_CLIENT_ID,
    redirect_uri: CODEX_REDIRECT_URI,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
  });
  const authUrl = `${CODEX_AUTHORIZE_URL}?${params.toString()}`;

  await new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1:1455');
      if (url.pathname !== '/auth/callback') {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const returnedState = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      if (err || !code || returnedState !== state) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(htmlPage('Ошибка входа', err || 'Некорректный ответ OAuth или несовпадение state.', false));
        stopActiveLoginServer();
        return;
      }
      void (async () => {
        try {
          const tokenBody = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: CODEX_CLIENT_ID,
            code,
            code_verifier: verifier,
            redirect_uri: CODEX_REDIRECT_URI,
          });
          const tokenRes = await fetch(CODEX_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: tokenBody.toString(),
            signal: AbortSignal.timeout(15_000),
          });
          if (!tokenRes.ok) {
            throw new Error(`HTTP ${tokenRes.status}`);
          }
          const json: unknown = await tokenRes.json();
          if (!isRecord(json) || typeof json.access_token !== 'string' || !json.access_token.trim()) {
            throw new Error('Отсутствует access_token');
          }
          const tokens: CodexTokens = {
            access_token: json.access_token.trim(),
            ...(typeof json.id_token === 'string' ? { id_token: json.id_token } : {}),
            ...(typeof json.refresh_token === 'string' ? { refresh_token: json.refresh_token } : {}),
          };
          const claims = extractClaims(tokens);
          if (claims.accountId) tokens.account_id = claims.accountId;
          await writeAuthFile(flaiCodexPath(home), {
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens,
            last_refresh: new Date().toISOString(),
          });
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(htmlPage('Вход выполнен!', 'OpenAI Codex подключён к FLAI. Можно закрыть эту вкладку и вернуться в FL Studio.', true));
        } catch (exchangeErr) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(
            htmlPage(
              'Ошибка обмена токена',
              exchangeErr instanceof Error ? exchangeErr.message : String(exchangeErr),
              false,
            ),
          );
        } finally {
          stopActiveLoginServer();
        }
      })();
    });
    server.once('error', reject);
    server.listen(1455, '127.0.0.1', () => {
      server.off('error', reject);
      activeLoginServer = server;
      activeLoginTimer = setTimeout(stopActiveLoginServer, LOGIN_TIMEOUT_MS);
      activeLoginTimer.unref();
      resolve();
    });
  });

  openBrowserUrl(authUrl);
  return { ok: true, authUrl };
}

export async function fetchCodexModels(home: string): Promise<string[]> {
  const creds = await getCodexCredentials(home);
  const res = await fetch(CODEX_MODELS_URL, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      Accept: 'application/json',
      originator: 'codex_cli_rs',
      ...(creds.accountId ? { 'ChatGPT-Account-Id': creds.accountId } : {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error('Токен OpenAI Codex отклонён (401/403) — войди заново');
  }
  if (!res.ok) {
    throw new Error(`Сервер моделей Codex вернул HTTP ${res.status}`);
  }
  const raw: unknown = await res.json();
  if (!isRecord(raw) || !Array.isArray(raw['models'])) {
    throw new Error('Сервер моделей Codex вернул некорректный список');
  }
  const entries = raw['models'].filter(isRecord);
  const slugOf = (item: Record<string, unknown>): string => {
    const val = item['slug'] ?? item['id'] ?? item['name'];
    return typeof val === 'string' ? val.trim() : '';
  };
  const visible = entries
    .filter((item) => item['visibility'] !== 'hide' && item['supported_in_api'] !== false)
    .map(slugOf)
    .filter(Boolean);
  const all = entries
    .filter((item) => item['supported_in_api'] !== false)
    .map(slugOf)
    .filter(Boolean);
  const picked = visible.length > 0 ? visible : all;
  const unique = [...new Set(picked)];
  return unique.length > 0 ? unique : [...CODEX_MODELS];
}

export async function logoutCodex(home: string): Promise<void> {
  stopActiveLoginServer();
  try {
    await rm(flaiCodexPath(home), { force: true });
  } catch {
    // ignore
  }
}
