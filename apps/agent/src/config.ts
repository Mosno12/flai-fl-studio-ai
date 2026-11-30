// Runtime configuration and files for the local agent.
// Everything lives under %LOCALAPPDATA%\flai (or FLAI_HOME) so the launcher,
// agent and installer agree on one well-known location.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const AGENT_VERSION = '0.1.0';
export const BRIDGE_FILE_NAME = 'bridge.json';
export const JOURNAL_FILE_NAME = 'journal.jsonl';
export const SETTINGS_FILE_NAME = 'settings.json';

export interface AgentConfig {
  /** Directory holding journal.jsonl and bridge.json. */
  readonly home: string;
  readonly journalPath: string;
  readonly bridgeFile: string;
  readonly settingsPath: string;
  readonly token: string;
  readonly version: string;
  readonly host: '127.0.0.1';
  /** 0 means "pick a free port". */
  readonly port: number;
  readonly flVersion: string;
}

export interface BridgeFileData {
  port: number;
  token: string;
  pid: number;
  flVersion: string;
}

function homeFromEnv(env: NodeJS.ProcessEnv): string {
  const explicit = env.FLAI_HOME?.trim();
  if (explicit) return explicit;
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) return join(localAppData, 'flai');
  return join(homedir(), 'AppData', 'Local', 'flai');
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  port?: number;
  flVersion?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): AgentConfig {
  const env = options.env ?? process.env;
  const home = homeFromEnv(env);
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`invalid agent port: ${String(port)}`);
  }
  return {
    home,
    journalPath: join(home, JOURNAL_FILE_NAME),
    bridgeFile: join(home, BRIDGE_FILE_NAME),
    settingsPath: join(home, SETTINGS_FILE_NAME),
    token: randomBytes(32).toString('hex'),
    version: env.FLAI_VERSION?.trim() || AGENT_VERSION,
    host: '127.0.0.1',
    port,
    flVersion: options.flVersion ?? env.FLAI_FL_VERSION?.trim() ?? '',
  };
}

/** Create the private runtime directory (owner-only permissions where the OS allows). */
export async function ensureHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    await chmod(home, 0o700);
  } catch {
    // Windows only toggles the readonly bit; ignore.
  }
}

/**
 * Publish the 0600-equivalent runtime file consumed by the launcher/UI.
 * The temp file + rename keeps a reader from seeing a half-written token.
 */
export async function writeBridgeFile(home: string, data: BridgeFileData): Promise<void> {
  await ensureHome(home);
  const target = join(home, BRIDGE_FILE_NAME);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await chmod(temp, 0o600);
  } catch {
    // ignore
  }
  await rename(temp, target);
}

export async function removeBridgeFile(home: string): Promise<void> {
  try {
    await rm(join(home, BRIDGE_FILE_NAME), { force: true });
  } catch {
    // ignore
  }
}


export type AuthMode = 'api_key' | 'codex';
export type TemperatureMode = 'auto' | 'manual';
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high' | 'max';

export interface StoredSettings {
  authMode: AuthMode;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  temperatureMode: TemperatureMode;
  reasoningEffort: ReasoningEffort;
  sampleDirs: string[];
}

export interface MaskedSettings {
  authMode: AuthMode;
  baseUrl: string;
  apiKey: string;
  apiKeySet: boolean;
  set: boolean;
  model: string;
  temperature: number;
  temperatureMode: TemperatureMode;
  reasoningEffort: ReasoningEffort;
  sampleDirs: string[];
}

const SETTINGS_DEFAULTS: StoredSettings = {
  authMode: 'api_key',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.7,
  temperatureMode: 'auto',
  reasoningEffort: 'auto',
  sampleDirs: [],
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('baseUrl должен быть абсолютным http(s)-адресом');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('baseUrl должен начинаться с http:// или https://');
  }
  return url.toString().replace(/\/+$/, '');
}

export function validateSettings(patch: unknown, current: StoredSettings): StoredSettings {
  if (!isRecord(patch)) throw new Error('ожидается JSON-объект настроек');
  const next: StoredSettings = { ...current };
  if (patch.authMode !== undefined) {
    if (patch.authMode !== 'api_key' && patch.authMode !== 'codex') {
      throw new Error('authMode должен быть api_key или codex');
    }
    next.authMode = patch.authMode;
  }
  if (patch.baseUrl !== undefined) {
    if (typeof patch.baseUrl !== 'string') throw new Error('baseUrl должен быть строкой');
    next.baseUrl = validateUrl(patch.baseUrl.trim());
  }
  if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string') throw new Error('apiKey должен быть строкой');
    next.apiKey = patch.apiKey.trim();
  }
  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string' || !patch.model.trim()) throw new Error('model не должен быть пустым');
    next.model = patch.model.trim();
  }
  if (patch.temperature !== undefined) {
    const t = typeof patch.temperature === 'string' ? Number(patch.temperature) : patch.temperature;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) {
      throw new Error('temperature должна быть числом от 0 до 2');
    }
    next.temperature = t;
  }
  if (patch.temperatureMode !== undefined) {
    if (patch.temperatureMode !== 'auto' && patch.temperatureMode !== 'manual') {
      throw new Error('temperatureMode должен быть auto или manual');
    }
    next.temperatureMode = patch.temperatureMode;
  }
  if (patch.reasoningEffort !== undefined) {
    if (
      patch.reasoningEffort !== 'auto' &&
      patch.reasoningEffort !== 'low' &&
      patch.reasoningEffort !== 'medium' &&
      patch.reasoningEffort !== 'high' &&
      patch.reasoningEffort !== 'max'
    ) {
      throw new Error('reasoningEffort должен быть auto, low, medium, high или max');
    }
    next.reasoningEffort = patch.reasoningEffort;
  }
  if (patch.sampleDirs !== undefined) {
    const rawList = Array.isArray(patch.sampleDirs)
      ? patch.sampleDirs
      : typeof patch.sampleDirs === 'string'
        ? patch.sampleDirs.split(/\r?\n/)
        : null;
    if (!rawList) throw new Error('sampleDirs должен быть массивом путей или строкой');
    const cleaned = rawList
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    next.sampleDirs = [...new Set(cleaned)].slice(0, 12);
  }
  return next;
}

export function maskSettings(settings: StoredSettings): MaskedSettings {
  const set = settings.apiKey.length > 0;
  return {
    authMode: settings.authMode,
    baseUrl: settings.baseUrl,
    apiKey: set ? `${settings.apiKey.slice(0, 3)}…${settings.apiKey.slice(-4)}` : '',
    apiKeySet: set,
    set: settings.authMode === 'codex' || set,
    model: settings.model,
    temperature: settings.temperature,
    temperatureMode: settings.temperatureMode,
    reasoningEffort: settings.reasoningEffort,
    sampleDirs: settings.sampleDirs,
  };
}

/**
 * settings.json with env overrides. The file stores the key; the UI never
 * receives it in clear form. Env wins so CI/launcher config cannot be
 * accidentally shadowed by an old file.
 */
export class SettingsStore {
  readonly #path: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(path: string, env: NodeJS.ProcessEnv = process.env) {
    this.#path = path;
    this.#env = env;
  }

  async #file(): Promise<StoredSettings> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...SETTINGS_DEFAULTS };
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return validateSettings(parsed, { ...SETTINGS_DEFAULTS });
    } catch {
      return { ...SETTINGS_DEFAULTS };
    }
  }

  async read(): Promise<StoredSettings> {
    const stored = await this.#file();
    const envAuth = this.#env.FLAI_AUTH_MODE?.trim();
    const authMode: AuthMode = envAuth === 'codex' || envAuth === 'api_key' ? envAuth : stored.authMode;
    const baseUrl = this.#env.OPENAI_BASE_URL?.trim() || stored.baseUrl;
    const apiKey = this.#env.OPENAI_API_KEY?.trim() || stored.apiKey;
    const model = this.#env.FLAI_MODEL?.trim() || stored.model;
    const envReason = this.#env.FLAI_REASONING_EFFORT?.trim();
    const reasoningEffort: ReasoningEffort =
      envReason === 'auto' || envReason === 'low' || envReason === 'medium' || envReason === 'high' || envReason === 'max'
        ? envReason
        : stored.reasoningEffort;
    return { ...stored, authMode, baseUrl, apiKey, model, reasoningEffort };
  }

  async masked(): Promise<MaskedSettings> {
    return maskSettings(await this.read());
  }

  async write(patch: unknown): Promise<MaskedSettings> {
    const current = await this.#file();
    // The UI may echo the masked value back; keep the real key in that case.
    const safePatch =
      isRecord(patch) && patch.apiKey === maskSettings(current).apiKey
        ? { ...patch, apiKey: current.apiKey }
        : patch;
    const next = validateSettings(safePatch, current);
    const temp = `${this.#path}.${process.pid}.tmp`;
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await chmod(temp, 0o600);
    } catch {
      // ignore
    }
    await rename(temp, this.#path);
    return this.masked();
  }
}
