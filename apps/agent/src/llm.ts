// LLM loop: OpenAI-compatible streaming, strict plan JSON, validation against
// the catalog/domain schemas, deterministic seeds and a sequential apply loop.
// Settings come from %LOCALAPPDATA%\flai\settings.json with env overrides.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  BridgeStatus,
  ChatEvent,
  Plan,
  PlanItem,
  StyleProfile,
  ToolDescriptor,
  ToolResult,
} from '../../../shared/protocol.ts';
import { CODEX_RESPONSES_URL, getCodexCredentials } from './codex-auth.ts';
import type { AuthMode, ReasoningEffort, TemperatureMode } from './config.ts';
import type { SkillStore } from './skills.ts';
import { validateToolCall } from './tools.ts';
import type { ToolRegistry } from './tools.ts';
import { buildRepairPrompt, buildSystemPrompt, type PromptInventory } from './prompt.ts';
import { loadStyles, matchStyleIntent } from './styles.ts';
import type { StyleStore } from './styles.ts';

const MAX_PLAN_ITEMS = 40;
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TEMPERATURE = 0.7;
const STREAM_TIMEOUT_MS = 120_000;
const CHUNK_IDLE_MS = 45_000;

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class LlmError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
  }
}

export interface LlmSettings {
  authMode?: AuthMode;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  temperatureMode?: TemperatureMode;
  reasoningEffort?: ReasoningEffort;
}

import type { PromptAttachmentContext } from './uploads.ts';

export interface PlanTurnInput {
  text: string;
  styleId?: string | null;
  seed?: number;
  catalog?: ToolDescriptor[];
  status?: BridgeStatus;
  context?: string;
  history?: Plan[];
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  attachments?: PromptAttachmentContext[];
}

export interface PlanDeps {
  registry?: ToolRegistry;
  bridge?: { call(name: string, args?: Record<string, unknown>): Promise<ToolResult> };
  styles?: StyleStore;
  skills?: SkillStore;
  settings?: LlmSettings;
  inventory?: PromptInventory | null;
  snapshot?: string | null;
  home?: string;
  signal?: AbortSignal;
}

export interface ApplyDeps {
  registry: ToolRegistry;
  snapshot?: (planId: string) => Promise<void>;
  confirmDestructive?: (items: PlanItem[]) => boolean | Promise<boolean>;
  onEvent?: (event: ChatEvent) => void;
  onJournal?: (tool: string, result: ToolResult) => void;
}

interface ParsedItem {
  id: string;
  title: string;
  tool: string;
  args: Record<string, unknown>;
  destructive: boolean;
}

export interface ParsedPlan {
  reply: string;
  goal: string;
  styleId: string | null;
  seed: number | null;
  continue?: boolean;
  items: ParsedItem[];
  errors: string[];
  warnings: string[];
}

// ─── settings ────────────────────────────────────────────────────────────────

function flaiHomeDir(override?: string): string {
  if (override?.trim()) return override.trim();
  const home = process.env.FLAI_HOME?.trim();
  if (home) return home;
  const local = process.env.LOCALAPPDATA?.trim();
  return join(local || join(homedir(), 'AppData', 'Local'), 'flai');
}

function settingsPath(): string {
  return join(flaiHomeDir(), 'settings.json');
}

function normalizeBase(value: string): string {
  return value.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
}

/** Read settings; env wins. Throws llm_not_configured when credentials are absent. */
export async function loadLlmSettings(overrides: Partial<LlmSettings> = {}): Promise<LlmSettings> {
  let file: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(await readFile(settingsPath(), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) file = raw as Record<string, unknown>;
  } catch {
    // no settings file yet — env may still configure everything
  }
  const pick = (envName: string, fileKey: string, fallback: string): string => {
    const env = process.env[envName]?.trim();
    if (env) return env;
    const stored = file[fileKey];
    return typeof stored === 'string' && stored.trim() ? stored.trim() : fallback;
  };
  const rawMode = overrides.authMode ?? (pick('FLAI_AUTH_MODE', 'authMode', 'api_key') as AuthMode);
  const authMode: AuthMode = rawMode === 'codex' ? 'codex' : 'api_key';
  const baseUrl = normalizeBase(overrides.baseUrl ?? pick('OPENAI_BASE_URL', 'baseUrl', DEFAULT_BASE_URL));
  const apiKey = overrides.apiKey ?? pick('OPENAI_API_KEY', 'apiKey', '');
  let model = overrides.model ?? pick('FLAI_MODEL', 'model', authMode === 'codex' ? 'gpt-5.2-codex' : DEFAULT_MODEL);
  if (authMode === 'codex' && model === DEFAULT_MODEL) model = 'gpt-5.2-codex';
  const rawTemp = Number(overrides.temperature ?? process.env.FLAI_TEMPERATURE ?? file['temperature']);
  const temperature = Number.isFinite(rawTemp) ? Math.min(2, Math.max(0, rawTemp)) : DEFAULT_TEMPERATURE;
  const rawTempMode = overrides.temperatureMode ?? (pick('FLAI_TEMPERATURE_MODE', 'temperatureMode', 'auto') as TemperatureMode);
  const temperatureMode: TemperatureMode = rawTempMode === 'manual' ? 'manual' : 'auto';
  const rawReasoning = overrides.reasoningEffort ?? (pick('FLAI_REASONING_EFFORT', 'reasoningEffort', 'auto') as ReasoningEffort);
  const reasoningEffort: ReasoningEffort =
    rawReasoning === 'low' || rawReasoning === 'medium' || rawReasoning === 'high' || rawReasoning === 'max'
      ? rawReasoning
      : 'auto';
  if (authMode === 'api_key' && !apiKey) {
    throw new LlmError(
      'llm_not_configured',
      'LLM не настроена: задай apiKey или выбери вход через OpenAI Codex в Настройках.',
    );
  }
  return { authMode, baseUrl, apiKey, model, temperature, temperatureMode, reasoningEffort };
}

function codexReasoningEffort(effort?: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' | null {
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  if (effort === 'max') return 'xhigh';
  return null;
}

function chatReasoningEffort(effort?: ReasoningEffort): 'low' | 'medium' | 'high' | null {
  if (effort === 'low' || effort === 'medium') return effort;
  if (effort === 'high' || effort === 'max') return 'high';
  return null;
}

export function resolveTemperature(
  settings: Pick<LlmSettings, 'temperature' | 'temperatureMode'>,
  promptText: string,
): number {
  if (settings.temperatureMode === 'manual') return settings.temperature;
  const text = promptText.trim();
  const isComposing =
    /бит|мелод|аккорд|мотив|сочин|гармон|парти[юя]|драм|в стиле|вариант|beat|melod|chord|drum|compose|write/i.test(text);
  const isTechnical =
    /свед|микс|микшер|громк|панорам|роутинг|шин|аудит|плагин|ручк|параметр|откат|тише|громче|убавь|прибавь|подключи|eq|эквал|компресс|mix|route|audit|volume|pan|plugin|tweak|undo|db|\?$/i.test(
      text,
    );
  if (isComposing) return 0.85;
  if (isTechnical) return 0.25;
  return 0.65;
}

// ─── streaming ───────────────────────────────────────────────────────────────

interface ChatImagePart {
  name: string;
  mime: string;
  dataUrl: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  images?: ChatImagePart[];
}

async function* streamCodexResponses(
  settings: LlmSettings,
  messages: ChatMessage[],
  home: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  let creds;
  try {
    creds = await getCodexCredentials(home);
  } catch (err) {
    throw new LlmError('codex_not_connected', err instanceof Error ? err.message : String(err));
  }
  const instructions = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const input = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role,
      content: [
        { type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content },
        ...(m.role === 'user' && m.images?.length
          ? m.images.map((img) => ({ type: 'input_image', image_url: img.dataUrl }))
          : []),
      ],
    }));

  const idleController = new AbortController();
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      idleController.abort();
    }, CHUNK_IDLE_MS);
  };
  const timeout = AbortSignal.timeout(STREAM_TIMEOUT_MS);
  const combined = signal
    ? AbortSignal.any([signal, timeout, idleController.signal])
    : AbortSignal.any([timeout, idleController.signal]);
  resetIdle();
  const initialEffort = codexReasoningEffort(settings.reasoningEffort);
  const doCodexFetch = (effort: 'low' | 'medium' | 'high' | 'xhigh' | null): Promise<Response> =>
    fetch(CODEX_RESPONSES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'OpenAI-Beta': 'responses=experimental',
        originator: 'codex_cli_rs',
        ...(creds.accountId ? { 'ChatGPT-Account-Id': creds.accountId } : {}),
      },
      body: JSON.stringify({
        model: settings.model || 'gpt-5.2-codex',
        instructions,
        input,
        ...(effort ? { reasoning: { effort } } : {}),
        store: false,
        stream: true,
      }),
      signal: combined,
    });
  let response: Response;
  try {
    response = await doCodexFetch(initialEffort);
    if (response.status === 400 && initialEffort) {
      const errBody = (await response.text().catch(() => '')).toLowerCase();
      if (/reasoning|effort|xhigh|unsupported|unknown/.test(errBody)) {
        if (initialEffort === 'xhigh') {
          response = await doCodexFetch('high');
          if (response.status === 400) {
            const err2 = (await response.text().catch(() => '')).toLowerCase();
            if (/reasoning|effort|unsupported|unknown/.test(err2)) {
              response = await doCodexFetch(null);
            } else {
              throw new LlmError('llm_http', `Codex вернул HTTP 400${err2 ? `: ${err2.slice(0, 400)}` : ''}`);
            }
          }
        } else {
          response = await doCodexFetch(null);
        }
      } else {
        throw new LlmError('llm_http', `Codex вернул HTTP 400${errBody ? `: ${errBody.slice(0, 400)}` : ''}`);
      }
    }
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimedOut || timeout.aborted) {
      throw new LlmError('llm_timeout', 'LLM не отвечает слишком долго (таймаут). Попробуй ещё раз или выбери более быструю модель.');
    }
    if (err instanceof LlmError) throw err;
    throw new LlmError('llm_unreachable', `Codex недоступен: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (response.status === 401 || response.status === 403) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new LlmError('codex_unauthorized', 'Токен OpenAI Codex отклонён (401/403) — войди заново в Настройках.');
  }
  if (!response.ok) {
    if (idleTimer) clearTimeout(idleTimer);
    const detail = (await response.text().catch(() => '')).slice(0, 400);
    throw new LlmError('llm_http', `Codex вернул HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  if (!response.body) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new LlmError('llm_empty', 'Codex вернул пустой поток.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let emittedDelta = false;
  try {
    for (;;) {
      resetIdle();
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.search(/\r?\n/);
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(buffer[index] === '\r' ? index + 2 : index + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          const payload = safeJson(data) as Record<string, unknown> | null;
          if (!payload) continue;
          const type = payload['type'];
          if (type === 'response.output_text.delta' && typeof payload['delta'] === 'string' && payload['delta']) {
            emittedDelta = true;
            yield payload['delta'];
          } else if (type === 'response.completed' && !emittedDelta) {
            const resp = payload['response'] as { output?: Array<{ content?: Array<{ text?: string }> }> } | undefined;
            const fullText = resp?.output?.flatMap((o) => o.content ?? []).map((c) => c.text ?? '').join('') ?? '';
            if (fullText) yield fullText;
          } else if (type === 'response.failed' || type === 'error') {
            const errObj = payload['error'] as { message?: string } | undefined;
            throw new LlmError('llm_http', errObj?.message || 'Ошибка ответа Codex');
          }
        }
        index = buffer.search(/\r?\n/);
      }
    }
  } catch (err) {
    if (idleTimedOut || timeout.aborted) {
      throw new LlmError('llm_timeout', 'LLM не отвечает слишком долго (таймаут). Попробуй ещё раз или выбери более быструю модель.');
    }
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    reader.releaseLock();
  }
}

function toOpenAiMessages(messages: ChatMessage[], allowImages: boolean): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (allowImages && m.role === 'user' && m.images?.length) {
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

async function* streamChat(
  settings: LlmSettings,
  messages: ChatMessage[],
  home: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (settings.authMode === 'codex') {
    yield* streamCodexResponses(settings, messages, home, signal);
    return;
  }
  const idleController = new AbortController();
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      idleController.abort();
    }, CHUNK_IDLE_MS);
  };
  const timeout = AbortSignal.timeout(STREAM_TIMEOUT_MS);
  const combined = signal
    ? AbortSignal.any([signal, timeout, idleController.signal])
    : AbortSignal.any([timeout, idleController.signal]);
  resetIdle();
  const hasImages = messages.some((m) => Boolean(m.images?.length));
  const initialEffort = chatReasoningEffort(settings.reasoningEffort);
  const doFetch = (allowImages: boolean, includeReasoning: boolean): Promise<Response> =>
    fetch(`${settings.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: settings.model,
        messages: toOpenAiMessages(messages, allowImages),
        temperature: settings.temperature,
        ...(includeReasoning && initialEffort ? { reasoning_effort: initialEffort } : {}),
        stream: true,
      }),
      signal: combined,
    });
  let response: Response;
  try {
    let allowImages = true;
    let includeReasoning = Boolean(initialEffort);
    response = await doFetch(allowImages, includeReasoning);
    for (let retry = 0; retry < 2 && response.status === 400 && (hasImages && allowImages || includeReasoning); retry += 1) {
      const errBody = (await response.text().catch(() => '')).toLowerCase();
      if (includeReasoning && /reasoning|effort|unrecognized|unknown|extra_forbidden/.test(errBody)) {
        includeReasoning = false;
        response = await doFetch(allowImages, includeReasoning);
      } else if (allowImages && hasImages && /image|vision|content|multimodal|array/.test(errBody)) {
        allowImages = false;
        response = await doFetch(allowImages, includeReasoning);
      } else {
        throw new LlmError('llm_http', `LLM вернула HTTP 400${errBody ? `: ${errBody.slice(0, 400)}` : ''}`);
      }
    }
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimedOut || timeout.aborted) {
      throw new LlmError('llm_timeout', 'LLM не отвечает слишком долго (таймаут). Попробуй ещё раз или выбери более быструю модель.');
    }
    if (err instanceof LlmError) throw err;
    throw new LlmError('llm_unreachable', `LLM недоступна: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (response.status === 401 || response.status === 403) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new LlmError('llm_unauthorized', 'LLM отклонила ключ API (401/403).');
  }
  if (!response.ok) {
    if (idleTimer) clearTimeout(idleTimer);
    const detail = (await response.text().catch(() => '')).slice(0, 400);
    throw new LlmError('llm_http', `LLM вернула HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  if (!response.body) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new LlmError('llm_empty', 'LLM вернула пустой поток.');
  }

  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('text/event-stream')) {
    try {
      const raw = await response.text();
      const parsed = safeJson(raw) as { choices?: Array<{ message?: { content?: string } }> } | null;
      const content = parsed?.choices?.[0]?.message?.content;
      if (typeof content === 'string') yield content;
      return;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      resetIdle();
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.search(/\r?\n/);
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(buffer[index] === '\r' ? index + 2 : index + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          const payload = safeJson(data) as { choices?: Array<{ delta?: { content?: string } }> } | null;
          const token = payload?.choices?.[0]?.delta?.content;
          if (typeof token === 'string' && token) yield token;
        }
        index = buffer.search(/\r?\n/);
      }
    }
  } catch (err) {
    if (idleTimedOut || timeout.aborted) {
      throw new LlmError('llm_timeout', 'LLM не отвечает слишком долго (таймаут). Попробуй ещё раз или выбери более быструю модель.');
    }
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    reader.releaseLock();
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ─── plan JSON extraction / repair ───────────────────────────────────────────

function stripFences(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  return fenced?.[1] ?? text;
}

function collectBalancedObjects(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const start = source.indexOf('{', i);
    if (start === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    for (let j = start; j < source.length; j += 1) {
      const char = source[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          closedAt = j;
          break;
        }
      }
    }
    if (closedAt !== -1) {
      out.push(source.slice(start, closedAt + 1));
      i = closedAt + 1;
    } else {
      const tail = source.slice(start);
      if (/"(?:items|reply)"\s*:/.test(tail)) {
        out.push(tail);
      }
      break;
    }
  }
  return out;
}

/** Picks best plan {...} JSON object with string awareness; null when absent. */
export function extractPlanJson(text: string): string | null {
  const tryPick = (source: string): string | null => {
    const candidates = collectBalancedObjects(source);
    if (candidates.length === 0) return null;
    for (const c of candidates) {
      const obj = safeJson(c) ?? safeJson(repairJson(c));
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && ('items' in obj || 'reply' in obj)) {
        return c;
      }
    }
    for (const c of candidates) {
      if (/"(?:items|reply)"\s*:/.test(c)) return c;
    }
    return candidates[0] ?? null;
  };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) {
    const hit = tryPick(fenced[1]);
    if (hit) return hit;
  }
  return tryPick(stripFences(text)) ?? tryPick(text);
}

function repairJson(text: string): string {
  const pre = text
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'");
  let out = '';
  let inString = false;
  let escaped = false;
  const stack: Array<'{' | '['> = [];

  for (let i = 0; i < pre.length; i += 1) {
    const ch = pre[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch.charCodeAt(0) < 0x20) continue;
      out += ch;
      continue;
    }

    if (ch === '/' && pre[i + 1] === '/') {
      while (i < pre.length && pre[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && pre[i + 1] === '*') {
      const end = pre.indexOf('*/', i + 2);
      i = end === -1 ? pre.length : end + 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
      out += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.length > 0 && ((ch === '}' && stack[stack.length - 1] === '{') || (ch === ']' && stack[stack.length - 1] === '['))) {
        stack.pop();
      }
      out += ch;
      continue;
    }
    if (ch.charCodeAt(0) < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') continue;
    out += ch;
  }

  if (inString) {
    if (escaped) out += '\\';
    out += '"';
  }
  out = out.replace(/,\s*([}\]])/g, '$1').replace(/}\s*,\s*{/g, '},{').replace(/,\s*$/, '');
  while (stack.length > 0) {
    const open = stack.pop();
    out += open === '{' ? '}' : ']';
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** Parse + validate a planner answer. Never throws. */
export function parsePlan(raw: string, catalog: ToolDescriptor[]): ParsedPlan {
  const result: ParsedPlan = { reply: '', goal: '', styleId: null, seed: null, items: [], errors: [], warnings: [] };
  const candidate = extractPlanJson(raw);
  if (!candidate) {
    result.errors.push('в ответе нет JSON-объекта плана');
    return result;
  }
  let parsed: unknown = safeJson(candidate);
  if (!parsed) {
    parsed = safeJson(repairJson(candidate));
    if (parsed) result.warnings.push('JSON пришлось починить (кавычки/запятые/переносы)');
  }
  const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  if (!record) {
    const replyMatch = /"reply"\s*:\s*"((?:\\.|[^"\\]){4,2000})/.exec(candidate);
    if (replyMatch?.[1]) {
      result.reply = replyMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
      result.warnings.push('JSON не удалось разобрать полностью, извлечён reply');
      return result;
    }
    result.errors.push('JSON плана не разобран');
    return result;
  }
  if (typeof record['reply'] === 'string') result.reply = record['reply'].trim().slice(0, 4000);
  if (typeof record['goal'] === 'string') result.goal = record['goal'].slice(0, 1000);
  if (record['styleId'] === null || typeof record['styleId'] === 'string') result.styleId = record['styleId'] as string | null;
  if (record['continue'] === true) result.continue = true;
  const seed = Number(record['seed']);
  if (Number.isFinite(seed) && Number.isInteger(seed) && seed >= 0) result.seed = seed;
  const items = Array.isArray(record['items']) ? record['items'] : [];
  if (items.length === 0 && !result.reply) result.errors.push('items пуст');
  if (items.length > MAX_PLAN_ITEMS) result.warnings.push(`шагов ${items.length}, взяты первые ${MAX_PLAN_ITEMS}`);
  items.slice(0, MAX_PLAN_ITEMS).forEach((entry, index) => {
    const path = `items[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      result.errors.push(`${path}: ожидается объект`);
      return;
    }
    const item = entry as Record<string, unknown>;
    const tool = typeof item['tool'] === 'string' ? item['tool'].trim() : '';
    if (!tool) {
      result.errors.push(`${path}: нет tool`);
      return;
    }
    const args = item['args'] === undefined ? {} : item['args'];
    const argsErrors = validateToolCall(tool, args, catalog);
    if (argsErrors.length > 0) {
      for (const error of argsErrors) result.errors.push(`${path}: ${error}`);
      return;
    }
    result.items.push({
      id: `i${index + 1}`,
      title: typeof item['title'] === 'string' && item['title'].trim() ? item['title'].trim().slice(0, 300) : tool,
      tool,
      args: args as Record<string, unknown>,
      destructive: item['destructive'] === true,
    });
  });
  return result;
}

function toPlan(input: PlanTurnInput, parsed: ParsedPlan, seed: number, styleId: string | null): Plan {
  return {
    id: randomUUID(),
    prompt: input.text.slice(0, 20_000),
    styleId,
    seed,
    createdAt: new Date().toISOString(),
    ...(parsed.goal ? { goal: parsed.goal } : {}),
    ...(parsed.reply ? { reply: parsed.reply } : {}),
    ...(parsed.continue ? { continue: true } : {}),
    items: parsed.items.map((item) => ({
      id: item.id,
      title: item.title,
      tool: item.tool,
      args: item.args,
      destructive: item.destructive,
      status: 'pending',
    })),
  };
}

function stableSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface Tweaks {
  harder: boolean;
  softer: boolean;
  moreAir: boolean;
  darker: boolean;
  variantB: boolean;
}

function detectTweaks(text: string): Tweaks {
  const lower = text.toLowerCase();
  return {
    harder: /жёстч|жестч|harder|агрессив/.test(lower),
    softer: /мягч|softer|тише/.test(lower),
    moreAir: /воздух|air/.test(lower),
    darker: /темн|darker/.test(lower),
    variantB: /вариант\s*b|variant\s*b|другой\s+бит|another\s+beat/.test(lower),
  };
}

function styleStore(deps: PlanDeps): StyleStore | null {
  if (deps.styles) return deps.styles;
  try {
    return loadStyles(process.env.FLAI_STYLES_DIR?.trim() || join(process.cwd(), 'styles'));
  } catch {
    return null;
  }
}

function resolveStyle(store: StyleStore | null, styleId: string | null, tweaks: Tweaks): StyleProfile | null {
  if (!styleId || !store) return null;
  try {
    if (tweaks.harder || tweaks.softer || tweaks.moreAir || tweaks.darker) {
      return store.cloneWithTweaks(styleId, {
        harder: tweaks.harder,
        softer: tweaks.softer,
        more_air: tweaks.moreAir,
        darker: tweaks.darker,
      });
    }
    return store.get(styleId);
  } catch {
    return null;
  }
}

function summarizeTimeline(clipsRes: string | null): string | null {
  if (!clipsRes) return null;
  const brace = clipsRes.indexOf('{');
  const parsed = safeJson(brace >= 0 ? clipsRes.slice(brace) : clipsRes) as Record<string, unknown> | null;
  const rawClips = parsed && Array.isArray(parsed['clips']) ? (parsed['clips'] as unknown[]) : null;
  if (!rawClips) return null;
  if (rawClips.length === 0) {
    return '[Timeline Summary]\nКлипов в Playlist: 0 | Текущая длина: 0 такт. (следующий свободный такт: 1)';
  }
  let maxEnd = 1;
  const rows: string[] = [];
  for (const item of rawClips) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const pos = Math.max(1, Number(r['position_bars'] ?? 1));
    const len = Math.max(0.25, Number(r['length_bars'] ?? 4));
    const track = Math.max(1, Number(r['track'] ?? 1));
    const label = typeof r['name'] === 'string' && r['name'].trim() ? r['name'].trim() : String(r['kind'] ?? 'clip');
    const end = Math.ceil(pos + len);
    if (end > maxEnd) maxEnd = end;
    if (rows.length < 12) {
      rows.push(`Tr${track} @${pos}+${len}b: ${label}`);
    }
  }
  const totalBars = Math.max(0, maxEnd - 1);
  return [
    '[Timeline Summary]',
    `Клипов в Playlist: ${rawClips.length} | Текущая длина: ${totalBars} такт. (заканчивается на такте ${maxEnd}, следующий свободный такт: ${maxEnd})`,
    rows.length > 0 ? `Секции/клипы: ${rows.join(' | ')}${rawClips.length > 12 ? ` (+${rawClips.length - 12})` : ''}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function readSnapshot(deps: PlanDeps, catalog: ToolDescriptor[] = []): Promise<string | null> {
  if (deps.snapshot) return deps.snapshot.slice(0, 12_000);
  if (!deps.registry) return null;
  try {
    const reg = deps.registry;
    const live = new Set(catalog.map((t) => t.name));
    const safeExec = async (tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<string | null> => {
      try {
        const res = await withTimeout(reg.execute(tool, args), timeoutMs, null);
        return res && res.ok && res.text.trim() ? res.text.trim() : null;
      } catch {
        return null;
      }
    };

    const [snapRes, clipsRes, patsRes, filesRes, winsRes] = await Promise.all([
      safeExec('project_snapshot', { dry_run: true }, 5_000),
      live.has('playlist_clips_list') ? safeExec('playlist_clips_list', {}, 3_500) : Promise.resolve(null),
      live.has('pattern_list') ? safeExec('pattern_list', {}, 3_500) : Promise.resolve(null),
      safeExec('files_list', {}, 2_500),
      live.has('fl_windows_list') ? safeExec('fl_windows_list', {}, 2_500) : Promise.resolve(null),
    ]);
    if (!snapRes && !clipsRes && !patsRes) return null;

    const start = snapRes ? snapRes.search(/\n\s*\{/) : -1;
    const base = snapRes ? (start === -1 ? snapRes : snapRes.slice(start)).slice(0, 6_500) : '';
    const timelineSummary = summarizeTimeline(clipsRes);
    const extras: string[] = [];
    if (timelineSummary) extras.push(timelineSummary);
    if (patsRes) extras.push(`[Patterns]\n${patsRes.slice(0, 1200)}`);
    if (clipsRes) extras.push(`[Playlist Clips]\n${clipsRes.slice(0, 1800)}`);
    if (filesRes) extras.push(`[Uploaded Files]\n${filesRes.slice(0, 1200)}`);
    if (winsRes) extras.push(`[Open FL Windows]\n${winsRes.slice(0, 1000)}`);
    return [timelineSummary, base, ...extras.filter((e) => e !== timelineSummary)]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 12_000);
  } catch {
    return null;
  }
}

async function readInventory(deps: PlanDeps): Promise<PromptInventory | null> {
  if (deps.inventory) return deps.inventory;
  if (!deps.registry) return null;
  try {
    const result = await withTimeout(deps.registry.execute('instrument_inventory', {}), 3_000, null);
    if (!result || !result.ok) return null;
    const start = result.text.search(/\n\s*\{/);
    if (start === -1) return null;
    const parsed = safeJson(result.text.slice(start)) as PromptInventory | null;
    return parsed && Array.isArray(parsed.generators) && Array.isArray(parsed.effects) ? parsed : null;
  } catch {
    return null;
  }
}

async function* streamPlan(
  settings: LlmSettings,
  messages: ChatMessage[],
  catalog: ToolDescriptor[],
  home: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<ChatEvent, { text: string; parsed: ParsedPlan }> {
  yield { type: 'thinking', text: 'Анализирую проект и составляю план…' };
  let text = '';
  for await (const token of streamChat(settings, messages, home, signal)) {
    text += token;
  }
  let parsed = parsePlan(text, catalog);
  if (parsed.errors.length === 0) return { text, parsed };
  yield { type: 'thinking', text: 'Проверяю и уточняю аргументы…' };
  const repairMessages: ChatMessage[] = [
    ...messages,
    { role: 'assistant', content: text.slice(0, 16_000) },
    { role: 'user', content: buildRepairPrompt(parsed.errors, text) },
  ];
  text = '';
  for await (const token of streamChat(settings, repairMessages, home, signal)) {
    text += token;
  }
  parsed = parsePlan(text, catalog);
  return { text, parsed };
}

/**
 * Plan one user turn. Emits thinking/message/plan events. Missing model config
 * yields error code llm_not_configured (never a random beat).
 */
export async function* planTurn(input: PlanTurnInput, deps: PlanDeps = {}): AsyncGenerator<ChatEvent, void, unknown> {
  const catalog = Array.isArray(input.catalog) ? input.catalog : [];
  const text = String(input.text ?? '').trim();
  if (!text) {
    yield { type: 'error', code: 'empty_prompt', text: 'пустой запрос' };
    yield { type: 'done' };
    return;
  }
  try {
    const home = flaiHomeDir(deps.home);
    const settings = deps.settings ?? (await loadLlmSettings());
    const tweaks = detectTweaks(text);
    const seed = Number.isInteger(input.seed) && (input.seed as number) >= 0
      ? (input.seed as number)
      : tweaks.variantB
        ? Math.imul((stableSeed(text) ^ 0x9e3779b9) >>> 0, 1664525) >>> 0
        : stableSeed(text);
    const store = styleStore(deps);
    const matchedIntent = store ? matchStyleIntent(text, store) : null;
    const priorStyleId =
      matchedIntent ?? input.styleId ?? [...(input.history ?? [])].reverse().find((plan) => plan.styleId)?.styleId ?? null;
    const style = resolveStyle(store, priorStyleId, tweaks);
    const styleId = style?.id ?? priorStyleId;
    const styles = store?.list().map(({ id, name, bpm }) => ({ id, name, bpm })) ?? [];
    yield { type: 'thinking', text: 'Читаю проект FL Studio…' };
    const [snapshot, inventory, skillsList] = await Promise.all([
      readSnapshot(deps, catalog),
      readInventory(deps),
      deps.skills ? deps.skills.list().catch(() => []) : Promise.resolve([]),
    ]);
    if (deps.signal?.aborted) {
      yield { type: 'done' };
      return;
    }
    const history = (input.history ?? [])
      .slice(-3)
      .map((plan) => `- ${plan.createdAt}: ${plan.prompt.slice(0, 160)} (${plan.items.length} шаг., ${plan.items.filter((i) => i.status === 'done').length} готово)`)
      .join('\n');
    const system = buildSystemPrompt({
      catalog,
      inventory,
      style,
      styles,
      skills: skillsList.map((s) => ({ name: s.name, description: s.description, source: s.source })),
      snapshot,
      status: input.status ?? null,
      context: [input.context ?? '', history ? `Прошлые планы:\n${history}` : ''].filter(Boolean).join('\n'),
      goal: text,
    });
    const recentChat: ChatMessage[] = (input.messages ?? [])
      .slice(-16)
      .filter((msg) => msg.content.trim().length > 0)
      .map((msg) => ({ role: msg.role, content: msg.content.slice(0, 2000) }));
    const lastPrior = recentChat.at(-1);
    if (lastPrior && lastPrior.role === 'user' && lastPrior.content.trim() === text) {
      recentChat.pop();
    }

    const attachments = Array.isArray(input.attachments) ? input.attachments : [];
    const attachmentLines = attachments.map((att) => {
      const details = [
        `- [${att.kind}] "${att.name}" (file_id: ${att.id}) — ${att.summary}`,
        att.flBrowserPath ? `  FL Browser: ${att.flBrowserPath}` : '',
        att.textPreview ? `  Содержимое:\n${att.textPreview.slice(0, 4000)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return details;
    });
    const userContent =
      attachmentLines.length > 0
        ? `${text}\n\n[Прикреплённые файлы]\n${attachmentLines.join('\n')}`
        : text;
    const images: ChatImagePart[] = attachments
      .filter((a) => a.kind === 'image' && typeof a.imageDataUrl === 'string' && a.imageDataUrl.length > 0)
      .slice(0, 4)
      .map((a) => ({ name: a.name, mime: 'image/png', dataUrl: a.imageDataUrl! }));

    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      ...recentChat,
      { role: 'user', content: userContent, ...(images.length > 0 ? { images } : {}) },
    ];
    const effectiveSettings: LlmSettings = {
      ...settings,
      temperature: resolveTemperature(settings, text),
    };
    const attempt = streamPlan(effectiveSettings, messages, catalog, home, deps.signal);
    let step = await attempt.next();
    while (!step.done) {
      yield step.value;
      step = await attempt.next();
    }
    const { parsed } = step.value;
    if (parsed.errors.length > 0) {
      yield {
        type: 'notice',
        text: `После повтора остались ошибки: ${parsed.errors.slice(0, 6).join('; ')}. Беру валидные шаги.`,
      };
    }
    if (parsed.items.length === 0) {
      if (parsed.reply) {
        yield { type: 'message', text: parsed.reply };
        yield { type: 'done' };
        return;
      }
      yield { type: 'error', code: 'plan_invalid', text: `план не собран: ${parsed.errors.slice(0, 6).join('; ')}` };
      yield { type: 'done' };
      return;
    }
    const spoken = parsed.reply || parsed.goal;
    if (spoken) {
      yield { type: 'message', text: spoken };
    }
    const plan = toPlan(input, parsed, seed, parsed.styleId ?? styleId);
    yield { type: 'plan', plan };
    yield { type: 'done' };
  } catch (err) {
    if (deps.signal?.aborted) {
      yield { type: 'done' };
      return;
    }
    if (err instanceof LlmError) {
      yield { type: 'error', code: err.code, text: err.message };
    } else {
      const message = err instanceof Error ? err.message : String(err);
      yield { type: 'error', code: 'llm_failed', text: message };
    }
    yield { type: 'done' };
  }
}

/**
 * Execute an approved plan sequentially through the registry. Applies at most
 * 40 items, snapshots before destructive work, stops on the first failure.
 * Registry entries carry __planId; the optional journal callback sees results.
 */
export async function applyPlan(plan: Plan, deps: ApplyDeps): Promise<Plan> {
  const items = plan.items.slice(0, MAX_PLAN_ITEMS);
  for (const extra of plan.items.slice(MAX_PLAN_ITEMS)) extra.status = 'skipped';
  if (plan.items.length > MAX_PLAN_ITEMS) {
    deps.onEvent?.({ type: 'notice', text: `лимит ${MAX_PLAN_ITEMS} шагов: лишние пропущены` });
  }
  const destructive = items.filter((item) => item.destructive && item.status === 'pending');
  if (destructive.length > 0 && deps.confirmDestructive) {
    const allowed = await deps.confirmDestructive(destructive);
    if (!allowed) {
      for (const item of destructive) item.status = 'skipped';
      deps.onEvent?.({ type: 'notice', text: `деструктивные шаги пропущены: ${destructive.map((item) => item.title).join(', ')}` });
    }
  }
  const runnable = items.filter((item) => item.status === 'pending');
  if (runnable.some((item) => item.destructive) && deps.snapshot) {
    try {
      await deps.snapshot(plan.id);
    } catch (err) {
      deps.onEvent?.({ type: 'error', code: 'snapshot_failed', text: err instanceof Error ? err.message : String(err) });
      for (const item of runnable) item.status = 'skipped';
      return plan;
    }
  }
  for (let index = 0; index < runnable.length; index += 1) {
    const item = runnable[index]!;
    item.status = 'running';
    deps.onEvent?.({ type: 'tool', itemId: item.id, status: 'running' });
    let result: ToolResult;
    try {
      result = await deps.registry.execute(item.tool, { ...item.args, __planId: plan.id });
    } catch (err) {
      result = { ok: false, text: err instanceof Error ? err.message : String(err), isError: true };
    }
    deps.onJournal?.(item.tool, result);
    if (result.ok && !result.isError) {
      item.status = 'done';
      deps.onEvent?.({ type: 'tool', itemId: item.id, status: 'done', text: result.text });
      continue;
    }
    item.status = 'failed';
    item.error = result.text;
    deps.onEvent?.({ type: 'tool', itemId: item.id, status: 'failed', text: result.text });
    for (const rest of runnable.slice(index + 1)) rest.status = 'skipped';
    deps.onEvent?.({ type: 'error', code: 'tool_failed', text: `шаг «${item.title}» не выполнен: ${result.text}` });
    return plan;
  }
  return plan;
}
