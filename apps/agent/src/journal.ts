// Append-only journal with a compensating undo trail.
//
// Every reversible tool call is journaled by the tool registry with a structured
// `before` object that is itself a valid argument object for the same tool, e.g.
// set_channels_volume_db -> before { target_channels: 'mapping', volume_db: '{"1":-6}' }.
// Undo replays `before` through the bridge newest-first and appends a
// `journal.undo` entry naming the entry it compensated, so a restart can tell
// which rows are already spent without ever mutating earlier lines.
import { open, mkdir, readFile, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { JournalEntry, ToolResult } from '../../../shared/protocol.js';
import type { Journal } from '../../../shared/journal.js';
import { isRecord } from './config.ts';

export interface JournalBridge {
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
}

export interface UndoReport {
  reversed: string[];
  skipped: string[];
}

/** Tools with an exact inverse via `before`; the listed args must be present. */
const INVERSE_KEYS: Record<string, readonly string[]> = {
  set_tempo: ['bpm'],
  set_channels_volume_db: ['target_channels', 'volume_db'],
  set_channels_volume: ['target_channels', 'volume'],
  set_channels_pan: ['target_channels', 'pan'],
  set_channels_colour: ['target_channels', 'colour'],
  mute_channels: ['target_channels', 'muted'],
  solo_channels: ['target_channels', 'value'],
  set_mixer_tracks_pan: ['target_tracks', 'pan'],
  set_mixer_tracks_volume_db: ['target_tracks', 'volume_db'],
  set_mixer_tracks_volume_percent: ['target_tracks', 'percent'],
  set_mixer_tracks_colour: ['target_tracks', 'colour'],
  mute_mixer_tracks: ['target_tracks', 'muted'],
  solo_mixer_tracks: ['target_tracks', 'value'],
  set_mixer_routing: ['source_track', 'dest_track', 'active', 'level'],
  route_channels_to_mixer: ['target_channels', 'mixer_track_target'],
  rename_channels: ['channel_mapping'],
  rename_mixer_tracks: ['track_mapping'],
  rename_playlist_tracks: ['track_mapping'],
  set_playlist_tracks_colour: ['target_tracks', 'colour'],
};
const hasInverse = (tool: string): tool is keyof typeof INVERSE_KEYS =>
  Object.hasOwn(INVERSE_KEYS, tool);

/** True when a reversible tool's journal `before` cannot restore anything. */
export function needsInverseRepair(tool: string, before: unknown): boolean {
  if (!hasInverse(tool)) return false;
  const required = INVERSE_KEYS[tool] ?? [];
  if (!isRecord(before)) return true;
  return required.some((key) => before[key] === undefined);
}

export function isReversible(tool: string): boolean {
  return hasInverse(tool);
}

const SNAPSHOT_TOOL = 'project_snapshot';
const UNDO_TOOL = 'journal.undo';

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

function skipReason(tool: string, detail: string): string {
  return `${tool || 'entry'}: ${detail}`;
}

export class FileJournal implements Journal {
  readonly #path: string;
  readonly #bridge: JournalBridge;
  #handle: FileHandle | null = null;
  #buffer: string[] = [];
  #waiters: Waiter[] = [];
  #flushScheduled = false;
  #flushChain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(path: string, bridge: JournalBridge) {
    this.#path = path;
    this.#bridge = bridge;
  }

  get path(): string {
    return this.#path;
  }

  async append(e: Omit<JournalEntry, 'ts'>): Promise<JournalEntry> {
    if (this.#closed) throw new Error('journal is closed');
    const entry: JournalEntry = { ...e, ts: new Date().toISOString() };
    this.#buffer.push(`${JSON.stringify(entry)}\n`);
    const { promise: durable, resolve, reject } = Promise.withResolvers<void>();
    this.#waiters.push({ resolve, reject });
    this.#scheduleFlush();
    await durable;
    return entry;
  }

  async read(limit = 100): Promise<JournalEntry[]> {
    const entries = await this.#readAll();
    const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 100;
    return count === 0 ? [] : entries.slice(-count);
  }

  async undoLast(): Promise<UndoReport> {
    return this.#undo(undefined);
  }

  async undoTo(entryTs: string): Promise<UndoReport> {
    return this.#undo(entryTs);
  }

  /** Wait for buffered lines to hit disk. */
  async flush(): Promise<void> {
    this.#scheduleFlush();
    await this.#flushChain;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.flush();
    if (this.#handle) {
      const handle = this.#handle;
      this.#handle = null;
      await handle.close();
    }
  }

  #scheduleFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    setTimeout(() => {
      this.#flushScheduled = false;
      this.#flushChain = this.#flushChain.then(
        () => this.#flush(),
        () => this.#flush(),
      );
    }, 0);
  }

  async #flush(): Promise<void> {
    const lines = this.#buffer.splice(0);
    const waiters = this.#waiters.splice(0);
    if (lines.length === 0) {
      for (const waiter of waiters) waiter.resolve();
      return;
    }
    try {
      const handle = await this.#open();
      await handle.write(lines.join(''));
      await handle.sync();
      for (const waiter of waiters) waiter.resolve();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      for (const waiter of waiters) waiter.reject(error);
    }
  }

  async #open(): Promise<FileHandle> {
    if (this.#handle) return this.#handle;
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    this.#handle = await open(this.#path, 'a', 0o600);
    return this.#handle;
  }

  async #readAll(): Promise<JournalEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const entries: JournalEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed) && typeof parsed.ts === 'string' && typeof parsed.tool === 'string') {
          entries.push(parsed as unknown as JournalEntry);
        }
      } catch {
        // A torn line from a hard kill is skipped, not fatal.
      }
    }
    return entries;
  }

  #reversedTimestamps(entries: readonly JournalEntry[]): Set<string> {
    const spent = new Set<string>();
    for (const entry of entries) {
      if (entry.tool !== UNDO_TOOL) continue;
      const of = entry.args?.of;
      if (typeof of === 'string') spent.add(of);
    }
    return spent;
  }

  #inverseFor(entry: JournalEntry): { args: Record<string, unknown> } | string {
    if (!hasInverse(entry.tool)) return skipReason(entry.tool, 'not reversible');
    const required = INVERSE_KEYS[entry.tool] ?? [];
    if (!entry.ok) return skipReason(entry.tool, 'failed when applied');
    if (!isRecord(entry.before)) return skipReason(entry.tool, 'no before state');
    const args: Record<string, unknown> = { ...entry.before };
    delete args.__planId;
    for (const key of required) {
      if (args[key] === undefined) return skipReason(entry.tool, `before state lacks ${key}`);
    }
    return { args };
  }

  async #undo(entryTs: string | undefined): Promise<UndoReport> {
    const entries = await this.#readAll();
    const spent = this.#reversedTimestamps(entries);
    const report: UndoReport = { reversed: [], skipped: [] };

    // undoLast reverses exactly one entry but reports the newer unusable rows it
    // had to step over. undoTo walks everything newer than the target.
    const oneShot = entryTs === undefined;
    let stopAt = -1;
    if (entryTs !== undefined) {
      stopAt = entries.findLastIndex((entry) => entry.ts === entryTs);
      if (stopAt < 0) throw new Error(`journal entry not found: ${entryTs}`);
    }
    let reversedOne = false;

    for (let cursor = entries.length - 1; cursor > stopAt; cursor -= 1) {
      const entry = entries[cursor]!;
      if (spent.has(entry.ts) || entry.tool === UNDO_TOOL) continue;
      if (entry.tool === SNAPSHOT_TOOL) {
        report.skipped.push(skipReason(entry.tool, 'snapshot'));
        continue;
      }
      const inverse = this.#inverseFor(entry);
      if (typeof inverse === 'string') {
        report.skipped.push(inverse);
        if (oneShot && reversedOne && !hasInverse(entry.tool)) continue;
        continue;
      }
      if (oneShot && reversedOne) break;
      let result: ToolResult;
      try {
        result = await this.#bridge.call(entry.tool, inverse.args);
      } catch (err) {
        report.skipped.push(skipReason(entry.tool, err instanceof Error ? err.message : String(err)));
        if (oneShot) break;
        continue;
      }
      if (result.isError || !result.ok) {
        report.skipped.push(skipReason(entry.tool, result.text || 'bridge rejected undo'));
        if (oneShot) break;
        continue;
      }
      await this.append({
        ...(entry.planId === undefined ? {} : { planId: entry.planId }),
        tool: UNDO_TOOL,
        args: { of: entry.ts, tool: entry.tool },
        before: entry.after ?? null,
        after: entry.before,
        ok: true,
      });
      spent.add(entry.ts);
      report.reversed.push(entry.tool);
      reversedOne = true;
    }
    return report;
  }
}

interface SnapshotRead {
  text: string;
  ok: boolean;
}

/**
 * Writes one project_snapshot entry before a plan's first mutation.
 * Dedupe is per plan id; the planner may call ensure() for every item.
 */
export class Snapshotter {
  readonly #bridge: JournalBridge;
  readonly #journal: FileJournal;
  readonly #seen = new Set<string>();

  constructor(bridge: JournalBridge, journal: FileJournal) {
    this.#bridge = bridge;
    this.#journal = journal;
  }

  async ensure(planId: string): Promise<boolean> {
    if (this.#seen.has(planId)) return false;
    const [session, tempo, routing] = await Promise.all([
      this.#read('get_session_context', {}),
      this.#read('get_tempo', {}),
      this.#read('get_mixer_routing', {}),
    ]);
    const ok = session.ok || tempo.ok || routing.ok;
    await this.#journal.append({
      planId,
      tool: SNAPSHOT_TOOL,
      args: {},
      before: {
        session: session.text,
        tempo: tempo.text,
        routing: routing.text,
      },
      ok,
      ...(ok ? {} : { error: 'all snapshot reads failed' }),
    });
    if (!ok) throw new Error('project snapshot failed: bridge reads returned no data');
    this.#seen.add(planId);
    return true;
  }

  async #read(tool: string, args: Record<string, unknown>): Promise<SnapshotRead> {
    try {
      const result = await this.#bridge.call(tool, args);
      return { text: typeof result.text === 'string' ? result.text : '', ok: result.ok && !result.isError };
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), ok: false };
    }
  }
}
