// Local agent HTTP API. Binds 127.0.0.1 only, token-gated, JSON in/out.
// Long work (plan execution) is driven by SSE events; HTTP replies are thin.
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type {
  BridgeStatus,
  ChatEvent,
  Plan,
  PlanItem,
  ToolDescriptor,
  ToolResult,
} from '../../../shared/protocol.ts';
import { MAX_RESULT_CHARS } from '../../../shared/protocol.ts';
import {
  CODEX_MODELS,
  fetchCodexModels,
  getCodexStatus,
  importFromCodexCli,
  logoutCodex,
  startCodexOAuthLogin,
} from './codex-auth.ts';
import { isRecord, SettingsStore, validateSettings, type AgentConfig } from './config.ts';
import { FileJournal, isReversible, needsInverseRepair, Snapshotter } from './journal.ts';
import { ChatStore, type ChatAttachmentRef, type ChatMessageRole } from './chats.ts';
import { ChainStore } from './chains.ts';
import { SkillStore } from './skills.ts';
import { UploadStore } from './uploads.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PLAN_CALLS = 40;
const MAX_CHAT_CHARS = 20_000;
const MAX_REACT_ROUNDS = 3;
const EVENT_REPLAY = 100;
const HEARTBEAT_MS = 15_000;
const MODELS_TIMEOUT_MS = 10_000;

const OBSERVATION_TOOLS = new Set([
  'plugin_inspect',
  'get_plugin_parameter_list',
  'pattern_read',
  'live_audio_listen',
  'live_audio_analyze',
  'project_snapshot',
  'project_audit',
  'mix_meters',
]);

interface PlanRunOutcome {
  ok: boolean;
  aborted: boolean;
  failedItem?: PlanItem;
  errorText?: string;
  outputs: Array<{ title: string; tool: string; ok: boolean; text: string }>;
  skippedTitles: string[];
  screenshotId?: string;
  wantsFollowUp: boolean;
}

export interface ServerBridge {
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  status(): BridgeStatus;
  getCatalog?(timeoutMs?: number): Promise<ToolDescriptor[]>;
}

export interface AgentServerOptions {
  config: AgentConfig;
  bridge: ServerBridge;
  journal: FileJournal;
  stylesDir?: string;
  skillsDir?: string;
  uiPath?: string;
  onStatus?: (status: BridgeStatus) => void;
}

export interface AgentServer {
  readonly port: number;
  readonly url: string;
  broadcast(event: ChatEvent): void;
  close(): Promise<void>;
}

interface StoredPlan extends Plan {
  destructive: boolean;
  approving: boolean;
}

interface InventorySnapshot {
  generators: Array<{ name: string; path: string; category: string; format?: string; isCustom?: boolean }>;
  effects: Array<{ name: string; path: string; category: string; format?: string; isCustom?: boolean }>;
  warnings: string[];
}

interface ToolRegistry {
  execute(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  inventory?(refresh?: boolean): Promise<InventorySnapshot>;
}

interface LlmModule {
  planTurn(input: Record<string, unknown>, deps?: Record<string, unknown>): AsyncGenerator<ChatEvent, void, unknown>;
}

interface ToolsModule {
  createToolRegistry(
    bridge: ServerBridge,
    journal: FileJournal,
    styles: unknown,
    skills?: SkillStore,
    uploads?: UploadStore,
    getSampleDirs?: () => Promise<string[]>,
    chains?: ChainStore,
    onProgress?: (ev: { label: string; step: number; total: number; phase?: string }) => void,
    home?: string,
  ): ToolRegistry;
}

interface StylesModule {
  loadStyles(dir: string): unknown;
}

interface SseClient {
  res: ServerResponse;
}

interface BufferedEvent {
  id: number;
  event: ChatEvent;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function truncate(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}…` : text;
}


interface Entity {
  id: string;
  name: string | null;
  volumeDb: number | null;
  volume: number | null;
  pan: number | null;
  muted: boolean | null;
  solo: boolean | null;
  colour: string | null;
  track: number | null;
}

function parseJsonish(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    if (/"jsonrpc"\s*:\s*"2\.0"/.test(text)) {
      const m = /"content"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"([\s\S]*?)"\s*\}\s*\]/.exec(text);
      if (m?.[1]) {
        try {
          return JSON.parse(m[1]);
        } catch {
          // continue
        }
      }
    }
    const start = text.search(/[[{]/);
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function numberOrNull(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function boolOrNull(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === 'string') {
    if (/^(1|true|on|yes)$/i.test(value)) return true;
    if (/^(0|false|off|no)$/i.test(value)) return false;
  }
  return null;
}

function walkEntities(value: unknown, kind: 'channel' | 'track', out: Map<string, Entity>): void {
  if (Array.isArray(value)) {
    for (const child of value) walkEntities(child, kind, out);
    return;
  }
  if (!isRecord(value)) return;
  const rawId = kind === 'channel' ? (value.index ?? value.channel ?? value.channel_index) : (value.track ?? value.number ?? value.track_index);
  const id = numberOrNull(rawId);
  if (id !== null) {
    const name = asText(value.name ?? value.channel_name ?? value.track_name);
    const existing = out.get(String(id));
    out.set(String(id), {
      id: String(id),
      name: name ?? existing?.name ?? null,
      volumeDb: numberOrNull(value.volume_db ?? value.volumeDb) ?? existing?.volumeDb ?? null,
      volume: numberOrNull(value.volume) ?? existing?.volume ?? null,
      pan: numberOrNull(value.pan ?? value.panning) ?? existing?.pan ?? null,
      muted: boolOrNull(value.muted ?? value.is_muted) ?? existing?.muted ?? null,
      solo: boolOrNull(value.solo ?? value.is_solo) ?? existing?.solo ?? null,
      colour: asText(value.colour ?? value.color) ?? existing?.colour ?? null,
      track: numberOrNull(value.routed_to_mixer_track ?? value.track_destination) ?? existing?.track ?? null,
    });
  }
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null) walkEntities(child, kind, out);
  }
}

function entitiesFrom(text: string, kind: 'channel' | 'track'): Map<string, Entity> {
  const out = new Map<string, Entity>();
  const data = parseJsonish(text);
  if (!isRecord(data)) return out;
  const keys = kind === 'channel' ? ['channels', 'channel_rack', 'active_channels'] : ['mixer_tracks', 'tracks', 'mixer'];
  for (const key of keys) {
    if (data[key] !== undefined) walkEntities(data[key], kind, out);
  }
  if (out.size === 0) walkEntities(data, kind, out);
  return out;
}

function parseNumberedNames(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const data = parseJsonish(text);
  if (data !== null) {
    const entities = entitiesFrom(text, 'channel');
    for (const entity of entities.values()) if (entity.name) out.set(entity.id, entity.name);
    if (out.size > 0) return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*[.):\t-]\s*(.+?)(?:\s*\(([^)]*)\))?\s*$/.exec(line);
    if (match) out.set(match[1]!, match[2]!);
  }
  return out;
}

function targetIds(args: Record<string, unknown>, kind: 'channel' | 'track', session?: Map<string, Entity>): string[] {
  const raw = asText(kind === 'channel' ? args.target_channels : args.target_tracks) ?? '';
  const mappingText = asText(args.volume_db ?? args.volume ?? args.pan ?? args.colour);
  const ids: string[] = [];
  for (const token of raw.split(',')) {
    const value = token.trim();
    if (!value) continue;
    if (/^(all|selected|mapping)$/i.test(value)) {
      if (session) ids.push(...session.keys());
      continue;
    }
    ids.push(value.replace(/^track\s+/i, ''));
  }
  if (ids.length === 0 && mappingText) {
    const map = parseJsonish(mappingText);
    if (isRecord(map)) ids.push(...Object.keys(map));
  }
  return [...new Set(ids)];
}

function uniform<T>(values: readonly (T | null)[]): T | null {
  if (values.length === 0 || values.some((value) => value === null)) return null;
  const first = values[0] as T;
  return values.every((value) => value === first) ? first : null;
}

/**
 * Best-effort inverse args for stock reversible tools. Tools may already journal
 * this itself; the caller only uses the result when the journal row is weak.
 */
async function captureInverse(
  bridge: ServerBridge,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (!isReversible(tool)) return null;
  try {
    if (tool === 'set_tempo') {
      const result = await bridge.call('get_tempo', {});
      const bpm = numberOrNull(/-?\d+(?:\.\d+)?/.exec(result.text)?.[0]);
      return bpm === null ? null : { bpm: Math.round(bpm) };
    }

    if (tool.includes('routing')) {
      const targets = targetIds(args, 'channel');
      if (tool === 'route_channels_to_mixer') {
        const session = entitiesFrom((await bridge.call('get_session_context', {})).text, 'channel');
        const first = session.get(targets[0] ?? '') ?? [...session.values()].find((entity) => targets.includes(entity.name ?? ''));
        if (!first || first.track === null) return null;
        return { target_channels: asText(args.target_channels), mixer_track_target: String(first.track) };
      }
      const source = asText(args.source_track);
      const dest = asText(args.dest_track);
      if (source === null || dest === null) return null;
      const routing = parseJsonish((await bridge.call('get_mixer_routing', {})).text);
      const found: { active: number | null; level: number | null } = { active: null, level: null };
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!isRecord(node)) return;
        const from = asText(node.source_track ?? node.source ?? node.from);
        const to = asText(node.dest_track ?? node.dest ?? node.to);
        if (from === source && to === dest) {
          found.active = numberOrNull(node.active) ?? found.active;
          found.level = numberOrNull(node.level) ?? found.level;
        }
        for (const child of Object.values(node)) if (typeof child === 'object' && child !== null) visit(child);
      };
      visit(routing);
      if (found.active === null) return null;
      return { source_track: source, dest_track: dest, active: found.active, level: found.level ?? 1 };
    }

    if (tool === 'rename_channels') {
      const names = parseNumberedNames((await bridge.call('list_channel_names', {})).text);
      const mapping: Record<string, string> = {};
      const wanted = isRecord(parseJsonish(asText(args.channel_mapping) ?? '')) ? Object.keys(parseJsonish(asText(args.channel_mapping) ?? '') as Record<string, unknown>) : targetIds(args, 'channel');
      for (const key of wanted) {
        const name = names.get(key);
        if (name) mapping[key] = name;
      }
      return Object.keys(mapping).length > 0 ? { channel_mapping: JSON.stringify(mapping) } : null;
    }

    const kind: 'channel' | 'track' = tool.includes('_mixer_') || tool.includes('playlist') ? 'track' : 'channel';
    const needsSession = !/volume/.test(tool);
    let session: Map<string, Entity> | null = null;
    let targets: string[] = [];
    if (needsSession) {
      const getter = kind === 'channel' ? 'get_session_context' : 'get_session_context';
      session = entitiesFrom((await bridge.call(getter, {})).text, kind);
      targets = targetIds(args, kind, session);
    } else {
      targets = targetIds(args, kind);
    }
    if (targets.length === 0) return null;

    const mapping: Record<string, number | string> = {};
    if (tool === 'set_channels_volume_db' || tool === 'set_channels_volume' || tool === 'set_mixer_tracks_volume_db' || tool === 'set_mixer_tracks_volume_percent') {
      const getter =
        kind === 'channel'
          ? 'get_channel_volumes'
          : 'get_mixer_tracks_volume';
      const text = (await bridge.call(getter, { [kind === 'channel' ? 'target_channels' : 'target_tracks']: targets.join(',') })).text;
      const data = parseJsonish(text);
      const found = new Map<string, number>();
      const entities = data !== null ? entitiesFrom(text, kind) : new Map<string, Entity>();
      for (const [id, entity] of entities) {
        let value: number | null = null;
        if (tool === 'set_channels_volume') {
          value = entity.volume ?? (entity.volumeDb === null ? null : 10 ** (entity.volumeDb / 20));
        } else if (tool === 'set_mixer_tracks_volume_percent') {
          value = entity.volumeDb === null ? null : Math.round(10 ** (entity.volumeDb / 20) * 1000) / 10;
        } else {
          value = entity.volumeDb;
        }
        if (value !== null && Number.isFinite(value)) found.set(id, value);
      }
      if (found.size === 0) {
        const normalized = /(\d+)[^\n]*?volume\s*[:=]?\s*(\d*\.?\d+)/gi;
        for (const match of text.matchAll(normalized)) found.set(match[1]!, Number(match[2]));
      }
      if (found.size === 0) {
        const pattern = /(\d+)[^\n]*?(-?\d+(?:\.\d+)?)\s*dB/gi;
        for (const match of text.matchAll(pattern)) found.set(match[1]!, Number(match[2]));
      }
      for (const target of targets) {
        let value = found.get(target);
        if (value === undefined) return null;
        if (tool === 'set_channels_volume' && value > 4) value = 10 ** (value / 20);
        if (tool === 'set_mixer_tracks_volume_percent' && Math.abs(value) <= 1.5) value = Math.round(10 ** (value / 20) * 1000) / 10;
        mapping[target] = value;
      }
      if (tool === 'set_channels_volume_db') return { target_channels: 'mapping', volume_db: JSON.stringify(mapping) };
      if (tool === 'set_channels_volume') return { target_channels: 'mapping', volume: JSON.stringify(mapping) };
      if (tool === 'set_mixer_tracks_volume_db') return { target_tracks: 'mapping', volume_db: JSON.stringify(mapping) };
      return { target_tracks: 'mapping', percent: JSON.stringify(mapping) };
    }

    if (tool === 'rename_mixer_tracks') {
      const mappingNames: Record<string, string> = {};
      const wanted = isRecord(parseJsonish(asText(args.track_mapping) ?? '')) ? Object.keys(parseJsonish(asText(args.track_mapping) ?? '') as Record<string, unknown>) : targets;
      for (const key of wanted) {
        const name = session?.get(key)?.name;
        if (name) mappingNames[key] = name;
      }
      return Object.keys(mappingNames).length > 0 ? { track_mapping: JSON.stringify(mappingNames) } : null;
    }

    if (tool === 'rename_playlist_tracks') {
      const names = parseNumberedNames((await bridge.call('get_playlist_track_names', {})).text);
      const mappingNames: Record<string, string> = {};
      for (const target of targets) {
        const name = names.get(target);
        if (name) mappingNames[target] = name;
      }
      return Object.keys(mappingNames).length > 0 ? { track_mapping: JSON.stringify(mappingNames) } : null;
    }

    const values = targets.map((target) => session?.get(target) ?? null);
    const isMute = tool.includes('mute');
    const field = tool.includes('pan') ? 'pan' : tool.includes('colour') ? 'colour' : isMute ? 'muted' : 'solo';
    const collected = values.map((entity) => (entity ? (entity as unknown as Record<string, unknown>)[field] : null));
    if (tool.includes('pan') || tool.includes('colour')) {
      for (let i = 0; i < targets.length; i += 1) {
        const value = collected[i];
        if (value === null || value === undefined) return null;
        mapping[targets[i]!] = value as number | string;
      }
      const key = tool.includes('pan') ? 'pan' : 'colour';
      return kind === 'channel'
        ? { target_channels: 'mapping', [key]: JSON.stringify(mapping) }
        : { target_tracks: 'mapping', [key]: JSON.stringify(mapping) };
    }
    const value = uniform(collected as (boolean | null)[]);
    if (value === null) return null;
    const key = isMute ? 'muted' : 'value';
    return kind === 'channel'
      ? { target_channels: targets.join(','), [key]: value ? 1 : 0 }
      : { target_tracks: targets.join(','), [key]: value ? 1 : 0 };
  } catch {
    return null;
  }
}

async function repairJournalRow(
  bridge: ServerBridge,
  journal: FileJournal,
  planId: string | undefined,
  tool: string,
  args: Record<string, unknown>,
  rawTs: string,
  before: Record<string, unknown>,
): Promise<void> {
  const after = await captureInverse(bridge, tool, args);
  await journal.append({
    ...(planId ? { planId } : {}),
    tool,
    args,
    before,
    ...(after ? { after } : {}),
    ok: true,
  });
  // The raw registry row cannot restore state; mark it spent so a second undo
  // does not replay the new value over the corrected one.
  await journal.append({
    ...(planId ? { planId } : {}),
    tool: 'journal.undo',
    args: { of: rawTs, tool, superseded: true },
    ok: true,
  });
}

/**
 * Executes one registry call and guarantees a usable inverse journal row.
 * Stock rows carry `before:{args}`, which cannot restore anything; those rows
 * are corrected and marked spent. Real before-state rows are left untouched.
 */
async function executeJournaled(
  bridge: ServerBridge,
  journal: FileJournal,
  registry: ToolRegistry,
  tool: string,
  args: Record<string, unknown>,
  planId?: string,
): Promise<ToolResult> {
  const priorCount = (await journal.read(10_000)).length;
  const before = await captureInverse(bridge, tool, args);
  const result = await registry.execute(tool, planId ? { ...args, __planId: planId } : args);
  if (!result.ok || result.isError) return result;
  try {
    const entries = await journal.read(10_000);
    const newest = entries.length > priorCount ? entries.at(-1) : undefined;
    if (newest) {
      if (before && needsInverseRepair(tool, newest.before)) {
        await repairJournalRow(bridge, journal, planId, tool, args, newest.ts, before);
      }
    } else {
      const after = await captureInverse(bridge, tool, args);
      await journal.append({
        ...(planId ? { planId } : {}),
        tool,
        args,
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        ok: true,
      });
    }
  } catch {
    // journaling must not turn a completed mutation into a failure
  }
  return result;
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-FLAI-Token, X-File-Name, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', 'тело запроса больше 1 МБ');
    chunks.push(buf);
  }
  if (size === 0) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'body_required', 'ожидается JSON-тело');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json', 'некорректный JSON');
  }
  if (!isRecord(parsed)) throw new HttpError(400, 'bad_json', 'ожидается JSON-объект');
  return parsed;
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > maxBytes) {
      throw new HttpError(413, 'file_too_large', `файл больше ${Math.round(maxBytes / (1024 * 1024))} МБ`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function optional<T>(loader: () => Promise<unknown>): Promise<T | null> {
  try {
    return (await loader()) as T;
  } catch {
    return null;
  }
}

export async function startServer(options: AgentServerOptions): Promise<AgentServer> {
  const { config, bridge, journal } = options;
  const settings = new SettingsStore(config.settingsPath);
  const chatStore = new ChatStore(join(config.home, 'chats.json'));
  await chatStore.load();
  const uploadStore = new UploadStore(join(config.home, 'uploads'));
  await uploadStore.load();
  const chainStore = new ChainStore(config.home);
  await chainStore.load();
  const snapshotter = new Snapshotter(bridge, journal);
  const plans = new Map<string, StoredPlan>();
  const activePlans = new Set<string>();
  const clients = new Set<SseClient>();
  const ring: BufferedEvent[] = [];
  let nextEventId = 1;
  let closed = false;
  let pinnedSeed: number | null = null;
  let activeStyle: string | null = null;
  let activeKey: string | null = null;
  let activeRef: string | null = null;
  const planChats = new Map<string, string>();
  const activeTurnControllers = new Map<string, AbortController>();
  const lastScreenshotByChat = new Map<string, string>();
  let catalogCache: { tools: ToolDescriptor[]; at: number } | null = null;
  const liveTelemetry: {
    tempo?: number;
    channels?: number;
    plugins?: number;
    customPlugins?: number;
    refreshedAt?: number;
  } = {};
  let telemetryPromise: Promise<void> | null = null;
  let warmupAttempted = false;
  const stylesDir = options.stylesDir ?? process.env.FLAI_STYLES_DIR ?? join(process.cwd(), 'styles');
  const skillsDir = options.skillsDir ?? process.env.FLAI_SKILLS_DIR ?? join(process.cwd(), 'skills');
  const skillStore = new SkillStore(skillsDir, join(config.home, 'skills'));
  const uiPath = options.uiPath ?? process.env.FLAI_UI_PATH ?? join(process.cwd(), 'inject', 'ui', 'dist', 'ui.js');
  let modelsCache: { models: string[]; fetchedAt: string } | null = null;

  function pushConversation(
    role: ChatMessageRole,
    content: string,
    chatId?: string,
    attachments?: ChatAttachmentRef[],
  ): void {
    const trimmed = content.trim();
    if (!trimmed && (!attachments || attachments.length === 0)) return;
    void chatStore.append(role, trimmed, chatId, attachments);
  }

  let llmPromise: Promise<LlmModule | null> | null = null;
  let toolsPromise: Promise<ToolsModule | null> | null = null;
  let stylesPromise: Promise<StylesModule | null> | null = null;

  // These three modules are delivered by peer agents and may be absent in a
  // partial checkout, so they are loaded through the runtime and degrade to 503
  // instead of failing the whole server at import time.
  const loadLlm = (): Promise<LlmModule | null> => {
    // @ts-ignore optional peer module
    llmPromise ??= optional<LlmModule>(() => import('./llm.ts'));
    return llmPromise;
  };
  const loadTools = (): Promise<ToolsModule | null> => {
    // @ts-ignore optional peer module
    toolsPromise ??= optional<ToolsModule>(() => import('./tools.ts'));
    return toolsPromise;
  };
  const loadStylesModule = (): Promise<StylesModule | null> => {
    // @ts-ignore optional peer module
    stylesPromise ??= optional<StylesModule>(() => import('./styles.ts'));
    return stylesPromise;
  };

  let registryPromise: Promise<ToolRegistry | null> | null = null;
  const getRegistry = (): Promise<ToolRegistry | null> => {
    registryPromise ??= (async () => {
      const tools = await loadTools();
      if (!tools) return null;
      let styles: unknown = {};
      const stylesModule = await loadStylesModule();
      if (stylesModule) {
        try {
          styles = await Promise.resolve(stylesModule.loadStyles(stylesDir));
        } catch {
          styles = {};
        }
      }
      return tools.createToolRegistry(
        bridge,
        journal,
        styles,
        skillStore,
        uploadStore,
        () => settings.read().then((s) => s.sampleDirs).catch(() => []),
        chainStore,
        (ev) => emit({ type: 'progress', ...ev }),
        config.home,
      );
    })();
    return registryPromise;
  };

  function emit(event: ChatEvent): void {
    const id = nextEventId++;
    ring.push({ id, event });
    if (ring.length > EVENT_REPLAY) ring.shift();
    const line = `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) {
      try {
        client.res.write(line);
      } catch {
        clients.delete(client);
      }
    }
  }

  function notice(text: string): void {
    emit({ type: 'notice', text });
  }

  function findPlan(res: ServerResponse, planId: string): StoredPlan | null {
    const plan = plans.get(planId);
    if (!plan) {
      fail(res, 404, 'plan_not_found', 'план не найден');
      return null;
    }
    return plan;
  }

  async function refreshTelemetry(forceInventory = false): Promise<void> {
    if (closed) return;
    if (telemetryPromise) {
      await telemetryPromise;
      return;
    }
    if (bridge.status().state !== 'ready') return;
    telemetryPromise = (async () => {
      try {
        const ctxRes = await bridge.call('get_session_context', {});
        if (ctxRes.ok && ctxRes.text) {
          const parsed = parseJsonish(ctxRes.text);
          if (isRecord(parsed)) {
            const bpm = numberOrNull(parsed['tempo_bpm'] ?? parsed['tempo']);
            if (bpm !== null) liveTelemetry.tempo = Math.round(bpm * 10) / 10;
            const channels = Array.isArray(parsed['active_channels'])
              ? parsed['active_channels']
              : Array.isArray(parsed['channels'])
                ? parsed['channels']
                : null;
            if (channels) liveTelemetry.channels = channels.length;
          }
        }
        const registry = await getRegistry();
        if (registry?.inventory && (forceInventory || liveTelemetry.plugins === undefined)) {
          const inv = await registry.inventory(forceInventory);
          liveTelemetry.plugins = inv.generators.length + inv.effects.length;
          liveTelemetry.customPlugins =
            inv.generators.filter((item) => item.isCustom).length +
            inv.effects.filter((item) => item.isCustom).length;
        }
        liveTelemetry.refreshedAt = Date.now();
      } catch {
        // telemetry is best-effort
      } finally {
        telemetryPromise = null;
      }
    })();
    await telemetryPromise;
  }

  function statusPayload(): BridgeStatus {
    let baseStatus: BridgeStatus;
    try {
      baseStatus = bridge.status();
    } catch {
      return { state: 'down', lastError: 'bridge unavailable' };
    }
    if (baseStatus.state === 'ready' && !warmupAttempted && !closed) {
      warmupAttempted = true;
      void refreshTelemetry(false);
    }
    return {
      ...baseStatus,
      ...(liveTelemetry.tempo !== undefined ? { tempo: liveTelemetry.tempo } : {}),
      ...(liveTelemetry.channels !== undefined ? { channels: liveTelemetry.channels } : {}),
      ...(liveTelemetry.plugins !== undefined ? { plugins: liveTelemetry.plugins } : {}),
      ...(liveTelemetry.customPlugins !== undefined ? { customPlugins: liveTelemetry.customPlugins } : {}),
      style: activeStyle,
      key: activeKey,
    };
  }

  async function runPlan(
    plan: StoredPlan,
    opts?: { signal?: AbortSignal; emitDone?: boolean },
  ): Promise<PlanRunOutcome> {
    const emitDone = opts?.emitDone !== false;
    const outcome: PlanRunOutcome = {
      ok: false,
      aborted: false,
      outputs: [],
      skippedTitles: [],
      wantsFollowUp: plan.continue === true,
    };
    plan.approving = true;
    try {
      if (plan.items.length === 0) {
        notice('план не содержит действий');
        if (emitDone) emit({ type: 'done' });
        outcome.ok = true;
        return outcome;
      }
      try {
        await snapshotter.ensure(plan.id);
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        outcome.errorText = `снапшот проекта не снят: ${text}`;
        emit({ type: 'error', code: 'snapshot_failed', text: outcome.errorText });
        if (emitDone) emit({ type: 'done' });
        return outcome;
      }
      let registry: ToolRegistry | null;
      try {
        registry = await getRegistry();
      } catch (err) {
        outcome.errorText = `реестр инструментов не собран: ${err instanceof Error ? err.message : String(err)}`;
        emit({ type: 'error', code: 'tools_failed', text: outcome.errorText });
        if (emitDone) emit({ type: 'done' });
        return outcome;
      }
      if (!registry) {
        outcome.errorText = 'реестр инструментов ещё не собран';
        emit({ type: 'error', code: 'tools_unavailable', text: outcome.errorText });
        if (emitDone) emit({ type: 'done' });
        return outcome;
      }
      emit({ type: 'notice', text: `применяю план: ${plan.items.length} шаг(ов)` });

      const executed = plan.items.slice(0, MAX_PLAN_CALLS);
      for (const extra of plan.items.slice(MAX_PLAN_CALLS)) extra.status = 'skipped';
      if (plan.items.length > MAX_PLAN_CALLS) {
        notice(`лимит ${MAX_PLAN_CALLS} вызовов за ход: остальные шаги пропущены`);
      }

      const summaries: string[] = [];
      for (let index = 0; index < executed.length; index += 1) {
        const item = executed[index]!;
        if (item.status !== 'pending') continue;
        if (opts?.signal?.aborted) {
          outcome.aborted = true;
          for (const rest of executed.slice(index)) {
            if (rest.status === 'pending') {
              rest.status = 'skipped';
              outcome.skippedTitles.push(rest.title);
            }
          }
          if (emitDone) emit({ type: 'done' });
          return outcome;
        }
        emit({ type: 'tool', itemId: item.id, status: 'running' });
        let result: ToolResult;
        try {
          result = await executeJournaled(bridge, journal, registry, item.tool, item.args, plan.id);
        } catch (err) {
          result = { ok: false, text: err instanceof Error ? err.message : String(err), isError: true };
        }
        if (result.ok && !result.isError) {
          item.status = 'done';
          const firstLine = result.text.split(/\r?\n/)[0] ?? item.title;
          summaries.push(`✓ ${item.title}: ${firstLine.slice(0, 140)}`);
          outcome.outputs.push({
            title: item.title,
            tool: item.tool,
            ok: true,
            text: result.text.slice(0, 900),
          });
          if (OBSERVATION_TOOLS.has(item.tool)) {
            outcome.wantsFollowUp = true;
          }
          emit({ type: 'tool', itemId: item.id, status: 'done', text: truncate(result.text) });
          if (item.tool === 'fl_interact' && item.args['action'] === 'screenshot') {
            const shotMatch = /file_id=([^\s,]+)/.exec(result.text);
            const chatForPlan = planChats.get(plan.id);
            if (shotMatch?.[1]) {
              outcome.screenshotId = shotMatch[1];
              outcome.wantsFollowUp = true;
              if (chatForPlan) {
                lastScreenshotByChat.set(chatForPlan, shotMatch[1]);
                notice('Скриншот окна FL сохранён и автоматически прикрепится (vision).');
              }
            }
          }
          continue;
        }
        item.status = 'failed';
        item.error = truncate(result.text || 'инструмент вернул ошибку');
        emit({ type: 'tool', itemId: item.id, status: 'failed', text: item.error });
        for (const rest of executed.slice(index + 1)) {
          if (rest.status === 'pending') {
            rest.status = 'skipped';
            outcome.skippedTitles.push(rest.title);
          }
        }
        const errText = `шаг «${item.title}» не выполнен: ${item.error}`;
        outcome.failedItem = item;
        outcome.errorText = item.error;
        emit({ type: 'error', code: 'tool_failed', text: errText });
        pushConversation('error', errText, planChats.get(plan.id));
        if (emitDone) emit({ type: 'done' });
        return outcome;
      }
      const NOTE_WRITING_TOOLS = new Set([
        'project_scaffold',
        'pattern_write',
        'chord_progression',
        'bassline_write',
        'drum_pattern',
        'pattern_transform',
        'vocal_to_chords',
        'full_track_build',
        'song_arrange',
        'section_add',
        'reference_clone',
      ]);
      const chatForPlan = planChats.get(plan.id);
      const metaPatch: { bpm?: number; key?: string; styleId?: string; totalBars?: number; sections?: string[] } = {};
      if (plan.styleId) metaPatch.styleId = plan.styleId;
      for (const item of executed) {
        if (item.status !== 'done') continue;
        const outRec = outcome.outputs.find((o) => o.tool === item.tool);
        const outText = outRec?.text ?? '';
        if (typeof item.args['bpm'] === 'number' && Number.isFinite(item.args['bpm'])) {
          metaPatch.bpm = Math.round(item.args['bpm']);
        } else {
          const bpmMatch = /(\d{2,3})\s*BPM/i.exec(outText);
          if (bpmMatch) metaPatch.bpm = Number(bpmMatch[1]);
        }
        if (typeof item.args['key'] === 'string' && item.args['key'].trim()) {
          metaPatch.key = item.args['key'].trim();
        } else {
          const keyMatch = /тональность:\s*([A-G][#b]?m?)/i.exec(outText);
          if (keyMatch?.[1]) metaPatch.key = keyMatch[1];
        }
        const styleVal = item.args['style'] ?? item.args['styleId'];
        if (typeof styleVal === 'string' && styleVal.trim()) {
          metaPatch.styleId = styleVal.trim();
        }
        const barsMatch = /(?:длина трека:\s*~?|,\s*)(\d+)\s*такт\./i.exec(outText);
        if (barsMatch) {
          metaPatch.totalBars = Number(barsMatch[1]);
        }
        if (item.tool === 'section_add') {
          const secLabel = typeof item.args['name'] === 'string' && item.args['name'].trim()
            ? item.args['name'].trim()
            : typeof item.args['section'] === 'string'
              ? item.args['section']
              : 'section';
          const prevSecs = (chatForPlan ? chatStore.get(chatForPlan)?.meta?.sections : undefined) ?? [];
          metaPatch.sections = [...prevSecs, secLabel].slice(-16);
        } else if (item.tool === 'full_track_build') {
          metaPatch.sections = ['Intro', 'Verse 1', 'Pre-Drop', 'Hook 1', 'Verse 2', 'Bridge', 'Hook 2', 'Outro'];
        }
      }
      if (chatForPlan && Object.keys(metaPatch).length > 0) {
        void chatStore.updateMeta(chatForPlan, metaPatch);
      }
      const wroteNotes = executed.some((item) => NOTE_WRITING_TOOLS.has(item.tool));
      const played = executed.some((item) => item.tool === 'play' || (item.tool === 'transport' && item.args['action'] === 'play'));
      const doneText = [
        `Готово (${executed.length} шаг.):`,
        ...summaries,
        wroteNotes && !played ? 'Нажми ▶ (Pattern) в FL Studio или кнопку Play вверху панели, чтобы послушать.' : '',
      ]
        .filter(Boolean)
        .join('\n');
      emit({ type: 'message', text: doneText });
      pushConversation('assistant', doneText, chatForPlan);
      void refreshTelemetry(false);
      outcome.ok = true;
      if (emitDone) emit({ type: 'done' });
      return outcome;
    } catch (err) {
      const errText = `план прерван: ${err instanceof Error ? err.message : String(err)}`;
      outcome.errorText = errText;
      emit({ type: 'error', code: 'plan_failed', text: errText });
      pushConversation('error', errText, planChats.get(plan.id));
      if (emitDone) emit({ type: 'done' });
      return outcome;
    } finally {
      plan.approving = false;
      activePlans.delete(plan.id);
    }
  }

  async function handlePlanTurn(
    planId: string,
    initialPlan: StoredPlan,
    text: string,
    seed: number,
    chatId: string,
    attachmentIds: string[] = [],
  ): Promise<void> {
    const turnController = new AbortController();
    activeTurnControllers.set(planId, turnController);
    try {
      const llm = await loadLlm();
      if (!llm) {
        emit({ type: 'error', code: 'llm_unavailable', text: 'модуль планировщика ещё не собран' });
        emit({ type: 'done' });
        return;
      }
      let catalog: ToolDescriptor[] = [];
      if (catalogCache && catalogCache.tools.length > 0 && Date.now() - catalogCache.at < 60_000) {
        catalog = catalogCache.tools;
      } else {
        try {
          catalog = (await bridge.getCatalog?.(5_000)) ?? [];
          if (catalog.length > 0) {
            catalogCache = { tools: catalog, at: Date.now() };
          } else if (catalogCache?.tools.length) {
            catalog = catalogCache.tools;
          }
        } catch {
          catalog = catalogCache?.tools ?? [];
        }
      }

      const autoShotId = lastScreenshotByChat.get(chatId);
      if (autoShotId) lastScreenshotByChat.delete(chatId);
      const initialAttachmentIds =
        autoShotId && !attachmentIds.includes(autoShotId) ? [...attachmentIds, autoShotId] : attachmentIds;
      const initialContexts =
        initialAttachmentIds.length > 0 ? await uploadStore.buildPromptContext(initialAttachmentIds) : [];
      const attachmentRefs: ChatAttachmentRef[] = initialContexts.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        summary: a.summary,
      }));
      const priorHistory = chatStore.llmHistory(16, chatId);
      const chatMeta = chatStore.get(chatId)?.meta;
      pushConversation('user', text, chatId, attachmentRefs);

      const resolved = await settings.read();
      const stylesModule = await loadStylesModule();
      const styles = stylesModule ? await Promise.resolve(stylesModule.loadStyles(stylesDir)).catch(() => null) : null;
      const deps = {
        registry: (await getRegistry()) ?? undefined,
        styles: styles ?? undefined,
        skills: skillStore,
        settings: resolved,
        home: config.home,
        signal: turnController.signal,
      };

      let roundText = text;
      let roundAttachmentContexts = initialContexts;
      let currentPlan = initialPlan;
      if (!currentPlan.styleId && chatMeta?.styleId) {
        currentPlan.styleId = chatMeta.styleId;
      }
      let lastErrorText = '';

      for (let round = 1; round <= MAX_REACT_ROUNDS; round += 1) {
        if (turnController.signal.aborted) break;

        if (round > 1) {
          currentPlan = {
            id: randomUUID(),
            prompt: roundText,
            styleId: activeStyle ?? initialPlan.styleId,
            seed: seed + round - 1,
            items: [],
            createdAt: new Date().toISOString(),
            destructive: false,
            approving: false,
          };
          plans.set(currentPlan.id, currentPlan);
          planChats.set(currentPlan.id, chatId);
          activePlans.add(currentPlan.id);
        }

        const historySnapshot = round === 1 ? priorHistory : chatStore.llmHistory(16, chatId);
        const liveMeta = chatStore.get(chatId)?.meta ?? chatMeta;
        const input: Record<string, unknown> = {
          text: roundText,
          styleId: currentPlan.styleId,
          seed: currentPlan.seed,
          catalog,
          status: statusPayload(),
          context: [
            liveMeta?.styleId ? `стиль чата: ${liveMeta.styleId}` : '',
            liveMeta?.bpm ? `BPM чата: ${liveMeta.bpm}` : '',
            activeKey || liveMeta?.key ? `тональность: ${activeKey || liveMeta?.key}` : '',
            liveMeta?.totalBars ? `длина трека: ${liveMeta.totalBars} такт.` : '',
            liveMeta?.sections?.length ? `секции: ${liveMeta.sections.join(', ')}` : '',
            activeRef ? `референс: ${activeRef}` : '',
            `модель: ${resolved.model}`,
            `baseUrl: ${resolved.baseUrl}`,
            round > 1 ? `автономный раунд: ${round}/${MAX_REACT_ROUNDS}` : '',
          ]
            .filter(Boolean)
            .join('; '),
          history: [...plans.values()].filter((p) => p.id !== currentPlan.id).slice(-3),
          messages: historySnapshot,
          ...(roundAttachmentContexts.length > 0 ? { attachments: roundAttachmentContexts } : {}),
        };

        let receivedPlan = false;
        let receivedError = false;
        for await (const event of llm.planTurn(input, deps)) {
          if (event.type === 'message') {
            pushConversation('assistant', event.text, chatId);
            emit(event);
            continue;
          }
          if (event.type === 'plan') {
            receivedPlan = true;
            applyPlanEvent(currentPlan, event.plan);
            if (currentPlan.styleId) activeStyle = currentPlan.styleId;
            currentPlan.autoRun = !currentPlan.destructive && currentPlan.items.length > 0;
            emit({ type: 'plan', plan: { ...currentPlan } });
            continue;
          }
          if (event.type === 'error') {
            receivedError = true;
            emit(event);
            continue;
          }
          if (event.type === 'done') {
            // Done is emitted once after the ReAct loop concludes
            continue;
          }
          emit(event);
        }

        if (!receivedPlan || receivedError || !currentPlan.autoRun || currentPlan.items.length === 0) {
          break;
        }

        const outcome = await runPlan(currentPlan, { signal: turnController.signal, emitDone: false });
        if (outcome.aborted || turnController.signal.aborted || round >= MAX_REACT_ROUNDS) {
          break;
        }

        if (!outcome.ok && outcome.failedItem && outcome.errorText && outcome.errorText !== lastErrorText) {
          lastErrorText = outcome.errorText;
          notice(`Раунд ${round + 1}/${MAX_REACT_ROUNDS}: исправляю ошибку и доделываю оставшиеся шаги…`);
          const doneList = outcome.outputs.map((o) => `- ✓ ${o.title} (${o.tool})`).join('\n') || 'нет';
          const skippedList = outcome.skippedTitles.map((t) => `- ${t}`).join('\n') || 'нет';
          roundText = [
            `[Самоисправление, раунд ${round + 1}/${MAX_REACT_ROUNDS}]`,
            `Исходный запрос: ${text}`,
            `Уже выполнено:\n${doneList}`,
            `Ошибка на шаге «${outcome.failedItem.title}» (${outcome.failedItem.tool}): ${outcome.errorText}`,
            `Пропущенные шаги:\n${skippedList}`,
            'Подбери обходной/исправленный способ (используй реальные имена из снапшота и инвентаря или заменители) и выполни оставшиеся шаги. Не повторяй уже выполненные шаги без необходимости.',
          ].join('\n\n');
          roundAttachmentContexts = [];
          continue;
        }

        if (outcome.ok && outcome.wantsFollowUp) {
          notice(`Раунд ${round + 1}/${MAX_REACT_ROUNDS}: проверяю результаты анализа и продолжаю…`);
          const outText = outcome.outputs
            .map((o) => `[${o.tool}] ${o.title}:\n${o.text}`)
            .join('\n\n')
            .slice(0, 3_500);
          roundText = [
            `[Продолжение по результатам наблюдений, раунд ${round + 1}/${MAX_REACT_ROUNDS}]`,
            `Исходный запрос: ${text}`,
            `Полученные данные и результаты инструментов:\n${outText}`,
            'Если требуются следующие правки/настройки по этим данным (или скриншоту) — сформируй план действий. Если всё уже полностью готово — верни "items": [] и короткий итог в "reply".',
          ].join('\n\n');
          if (outcome.screenshotId) {
            if (lastScreenshotByChat.get(chatId) === outcome.screenshotId) {
              lastScreenshotByChat.delete(chatId);
            }
            roundAttachmentContexts = await uploadStore.buildPromptContext([outcome.screenshotId]);
          } else {
            roundAttachmentContexts = [];
          }
          continue;
        }

        break;
      }
      emit({ type: 'done' });
    } catch (err) {
      if (turnController.signal.aborted) {
        emit({ type: 'done' });
      } else {
        const errText = err instanceof Error ? err.message : String(err);
        pushConversation('error', errText, chatId);
        emit({ type: 'error', code: 'llm_failed', text: errText });
        emit({ type: 'done' });
      }
    } finally {
      activeTurnControllers.delete(planId);
      activePlans.delete(planId);
    }
  }

  function applyPlanEvent(plan: StoredPlan, incoming: Plan): void {
    if (incoming && Array.isArray(incoming.items)) {
      const items: PlanItem[] = [];
      for (const raw of incoming.items) {
        if (!isRecord(raw)) continue;
        const id = asText(raw.id) ?? `i${items.length + 1}`;
        const tool = asText(raw.tool);
        if (!tool) continue;
        const title = asText(raw.title) ?? tool;
        const status = raw.status;
        items.push({
          id,
          tool,
          title,
          args: isRecord(raw.args) ? raw.args : {},
          destructive: raw.destructive === true,
          status:
            status === 'done' || status === 'failed' || status === 'skipped'
              ? status
              : 'pending',
          ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        });
      }
      plan.items = items;
      plan.destructive = items.some((item) => item.destructive);
    }
    if (typeof incoming.goal === 'string') plan.goal = incoming.goal;
    if (typeof incoming.reply === 'string') plan.reply = incoming.reply;
    if (typeof incoming.seed === 'number' && Number.isFinite(incoming.seed)) plan.seed = incoming.seed;
    if (typeof incoming.styleId === 'string') plan.styleId = incoming.styleId;
    if (typeof incoming.createdAt === 'string') plan.createdAt = incoming.createdAt;
    if (incoming.continue === true) plan.continue = true;
  }

  async function fetchModels(input: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const current = await settings.read();
    const mode = input.authMode === 'codex' || input.authMode === 'api_key' ? input.authMode : current.authMode;
    if (mode === 'codex') {
      try {
        const models = await fetchCodexModels(config.home);
        modelsCache = { models, fetchedAt: new Date().toISOString() };
        sendJson(res, 200, { ok: true, models });
      } catch (err) {
        fail(res, 502, 'codex_models_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    let baseUrl = current.baseUrl;
    if (input.baseUrl !== undefined) {
      try {
        baseUrl = validateSettings({ baseUrl: input.baseUrl }, current).baseUrl;
      } catch (err) {
        fail(res, 400, 'bad_base_url', err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const typedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const apiKey = typedKey && !typedKey.includes('…') ? typedKey : current.apiKey;
    if (!apiKey) {
      fail(res, 400, 'api_key_missing', 'ключ API не задан');
      return;
    }
    const base = baseUrl.replace(/\/+$/, '');
    let response: Response;
    try {
      response = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      fail(res, 502, 'models_unreachable', `не удалось связаться с сервером моделей: ${detail}`);
      return;
    }
    if (response.status === 401 || response.status === 403) {
      fail(res, 401, 'models_unauthorized', 'неверный ключ API');
      return;
    }
    if (!response.ok) {
      fail(res, 502, 'models_http', `сервер моделей вернул HTTP ${response.status}`);
      return;
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      fail(res, 502, 'models_bad_json', 'сервер моделей вернул не JSON');
      return;
    }
    const list = isRecord(raw) && Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
    const models = [
      ...new Set(
        list
          .map((entry) => (isRecord(entry) ? asText(entry.id) : null))
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ].sort((a, b) => a.localeCompare(b));
    modelsCache = { models, fetchedAt: new Date().toISOString() };
    sendJson(res, 200, { ok: true, models });
  }

  async function runCommand(input: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const rawName = asText(input.name) ?? '';
    const name = rawName.trim().replace(/^\/+/, '').toLowerCase();
    if (!name) {
      fail(res, 400, 'command_required', 'имя команды обязательно');
      return;
    }
    const argText = asText(input.args);
    const argObject = isRecord(input.args) ? input.args : {};
    switch (name) {
      case 'bpm': {
        const bpm = Number(argText ?? argObject.bpm);
        if (!Number.isFinite(bpm) || bpm < 20 || bpm > 999) {
          fail(res, 400, 'bad_bpm', 'BPM должен быть числом 20…999');
          return;
        }
        const registry = await getRegistry();
        if (!registry) {
          fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
          return;
        }
        const result = await executeJournaled(bridge, journal, registry, 'set_tempo', { bpm: Math.round(bpm) });
        void refreshTelemetry(false);
        sendJson(res, result.ok && !result.isError ? 200 : 502, { ok: result.ok, result: result.text });
        return;
      }
      case 'plugins': {
        const registry = await getRegistry();
        if (!registry?.inventory) {
          fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
          return;
        }
        const inv = await registry.inventory(true);
        const customGen = inv.generators.filter((g) => g.isCustom);
        const customFx = inv.effects.filter((f) => f.isCustom);
        liveTelemetry.plugins = inv.generators.length + inv.effects.length;
        liveTelemetry.customPlugins = customGen.length + customFx.length;
        const summary = [
          `Плагины FL: генераторов ${inv.generators.length} (кастомных VST/CLAP: ${customGen.length}), эффектов ${inv.effects.length} (кастомных VST/CLAP: ${customFx.length}).`,
          customGen.length > 0 ? `Кастомные синты: ${customGen.slice(0, 15).map((g) => g.name).join(', ')}` : '',
          customFx.length > 0 ? `Кастомные эффекты: ${customFx.slice(0, 15).map((f) => f.name).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        sendJson(res, 200, { ok: true, result: summary });
        return;
      }
      case 'play':
      case 'stop': {
        const result = await bridge.call(name, {});
        sendJson(res, result.ok && !result.isError ? 200 : 502, { ok: result.ok, result: result.text });
        return;
      }
      case 'snap': {
        const planId = `command:${randomUUID()}`;
        await snapshotter.ensure(planId);
        notice('снапшот проекта записан в журнал');
        sendJson(res, 200, { ok: true });
        return;
      }
      case 'undo': {
        const report = argText ? await journal.undoTo(argText) : await journal.undoLast();
        notice(`откат: возвращено ${report.reversed.length}, пропущено ${report.skipped.length}`);
        void refreshTelemetry(false);
        sendJson(res, 200, { ok: true, ...report });
        return;
      }
      case 'style': {
        activeStyle = argText ?? null;
        sendJson(res, 200, { ok: true, style: activeStyle });
        return;
      }
      case 'key': {
        activeKey = argText ?? null;
        sendJson(res, 200, { ok: true, key: activeKey });
        return;
      }
      case 'ref': {
        activeRef = argText ?? null;
        sendJson(res, 200, { ok: true, ref: activeRef });
        return;
      }
      case 'seed': {
        if (argText && /^(auto|reset)$/i.test(argText.trim())) {
          pinnedSeed = null;
          sendJson(res, 200, { ok: true, seed: null, mode: 'auto' });
          return;
        }
        const seed = Number(argText ?? argObject.seed);
        if (!Number.isInteger(seed)) {
          fail(res, 400, 'bad_seed', 'seed должен быть целым числом');
          return;
        }
        pinnedSeed = seed;
        sendJson(res, 200, { ok: true, seed });
        return;
      }
      case 'ab': {
        pinnedSeed = null;
        const nextSeed = randomInt(1, 2 ** 31 - 1);
        sendJson(res, 200, { ok: true, seed: nextSeed });
        return;
      }
      case 'render':
      case 'mix_verify':
      case 'project_snapshot': {
        const registry = await getRegistry();
        if (!registry) {
          fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
          return;
        }
        const result = await executeJournaled(bridge, journal, registry, name, argObject);
        void refreshTelemetry(false);
        sendJson(res, result.ok && !result.isError ? 200 : 502, { ok: result.ok, result: truncate(result.text) });
        return;
      }
      default: {
        const catalog = (await bridge.getCatalog?.()) ?? [];
        if (!catalog.some((tool) => tool.name === name)) {
          fail(res, 404, 'unknown_command', `неизвестная команда /${name}`);
          return;
        }
        const registry = await getRegistry();
        if (!registry) {
          fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
          return;
        }
        const result = await executeJournaled(bridge, journal, registry, name, argObject);
        sendJson(res, result.ok && !result.isError ? 200 : 502, { ok: result.ok, result: truncate(result.text) });
      }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', `http://${config.host}`);
    const path = url.pathname;
    const isPublic = path === '/health' || path === '/ui.js';
    if (!isPublic) {
      const headerToken = req.headers['x-flai-token'];
      const given =
        typeof headerToken === 'string'
          ? headerToken
          : path === '/events' || (req.method === 'GET' && path.startsWith('/uploads/'))
            ? (url.searchParams.get('token') ?? undefined)
            : undefined;
      if (!tokenMatches(given, config.token)) {
        fail(res, 401, 'unauthorized', 'неверный или отсутствующий X-FLAI-Token');
        return;
      }
    }

    if (req.method === 'GET' && path === '/health') {
      sendJson(res, 200, { ok: true, version: config.version, bridge: statusPayload() });
      return;
    }

    if (req.method === 'GET' && path === '/ui.js') {
      let source: string;
      try {
        source = await readFile(uiPath, 'utf8');
      } catch {
        fail(res, 404, 'ui_missing', 'ui.js ещё не собран');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(source);
      return;
    }

    if (req.method === 'GET' && path === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1000\n\n');
      const last = Number(req.headers['last-event-id'] ?? url.searchParams.get('last') ?? 0);
      if (Number.isFinite(last)) {
        for (const item of ring) {
          if (item.id > last) res.write(`id: ${item.id}\ndata: ${JSON.stringify(item.event)}\n\n`);
        }
      }
      clients.add({ res });
      req.on('close', () => {
        for (const client of clients) if (client.res === res) clients.delete(client);
      });
      return;
    }


    if (req.method === 'GET' && path === '/catalog') {
      if (!bridge.getCatalog) {
        fail(res, 503, 'bridge_unavailable', 'мост не поддерживает каталог');
        return;
      }
      try {
        sendJson(res, 200, { ok: true, tools: await bridge.getCatalog() });
      } catch (err) {
        fail(res, 502, 'catalog_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/tools') {
      if (!bridge.getCatalog) {
        fail(res, 503, 'bridge_unavailable', 'мост не поддерживает каталог');
        return;
      }
      try {
        const catalog = await bridge.getCatalog();
        sendJson(res, 200, {
          ok: true,
          tools: catalog.map((tool) => ({ name: tool.name, description: tool.description })),
        });
      } catch (err) {
        fail(res, 502, 'catalog_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/inventory') {
      const registry = await getRegistry();
      if (!registry?.inventory) {
        fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
        return;
      }
      try {
        const force = url.searchParams.get('refresh') === '1';
        const inv = await registry.inventory(force);
        const customCount =
          inv.generators.filter((item) => item.isCustom).length +
          inv.effects.filter((item) => item.isCustom).length;
        liveTelemetry.plugins = inv.generators.length + inv.effects.length;
        liveTelemetry.customPlugins = customCount;
        sendJson(res, 200, {
          ok: true,
          generators: inv.generators,
          effects: inv.effects,
          customCount,
          warnings: inv.warnings,
        });
      } catch (err) {
        fail(res, 502, 'inventory_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'POST' && path === '/inventory/refresh') {
      const registry = await getRegistry();
      if (!registry?.inventory) {
        fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
        return;
      }
      try {
        const inv = await registry.inventory(true);
        const customCount =
          inv.generators.filter((item) => item.isCustom).length +
          inv.effects.filter((item) => item.isCustom).length;
        liveTelemetry.plugins = inv.generators.length + inv.effects.length;
        liveTelemetry.customPlugins = customCount;
        sendJson(res, 200, {
          ok: true,
          generators: inv.generators,
          effects: inv.effects,
          customCount,
          warnings: inv.warnings,
        });
      } catch (err) {
        fail(res, 502, 'inventory_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/auth/codex/status') {
      sendJson(res, 200, { ok: true, ...(await getCodexStatus(config.home)) });
      return;
    }

    if (req.method === 'POST' && path === '/auth/codex/start') {
      const body = await readBody(req, true);
      try {
        if (body.importExisting === true) {
          const status = await importFromCodexCli(config.home);
          const current = await settings.read();
          let models: string[] = [];
          try {
            models = await fetchCodexModels(config.home);
            modelsCache = { models, fetchedAt: new Date().toISOString() };
          } catch {
            models = [...CODEX_MODELS];
          }
          const nextModel = models.length > 0 && !models.includes(current.model) ? models[0]! : current.model;
          await settings.write({ authMode: 'codex', model: nextModel });
          sendJson(res, 200, { ok: true, status, models, model: nextModel });
          return;
        }
        const started = await startCodexOAuthLogin(config.home);
        await settings.write({ authMode: 'codex' });
        sendJson(res, 200, { ...started, status: await getCodexStatus(config.home) });
      } catch (err) {
        fail(res, 400, 'codex_auth_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'POST' && path === '/auth/codex/logout') {
      await logoutCodex(config.home);
      const current = await settings.read();
      if (current.authMode === 'codex') {
        await settings.write({ authMode: 'api_key' });
      }
      sendJson(res, 200, { ok: true, ...(await getCodexStatus(config.home)) });
      return;
    }

    if (req.method === 'GET' && path === '/skills') {
      try {
        sendJson(res, 200, { ok: true, skills: await skillStore.list() });
      } catch (err) {
        fail(res, 500, 'skills_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'POST' && path === '/skills/install') {
      const body = await readBody(req);
      const name = asText(body.name) ?? '';
      if (!name.trim()) {
        fail(res, 400, 'skill_name_required', 'имя скилла обязательно');
        return;
      }
      try {
        const skill = await skillStore.install({
          name,
          description: asText(body.description) ?? undefined,
          content: asText(body.content) ?? undefined,
          url: asText(body.url) ?? undefined,
        });
        sendJson(res, 200, { ok: true, skill });
      } catch (err) {
        fail(res, 400, 'skill_install_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const skillRoute = /^\/skills\/([^/]+)$/.exec(path);
    if (skillRoute && req.method === 'DELETE') {
      try {
        await skillStore.remove(decodeURIComponent(skillRoute[1]!));
        sendJson(res, 200, { ok: true });
      } catch (err) {
        fail(res, 400, 'skill_remove_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/styles') {
      try {
        const files = await readdir(stylesDir);
        const styles: unknown[] = [];
        for (const file of files) {
          if (!file.endsWith('.json') || file.startsWith('_')) continue;
          try {
            styles.push(JSON.parse(await readFile(join(stylesDir, file), 'utf8')));
          } catch {
            // A broken profile must not hide the rest.
          }
        }
        sendJson(res, 200, { ok: true, styles });
      } catch (err) {
        fail(res, 500, 'styles_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/audio/live') {
      const rawMs = Number(url.searchParams.get('duration_ms') ?? 380);
      const durationMs = Math.max(150, Math.min(1500, Number.isFinite(rawMs) ? Math.round(rawMs) : 380));
      try {
        const resLive = await bridge.call('live_audio_analyze', { duration_ms: durationMs });
        if (!resLive.ok || resLive.isError) {
          fail(res, 502, 'live_audio_failed', resLive.text || 'live_audio_analyze вернул ошибку');
          return;
        }
        const meter = parseJsonish(resLive.text);
        if (!isRecord(meter) || meter['ok'] !== true) {
          const meterErr = isRecord(meter) && typeof meter['error'] === 'string' ? meter['error'] : null;
          fail(res, 502, 'live_audio_failed', meterErr ?? resLive.text);
          return;
        }
        sendJson(res, 200, { ok: true, meter });
      } catch (err) {
        fail(res, 502, 'live_audio_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'GET' && path === '/chains') {
      await chainStore.load();
      sendJson(res, 200, { ok: true, chains: chainStore.list() });
      return;
    }

    if (req.method === 'POST' && path === '/chains/save') {
      const body = await readBody(req);
      const name = asText(body.name)?.trim() ?? '';
      const target = asText(body.target)?.trim() ?? 'Master';
      const kind = asText(body.kind)?.trim();
      if (!name) {
        fail(res, 400, 'chain_name_required', 'имя цепочки обязательно');
        return;
      }
      const registry = await getRegistry();
      if (!registry) {
        fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
        return;
      }
      const resSave = await executeJournaled(bridge, journal, registry, 'chain_preset', {
        action: 'save',
        name,
        target,
        ...(kind ? { kind } : {}),
      });
      if (!resSave.ok || resSave.isError) {
        fail(res, 400, 'chain_save_failed', resSave.text);
        return;
      }
      sendJson(res, 200, { ok: true, result: resSave.text, chains: chainStore.list() });
      return;
    }

    if (req.method === 'POST' && path === '/chains/apply') {
      const body = await readBody(req);
      const name = asText(body.name)?.trim() ?? '';
      const target = asText(body.target)?.trim() ?? 'Master';
      if (!name) {
        fail(res, 400, 'chain_name_required', 'имя цепочки обязательно');
        return;
      }
      const registry = await getRegistry();
      if (!registry) {
        fail(res, 503, 'tools_unavailable', 'реестр инструментов ещё не собран');
        return;
      }
      const resApply = await executeJournaled(bridge, journal, registry, 'chain_preset', {
        action: 'apply',
        name,
        target,
      });
      if (!resApply.ok || resApply.isError) {
        fail(res, 400, 'chain_apply_failed', resApply.text);
        return;
      }
      sendJson(res, 200, { ok: true, result: resApply.text });
      return;
    }

    const chainRoute = /^\/chains\/([^/]+)$/.exec(path);
    if (chainRoute && req.method === 'DELETE') {
      const id = decodeURIComponent(chainRoute[1]!);
      const deleted = await chainStore.remove(id);
      if (!deleted) {
        fail(res, 404, 'chain_not_found', 'цепочка не найдена');
        return;
      }
      sendJson(res, 200, { ok: true, chains: chainStore.list() });
      return;
    }

    if (path === '/settings' && (req.method === 'GET' || req.method === 'PUT')) {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, settings: await settings.masked() });
        return;
      }
      const body = await readBody(req);
      try {
        sendJson(res, 200, { ok: true, settings: await settings.write(body) });
      } catch (err) {
        fail(res, 400, 'bad_settings', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method === 'POST' && path === '/settings/models') {
      const body = await readBody(req, true);
      await fetchModels(body, res);
      return;
    }

    if (req.method === 'GET' && path === '/models/cached') {
      sendJson(res, 200, {
        ok: true,
        models: modelsCache?.models ?? [],
        fetchedAt: modelsCache?.fetchedAt ?? null,
      });
      return;
    }

    if (req.method === 'GET' && path === '/chats') {
      sendJson(res, 200, {
        ok: true,
        activeChatId: chatStore.activeId(),
        chats: chatStore.list(),
        activeChat: chatStore.active(),
      });
      return;
    }

    if (req.method === 'POST' && path === '/chats') {
      const body = await readBody(req, true);
      const chat = await chatStore.create(asText(body.title) ?? undefined);
      sendJson(res, 200, {
        ok: true,
        activeChatId: chat.id,
        chat,
        chats: chatStore.list(),
      });
      return;
    }

    const selectChatRoute = /^\/chats\/([^/]+)\/select$/.exec(path);
    if (selectChatRoute && req.method === 'POST') {
      const id = decodeURIComponent(selectChatRoute[1]!);
      const chat = await chatStore.select(id);
      if (!chat) {
        fail(res, 404, 'chat_not_found', 'чат не найден');
        return;
      }
      sendJson(res, 200, {
        ok: true,
        activeChatId: chat.id,
        chat,
        chats: chatStore.list(),
      });
      return;
    }

    const deleteChatRoute = /^\/chats\/([^/]+)$/.exec(path);
    if (deleteChatRoute && req.method === 'DELETE') {
      const id = decodeURIComponent(deleteChatRoute[1]!);
      const activeChat = await chatStore.remove(id);
      sendJson(res, 200, {
        ok: true,
        activeChatId: activeChat.id,
        activeChat,
        chats: chatStore.list(),
      });
      return;
    }

    if (req.method === 'GET' && path === '/uploads') {
      sendJson(res, 200, { ok: true, files: uploadStore.list(30) });
      return;
    }

    if (req.method === 'POST' && path === '/uploads') {
      const rawHeaderName = req.headers['x-file-name'];
      let fileName = typeof rawHeaderName === 'string' ? rawHeaderName : 'upload.bin';
      try {
        fileName = decodeURIComponent(fileName);
      } catch {
        // keep raw name if malformed URI encoding
      }
      const mime = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
      const buf = await readBinaryBody(req, 55 * 1024 * 1024);
      try {
        const file = await uploadStore.save({ name: fileName, mime, buffer: buf });
        sendJson(res, 200, { ok: true, file });
      } catch (err) {
        fail(res, 400, 'upload_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const uploadRoute = /^\/uploads\/([^/]+)$/.exec(path);
    if (uploadRoute && req.method === 'GET') {
      const id = decodeURIComponent(uploadRoute[1]!);
      const rec = uploadStore.get(id);
      if (!rec) {
        fail(res, 404, 'upload_not_found', 'файл не найден');
        return;
      }
      try {
        const buf = await uploadStore.readBuffer(id);
        res.statusCode = 200;
        res.setHeader('Content-Type', rec.mime || 'application/octet-stream');
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.end(buf);
      } catch {
        fail(res, 404, 'upload_missing', 'файл не найден на диске');
      }
      return;
    }

    if (req.method === 'POST' && path === '/chat') {
      const body = await readBody(req);
      const attachmentIds = Array.isArray(body.attachments)
        ? body.attachments.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 6)
        : [];
      const rawText = asText(body.text)?.trim() ?? '';
      const text = rawText || (attachmentIds.length > 0 ? 'Проанализируй прикреплённые файлы и помоги с проектом' : '');
      if (!text) {
        fail(res, 400, 'text_required', 'текст запроса обязателен');
        return;
      }
      if (text.length > MAX_CHAT_CHARS) {
        fail(res, 413, 'text_too_long', `не больше ${MAX_CHAT_CHARS} символов`);
        return;
      }
      if (activePlans.size >= 3) {
        fail(res, 429, 'too_many_plans', 'уже выполняются три плана');
        return;
      }
      if (typeof body.chatId === 'string' && body.chatId.trim()) {
        await chatStore.select(body.chatId.trim());
      }
      const chatId = chatStore.activeId();
      const planId = randomUUID();
      const seed =
        typeof body.seed === 'number' && Number.isInteger(body.seed)
          ? body.seed
          : (pinnedSeed ?? randomInt(1, 2 ** 31 - 1));
      const plan: StoredPlan = {
        id: planId,
        prompt: text,
        styleId: typeof body.styleId === 'string' && body.styleId ? body.styleId : activeStyle,
        seed,
        items: [],
        createdAt: new Date().toISOString(),
        destructive: false,
        approving: false,
      };
      plans.set(planId, plan);
      planChats.set(planId, chatId);
      activePlans.add(planId);
      sendJson(res, 202, { ok: true, planId, chatId });
      void handlePlanTurn(planId, plan, text, seed, chatId, attachmentIds);
      return;
    }

    if (req.method === 'POST' && path === '/chat/cancel') {
      const cancelled = activeTurnControllers.size;
      for (const ctrl of activeTurnControllers.values()) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      activeTurnControllers.clear();
      emit({ type: 'notice', text: 'Генерация остановлена.' });
      emit({ type: 'done' });
      sendJson(res, 200, { ok: true, cancelled });
      return;
    }

    const planRoute = /^\/plans\/([^/]+)\/(approve|reject)$/.exec(path);
    if (planRoute && req.method === 'POST') {
      const planId = decodeURIComponent(planRoute[1]!);
      const action = planRoute[2]!;
      const plan = findPlan(res, planId);
      if (!plan) return;
      if (action === 'reject') {
        for (const item of plan.items) if (item.status === 'pending') item.status = 'skipped';
        plans.delete(planId);
        activePlans.delete(planId);
        notice('план отклонён');
        sendJson(res, 200, { ok: true });
        return;
      }
      const body = await readBody(req, true);
      if (plan.approving) {
        fail(res, 409, 'plan_running', 'план уже выполняется');
        return;
      }
      if (plan.items.length === 0) {
        fail(res, 409, 'plan_empty', 'план ещё формируется');
        return;
      }
      if (plan.destructive && body.destructive !== true) {
        fail(res, 409, 'destructive_unconfirmed', 'в плане есть деструктивные шаги: подтвердите destructive=true');
        return;
      }
      sendJson(res, 202, { ok: true, planId });
      void runPlan(plan);
      return;
    }

    const itemRoute = /^\/plans\/([^/]+)\/items\/([^/]+)$/.exec(path);
    if (itemRoute && req.method === 'PATCH') {
      const plan = findPlan(res, decodeURIComponent(itemRoute[1]!));
      if (!plan) return;
      const item = plan.items.find((entry) => entry.id === decodeURIComponent(itemRoute[2]!));
      if (!item) {
        fail(res, 404, 'item_not_found', 'шаг плана не найден');
        return;
      }
      if (item.status !== 'pending') {
        fail(res, 409, 'item_not_pending', 'править можно только ожидающий шаг');
        return;
      }
      const body = await readBody(req);
      if (!isRecord(body.args)) {
        fail(res, 400, 'args_required', 'ожидается объект args');
        return;
      }
      item.args = { ...item.args, ...body.args };
      if (typeof body.title === 'string') item.title = body.title;
      if (body.destructive !== undefined) item.destructive = body.destructive === true;
      plan.destructive = plan.items.some((entry) => entry.destructive);
      sendJson(res, 200, { ok: true, item });
      return;
    }

    if (req.method === 'POST' && path === '/command') {
      const body = await readBody(req);
      await runCommand(body, res);
      return;
    }

    if (req.method === 'POST' && path === '/undo') {
      const body = await readBody(req, true);
      const to = asText(body.to);
      const report = to ? await journal.undoTo(to) : await journal.undoLast();
      notice(`откат: возвращено ${report.reversed.length}, пропущено ${report.skipped.length}`);
      sendJson(res, 200, { ok: true, ...report });
      return;
    }

    fail(res, 404, 'not_found', `нет маршрута ${req.method ?? ''} ${path}`);
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      if (err instanceof HttpError) {
        fail(res, err.status, err.code, err.message);
        return;
      }
      fail(res, 500, 'internal', err instanceof Error ? err.message : String(err));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const port = address.port;
  options.onStatus?.(statusPayload());

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try {
        client.res.write(': hb\n\n');
      } catch {
        clients.delete(client);
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const api: AgentServer = {
    port,
    url: `http://${config.host}:${port}`,
    broadcast(event) {
      emit(event);
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const client of clients) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      clients.clear();
      const done = Promise.withResolvers<void>();
      server.close(() => done.resolve());
      await done.promise;
      try {
        await journal.flush();
      } catch {
        // journal already closed
      }
    },
  };

  return api;
}
