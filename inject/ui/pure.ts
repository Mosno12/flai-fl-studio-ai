// Pure helpers for the injected UI. No DOM, no network: unit-testable in node.
export interface UiCfg {
  port: number;
  token: string;
  version: string;
}

export interface SlashCommand {
  name: string;
  hint: string;
  usage: string;
}

export type ArgsParse =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Escape text for safe use inside innerHTML. */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (ch) => ESCAPES[ch] ?? ch);
}

export const MAX_INPUT_CHARS = 2000;

export function clampText(text: string, max = MAX_INPUT_CHARS): string {
  const normalized = String(text).replace(/\r\n?/g, '\n');
  return normalized.length > max ? normalized.slice(0, max) : normalized;
}

/** Validate window.__FLAI_CFG. Returns null when the panel cannot connect. */
export function parseCfg(raw: unknown): UiCfg | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const port = typeof src.port === 'number' ? src.port : Number(src.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const token = typeof src.token === 'string' ? src.token.trim() : '';
  if (!token || token.length > 256) return null;
  const version = typeof src.version === 'string' ? src.version.slice(0, 64) : '';
  return { port, token, version };
}

export function formatClock(ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Pretty-print tool args, truncated so one card cannot flood the log. */
export function formatArgs(args: unknown, limit = 1200): string {
  let out: string;
  if (args === undefined) {
    out = '{}';
  } else {
    try {
      out = JSON.stringify(args, null, 2) ?? String(args);
    } catch {
      out = String(args);
    }
  }
  return out.length > limit ? `${out.slice(0, limit)}\n…` : out;
}

const STATE_LABELS: Record<string, string> = {
  ready: 'мост: готов',
  busy: 'мост: занят',
  connecting: 'мост: подключение',
  down: 'мост: нет',
};

export function statusLabel(state: string | undefined): string {
  return (state && STATE_LABELS[state]) || 'мост: неизвестно';
}

export function statusTone(state: string | undefined): 'ok' | 'warn' | 'bad' {
  if (state === 'ready') return 'ok';
  if (state === 'busy' || state === 'connecting') return 'warn';
  return 'bad';
}

export function isNearBottom(
  metrics: { scrollTop: number; clientHeight: number; scrollHeight: number },
  slack = 64,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= slack;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = Object.freeze([
  { name: 'style', usage: '/style ', hint: 'стиль: id или описание' },
  { name: 'ref', usage: '/ref ', hint: 'референс: путь к wav' },
  { name: 'bpm', usage: '/bpm ', hint: 'темп: 96–150' },
  { name: 'key', usage: '/key ', hint: 'тональность: G, Fm…' },
  { name: 'snap', usage: '/snap ', hint: 'снимок проекта в журнал' },
  { name: 'undo', usage: '/undo ', hint: 'откат: шаг или метка' },
  { name: 'render', usage: '/render ', hint: 'экспорт WAV в папку' },
  { name: 'ab', usage: '/ab ', hint: 'вариант B: другой seed' },
  { name: 'seed', usage: '/seed ', hint: 'фиксировать seed: число' },
]);

/** Commands for the slash menu; empty once the user typed past the name. */
export function filterSlash(input: string): SlashCommand[] {
  if (!input.startsWith('/') || /\s/.test(input)) return [];
  const query = input.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((cmd) => cmd.name.startsWith(query));
}

/** Selecting a command replaces the still-typed command and leaves room for an argument. */
export function applyCommand(command: SlashCommand): string {
  return `/${command.name} `;
}

export function parseArgsJson(text: string): ArgsParse {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: {} };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `JSON: ${(err as Error).message}` };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Аргументы должны быть JSON-объектом' };
  }
  return { ok: true, value: value as Record<string, unknown> };
}
