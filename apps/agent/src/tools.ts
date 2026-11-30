// Tool registry: the 48 frozen FL MCP catalog tools (validated pass-through) plus
// the composite FLAI tools. Domain handlers snapshot, read back before/after,
// journal, support dry_run and keep human units (dB, %, BPM, bars, beats).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  BridgeStatus,
  JournalEntry,
  PlanItem,
  StyleProfile,
  ToolDescriptor,
  ToolResult,
} from '../../../shared/protocol.ts';
import { MAX_RESULT_CHARS } from '../../../shared/protocol.ts';
import type { Journal } from '../../../shared/journal.ts';
import { SkillStore } from './skills.ts';
import { ChainStore, type SavedChainEffect } from './chains.ts';
import { renderOneShotToDisk, type OneShotKind } from './synth-dsp.ts';
import { findBestPreset, findBestSample, scanSampleLibrary, type SampleLibrary } from './samples.ts';
import {
  analyzeReferenceStructure,
  analyzeVocalContour,
  analyzeWavSpectrum,
  parseMidiFile,
  UploadStore,
  type UploadRecord,
} from './uploads.ts';
import { mulberry32 } from './generator.ts';
import { planScaffold } from './styles.ts';
import type { StyleStore } from './styles.ts';
import {
  CATALOG_SEED,
  DOMAIN_TOOLS,
  domainDescriptors,
  ROLE_NAMES,
  type DomainToolDef,
  type RoleName,
} from './tool-schemas.ts';

const execFileAsync = promisify(execFile);
const INVENTORY_TTL_MS = 60_000;
const PPQ = 96;
const STEPS_PER_BAR = 16;
const MIXER_AUDIO_FLOOR_DB = -60;
const MIXER_AUDIO_CEIL_DB = 6;

export interface BridgeLike {
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  status(): BridgeStatus;
  getCatalog?(timeoutMs?: number): Promise<ToolDescriptor[]>;
}

export type PluginFormat = 'VST3' | 'VST' | 'CLAP' | 'Fruity' | 'Custom';

export interface InventoryItem {
  name: string;
  path: string;
  category: string;
  format?: PluginFormat;
  isCustom?: boolean;
}

export interface Inventory {
  generators: InventoryItem[];
  effects: InventoryItem[];
  scannedAt: number;
  warnings: string[];
}

export interface ToolRegistry {
  execute(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  catalog(): ToolDescriptor[];
  domains(): ToolDescriptor[];
  inventory?(refresh?: boolean): Promise<Inventory>;
}

interface Ctx {
  args: Record<string, unknown>;
  dryRun: boolean;
  planId?: string;
  tool: string;
}

interface ChannelInfo {
  index: number;
  name: string;
  plugin: string;
  track: number | null;
  muted?: boolean;
  solo?: boolean;
  pan?: number;
}

interface MixerInfo {
  number: number;
  name: string;
  volumeDb: number | null;
  pan: number | null;
  muted?: boolean;
  solo?: boolean;
}

interface SessionData {
  raw: string;
  channels: ChannelInfo[];
  tracks: MixerInfo[];
}

class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

// ─── small helpers ───────────────────────────────────────────────────────────

export function clampResult(text: string): string {
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS - 1)}…`;
}

function ok(text: string): ToolResult {
  return { ok: true, text: clampResult(text), isError: false };
}

function bad(text: string): ToolResult {
  return { ok: false, text: clampResult(text), isError: true };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numArg(args: Record<string, unknown>, key: string): number | null {
  const value = args[key];
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function unwrapMcpEnvelope(text: string): string {
  const anchor = /"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/.exec(text);
  if (anchor) {
    const start = anchor.index + anchor[0].length;
    const tailArr = text.lastIndexOf('"}]}');
    const tailObj = text.lastIndexOf('"}');
    const tail = tailArr > start ? tailArr : tailObj;
    if (tail > start) {
      const slice = text.slice(start, tail);
      return slice.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  const m = /"content"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"([\s\S]*?)"\s*\}\s*\]/.exec(text);
  return m?.[1] ?? text;
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const unwrapped = unwrapMcpEnvelope(text);
    if (unwrapped !== text) {
      try {
        return JSON.parse(unwrapped);
      } catch {
        // continue
      }
    }
    return null;
  }
}

function parsePatternCreateId(res: string): number {
  const unwrapped = unwrapMcpEnvelope(res);
  const directHash = /#(\d+)/.exec(unwrapped) ?? /#(\d+)/.exec(res);
  if (directHash) return Math.max(0, Number(directHash[1]));
  const patWord = /pattern[^0-9]{0,12}(\d+)/i.exec(unwrapped) ?? /pattern[^0-9]{0,12}(\d+)/i.exec(res);
  if (patWord) return Math.max(0, Number(patWord[1]));
  const parsed = asRecord(parseMaybeJson(res));
  if (parsed && typeof parsed['pattern'] === 'number') {
    return Math.max(0, Number(parsed['pattern']));
  }
  return 0;
}

function parseClipAddOk(res: string): { ok: boolean; error?: string } {
  const parsed = asRecord(parseMaybeJson(res));
  if (parsed && typeof parsed['ok'] === 'boolean') {
    const errText = typeof parsed['error'] === 'string' ? parsed['error'] : undefined;
    return parsed['ok'] ? { ok: true } : { ok: false, ...(errText ? { error: errText } : {}) };
  }
  const unwrapped = unwrapMcpEnvelope(res);
  if (/^\s*flapi error|^\s*error[:\s]/i.test(unwrapped) || /"ok"\s*:\s*false/.test(unwrapped)) {
    return { ok: false, error: unwrapped.slice(0, 180) };
  }
  return { ok: true };
}

function stableHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ─── JSON-schema validation (the subset the FL catalog and domain schemas use) ─

type Schema = Record<string, unknown>;

function typeMatches(expected: unknown, value: unknown): boolean {
  const list = Array.isArray(expected) ? expected : [expected];
  return list.some((entry) => {
    switch (entry) {
      case 'object':
        return typeof value === 'object' && value !== null && !Array.isArray(value);
      case 'array':
        return Array.isArray(value);
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number' && Number.isFinite(value);
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'null':
        return value === null;
      default:
        return true;
    }
  });
}

/** Returns human-readable validation errors; empty means the args fit the schema. */
export function validateArgs(schema: Schema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (schema['type'] !== undefined && !typeMatches(schema['type'], value)) {
    const wanted = Array.isArray(schema['type']) ? schema['type'].join('|') : String(schema['type']);
    errors.push(`${path}: ожидается ${wanted}`);
    return errors;
  }
  if (value === undefined) return errors;

  if (Array.isArray(schema['enum']) && !schema['enum'].some((entry) => entry === value)) {
    errors.push(`${path}: допустимо ${schema['enum'].map(String).join(', ')}`);
  }
  if (typeof value === 'number') {
    const min = schema['minimum'];
    const max = schema['maximum'];
    if (typeof min === 'number' && value < min) errors.push(`${path}: минимум ${min}`);
    if (typeof max === 'number' && value > max) errors.push(`${path}: максимум ${max}`);
  }
  if (typeof value === 'string') {
    const pattern = schema['pattern'];
    if (typeof pattern === 'string') {
      try {
        if (!new RegExp(pattern).test(value)) errors.push(`${path}: не соответствует шаблону`);
      } catch {
        // ignore malformed seed patterns
      }
    }
    const minLength = schema['minLength'];
    if (typeof minLength === 'number' && value.length < minLength) errors.push(`${path}: минимум ${minLength} символов`);
  }
  if (Array.isArray(value)) {
    const minItems = schema['minItems'];
    const maxItems = schema['maxItems'];
    if (typeof minItems === 'number' && value.length < minItems) errors.push(`${path}: минимум ${minItems} элементов`);
    if (typeof maxItems === 'number' && value.length > maxItems) errors.push(`${path}: максимум ${maxItems} элементов`);
    const items = asRecord(schema['items']);
    if (items) value.forEach((entry, i) => errors.push(...validateArgs(items, entry, `${path}/${i}`)));
  }
  const object = asRecord(value);
  if (object) {
    const properties = asRecord(schema['properties']) ?? {};
    const required = Array.isArray(schema['required']) ? schema['required'] : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in object)) errors.push(`${path}: отсутствует ${key}`);
    }
    for (const [key, entry] of Object.entries(object)) {
      const sub = asRecord(properties[key]);
      if (sub) errors.push(...validateArgs(sub, entry, `${path}/${key}`));
      else if (schema['additionalProperties'] === false) errors.push(`${path}: лишний ключ ${key}`);
      else if (asRecord(schema['additionalProperties'])) {
        errors.push(...validateArgs(schema['additionalProperties'] as Schema, entry, `${path}/${key}`));
      }
    }
  }
  return errors;
}

// ─── inventory and session parsers ───────────────────────────────────────────

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n|,(?![^{]*})/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseBrowserNames(text: string): string[] {
  const parsed = parseMaybeJson(text);
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const part of splitLines(value)) out.push(part);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const record = asRecord(value);
    if (record) {
      for (const key of ['name', 'path', 'display_name', 'file']) {
        if (typeof record[key] === 'string') walk(record[key]);
      }
      for (const key of ['children', 'items', 'entries']) if (record[key]) walk(record[key]);
    }
  };
  walk(parsed ?? text);
  return out
    .map((line) =>
      line
        .replace(/^[-*•]\s*/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\d+\s+/, '')
        .replace(/^["'`]|["'`]$/g, '')
        .replace(/\.fst$/i, '')
        .replace(/\\/g, '/')
        .trim(),
    )
    .filter((line) => line.length > 0 && line.length < 160);
}

function parseChannelNames(text: string): ChannelInfo[] {
  const parsed = parseMaybeJson(text);
  const out: ChannelInfo[] = [];
  const push = (index: number, rawName: string, rawPlugin = ''): void => {
    let clean = rawName.trim();
    let plugin = rawPlugin.trim();
    if (!plugin) {
      const tagMatch = /\s*[\[(]([^\]()]+)[\])]\s*$/.exec(clean);
      if (tagMatch?.[1]) {
        const withoutTag = clean.slice(0, tagMatch.index).trim();
        if (withoutTag) {
          clean = withoutTag;
          plugin = tagMatch[1].trim();
        }
      }
    }
    if (clean) out.push({ index, name: clean, plugin, track: null });
  };
  if (Array.isArray(parsed)) {
    parsed.forEach((entry, i) => {
      if (typeof entry === 'string') {
        const cleanedEntry = entry.replace(/^\s*\d+\s*[.):\t]\s*/, '').trim();
        push(i + 1, cleanedEntry);
      } else {
        const record = asRecord(entry);
        if (record) {
          const name = record['name'] ?? record['channel'];
          const plugin = record['plugin'] ?? record['generator'] ?? record['instrument'];
          if (typeof name === 'string') {
            push(Number(record['index'] ?? i + 1), name, typeof plugin === 'string' ? plugin : '');
            const last = out[out.length - 1];
            if (last) {
              if (typeof record['muted'] === 'boolean') last.muted = record['muted'];
              if (typeof record['solo'] === 'boolean') last.solo = record['solo'];
              const pan = Number(record['pan'] ?? record['panning'] ?? NaN);
              if (Number.isFinite(pan)) last.pan = pan;
              const track = Number(record['routed_to_mixer_track'] ?? record['track'] ?? NaN);
              if (Number.isFinite(track)) last.track = track;
            }
          }
        }
      }
    });
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*[.):\t-]\s*(.+?)\s*$/.exec(line);
    if (match) {
      const index = Number(match[1]);
      const name = match[2] ?? '';
      if (Number.isFinite(index)) push(index, name);
    }
  }
  return out;
}

function mappingFrom(text: string, fields: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const put = (key: unknown, value: unknown): void => {
    const k = Number(key);
    const v = Number(value);
    if (Number.isFinite(k) && Number.isFinite(v)) out[String(k)] = v;
  };
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      try {
        walk(JSON.parse(value));
        return;
      } catch {
        for (const line of value.split(/\r?\n/)) {
          const match = /(?:^|\D)(\d+)[^\d-]+(-?\d+(?:\.\d+)?)/.exec(line);
          if (match) put(match[1], match[2]);
        }
        return;
      }
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    const key = record['index'] ?? record['channel'] ?? record['channel_index'] ?? record['track'] ?? record['track_index'] ?? record['number'];
    let matched = false;
    for (const field of fields) {
      if (typeof record[field] === 'number') {
        put(key, record[field]);
        matched = true;
      }
    }
    if (!matched) {
      for (const [k, v] of Object.entries(record)) {
        if (/^\d+$/.test(k) && typeof v === 'number') put(k, v);
        else if (/^\d+$/.test(k) && asRecord(v)) for (const field of fields) put(k, (v as Record<string, unknown>)[field]);
        else if (typeof v === 'object') walk(v);
      }
    }
  };
  walk(text);
  return out;
}

function mappingKeys(args: Record<string, unknown>, field: string): string | null {
  const value = args[field];
  if (typeof value !== 'string') return null;
  const parsed = parseMaybeJson(value);
  const record = asRecord(parsed);
  return record ? Object.keys(record).join(',') : value;
}

function colourKeys(args: Record<string, unknown>): string | null {
  const colour = args['colour'];
  if (typeof colour !== 'string') return null;
  const parsed = asRecord(parseMaybeJson(colour));
  return parsed ? Object.keys(parsed).join(',') : null;
}

function routingLine(text: string, source: string, dest: string): { active: boolean; level: number } | null {
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parsed = parseMaybeJson(text);
  let found: { active: boolean; level: number } | null = null;
  const visit = (value: unknown): void => {
    if (found) return;
    if (Array.isArray(value)) return value.forEach(visit);
    const record = asRecord(value);
    if (!record) return;
    const src = String(record['source_track'] ?? record['source'] ?? record['from'] ?? '');
    const dst = String(record['dest_track'] ?? record['dest'] ?? record['to'] ?? record['destination'] ?? '');
    if (src === source && dst === dest) {
      const raw = record['active'] ?? record['enabled'] ?? record['on'];
      const level = Number(record['level'] ?? record['send'] ?? record['amount'] ?? 1);
      found = { active: raw === 1 || raw === true || raw === '1' || raw === 'true', level: Number.isFinite(level) ? level : 1 };
      return;
    }
    for (const entry of Object.values(record)) if (typeof entry === 'object') visit(entry);
  };
  visit(parsed);
  if (found) return found;
  const line = new RegExp(`(?:^|\\n)[^\\n]*\\b${escape(source)}\\b[^\\n]*\\b${escape(dest)}\\b[^\\n]*`).exec(text)?.[0];
  if (!line) return null;
  const level = /(?:level|send|amount)\D*(0?\.\d+|1(?:\.0+)?|0)/.exec(line);
  return {
    active: /(?:active|on|enabled)\D*(?:1|true|yes)/i.test(line) || !/(?:off|disabled)/i.test(line),
    level: level ? Number(level[1]) : 1,
  };
}

function parseMixerTracks(data: unknown): MixerInfo[] {
  const out: MixerInfo[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    const number = Number(record['track'] ?? record['index'] ?? record['number']);
    const name = record['name'] ?? record['track_name'];
    if (Number.isFinite(number) && typeof name === 'string') {
      const volume = Number(record['volume_db'] ?? record['volumeDb'] ?? NaN);
      const pan = Number(record['pan'] ?? record['panning'] ?? NaN);
      const track: MixerInfo = {
        number,
        name,
        volumeDb: Number.isFinite(volume) ? volume : null,
        pan: Number.isFinite(pan) ? pan : null,
      };
      if (typeof record['muted'] === 'boolean') track.muted = record['muted'];
      if (typeof record['solo'] === 'boolean') track.solo = record['solo'];
      out.push(track);
      return;
    }
    for (const [key, entry] of Object.entries(record)) {
      if (/track|mixer|channel/i.test(key)) visit(entry);
    }
  };
  visit(data);
  const seen = new Set<number>();
  return out.filter((track) => {
    if (seen.has(track.number)) return false;
    seen.add(track.number);
    return true;
  });
}

function parseSessionData(data: unknown): { channels: ChannelInfo[]; tracks: MixerInfo[] } {
  const record = asRecord(data) ?? {};
  let channels: ChannelInfo[] = [];
  let tracks: MixerInfo[] = [];
  for (const key of ['channels', 'channel_rack', 'active_channels']) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    const mapped = parseChannelNames(JSON.stringify(value));
    if (mapped.length > 0 && channels.length === 0) channels = mapped;
  }
  for (const key of ['mixer_tracks', 'active_mixer_tracks', 'tracks', 'mixer']) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    const mixer = parseMixerTracks(value);
    if (mixer.length > 0) tracks = [...tracks, ...mixer];
  }
  if (channels.length === 0) {
    const found = parseMixerTracks(record);
    if (found.length === 0) {
      // fall back to a recursive scan for name+plugin objects
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(visit);
        const item = asRecord(value);
        if (!item) return;
        const name = item['name'];
        const plugin = item['plugin'] ?? item['generator'];
        if (typeof name === 'string') {
          const index = Number(item['index'] ?? item['channel'] ?? channels.length + 1);
          const track = Number(item['routed_to_mixer_track'] ?? item['track'] ?? NaN);
          channels.push({
            index: Number.isFinite(index) ? index : channels.length + 1,
            name,
            plugin: typeof plugin === 'string' ? plugin : '',
            track: Number.isFinite(track) ? track : null,
          });
        }
        for (const [key, entry] of Object.entries(item)) {
          if (/channel|song|session/i.test(key)) visit(entry);
        }
      };
      visit(record);
    }
  }
  return { channels, tracks };
}

function nameMatches(actual: string, wanted: string): boolean {
  const a = actual.trim().toLowerCase();
  const b = wanted.trim().toLowerCase();
  return a === b || a.includes(b) || b.includes(a);
}

function roleKeywords(role: RoleName): string[] {
  switch (role) {
    case 'kick':
      return ['kick', 'bassdrum', 'bd', 'bass drum', 'drum', 'sampler'];
    case 'snare':
      return ['snare', 'clap', 'sd', 'drum', 'sampler'];
    case 'hats':
      return ['hat', 'hi-hat', 'hh', 'cymbal', 'drum', 'sampler'];
    case 'perc':
      return ['perc', 'percussion', 'conga', 'shaker', 'drum', 'sampler'];
    case 'bass':
      return ['808', 'transistor bass', 'boobass', '3x osc', 'sub', 'bass', 'flex', 'sytrus', 'gms', 'sampler'];
    case 'lead':
      return ['lead', 'flex', 'sytrus', 'gms', 'harmless', 'synth', '3x osc', '3xosc', 'pluck'];
    case 'pad':
      return ['pad', 'sytrus', 'atmosphere', 'strings', 'synth'];
  }
}

export function normalizeRole(value: string): RoleName | null {
  const key = value.trim().toLowerCase();
  if ((ROLE_NAMES as readonly string[]).includes(key)) return key as RoleName;
  if (['808', 'sub', 'subbass', 'bassline'].includes(key)) return 'bass';
  if (['hihat', 'hi-hat', 'hh'].includes(key)) return 'hats';
  if (['melody', 'arp', 'bell'].includes(key)) return 'lead';
  if (['strings', 'atmo'].includes(key)) return 'pad';
  return null;
}

const ROLE_DISPLAY: Record<RoleName, string> = {
  kick: 'Kick',
  snare: 'Snare',
  hats: 'Hats',
  perc: 'Perc',
  bass: '808',
  lead: 'Lead',
  pad: 'Pad',
};

const ROLE_COLOUR: Record<RoleName, string> = {
  kick: '#e05252',
  snare: '#e08952',
  hats: '#d8c452',
  perc: '#8fbf5a',
  bass: '#7a6fe0',
  lead: '#4aa8d8',
  pad: '#9b6fc4',
};

const ROLE_TRACK: Record<RoleName, number> = {
  kick: 11,
  snare: 12,
  hats: 13,
  perc: 14,
  bass: 15,
  lead: 16,
  pad: 17,
};
const DRUM_BUS = 21;
const MUSIC_BUS = 22;

const EFFECT_ALIASES: Array<[string, string[]]> = [
  ['Fruity Parametric EQ 2', ['parametric eq', 'eq 2', 'equalizer', 'eq']],
  ['Fruity Compressor', ['compressor', 'comp']],
  ['Fruity Soft Clipper', ['soft clipper', 'clipper']],
  ['Fruity Limiter', ['limiter']],
  ['Fruity Reverb 2', ['reeverb', 'reverb', 'luxeverb', 'convolver']],
  ['Fruity Delay 3', ['delay']],
  ['Fruity Balance', ['balance']],
  ['Maximus', ['maximus']],
];

function scoreGenerator(item: InventoryItem, role: RoleName): number {
  const name = item.name.toLowerCase();
  if (role === 'bass' && /bassdrum|drum/i.test(name)) return -10;
  if (name === 'sampler' && ['lead', 'pad', 'bass'].includes(role)) return -5;
  let score = 0;
  for (const [i, keyword] of roleKeywords(role).entries()) {
    if (name === keyword) score += 100 - i;
    else if (name.includes(keyword)) score += 50 - i;
  }
  if (/\b(drum|kick|snare|hat|perc|808|bass|lead|pad|synth|sampler|flex|sytrus|gms|3x osc|3xosc)\b/.test(name)) {
    score += 5;
  }
  return score;
}

const DRUM_NAME_RE = /\b(kick|clap|hi[-\s]?hat|hats?|snare|perc|rim|cymbal|tom|bd|sd|hh)\b|кик|бочк|снейр|хэт|клэп/i;

const ROLE_MATCH_RE: Record<RoleName, RegExp> = {
  kick: /(kick|bd|bass\s*drum|кик|бочк)/i,
  snare: /(snare|sd|clap|снейр|снэйр|клэп|малый)/i,
  hats: /(hi[-\s]?hat|hats?|hh|cymbal|хэт|хет|тарелк)/i,
  perc: /(perc|clap|rim|shaker|conga|перк|шейкер)/i,
  bass: /(808|bass|sub|бас|саб)/i,
  lead: /(lead|melody|pluck|bell|cowbell|keys|лид|мелод|каубелл|колокол)/i,
  pad: /(pad|strings|atmo|chord|пэд|пад|аккорд|струн)/i,
};

function inferRoleFromText(text: string): RoleName | null {
  const direct = normalizeRole(text);
  if (direct) return direct;
  if (/(kick|bass\s*drum|кик|бочк)/i.test(text)) return 'kick';
  if (/(snare|clap|снейр|снэйр|клэп|малый)/i.test(text)) return 'snare';
  if (/(hi[-\s]?hat|hats?|хэт|хет)/i.test(text)) return 'hats';
  if (/(perc|перк)/i.test(text)) return 'perc';
  if (ROLE_MATCH_RE.bass.test(text) && !DRUM_NAME_RE.test(text)) return 'bass';
  if (/(\blead\b|\bmelody\b|лид|мелод)/i.test(text)) return 'lead';
  if (/(\bpad\b|\bstrings\b|\batmo\b|пэд|пад|струн)/i.test(text)) return 'pad';
  return null;
}

function isBassPluginCandidate(channel: ChannelInfo): boolean {
  if (!channel.plugin) return false;
  if (/(transistor\s*bass|boobass)/i.test(channel.plugin)) return true;
  if (/3x\s*osc/i.test(channel.plugin)) {
    return /^3x\s*osc$/i.test(channel.name.trim());
  }
  return false;
}

function findExistingChannelForRole(channels: ChannelInfo[], role: RoleName, display: string): ChannelInfo | undefined {
  const exact = channels.find((channel) => channel.name.trim().toLowerCase() === display.trim().toLowerCase());
  if (exact) return exact;
  const re = ROLE_MATCH_RE[role];
  if (role === 'bass') {
    return channels.find((c) => re.test(c.name) && !DRUM_NAME_RE.test(c.name));
  }
  return channels.find((c) => re.test(c.name));
}

const UTILITY_GENERATOR_RE =
  /^(fruity wrapper|fl studio vsti( \(multi\))?|control surface|audio clip|automation clip|midi out|fruity dance|fruity video player|rewired|dashboard|patcher|vfx )/i;

function detectPluginFormat(path: string, name: string): { format: PluginFormat; isCustom: boolean } {
  const lower = path.toLowerCase();
  if (/\/vst3(\/|$)/i.test(lower)) return { format: 'VST3', isCustom: !/^fl studio vsti/i.test(name) };
  if (/\/clap(\/|$)/i.test(lower)) return { format: 'CLAP', isCustom: true };
  if (/\/vst(\/|$)/i.test(lower)) return { format: 'VST', isCustom: !/^fl studio vsti/i.test(name) };
  if (/\/fruity(\/|$)/i.test(lower)) return { format: 'Fruity', isCustom: false };
  const fruityStock =
    /^(fruity |fl |vfx |3x osc|autogun|bassdrum|beepmap|boobass|dashboard|directwave|drumaxx|drumpad|flex|fpc|fruit kick|gms|harmless|harmor|kepler|minisynth|morphine|ogun|patcher|plucked!|poizone|rewired|sakura|sawer|simsynth|slicex|soundfont player|sytrus|toxic biohazard|transistor bass|wave traveller|control surface|distructor|edison|effector|emphasis|emphasizer|equo|frequency shifter|frequency splitter|gross beat|hardcore|hyper chorus|low lifter|luxeverb|maximus|multiband delay|newtime|newtone|pitch shifter|pitcher|razer chroma|soundgoodizer|spreader|transient processor|transmitter|transporter|tuner|vintage chorus|vintage phaser|vocodex|wave candy|zgameeditor visualizer|layer|sampler)/i;
  if (fruityStock.test(name.trim())) return { format: 'Fruity', isCustom: false };
  return { format: 'Custom', isCustom: true };
}

const PLUGIN_FALLBACK_GROUPS: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/ree?verb|реверб/i, ['Fruity Reeverb 2', 'LuxeVerb', 'Fruity Convolver', 'Fruity Reeverb']],
  [/delay|дилей|эхо/i, ['Fruity Delay 3', 'Fruity Delay 2', 'Fruity Delay Bank']],
  [/fast\s*dist|distortion|overdrive|дисторшн|перегруз|сатур/i, ['Fruity Fast Dist', 'Fruity Blood Overdrive', 'Fruity WaveShaper', 'Distructor']],
  [/parametric\s*eq|equalizer|\beq\b|эквалайзер/i, ['Fruity Parametric EQ 2', 'Fruity Parametric EQ', 'EQUO']],
  [/soft\s*clipper|clipper|клиппер/i, ['Fruity Soft Clipper', 'Fruity WaveShaper', 'Maximus']],
  [/compressor|компрессор/i, ['Fruity Compressor', 'Fruity Limiter', 'Maximus']],
  [/chorus|хорус/i, ['Vintage Chorus', 'Fruity Chorus', 'Hyper Chorus']],
  [/flanger|фл[еэ]нжер/i, ['Fruity Flanger', 'Fruity Flangus']],
  [/phaser|ф[еэ]йзер/i, ['Vintage Phaser', 'Fruity Phaser']],
];

function normalizePluginKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/reeverb/g, 'reverb')
    .replace(/fast\s*distortion/g, 'fastdist')
    .replace(/\.(vst3?|clap|dll|fst)$/i, '')
    .replace(/\((32|64)\s*bit\)|_x(64|86)|x(64|86)$/gi, '')
    .replace(/[^a-z0-9а-яё]+/gi, '');
}

function matchPluginDirect(wanted: string, items: InventoryItem[]): InventoryItem | null {
  const trimmed = wanted.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const exact = items.find((item) => item.name.toLowerCase() === lower);
  if (exact) return exact;

  const normWanted = normalizePluginKey(trimmed);
  if (normWanted) {
    const normExact = items.find((item) => normalizePluginKey(item.name) === normWanted);
    if (normExact) return normExact;
  }

  const tokens = trimmed
    .toLowerCase()
    .split(/[^a-z0-9а-яё]+/i)
    .filter((t) => t.length >= 2);
  let best: { item: InventoryItem; score: number } | null = null;
  for (const item of items) {
    const itemLower = item.name.toLowerCase();
    const itemNorm = normalizePluginKey(item.name);
    let score = 0;
    if (itemLower.includes(lower) || (normWanted && itemNorm.includes(normWanted))) {
      score = 100 - Math.min(40, Math.abs(item.name.length - trimmed.length));
    } else if (lower.includes(itemLower) || (itemNorm && normWanted.includes(itemNorm))) {
      score = 70 - Math.min(30, Math.abs(item.name.length - trimmed.length));
    } else if (tokens.length > 0 && tokens.every((t) => itemLower.includes(t))) {
      score = 60 + tokens.length * 5;
    }
    if (score > 0) {
      if (item.isCustom) score += 2;
      if (!best || score > best.score || (score === best.score && item.name.length < best.item.name.length)) {
        best = { item, score };
      }
    }
  }
  return best?.item ?? null;
}

export function findPluginInInventory(wanted: string, items: InventoryItem[]): InventoryItem | null {
  const direct = matchPluginDirect(wanted, items);
  if (direct) return direct;
  const trimmed = wanted.trim();
  if (!trimmed) return null;
  for (const [pattern, candidates] of PLUGIN_FALLBACK_GROUPS) {
    if (!pattern.test(trimmed)) continue;
    for (const candidate of candidates) {
      const hit = matchPluginDirect(candidate, items);
      if (hit) return hit;
    }
  }
  return null;
}

export function chooseGenerator(role: RoleName, inventory: Inventory): string {
  const candidates = inventory.generators
    .filter((item) => !/patch|effect/i.test(item.category) && !UTILITY_GENERATOR_RE.test(item.name.trim()))
    .map((item) => ({ name: item.name, score: scoreGenerator(item, role) }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const best = candidates[0];
  if (best && best.score > 0) return best.name;
  return 'Sampler';
}

export function chooseEffect(wanted: string, inventory: Inventory): string | null {
  const matched = findPluginInInventory(wanted, inventory.effects);
  if (matched) return matched.name;
  const aliases = EFFECT_ALIASES.find(([canonical]) => canonical.toLowerCase() === wanted.toLowerCase())?.[1] ?? [];
  for (const alias of aliases) {
    const hit = findPluginInInventory(alias, inventory.effects);
    if (hit) return hit.name;
  }
  return null;
}

// ─── registry ────────────────────────────────────────────────────────────────

function defaultSkillStore(): SkillStore {
  const home =
    process.env.FLAI_HOME?.trim() ||
    join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'flai');
  return new SkillStore(join(process.cwd(), 'skills'), join(home, 'skills'));
}

function defaultUploadStore(): UploadStore {
  const home =
    process.env.FLAI_HOME?.trim() ||
    join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'flai');
  return new UploadStore(join(home, 'uploads'));
}

function defaultChainStore(): ChainStore {
  const home =
    process.env.FLAI_HOME?.trim() ||
    join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'flai');
  return new ChainStore(home);
}

export interface ProgressCallbackEvent {
  label: string;
  step: number;
  total: number;
  phase?: string;
}

class Registry implements ToolRegistry {
  readonly #bridge: BridgeLike;
  readonly #journal: Journal;
  readonly #styles: StyleStore;
  readonly #skills: SkillStore;
  readonly #uploads: UploadStore;
  readonly #chains: ChainStore;
  readonly #getSampleDirs: (() => Promise<string[]>) | undefined;
  readonly #onProgress: ((ev: ProgressCallbackEvent) => void) | undefined;
  readonly #home: string;
  readonly #domain = new Map<string, DomainToolDef>();
  readonly #seed = new Map<string, ToolDescriptor>();
  readonly #live = new Map<string, ToolDescriptor>();
  #inventory: Inventory | null = null;
  #sampleLib: SampleLibrary | null = null;
  #catalogWarning = '';
  #catalogPromise: Promise<void> | null = null;

  constructor(
    bridge: BridgeLike,
    journal: Journal,
    styles: StyleStore,
    skills?: SkillStore,
    uploads?: UploadStore,
    getSampleDirs?: () => Promise<string[]>,
    chains?: ChainStore,
    onProgress?: (ev: ProgressCallbackEvent) => void,
    home?: string,
  ) {
    this.#bridge = bridge;
    this.#journal = journal;
    this.#styles = styles;
    this.#skills = skills ?? defaultSkillStore();
    this.#uploads = uploads ?? defaultUploadStore();
    this.#chains = chains ?? defaultChainStore();
    this.#getSampleDirs = getSampleDirs;
    this.#onProgress = onProgress;
    this.#home =
      home ||
      process.env.FLAI_HOME?.trim() ||
      join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'flai');
    for (const tool of CATALOG_SEED) this.#seed.set(tool.name, tool);
    for (const tool of DOMAIN_TOOLS) this.#domain.set(tool.name, tool);
  }

  skills(): SkillStore {
    return this.#skills;
  }

  uploads(): UploadStore {
    return this.#uploads;
  }

  chains(): ChainStore {
    return this.#chains;
  }

  emitProgress(label: string, step: number, total: number, phase?: string): void {
    this.#onProgress?.({ label, step, total, ...(phase ? { phase } : {}) });
  }

  async synthOutputDir(): Promise<string> {
    const flAudio = join(homedir(), 'Documents', 'Image-Line', 'FL Studio', 'Audio');
    const exists = await stat(flAudio).then((s) => s.isDirectory()).catch(() => false);
    return exists ? join(flAudio, 'FLAI', 'Synth') : join(this.#home, 'generated-samples');
  }

  stylesStore(): StyleStore {
    return this.#styles;
  }

  async sampleLibrary(refresh = false): Promise<SampleLibrary> {
    if (this.#sampleLib && !refresh && Date.now() - this.#sampleLib.scannedAt < INVENTORY_TTL_MS) {
      return this.#sampleLib;
    }
    const extraDirs = this.#getSampleDirs ? await this.#getSampleDirs().catch(() => []) : [];
    const lib = await scanSampleLibrary(extraDirs);
    this.#sampleLib = lib;
    return lib;
  }

  catalog(): ToolDescriptor[] {
    const merged = new Map(this.#seed);
    for (const [name, descriptor] of this.#live) merged.set(name, descriptor);
    return [...merged.values()];
  }

  domains(): ToolDescriptor[] {
    return domainDescriptors();
  }

  async #ensureCatalog(): Promise<void> {
    if (!this.#bridge.getCatalog || this.#catalogPromise) {
      await this.#catalogPromise;
      return;
    }
    this.#catalogPromise = (async () => {
      try {
        const live = await this.#bridge.getCatalog!();
        const liveNames = new Set<string>();
        for (const descriptor of live) {
          if (!descriptor || typeof descriptor.name !== 'string') continue;
          liveNames.add(descriptor.name);
          this.#live.set(descriptor.name, descriptor);
        }
        const missing = [...this.#seed.keys()].filter((name) => !liveNames.has(name));
        if (missing.length > 0) {
          this.#catalogWarning = `живой каталог не содержит: ${missing.join(', ')} (использую seed-схемы)`;
        }
      } catch {
        this.#catalogWarning = 'живой каталог недоступен (использую seed-схемы)';
      }
    })();
    await this.#catalogPromise;
  }

  async execute(rawName: string, rawArgs: Record<string, unknown> = {}): Promise<ToolResult> {
    const name = rawName.trim();
    const args: Record<string, unknown> = { ...(asRecord(rawArgs) ?? {}) };
    const planId = typeof args['__planId'] === 'string' ? (args['__planId'] as string) : undefined;
    delete args['__planId'];
    await this.#ensureCatalog();
    const domain = this.#domain.get(name);
    if (domain) {
      const errors = validateArgs(domain.schema, args);
      if (errors.length > 0) return bad(`Аргументы ${name} некорректны:\n${errors.join('\n')}`);
      const ctx: Ctx = { args, dryRun: args['dry_run'] === true, tool: name, ...(planId ? { planId } : {}) };
      return this.#run(ctx, () => handlers[name]!(this, ctx));
    }
    const descriptor = this.#live.get(name) ?? this.#seed.get(name);
    if (!descriptor) {
      return bad(`Неизвестный инструмент «${name}». Доступны штатные 48 и доменные ${[...this.#domain.keys()].join(', ')}.`);
    }
    const errors = validateArgs(descriptor.inputSchema, args);
    if (errors.length > 0) return bad(`Аргументы ${name} некорректны:\n${errors.join('\n')}`);
    const inverse = await this.#inverse(name, args);
    if (args['dry_run'] === true) {
      const text = `DRY ${name}: ${JSON.stringify(args)}`;
      await this.#record(name, args, planId, inverse ?? { args }, { dryRun: true }, true);
      return ok(text);
    }
    return this.#run({ args, dryRun: false, tool: name, ...(planId ? { planId } : {}) }, async () => {
      let text: string;
      try {
        text = await this.call(name, args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.#record(name, args, planId, inverse ?? { args }, undefined, false, message);
        return bad(message);
      }
      await this.#record(name, args, planId, inverse ?? { args }, { text }, true);
      return ok(text);
    }, true);
  }

  async #run(ctx: Ctx, run: () => Promise<ToolResult>, alreadyJournaled = false): Promise<ToolResult> {
    try {
      const result = await run();
      if (!alreadyJournaled && ctx.dryRun) {
        await this.#record(ctx.tool, ctx.args, ctx.planId, { args: ctx.args }, { dryRun: true }, result.ok, result.ok ? undefined : result.text);
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!alreadyJournaled) {
        await this.#record(ctx.tool, ctx.args, ctx.planId, undefined, undefined, false, message);
      }
      return bad(message);
    }
  }

  async #record(
    tool: string,
    args: Record<string, unknown>,
    planId: string | undefined,
    before: unknown,
    after: unknown,
    success: boolean,
    error?: string,
  ): Promise<void> {
    const seed = numArg(args, 'seed');
    const entry: Omit<JournalEntry, 'ts'> = {
      tool,
      args,
      ok: success,
      ...(planId ? { planId } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(seed !== null && Number.isInteger(seed) ? { seed } : {}),
      ...(error ? { error } : {}),
    };
    try {
      await this.#journal.append(entry);
    } catch {
      // Journaling must never hide a completed mutation.
    }
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const result = await this.#bridge.call(name, args);
    const text = typeof result.text === 'string' ? result.text : '';
    if (!result.ok || result.isError) throw new ToolError(text || `${name}: ошибка инструмента`);
    return text;
  }

  async tryCall(name: string, args: Record<string, unknown> = {}): Promise<string> {
    try {
      return await this.call(name, args);
    } catch {
      return '';
    }
  }

  async inventory(refresh = false): Promise<Inventory> {
    if (!refresh && this.#inventory && Date.now() - this.#inventory.scannedAt < INVENTORY_TTL_MS) {
      return this.#inventory;
    }
    const warnings: string[] = [];
    const rootText = await this.call('get_browser_names', { name: 'Plugin database', fullRecursive: 1 });
    const root = parseBrowserNames(rootText);
    const tops = root.filter((entry) => /^(effects|generators)$/i.test(entry));
    const baseRoots = (tops.length > 0 ? tops : ['Effects', 'Generators']).map((c) => `Plugin database/${c}`);
    const scanRoots = [
      ...new Set([
        ...baseRoots,
        'Plugin database/Installed/Generators',
        'Plugin database/Installed/Effects',
      ]),
    ];
    const paths = new Set<string>();
    for (const entry of root) if (entry.includes('/')) paths.add(entry.startsWith('Plugin database/') ? entry : `Plugin database/${entry}`);
    for (const scanRoot of scanRoots) {
      try {
        const text = await this.call('get_browser_names', {
          name: scanRoot,
          fullRecursive: 1,
        });
        for (const entry of parseBrowserNames(text)) {
          paths.add(entry.startsWith('Plugin database/') ? entry : `${scanRoot}/${entry}`);
        }
      } catch (err) {
        if (!scanRoot.includes('/Installed/')) {
          warnings.push(`${scanRoot}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const all = [...paths];
    const folders = new Set<string>();
    for (const path of all) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join('/'));
    }
    const genMap = new Map<string, InventoryItem>();
    const fxMap = new Map<string, InventoryItem>();
    const formatPriority: Record<PluginFormat, number> = { VST3: 4, CLAP: 3, VST: 2, Custom: 1, Fruity: 0 };
    const putItem = (map: Map<string, InventoryItem>, item: InventoryItem): void => {
      const key = item.name.toLowerCase();
      const prev = map.get(key);
      if (!prev) {
        map.set(key, item);
        return;
      }
      const pNew = formatPriority[item.format ?? 'Fruity'];
      const pOld = formatPriority[prev.format ?? 'Fruity'];
      if (pNew > pOld) map.set(key, item);
    };
    for (const path of all) {
      if (folders.has(path)) continue;
      const parts = path.split('/');
      const name = parts[parts.length - 1]?.trim();
      if (!name) continue;
      const isEffect = /\/effects(\/|$)/i.test(path);
      const isGenerator = /\/generators(\/|$)/i.test(path);
      if (!isEffect && !isGenerator) continue;
      const category = parts.slice(1, -1).join(' / ') || 'Plugin database';
      const { format, isCustom } = detectPluginFormat(path, name);
      const item: InventoryItem = { name, path, category, format, isCustom };
      if (isEffect) putItem(fxMap, item);
      else putItem(genMap, item);
    }
    const generators = [...genMap.values()].sort((a, b) => Number(Boolean(b.isCustom)) - Number(Boolean(a.isCustom)) || a.name.localeCompare(b.name));
    const effects = [...fxMap.values()].sort((a, b) => Number(Boolean(b.isCustom)) - Number(Boolean(a.isCustom)) || a.name.localeCompare(b.name));
    this.#inventory = { generators, effects, scannedAt: Date.now(), warnings };
    return this.#inventory;
  }

  async session(): Promise<SessionData> {
    const raw = await this.call('get_session_context', {});
    const parsed = parseSessionData(parseMaybeJson(raw));
    let channels = parsed.channels;
    if (channels.length === 0) channels = parseChannelNames(await this.tryCall('list_channel_names'));
    return { raw, channels, tracks: parsed.tracks };
  }

  async channels(): Promise<ChannelInfo[]> {
    return parseChannelNames(await this.call('list_channel_names'));
  }

  async resolveChannel(target: string | number): Promise<ChannelInfo> {
    const channels = await this.channels();
    const wanted = String(target).trim();
    const numeric = Number(wanted);
    const exactName =
      typeof target === 'string'
        ? channels.find((channel) => channel.name.trim().toLowerCase() === wanted.toLowerCase())
        : undefined;
    const role = inferRoleFromText(wanted);
    const hit =
      exactName ??
      (Number.isInteger(numeric) ? channels.find((channel) => channel.index === numeric) : undefined) ??
      channels.find((channel) => nameMatches(channel.name, wanted)) ??
      (role ? findExistingChannelForRole(channels, role, wanted) : undefined) ??
      (role === 'bass' ? channels.find(isBassPluginCandidate) : undefined);
    if (!hit) throw new ToolError(`Канал «${wanted}» не найден. Есть: ${channels.map((c) => c.name).join(', ') || 'пусто'}`);
    return hit;
  }

  async snapshot(): Promise<Record<string, unknown>> {
    const [context, tempo, routing, playlist, channels] = await Promise.all([
      this.tryCall('get_session_context'),
      this.tryCall('get_tempo'),
      this.tryCall('get_mixer_routing'),
      this.tryCall('get_playlist_track_names'),
      this.tryCall('list_channel_names'),
    ]);
    if (!context && !tempo && !channels) throw new ToolError('проект не читается: мост не отвечает');
    return {
      capturedAt: new Date().toISOString(),
      tempo,
      context: parseMaybeJson(context) ?? context,
      channels,
      routing: parseMaybeJson(routing) ?? routing,
      playlist,
    };
  }

  async writeNotes(
    channel: ChannelInfo,
    notes: Array<{ pitch: number; start: number; length: number; velocity: number; slide?: boolean }>,
    mode: 'replace' | 'append',
  ): Promise<number> {
    await this.call('open_piano_roll_for_channel', { target_channel: String(channel.index) });
    // Tuples [pitch, start_beats, length_beats, velocity_0_1, slide_0_1] — pure numbers so
    // JSON serialization is 100% valid Python (no lowercase true/false/null).
    const literal = notes.map((note) => {
      const vel = note.velocity <= 1 ? clamp(note.velocity, 0, 1) : clamp(note.velocity / 127, 0, 1);
      return [
        Math.round(clamp(note.pitch, 0, 131)),
        Math.round(note.start * 1000) / 1000,
        Math.max(0.01, Math.round(note.length * 1000) / 1000),
        Math.round(vel * 1000) / 1000,
        note.slide === true ? 1 : 0,
      ];
    });
    const source = [
      'import flpianoroll as flp',
      'score = flp.score',
      'ppq = score.PPQ if score.PPQ > 0 else 96',
      mode === 'replace' ? 'score.clearNotes(True)' : 'pass',
      `for n, t, l, v, s in ${JSON.stringify(literal)}:`,
      '    note = flp.Note()',
      '    note.number = int(n)',
      '    note.time = int(round(t * ppq))',
      '    note.length = max(1, int(round(l * ppq)))',
      '    note.velocity = max(0.0, min(1.0, float(v)))',
      '    note.slide = bool(s)',
      '    score.addNote(note)',
    ].join('\n');
    const res = await this.call('run_piano_roll_script', { source });
    if (/Traceback\s*\(|SyntaxError|NameError|TypeError|ValueError|RuntimeError|AttributeError/i.test(res)) {
      throw new ToolError(`Piano Roll script error (${channel.name}): ${res.slice(0, 400)}`);
    }
    return literal.length;
  }

  /** Public bridge for domain handlers (private #methods are not on the type). */
  record(
    tool: string,
    args: Record<string, unknown>,
    planId: string | undefined,
    before: unknown,
    after: unknown,
    success: boolean,
    error?: string,
  ): Promise<void> {
    return this.#record(tool, args, planId, before, after, success, error);
  }

  style(styleId: string | null): StyleProfile {
    return this.#style(styleId);
  }

  journal(): Journal {
    return this.#journal;
  }

  async #inverse(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const channels = str(args, 'target_channels');
    const tracks = str(args, 'target_tracks');
    const channelTarget =
      channels && channels !== 'mapping'
        ? channels
        : mappingKeys(args, 'volume_db') ?? mappingKeys(args, 'volume') ?? mappingKeys(args, 'pan');
    const mixerTarget =
      tracks && tracks !== 'mapping'
        ? tracks
        : mappingKeys(args, 'volume_db') ?? mappingKeys(args, 'volume_percent') ?? mappingKeys(args, 'pan');
    const asMap = (text: string, field: string, targetKey: string, valueKey: string) => {
      const map = mappingFrom(text, [field]);
      return Object.keys(map).length > 0 ? { [targetKey]: 'mapping', [valueKey]: JSON.stringify(map) } : null;
    };
    switch (name) {
      case 'set_tempo': {
        const match = /(\d+(?:\.\d+)?)/.exec(await this.tryCall('get_tempo'));
        return match ? { bpm: Number(match[1]) } : null;
      }
      case 'set_channels_volume_db':
        return asMap(await this.tryCall('get_channel_volumes', { target_channels: channelTarget ?? 'all' }), 'volume_db', 'target_channels', 'volume_db');
      case 'set_channels_volume':
        return asMap(await this.tryCall('get_channel_volumes', { target_channels: channelTarget ?? 'all' }), 'volume', 'target_channels', 'volume');
      case 'set_channels_pan':
        return asMap(await this.tryCall('get_channel_volumes', { target_channels: channelTarget ?? 'all' }), 'pan', 'target_channels', 'pan');
      case 'set_mixer_tracks_volume_db':
        return asMap(await this.tryCall('get_mixer_tracks_volume', { target_tracks: mixerTarget ?? 'all' }), 'volume_db', 'target_tracks', 'volume_db');
      case 'set_mixer_tracks_volume_percent':
        return asMap(await this.tryCall('get_mixer_tracks_volume', { target_tracks: mixerTarget ?? 'all' }), 'volume_percent', 'target_tracks', 'percent');
      case 'set_mixer_tracks_pan': {
        const session = await this.#sessionSafe();
        const indices = await this.#indices(mixerTarget, 'mixer', session.tracks);
        const map: Record<string, number> = {};
        for (const index of indices) {
          const track = session.tracks.find((entry) => entry.number === index);
          if (track?.pan !== null && track?.pan !== undefined) map[String(index)] = track.pan;
        }
        return Object.keys(map).length > 0 ? { target_tracks: 'mapping', pan: JSON.stringify(map) } : null;
      }
      case 'mute_channels':
      case 'solo_channels': {
        const session = await this.#sessionSafe();
        const indices = await this.#indices(channelTarget, 'channel', []);
        const values = indices.map((index) => session.channels.find((entry) => entry.index === index)?.[name === 'mute_channels' ? 'muted' : 'solo']);
        const first = values.find((value) => value !== undefined);
        if (first === undefined) return null;
        const uniform = values.every((value) => value === first) ? first : values.some(Boolean);
        return { target_channels: channels ?? 'all', ...(name === 'mute_channels' ? { muted: uniform ? 1 : 0 } : { value: uniform ? 1 : 0 }) };
      }
      case 'mute_mixer_tracks':
      case 'solo_mixer_tracks': {
        const session = await this.#sessionSafe();
        const indices = await this.#indices(mixerTarget, 'mixer', session.tracks);
        const values = indices.map((index) => session.tracks.find((entry) => entry.number === index)?.[name === 'mute_mixer_tracks' ? 'muted' : 'solo']);
        const first = values.find((value) => value !== undefined);
        if (first === undefined) return null;
        const uniform = values.every((value) => value === first) ? first : values.some(Boolean);
        return { target_tracks: tracks ?? 'all', ...(name === 'mute_mixer_tracks' ? { muted: uniform ? 1 : 0 } : { value: uniform ? 1 : 0 }) };
      }
      case 'set_channels_colour': {
        const indices = await this.#indices(channels && channels !== 'mapping' ? channels : colourKeys(args), 'channel', []);
        return indices.length > 0 ? { target_channels: 'mapping', colour: JSON.stringify(Object.fromEntries(indices.map((i) => [String(i), '#5C656A']))) } : null;
      }
      case 'set_mixer_tracks_colour': {
        const indices = await this.#indices(tracks && tracks !== 'mapping' ? tracks : colourKeys(args), 'mixer', []);
        return indices.length > 0 ? { target_tracks: 'mapping', colour: JSON.stringify(Object.fromEntries(indices.map((i) => [String(i), '#636C71']))) } : null;
      }
      case 'set_playlist_tracks_colour': {
        const indices = await this.#indices(tracks && tracks !== 'mapping' ? tracks : colourKeys(args), 'playlist', []);
        return indices.length > 0 ? { target_tracks: 'mapping', colour: JSON.stringify(Object.fromEntries(indices.map((i) => [String(i), '#485156']))) } : null;
      }
      case 'rename_channels': {
        const list = await this.#channelsSafe();
        const indices = await this.#indices(channels ?? mappingKeys(args, 'channel_mapping'), 'channel', list ? [] : []);
        const map: Record<string, string> = {};
        for (const index of indices) {
          const hit = (list.length > 0 ? list : (await this.#channelsSafe())).find((entry) => entry.index === index);
          if (hit) map[String(index)] = hit.name;
        }
        return Object.keys(map).length > 0 ? { channel_mapping: JSON.stringify(map) } : null;
      }
      case 'rename_mixer_tracks': {
        const session = await this.#sessionSafe();
        const indices = await this.#indices(tracks ?? mappingKeys(args, 'track_mapping'), 'mixer', session.tracks);
        const map: Record<string, string> = {};
        for (const index of indices) {
          const hit = session.tracks.find((entry) => entry.number === index);
          if (hit) map[String(index)] = hit.name;
        }
        return Object.keys(map).length > 0 ? { track_mapping: JSON.stringify(map) } : null;
      }
      case 'rename_playlist_tracks': {
        const names = parsePlaylistNames(await this.tryCall('get_playlist_track_names'));
        const indices = await this.#indices(tracks ?? mappingKeys(args, 'track_mapping'), 'playlist', []);
        const map: Record<string, string> = {};
        for (const index of indices) if (names[index - 1]) map[String(index)] = names[index - 1]!;
        return Object.keys(map).length > 0 ? { track_mapping: JSON.stringify(map) } : null;
      }
      case 'set_mixer_routing': {
        const source = str(args, 'source_track');
        const dest = str(args, 'dest_track');
        if (!source || !dest) return null;
        const routing = await this.tryCall('get_mixer_routing');
        const row = routingLine(routing, source, dest);
        return row ? { source_track: source, dest_track: dest, active: row.active ? 1 : 0, level: row.level } : null;
      }
      case 'route_channels_to_mixer': {
        const list = await this.#channelsSafe();
        const indices = await this.#indices(channelTarget, 'channel', []);
        const first = indices[0];
        if (first === undefined) return null;
        const hit = list.find((entry) => entry.index === first);
        return { target_channels: String(first), mixer_track_target: String(hit?.track ?? 0) };
      }
      default:
        return null;
    }
  }

  async #sessionSafe(): Promise<SessionData> {
    try {
      return await this.session();
    } catch {
      return { raw: '', channels: [], tracks: [] };
    }
  }

  async #channelsSafe(): Promise<ChannelInfo[]> {
    try {
      return await this.channels();
    } catch {
      return [];
    }
  }

  async #indices(target: string | null, kind: 'channel' | 'mixer' | 'playlist', tracks: MixerInfo[]): Promise<number[]> {
    if (!target) return [];
    const parsed = asRecord(parseMaybeJson(target));
    if (parsed) return Object.keys(parsed).map(Number).filter(Number.isFinite);
    const values = target.split(',').map((entry) => entry.trim()).filter(Boolean);
    const out: number[] = [];
    if (values.some((entry) => ['all', 'all_inserts', 'selected', 'master'].includes(entry.toLowerCase()))) {
      if (kind === 'channel') out.push(...(await this.#channelsSafe()).map((entry) => entry.index));
      else if (kind === 'mixer') out.push(0, ...tracks.map((entry) => entry.number));
      else out.push(...parsePlaylistNames(await this.tryCall('get_playlist_track_names')).map((_, i) => i + 1));
      return [...new Set(out)];
    }
    const known = kind === 'channel' ? await this.#channelsSafe() : [];
    for (const value of values) {
      const n = Number(value);
      if (Number.isInteger(n)) {
        out.push(n);
        continue;
      }
      const hit = known.find((entry) => nameMatches(entry.name, value)) ?? tracks.find((entry) => nameMatches(entry.name, value));
      if (hit) out.push(kind === 'channel' ? (hit as ChannelInfo).index : (hit as MixerInfo).number);
    }
    return [...new Set(out)];
  }

  #style(styleId: string | null): StyleProfile {
    if (styleId) return this.#styles.get(styleId);
    const all = this.#styles.list();
    const first = all[0];
    if (!first) throw new ToolError('нет загруженных стилей');
    if (all.length > 1) throw new ToolError(`выбери styleId: ${all.map((s) => s.id).join(', ')}`);
    return this.#styles.get(first.id);
  }

  async ensureChannel(
    role: RoleName,
    plugin: string | null,
    name: string | null,
    colour: string | null,
    track: number | null,
    matchByRole = true,
  ): Promise<{
    channel: ChannelInfo;
    added: boolean;
    plugin: string;
    substitutedFrom?: string;
  }> {
    const display = name ?? ROLE_DISPLAY[role];
    const before = await this.channels();
    const existing =
      name
        ? before.find((channel) => channel.name.trim().toLowerCase() === display.trim().toLowerCase())
        : matchByRole
          ? findExistingChannelForRole(before, role, display)
          : before.find((channel) => channel.name.trim().toLowerCase() === display.trim().toLowerCase());
    if (existing) {
      if (track !== null) await this.call('route_channels_to_mixer', { target_channels: String(existing.index), mixer_track_target: String(track) });
      if (colour) await this.call('set_channels_colour', { target_channels: String(existing.index), colour });
      return { channel: existing, added: false, plugin: existing.plugin };
    }
    let inventory = await this.inventory();
    let chosen = plugin;
    let substitutedFrom: string | undefined;
    if (chosen) {
      let matched = findPluginInInventory(chosen, inventory.generators);
      if (!matched) {
        inventory = await this.inventory(true);
        matched = findPluginInInventory(chosen, inventory.generators);
      }
      if (matched) {
        chosen = matched.name;
      } else {
        const fallback = chooseGenerator(role, inventory);
        substitutedFrom = chosen;
        chosen = fallback;
      }
    } else {
      chosen = chooseGenerator(role, inventory);
    }
    await this.call('add_channel', { plugin: chosen });
    const after = await this.channels();
    const added = after.filter((channel) => !before.some((old) => old.index === channel.index && old.name === channel.name));
    const channel = added[added.length - 1] ?? after[after.length - 1];
    if (!channel) throw new ToolError('канал добавлен, но не найден в списке');
    const finalName = name ?? (plugin && !matchByRole ? chosen : display);
    await this.call('rename_channels', { channel_mapping: JSON.stringify({ [String(channel.index)]: finalName }) });
    channel.name = finalName;
    channel.plugin = chosen;
    const colourValue = colour ?? ROLE_COLOUR[role];
    if (colourValue) await this.call('set_channels_colour', { target_channels: String(channel.index), colour: colourValue });
    if (track !== null) await this.call('route_channels_to_mixer', { target_channels: String(channel.index), mixer_track_target: String(track) });
    return { channel, added: true, plugin: chosen, ...(substitutedFrom ? { substitutedFrom } : {}) };
  }
}

// ─── handler map (filled below) ──────────────────────────────────────────────

type Handler = (registry: Registry, ctx: Ctx) => Promise<ToolResult>;
const handlers: Record<string, Handler> = {};

export function createToolRegistry(
  bridge: BridgeLike,
  journal: Journal,
  styles: StyleStore,
  skills?: SkillStore,
  uploads?: UploadStore,
  getSampleDirs?: () => Promise<string[]>,
  chains?: ChainStore,
  onProgress?: (ev: ProgressCallbackEvent) => void,
  home?: string,
): ToolRegistry {
  return new Registry(bridge, journal, styles, skills, uploads, getSampleDirs, chains, onProgress, home);
}

// ─── plan validation used by the LLM layer ───────────────────────────────────

/**
 * Validate a planned call against the live/seed catalog and the domain schemas.
 * Returns [] when the tool exists and its args fit; writes are never executed.
 */
export function validateToolCall(name: unknown, args: unknown, catalog: ToolDescriptor[]): string[] {
  if (typeof name !== 'string' || !name.trim()) return ['item.tool: обязателен'];
  const descriptor =
    catalog.find((tool) => tool.name === name) ??
    CATALOG_SEED.find((tool) => tool.name === name) ??
    domainDescriptors().find((tool) => tool.name === name);
  if (!descriptor) return [`item.tool: неизвестный инструмент «${name}»`];
  if (args === undefined) return validateArgs(descriptor.inputSchema, {});
  if (!asRecord(args)) return ['item.args: ожидается объект'];
  return validateArgs(descriptor.inputSchema, args);
}

// ─── snapshot / inventory / instruments / scaffold ───────────────────────────

handlers['project_snapshot'] = async (registry, ctx) => {
  const snapshot = await registry.snapshot();
  const channels = parseChannelNames(String(snapshot['channels'] ?? ''));
  const tracks = parseSessionData(snapshot['context']).tracks;
  const summary = [
    `Снимок проекта${str(ctx.args, 'label') ? ` «${str(ctx.args, 'label')}»` : ''}.`,
    `Темп: ${String(snapshot['tempo'] || '?').replace(/\.$/, '')}.`,
    `Каналов: ${channels.length}.`,
    `Микшерных дорожек: ${tracks.length}.`,
    ctx.dryRun ? 'DRY: только чтение.' : 'Записан в журнал до правок.',
    '',
    JSON.stringify(snapshot, null, 1),
  ].join('\n');
  if (!ctx.dryRun) await registry.record('project_snapshot', ctx.args, ctx.planId, snapshot, { summary }, true);
  return ok(summary);
};

handlers['instrument_inventory'] = async (registry, ctx) => {
  const inventory = await registry.inventory(ctx.args['refresh'] === true);
  const customGenerators = inventory.generators.filter((item) => item.isCustom);
  const customEffects = inventory.effects.filter((item) => item.isCustom);
  const payload = {
    generators: inventory.generators,
    effects: inventory.effects,
    customGenerators: customGenerators.length,
    customEffects: customEffects.length,
    warnings: inventory.warnings,
  };
  if (!ctx.dryRun) await registry.record('instrument_inventory', ctx.args, ctx.planId, { scannedAt: inventory.scannedAt }, { count: inventory.generators.length + inventory.effects.length, custom: customGenerators.length + customEffects.length }, true);
  const text = [
    'Инвентарь браузера FL (Plugin database + Installed).',
    `Генераторов: ${inventory.generators.length} (кастомных VST/CLAP: ${customGenerators.length}), эффектов: ${inventory.effects.length} (кастомных VST/CLAP: ${customEffects.length}).`,
    inventory.warnings.length > 0 ? `Предупреждения: ${inventory.warnings.join('; ')}` : '',
    ctx.dryRun ? 'DRY: кэш не обновлён.' : '',
    '',
    JSON.stringify(payload, null, 1),
  ]
    .filter((line) => line !== '')
    .join('\n');
  return ok(text);
};

handlers['instrument_add'] = async (registry, ctx) => {
  const roleRaw = str(ctx.args, 'role');
  const plugin = str(ctx.args, 'plugin');
  if (!roleRaw && !plugin) throw new ToolError('нужен role или plugin');
  const hasRole = Boolean(roleRaw && (ROLE_NAMES as readonly string[]).includes(roleRaw));
  const role = (hasRole ? roleRaw : 'lead') as RoleName;
  const name = str(ctx.args, 'name') ?? (hasRole ? null : plugin);
  const colour = str(ctx.args, 'colour');
  const track = numArg(ctx.args, 'track');
  if (ctx.dryRun) {
    const inventory = await registry.inventory();
    const matched = plugin ? findPluginInInventory(plugin, inventory.generators) : null;
    const chosen = matched?.name ?? plugin ?? chooseGenerator(role, inventory);
    return ok(`DRY instrument_add: канал «${name ?? ROLE_DISPLAY[role]}», плагин «${chosen}», цвет ${colour ?? ROLE_COLOUR[role]}${track !== null ? `, дорожка ${track}` : ''}.`);
  }
  const before = await registry.channels();
  const result = await registry.ensureChannel(role, plugin, name, colour, track, hasRole);
  const subNote = result.substitutedFrom ? ` (вместо отсутствующего «${result.substitutedFrom}»)` : '';
  const summary = result.added
    ? `Добавлен канал «${result.channel.name}» (${result.plugin})${subNote}${track !== null ? `, маршрут в дорожку ${track}` : ''}.`
    : `Канал «${result.channel.name}» уже был — настройки обновлены без дубля.`;
  await registry.record('instrument_add', ctx.args, ctx.planId, before, await registry.channels(), true);
  return ok(summary);
};

function occupiedMixerSlots(sessionRaw: string, trackNum: number): Set<number> {
  const occupied = new Set<number>();
  const data = asRecord(parseMaybeJson(sessionRaw));
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    const idx = Number(record['index'] ?? record['track'] ?? record['number'] ?? NaN);
    if (idx === trackNum && Array.isArray(record['effect_plugins'])) {
      for (const fx of record['effect_plugins'] as unknown[]) {
        const fxRec = asRecord(fx);
        const slot = Number(fxRec?.['slot'] ?? NaN);
        if (Number.isInteger(slot) && slot >= 1 && slot <= 10) occupied.add(slot);
      }
    }
    for (const child of Object.values(record)) {
      if (typeof child === 'object' && child !== null) visit(child);
    }
  };
  visit(data);
  return occupied;
}

function resolveMixerTrackTarget(
  session: SessionData,
  targetText: string,
): { trackNum: number | null; channelHit?: ChannelInfo } {
  const clean = targetText.trim();
  const lower = clean.toLowerCase();
  if (/^master$/i.test(clean)) return { trackNum: 0 };

  const channelResult = (channel: ChannelInfo): { trackNum: number | null; channelHit: ChannelInfo } => ({
    trackNum: channel.track !== null && channel.track > 0 ? channel.track : null,
    channelHit: channel,
  });

  const exactTrack = session.tracks.find((t) => t.name.trim().toLowerCase() === lower);
  if (exactTrack) return { trackNum: exactTrack.number };

  const exactChannel = session.channels.find((c) => c.name.trim().toLowerCase() === lower);
  if (exactChannel) return channelResult(exactChannel);

  if (/^\d+$/.test(clean)) {
    const n = Number(clean);
    if (n >= 0 && n <= 125) return { trackNum: n };
  }

  const role = inferRoleFromText(clean);
  const channelHit =
    session.channels.find((c) => nameMatches(c.name, clean)) ??
    (role ? findExistingChannelForRole(session.channels, role, clean) : undefined);
  if (channelHit) return channelResult(channelHit);

  const trackHit =
    session.tracks.find((t) => t.number > 0 && nameMatches(t.name, clean)) ??
    (role
      ? session.tracks.find((t) => t.number > 0 && ROLE_MATCH_RE[role].test(t.name) && (role !== 'bass' || !DRUM_NAME_RE.test(t.name)))
      : undefined);
  if (trackHit) return { trackNum: trackHit.number };

  if (role === 'bass') {
    const pluginHit = session.channels.find(isBassPluginCandidate);
    if (pluginHit) return channelResult(pluginHit);
  }

  return { trackNum: null };
}

async function resolveOrEnsureChannel(
  registry: Registry,
  targetText: string,
  fallbackRole: RoleName,
  dryRun = false,
): Promise<ChannelInfo> {
  try {
    return await registry.resolveChannel(targetText);
  } catch (err) {
    if (dryRun) {
      return {
        index: 0,
        name: targetText.trim() || ROLE_DISPLAY[fallbackRole],
        plugin: 'dry-run',
        track: ROLE_TRACK[fallbackRole],
      };
    }
    const clean = targetText.trim();
    const role = (clean ? inferRoleFromText(clean) : null) ?? fallbackRole;
    const ensured = await registry.ensureChannel(
      role,
      null,
      clean || ROLE_DISPLAY[role],
      ROLE_COLOUR[role],
      ROLE_TRACK[role],
      false,
    );
    if (!ensured?.channel) throw err;
    return ensured.channel;
  }
}

async function configureEffectPreset(
  registry: Registry,
  trackNum: number,
  slot: number,
  effectName: string,
  role: RoleName | null,
): Promise<string[]> {
  const rawList = await registry.tryCall('get_plugin_parameter_list', {
    target: String(trackNum),
    slot_number: slot,
  });
  const params = parseParameterList(rawList);
  if (params.length === 0) return [];

  const desired: Array<[RegExp, number]> = [];
  if (/parametric eq\s*2/i.test(effectName)) {
    const bands: Record<number, number> =
      role === 'kick'
        ? { 2: 0.57, 3: 0.43, 5: 0.54 }
        : role === 'bass'
          ? { 2: 0.56, 4: 0.44, 7: 0.38 }
          : role === 'snare'
            ? { 1: 0.30, 3: 0.55, 6: 0.57 }
            : role === 'hats'
              ? { 1: 0.20, 2: 0.28, 7: 0.56 }
              : role === 'lead'
                ? { 1: 0.26, 2: 0.40, 5: 0.55, 7: 0.54 }
                : role === 'pad'
                  ? { 1: 0.24, 2: 0.38, 4: 0.44 }
                  : { 1: 0.35, 7: 0.54 };
    for (const [band, value] of Object.entries(bands)) {
      desired.push([new RegExp(`^band\\s*${band}\\b.*(level|gain)`, 'i'), value]);
    }
  } else if (/compressor/i.test(effectName)) {
    const comp =
      role === 'kick'
        ? { threshold: 0.72, ratio: 0.18, attack: 0.25, release: 0.18, gain: 0.56 }
        : role === 'bass'
          ? { threshold: 0.68, ratio: 0.22, attack: 0.12, release: 0.22, gain: 0.53 }
          : role === 'snare'
            ? { threshold: 0.74, ratio: 0.16, attack: 0.20, release: 0.16, gain: 0.55 }
            : { threshold: 0.78, ratio: 0.12, attack: 0.18, release: 0.25, gain: 0.52 };
    desired.push(
      [/^threshold$/i, comp.threshold],
      [/^ratio$/i, comp.ratio],
      [/^attack$/i, comp.attack],
      [/^release$/i, comp.release],
      [/^gain$/i, comp.gain],
    );
  } else if (/delay\s*3/i.test(effectName)) {
    desired.push(
      [/^wet(\s*level)?$/i, 0.22],
      [/^(feedback\s*level|feedback)$/i, 0.34],
      [/cutoff/i, 0.46],
      [/^dry(\s*level)?$/i, 1.0],
    );
  } else if (/ree?verb\s*2/i.test(effectName)) {
    desired.push(
      [/^wet(\s*level)?$/i, role === 'pad' ? 0.40 : 0.22],
      [/^decay(\s*time)?$/i, role === 'pad' ? 0.52 : 0.34],
      [/low\s*cut/i, 0.35],
      [/high\s*cut/i, 0.55],
    );
  } else if (/soft\s*clipper/i.test(effectName)) {
    desired.push([/^threshold$/i, 0.65], [/^post(\s*gain)?$/i, 0.82]);
  } else if (/limiter/i.test(effectName)) {
    desired.push([/^ceiling$/i, 0.95], [/^gain$/i, 0.55]);
  }

  const applied: string[] = [];
  for (const [pattern, value] of desired) {
    const hit = params.find((p) => pattern.test(p.name));
    if (!hit) continue;
    const res = await registry.tryCall('set_plugin_parameter_value', {
      target: String(trackNum),
      param_identifier: hit.id,
      value,
      slot_number: slot,
    });
    if (!/error/i.test(res)) applied.push(`${hit.name}=${value}`);
  }
  return applied;
}

handlers['effect_add'] = async (registry, ctx) => {
  const wanted = str(ctx.args, 'plugin');
  const targetRaw = ctx.args['target'];
  if (!wanted) throw new ToolError('plugin обязателен');
  if (targetRaw === undefined || targetRaw === null || String(targetRaw).trim() === '') {
    throw new ToolError('target обязателен (дорожка микшера или имя канала)');
  }
  let inventory = await registry.inventory();
  let matched = findPluginInInventory(wanted, inventory.effects);
  if (!matched) {
    inventory = await registry.inventory(true);
    matched = findPluginInInventory(wanted, inventory.effects);
  }
  if (!matched) {
    throw new ToolError(
      `Эффект «${wanted}» не найден в базе плагинов. Примеры: ${inventory.effects.slice(0, 15).map((i) => i.name).join(', ')}`,
    );
  }

  const targetText = String(targetRaw).trim();
  const session = await registry.session();
  const resolvedTarget = resolveMixerTrackTarget(session, targetText);
  let trackNum: number | null = resolvedTarget.trackNum;
  let routedNote = '';
  const channelHit = resolvedTarget.channelHit;
  const channelRole = (channelHit ? roleForChannel(channelHit) : null) ?? normalizeRole(targetText);

  if (channelHit && (trackNum === null || trackNum <= 0)) {
    trackNum = (channelRole ? ROLE_TRACK[channelRole] : null) ?? Math.min(125, channelHit.index + 10);
    if (!ctx.dryRun) {
      await registry.call('route_channels_to_mixer', {
        target_channels: String(channelHit.index),
        mixer_track_target: String(trackNum),
      });
      routedNote = ` (канал «${channelHit.name}» направлен на Insert ${trackNum})`;
    }
  }
  if (trackNum === null) {
    throw new ToolError(`Не удалось определить микшерную дорожку для «${targetText}»`);
  }

  const requestedSlot = numArg(ctx.args, 'slot');
  let slot = requestedSlot !== null ? clamp(Math.round(requestedSlot), 1, 10) : 1;
  if (requestedSlot === null) {
    const occupied = occupiedMixerSlots(session.raw, trackNum);
    let free = 1;
    while (free <= 10 && occupied.has(free)) free += 1;
    slot = free <= 10 ? free : 1;
  }

  if (ctx.dryRun) {
    return ok(
      `DRY effect_add: эффект «${matched.name}» [${matched.format ?? 'Fruity'}] → дорожка ${trackNum === 0 ? 'Master' : `Insert ${trackNum}`}, слот ${slot}.`,
    );
  }

  const before = { target: trackNum, slot, occupied: [...occupiedMixerSlots(session.raw, trackNum)] };
  await registry.call('add_effect', {
    plugin: matched.name,
    target_tracks: String(trackNum),
    slot_number: slot,
  });

  const explicitParams = asRecord(ctx.args['params']);
  const tunedNotes: string[] = [];
  let paramsInfo = '';
  if (explicitParams && Object.keys(explicitParams).length > 0) {
    const rawParams = await registry.tryCall('get_plugin_parameter_list', {
      target: String(trackNum),
      slot_number: slot,
    });
    const parsedParams = parseParameterList(rawParams);
    for (const [k, rawV] of Object.entries(explicitParams)) {
      const val = Number(rawV);
      if (!Number.isFinite(val)) continue;
      const hit = matchPluginParam(parsedParams, k);
      if (!hit) continue;
      await registry.tryCall('set_plugin_parameter_value', {
        target: String(trackNum),
        param_identifier: hit.id,
        value: clamp(val, 0, 1),
        slot_number: slot,
      });
      tunedNotes.push(`${hit.name}=${clamp(val, 0, 1)}`);
    }
  } else {
    tunedNotes.push(...(await configureEffectPreset(registry, trackNum, slot, matched.name, channelRole)));
  }

  if (ctx.args['inspect_params'] !== false) {
    const rawParams = await registry.tryCall('get_plugin_parameter_list', {
      target: String(trackNum),
      slot_number: slot,
    });
    const parsedParams = parseParameterList(rawParams);
    if (parsedParams.length > 0) {
      paramsInfo = ` Параметры (${parsedParams.length}): ${parsedParams.slice(0, 12).map((p) => p.name).join(', ')}.`;
    }
  }

  await registry.record(
    'effect_add',
    ctx.args,
    ctx.planId,
    before,
    { plugin: matched.name, format: matched.format, track: trackNum, slot, tuned: tunedNotes },
    true,
  );
  return ok(
    `Подключён эффект «${matched.name}» [${matched.format ?? 'Fruity'}] на ${trackNum === 0 ? 'Master' : `Insert ${trackNum}`}, слот ${slot}${routedNote}.${tunedNotes.length > 0 ? ` Настроены ручки: ${tunedNotes.join(', ')}.` : ''}${paramsInfo}`,
  );
};

handlers['project_scaffold'] = async (registry, ctx) => {
  const seed = numArg(ctx.args, 'seed') ?? 1;
  const styleId = str(ctx.args, 'styleId');
  const requestedKey = str(ctx.args, 'key');
  const profile = registry.style(styleId);
  const effectiveProfile = requestedKey ? { ...profile, keys: [requestedKey] } : profile;
  const inventory = await registry.inventory();
  const scaffold = planScaffold(effectiveProfile, seed);
  const bpm = clamp(Math.round(numArg(ctx.args, 'bpm') ?? (profile.bpm[0] + profile.bpm[1]) / 2), 40, 300);
  const steps: string[] = [];
  const channelPlan = scaffold.channels.map((channel) => ({
    role: channel.role as RoleName,
    name: ROLE_DISPLAY[channel.role as RoleName] ?? channel.role,
    plugin: chooseGenerator(channel.role as RoleName, inventory),
    colour: channel.colour,
    track: ROLE_TRACK[channel.role as RoleName] ?? 10,
  }));
  const chainPlan = Object.entries(profile.chains)
    .map(([role, chain]) => ({ role: normalizeRole(role), effects: chain.map((fx) => chooseEffect(fx, inventory)).filter((fx): fx is string => Boolean(fx)) }))
    .filter((entry): entry is { role: RoleName; effects: string[] } => entry.role !== null && entry.effects.length > 0);
  const noteCount = scaffold.notes.reduce((sum, note) => sum + note.notes.length, 0);
  if (ctx.dryRun) {
    return ok(
      [
        `DRY project_scaffold «${profile.name || profile.id}» seed=${seed}:`,
        `темп ${bpm} BPM, каналов ${channelPlan.length}, нот ${noteCount}, секций ${scaffold.sections.length}.`,
        ...channelPlan.map((c) => `  ${c.name}: ${c.plugin} → дорожка ${c.track}`),
        `цепи эффектов: ${chainPlan.map((c) => `${c.role}: ${c.effects.join(' + ')}`).join('; ') || 'нет доступных'}`,
        `плейлист: переименовать первые ${scaffold.sections.length} дорожек в секции.`,
      ].join('\n'),
    );
  }
  const before = await registry.snapshot();
  await registry.call('set_tempo', { bpm });
  steps.push(`темп ${bpm} BPM`);
  // Channels first, keeping exact resolved ChannelInfo per role (never re-match '808' onto '808 Kick').
  const resolvedByRole = new Map<RoleName, ChannelInfo>();
  for (const planned of channelPlan) {
    const result = await registry.ensureChannel(planned.role, planned.plugin, planned.name, planned.colour, planned.track);
    resolvedByRole.set(planned.role, result.channel);
    steps.push(`${result.added ? 'добавлен' : 'используется'} канал «${result.channel.name}»`);
  }

  // Buses: drums and music route to Master, role tracks route to their bus.
  await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify({ [String(DRUM_BUS)]: 'FLAI Drums', [String(MUSIC_BUS)]: 'FLAI Music' }) });
  for (const planned of channelPlan) {
    const bus = ['kick', 'snare', 'hats', 'perc'].includes(planned.role) ? DRUM_BUS : MUSIC_BUS;
    await registry.tryCall('set_mixer_routing', { source_track: String(planned.track), dest_track: String(bus), active: 1, level: 0.8 });
  }
  await registry.tryCall('set_mixer_routing', { source_track: String(DRUM_BUS), dest_track: '0', active: 1, level: 1 });
  await registry.tryCall('set_mixer_routing', { source_track: String(MUSIC_BUS), dest_track: '0', active: 1, level: 1 });
  steps.push(`шины: ${DRUM_BUS} (барабаны), ${MUSIC_BUS} (музыка)`);
  // Effect chains on role tracks.
  for (const chain of chainPlan) {
    const track = ROLE_TRACK[chain.role];
    if (!track) continue;
    for (const [i, effect] of chain.effects.entries()) {
      try {
        await registry.call('add_effect', { plugin: effect, target_tracks: String(track), slot_number: i + 1 });
        const tuned = await configureEffectPreset(registry, track, i + 1, effect, chain.role);
        steps.push(tuned.length > 0 ? `${track}: ${effect} (${tuned.length} ручек)` : `${track}: ${effect}`);
      } catch {
        // an occupied slot is not fatal
      }
    }
  }
  // Write a tight playable loop (preferring the main hook section, max 8 bars = 128 steps)
  // starting at beat 0 so Lead + 808 + Pad + Drums all play together immediately.
  const mainSection =
    scaffold.sections.find(([name]) => name.startsWith('hook')) ??
    scaffold.sections[0];
  const mainName = mainSection?.[0] ?? 'hook';
  const loopBars = Math.min(8, mainSection?.[1] ?? 8);
  const maxStep = loopBars * 16;
  const perChannel = new Map<RoleName, Array<{ pitch: number; start: number; length: number; velocity: number }>>();
  for (const noteBlock of scaffold.notes.filter((block) => block.pattern === mainName)) {
    const role = noteBlock.channel as RoleName;
    const list = perChannel.get(role) ?? [];
    for (const note of noteBlock.notes) {
      if (note.start >= maxStep) continue;
      list.push({ pitch: note.pitch, start: note.start / 4, length: Math.max(0.01, note.length / 4), velocity: note.velocity });
    }
    if (list.length > 0) perChannel.set(role, list);
  }
  if (!perChannel.has('pad')) {
    const padBlock = scaffold.notes.find((block) => block.channel === 'pad');
    if (padBlock) {
      const list = padBlock.notes
        .filter((note) => note.start < maxStep)
        .map((note) => ({ pitch: note.pitch, start: note.start / 4, length: Math.max(0.01, note.length / 4), velocity: note.velocity }));
      if (list.length > 0) perChannel.set('pad', list);
    }
  }
  let written = 0;
  const DRUM_ROLES = new Set<RoleName>(['kick', 'snare', 'hats', 'perc']);
  for (const [role, notes] of perChannel) {
    const hit = resolvedByRole.get(role);
    if (!hit) continue;
    // Single-sample FL Sampler channels play at original pitch on C5 (MIDI 60).
    const isSampler = !hit.plugin || /sampler/i.test(hit.plugin);
    const adjusted =
      DRUM_ROLES.has(role) && isSampler
        ? notes.map((note) => ({ ...note, pitch: 60 }))
        : notes;
    written += await registry.writeNotes(hit, adjusted, 'replace');
    steps.push(`ноты ${hit.name}: ${adjusted.length}`);
  }
  // Playlist track labels for the sections.
  const playlistBefore = await registry.tryCall('get_playlist_track_names');
  if (playlistBefore) {
    if (scaffold.sections.length > 0) {
      const mapping: Record<string, string> = {};
      scaffold.sections.forEach(([name], i) => {
        mapping[String(i + 1)] = name;
      });
      await registry.tryCall('rename_playlist_tracks', { track_mapping: JSON.stringify(mapping) });
    }
  }
  await registry.call('set_mixer_tracks_volume_db', {
    target_tracks: String(DRUM_BUS),
    volume_db: String(round1(profile.mix['drums'] ?? -6)),
  }).catch(() => {});
  steps.push(`записано нот: ${written}`);
  const after = await registry.snapshot();
  await registry.record('project_scaffold', { ...ctx.args, seed }, ctx.planId, before, after, true);
  return ok(
    [
      `Каркас «${profile.name || profile.id}» seed=${seed} построен (${bpm} BPM, ${scaffold.sections.length} секций).`,
      `Каналов: ${channelPlan.length}, нот: ${written}.`,
      `Правила стиля: ${profile.rules.join('; ')}.`,
      '',
      ...steps.map((step) => `• ${step}`),
      '',
      'Проверка: снимок до/после записан в журнал. Клипы ставятся clip_place по дорожкам, ноты — в одном паттерне на канал.',
    ].join('\n'),
  );
};

// ─── notes / patterns / clips ────────────────────────────────────────────────

const NOTE_BASE: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** FL note number (48 = C4). A bare number is passed through. */
function toPitch(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(clamp(value, 0, 131));
  const text = String(value ?? '').trim();
  const match = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(text);
  if (!match || !match[1] || !match[3]) throw new ToolError(`нота «${text}» не распознана (пример: C4, F#3)`);
  const accidental = match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0;
  return clamp((NOTE_BASE[match[1].toUpperCase()] ?? 0) + accidental + Number(match[3]) * 12, 0, 131);
}

function toVelocity(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  return clamp(n <= 1 ? n * 127 : n, 1, 127);
}

interface ScriptNote {
  pitch: number;
  start: number;
  length: number;
  velocity: number;
  slide?: boolean;
}

function parseNotes(raw: unknown): ScriptNote[] {
  if (!Array.isArray(raw)) throw new ToolError('notes должен быть массивом');
  return raw.map((entry, index) => {
    const record = asRecord(entry);
    if (!record) throw new ToolError(`notes/${index}: ожидается объект`);
    const start = Number(record['start'] ?? 0);
    const length = Number(record['length'] ?? 0.25);
    if (!Number.isFinite(start) || start < 0) throw new ToolError(`notes/${index}: start должен быть ≥ 0`);
    if (!Number.isFinite(length) || length <= 0) throw new ToolError(`notes/${index}: length должен быть > 0`);
    return {
      pitch: toPitch(record['pitch']),
      start,
      length,
      velocity: toVelocity(record['velocity']),
      slide: record['slide'] === true,
    };
  });
}

function parsePlaylistNames(text: string): string[] {
  const parsed = parseMaybeJson(text);
  if (Array.isArray(parsed)) {
    return parsed
      .map((entry) => {
        if (typeof entry === 'string') return entry.replace(/^\d+[.):\t -]+/, '').trim();
        const record = asRecord(entry);
        const name = record?.['name'];
        return typeof name === 'string' ? name : '';
      })
      .filter(Boolean);
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+[.):\t -]+/, '').trim())
    .filter(Boolean);
}

handlers['pattern_read'] = async (registry, ctx) => {
  const wanted = String(ctx.args['channel']);
  const limit = clamp(Math.round(numArg(ctx.args, 'limit') ?? 120), 1, 1000);
  let channel: ChannelInfo;
  try {
    channel = await registry.resolveChannel(wanted);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return ok(`Канал «${wanted}» пока не создан (0 нот). ${msg}`);
  }
  if (ctx.dryRun) {
    return ok(`DRY pattern_read: прочитать до ${limit} нот из канала «${channel.name}».`);
  }
  await registry.call('open_piano_roll_for_channel', { target_channel: String(channel.index) });
  const source = [
    'import json',
    'import flpianoroll as flp',
    'score = flp.score',
    'ppq = score.PPQ if score.PPQ > 0 else 96',
    'notes = []',
    `for i in range(min(score.noteCount, ${limit})):`,
    '    n = score.getNote(i)',
    '    notes.append([int(n.number), round(n.time / ppq, 3), round(n.length / ppq, 3), round(n.velocity, 3), 1 if n.slide else 0])',
    "raise RuntimeError('FLAI_NOTES:' + json.dumps({'ppq': ppq, 'total': score.noteCount, 'notes': notes}))",
  ].join('\n');
  const raw = await registry.call('run_piano_roll_script', { source });
  const marker = /FLAI_NOTES:(\{[^\n\r]*\})/.exec(raw)?.[1];
  if (!marker) {
    throw new ToolError(`Не удалось прочитать ноты канала «${channel.name}»: ${raw.slice(0, 300)}`);
  }
  const parsed = parseMaybeJson(marker) as {
    ppq?: number;
    total?: number;
    notes?: Array<[number, number, number, number, number]>;
  } | null;
  const total = parsed?.total ?? 0;
  const notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
  const formatted = notes.map(([pitch, start, length, velocity, slide]) => ({
    pitch,
    start,
    length,
    velocity: Math.round(velocity * 127),
    ...(slide ? { slide: true } : {}),
  }));
  const maxEnd = notes.reduce((max, [, start, length]) => Math.max(max, start + length), 0);
  return ok(
    [
      `Канал «${channel.name}» (#${channel.index}): всего нот ${total}, показано ${formatted.length}, длина ${round1(maxEnd / 4)} такт(ов).`,
      JSON.stringify(formatted),
    ].join('\n'),
  );
};

function humanizeNotes(notes: ScriptNote[], amount: number, seed = 42): ScriptNote[] {
  if (amount <= 0) return notes;
  const k = clamp(amount, 0, 1);
  const rng = mulberry32(seed);
  return notes.map((note, idx) => {
    const jitter = idx === 0 ? 0 : (rng() - 0.5) * 0.06 * k;
    const vShift = (rng() - 0.5) * 24 * k;
    return {
      ...note,
      start: Math.max(0, round2(note.start + jitter)),
      velocity: clamp(Math.round(note.velocity + vShift), 1, 127),
    };
  });
}

function applyDropGap(notes: ScriptNote[], bars: number): ScriptNote[] {
  if (bars < 1 || notes.length <= 1) return notes;
  const cutoff = (bars - 1) * 4 + 2;
  const kept = notes.filter((n) => n.start < cutoff - 1e-6);
  return kept.length > 0 ? kept : notes;
}

function applyDropGapIfRequested(
  notes: ScriptNote[],
  bars: number,
  dropGap: boolean,
  humanize: number,
  seed: number,
): ScriptNote[] {
  const gapped = dropGap ? applyDropGap(notes, bars) : notes;
  return humanizeNotes(gapped, humanize, seed);
}

handlers['pattern_write'] = async (registry, ctx) => {
  const chName = String(ctx.args['channel']);
  const channel = await resolveOrEnsureChannel(
    registry,
    chName,
    inferRoleFromText(chName) ?? 'lead',
    ctx.dryRun,
  );
  const humanize = clamp(numArg(ctx.args, 'humanize') ?? 0, 0, 1);
  const notes = humanizeNotes(parseNotes(ctx.args['notes']), humanize, 777);
  const mode = ctx.args['mode'] === 'append' ? 'append' : 'replace';
  if (notes.length === 0 && mode === 'append') throw new ToolError('append без нот нечего писать');
  const labels = [...new Set(notes.map((note) => note.pitch))].sort((a, b) => a - b);
  if (ctx.dryRun) {
    return ok(
      `DRY pattern_write: канал «${channel.name}», режим ${mode}, нот ${notes.length}, ноты ${labels.join(',')}, длина ${Math.max(0, ...notes.map((n) => n.start + n.length))} долей.`,
    );
  }
  const before = { channel: channel.name, plugin: channel.plugin, tracks: await registry.tryCall('get_playlist_track_names') };
  const written = await registry.writeNotes(channel, notes, mode);
  const session = await registry.session();
  const stillThere = session.channels.find((entry) => nameMatches(entry.name, channel.name));
  if (!stillThere) throw new ToolError(`после записи канал «${channel.name}» пропал из проекта`);
  const after = { channel: channel.name, written, mode, noteCount: notes.length };
  await registry.record('pattern_write', ctx.args, ctx.planId, before, after, true);
  return ok(
    [
      `Записано нот: ${written} в канал «${channel.name}» (${mode}).`,
      `Проверка: канал на месте (индекс ${stillThere.index}), PAQ ${PPQ} тиков/доля.`,
      notes.length > 0
        ? `Диапазон: ${labels[0]}…${labels[labels.length - 1]}, конец ${Math.max(...notes.map((n) => n.start + n.length)).toFixed(2)} долей.`
        : 'Паттерн очищен.',
      mode === 'replace' ? 'Идемпотентно: повтор с теми же нотами даёт тот же результат.' : 'Режим append дописывает ноты.',
    ].join('\n'),
  );
};

handlers['clip_place'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const bar = Math.max(0, Math.round(numArg(ctx.args, 'bar') ?? 1));
  const track = Math.max(1, Math.round(numArg(ctx.args, 'track') ?? 1));
  const names = parsePlaylistNames(await registry.call('get_playlist_track_names'));
  if (names.length > 0 && track > names.length) {
    throw new ToolError(`дорожки ${track} нет: в плейлисте ${names.length} дорожек`);
  }
  if (ctx.dryRun) {
    return ok(`DRY clip_place: открыть плейлист для канала «${channel.name}» (дорожка ${track}, такт ${bar}).`);
  }
  const before = { playlist: names, channel: channel.name };
  await registry.tryCall('show_or_hide_window', { window_name: 'playlist', state: 'show' });
  const after = { playlist: names, channel: channel.name, bar, track, manual: true };
  await registry.record('clip_place', ctx.args, ctx.planId, before, after, true);
  return ok(
    [
      `Плейлист открыт (канал «${channel.name}», целевая дорожка ${track}, такт ${bar}).`,
      'Ноты уже записаны в активный паттерн и сразу звучат в режиме Pattern (нажми Play).',
      'Ограничение FL Studio 2026 MCP: штатного глагола вставки клипов в Playlist нет (transport/ui недоступны в Piano Roll скриптах). Чтобы разложить в Song-режиме — поставь паттерн кистью в открытом Playlist.',
    ].join('\n'),
  );
};

// ─── mixing / measurement / render ───────────────────────────────────────────

const PAN_BY_ROLE: Partial<Record<RoleName, number>> = {
  hats: 0.15,
  perc: -0.25,
  lead: -0.1,
  pad: 0.05,
};

function roleForChannel(channel: ChannelInfo): RoleName | null {
  const name = channel.name.toLowerCase();
  if (/\b(kick|bd|bass\s*drum)\b/.test(name)) return 'kick';
  if (/\b(snare|sd)\b/.test(name)) return 'snare';
  if (/\b(hi[-\s]?hat|hats?|hh|cymbal)\b/.test(name)) return 'hats';
  if (/\b(perc|clap|rim|shaker|conga)\b/.test(name)) return 'perc';
  if (/\b(808|bass|sub)\b/.test(name)) return 'bass';
  if (/\b(lead|melody|pluck|bell|keys)\b/.test(name)) return 'lead';
  if (/\b(pad|strings|atmo|chord)\b/.test(name)) return 'pad';
  return null;
}

handlers['mix_apply'] = async (registry, ctx) => {
  const profile = registry.style(str(ctx.args, 'styleId'));
  const inventory = await registry.inventory();
  const overrides = asRecord(ctx.args['levels']) ?? {};
  const levels: Partial<Record<RoleName, number>> = {};
  for (const [key, value] of Object.entries(profile.mix)) {
    const role = normalizeRole(key);
    if (role && typeof value === 'number') {
      levels[role] = clamp(value, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB);
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    const role = normalizeRole(key);
    const n = Number(value);
    if (role && Number.isFinite(n)) {
      levels[role] = clamp(n, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB);
    }
  }
  const channels = await registry.channels();
  const mapped = ROLE_NAMES.map((role) => {
    const channel = channels.find((entry) => roleForChannel(entry) === role);
    return { role, channel: channel ?? null, track: ROLE_TRACK[role] };
  }).filter((entry) => entry.channel !== null);
  if (mapped.length === 0) throw new ToolError('каналы стиля не найдены — сначала project_scaffold');
  const levelsText = mapped
    .filter((entry) => levels[entry.role] !== undefined)
    .map((entry) => `${ROLE_DISPLAY[entry.role]} ${levels[entry.role]} dB`)
    .join(', ');
  const chains = ctx.args['chains'] !== false
    ? Object.entries(profile.chains)
        .map(([key, chain]) => ({
          role: normalizeRole(key),
          effects: chain.map((fx) => chooseEffect(fx, inventory)).filter((fx): fx is string => Boolean(fx)),
        }))
        .filter((chain): chain is { role: RoleName; effects: string[] } => chain.role !== null && chain.effects.length > 0)
    : [];
  if (ctx.dryRun) {
    return ok(
      [
        `DRY mix_apply «${profile.name || profile.id}»: ${levelsText || 'уровни по профилю'}.`,
        `шины: барабаны → ${DRUM_BUS}, музыка → ${MUSIC_BUS}, обе в Master.`,
        `панорама: ${Object.entries(PAN_BY_ROLE).map(([r, p]) => `${r} ${p}`).join(', ') || 'центр'}.`,
        `цепи: ${chains.map((c) => `${c.role}: ${c.effects.join(' + ')}`).join('; ') || 'нет доступных'}.`,
        ctx.args['sidechain'] === false ? 'сайдчейн выключен' : 'сайдчейн kick → bass будет включён',
      ].join('\n'),
    );
  }
  const before = {
    session: await registry.call('get_session_context', {}),
    volumes: await registry.tryCall('get_mixer_tracks_volume', { target_tracks: 'all' }),
    routing: await registry.tryCall('get_mixer_routing'),
  };
  const notes: string[] = [];
  const volumeMap: Record<string, number> = {};
  const panMap: Record<string, number> = {};
  for (const entry of mapped) {
    const volume = levels[entry.role];
    if (volume !== undefined) volumeMap[String(entry.track)] = round1(volume);
    const pan = PAN_BY_ROLE[entry.role];
    if (pan !== undefined) panMap[String(entry.track)] = pan;
  }
  await registry.tryCall('rename_mixer_tracks', {
    track_mapping: JSON.stringify(
      Object.fromEntries(mapped.map((entry) => [String(entry.track), ROLE_DISPLAY[entry.role]])),
    ),
  });
  await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify({ [String(DRUM_BUS)]: 'FLAI Drums', [String(MUSIC_BUS)]: 'FLAI Music' }) });
  for (const entry of mapped) {
    const bus = ['kick', 'snare', 'hats', 'perc'].includes(entry.role) ? DRUM_BUS : MUSIC_BUS;
    await registry.tryCall('set_mixer_routing', { source_track: String(entry.track), dest_track: String(bus), active: 1, level: 0.8 });
  }
  await registry.tryCall('set_mixer_routing', { source_track: String(DRUM_BUS), dest_track: '0', active: 1, level: 1 });
  await registry.tryCall('set_mixer_routing', { source_track: String(MUSIC_BUS), dest_track: '0', active: 1, level: 1 });
  notes.push('шины и маршрутизация выставлены');
  if (Object.keys(volumeMap).length > 0) {
    await registry.call('set_mixer_tracks_volume_db', { target_tracks: 'mapping', volume_db: JSON.stringify(volumeMap) });
    notes.push(`уровни: ${Object.entries(volumeMap).map(([track, db]) => `${track} ${db} dB`).join(', ')}`);
  }
  if (Object.keys(panMap).length > 0) {
    await registry.call('set_mixer_tracks_pan', { target_tracks: 'mapping', pan: JSON.stringify(panMap) });
    notes.push('панорама выставлена');
  }
  for (const chain of chains) {
    const track = ROLE_TRACK[chain.role];
    if (!track || !mapped.some((entry) => entry.track === track)) continue;
    for (const [i, effect] of chain.effects.entries()) {
      try {
        await registry.call('add_effect', { plugin: effect, target_tracks: String(track), slot_number: i + 1 });
        const tuned = await configureEffectPreset(registry, track, i + 1, effect, chain.role);
        notes.push(
          tuned.length > 0
            ? `${track}: ${effect} (${tuned.join(', ')})`
            : `${track}: ${effect}`,
        );
      } catch (err) {
        notes.push(`${track}: ${effect} не встал (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }
  if (ctx.args['sidechain'] !== false) {
    const kick = mapped.find((entry) => entry.role === 'kick');
    const bass = mapped.find((entry) => entry.role === 'bass');
    if (kick && bass) {
      await registry.tryCall('set_mixer_routing', { source_track: String(kick.track), dest_track: String(bass.track), active: 1, level: 0.6 });
      const compressor = chooseEffect('Fruity Compressor', inventory);
      if (compressor) {
        try {
          const fresh = await registry.session();
          const occupied = occupiedMixerSlots(fresh.raw, bass.track);
          let freeSlot = 1;
          while (freeSlot <= 10 && occupied.has(freeSlot)) freeSlot += 1;
          const targetSlot = freeSlot <= 10 ? freeSlot : 1;
          await registry.call('add_effect', { plugin: compressor, target_tracks: String(bass.track), slot_number: targetSlot });
          const tuned = await configureEffectPreset(registry, bass.track, targetSlot, compressor, 'bass');
          notes.push(
            `сайдчейн ${kick.track} → ${bass.track} с компрессором (слот ${targetSlot}${tuned.length > 0 ? `: ${tuned.join(', ')}` : ''})`,
          );
        } catch {
          notes.push(`сайдчейн ${kick.track} → ${bass.track} (слот компрессора занят)`);
        }
      }
    }
  }
  const after = {
    volumes: await registry.tryCall('get_mixer_tracks_volume', { target_tracks: 'all' }),
    routing: await registry.tryCall('get_mixer_routing'),
  };
  const target = Object.fromEntries(mapped.map((entry) => [ROLE_DISPLAY[entry.role], levels[entry.role] ?? null]));
  await registry.record('mix_apply', ctx.args, ctx.planId, { before, target }, { after, notes }, true);
  return ok(
    [
      `Микс «${profile.name || profile.id}» применён.`,
      `Уровни (dB): ${Object.entries(target).map(([role, db]) => `${role} ${db ?? '—'}`).join(', ')}.`,
      ...notes.map((note) => `• ${note}`),
      'Чтение после записи сохранено; для отчёта до/после вызови mix_verify.',
    ].join('\n'),
  );
};

async function measureWav(file: string): Promise<{ lufs: number | null; peak: number | null; note: string }> {
  try {
    const { stderr } = await execFileAsync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'], { timeout: 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const lufs = /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(stderr);
    const peak = /Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/.exec(stderr);
    return {
      lufs: lufs ? Number(lufs[1]) : null,
      peak: peak ? Number(peak[1]) : null,
      note: lufs ? '' : 'ffmpeg не вернул LUFS',
    };
  } catch (err) {
    return { lufs: null, peak: null, note: `измерение не удалось: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function flRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq FL64.exe', '/NH'], { windowsHide: true, timeout: 10_000 });
    return /FL64\.exe/i.test(stdout);
  } catch {
    return false;
  }
}

async function performRender(projectPath: string, outDir: string): Promise<{ file: string | null; text: string }> {
  const fl64 = process.env.FLAI_FL64?.trim() || process.env.FLAI_FL_PATH?.trim() || 'C:/Program Files/Image-Line/FL Studio 2026/FL64.exe';
  const exe = fl64.toLowerCase().endsWith('.exe') ? fl64 : join(fl64, 'FL64.exe');
  await stat(projectPath).catch(() => {
    throw new ToolError(`проект не найден: ${projectPath}`);
  });
  await mkdir(outDir, { recursive: true }).catch(() => {});
  const started = Date.now();
  await execFileAsync(exe, ['/R', '/Ewav', `/O${outDir}`, projectPath], {
    timeout: 12 * 60_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const names = await readdir(outDir).catch(() => [] as string[]);
  const wavs: Array<{ file: string; time: number }> = [];
  for (const name of names.filter((entry) => entry.toLowerCase().endsWith('.wav'))) {
    const file = join(outDir, name);
    const info = await stat(file).catch(() => null);
    if (info && info.mtimeMs >= started - 5_000 && info.size > 44) wavs.push({ file, time: info.mtimeMs });
  }
  wavs.sort((a, b) => b.time - a.time);
  return { file: wavs[0]?.file ?? null, text: wavs.length > 0 ? `файлов: ${wavs.length}` : 'новых wav не появилось' };
}

handlers['render'] = async (registry, ctx) => {
  const projectPath = str(ctx.args, 'project') ?? process.env.FLAI_PROJECT?.trim();
  if (!projectPath) throw new ToolError('нужен путь к .flp (или FLAI_PROJECT)');
  if (!projectPath.toLowerCase().endsWith('.flp')) throw new ToolError('проект должен быть .flp');
  const outDir = str(ctx.args, 'dir') ?? process.env.FLAI_RENDER_DIR?.trim();
  const fl64 = process.env.FLAI_FL64?.trim() || process.env.FLAI_FL_PATH?.trim() || 'C:/Program Files/Image-Line/FL Studio 2026/FL64.exe';
  const exe = fl64.toLowerCase().endsWith('.exe') ? fl64 : join(fl64, 'FL64.exe');
  const dir = outDir ?? join(projectPath.replace(/[\\/][^\\/]+$/, ''), 'rendered');
  if (ctx.dryRun) return ok(`DRY render: "${exe}" /R /Ewav /O"${dir}" "${projectPath}"`);
  if (await flRunning()) {
    return ok(
      [
        'FL запущен — файловый рендер не пойдёт (только при закрытом FL).',
        `Закрой FL и повтори: "${exe}" /R /Ewav /O"${dir}" "${projectPath}".`,
        'Или запусти /render после закрытия окна; папка для wav сохраняется в журнале.',
      ].join('\n'),
    );
  }
  const { file, text } = await performRender(projectPath, dir);
  if (!file) throw new ToolError(`рендер завершился, но wav не найден (${text})`);
  const size = (await stat(file).catch(() => null))?.size ?? 0;
  await registry.record('render', ctx.args, ctx.planId, { projectPath, dir }, { file, size }, true);
  return ok(`Рендер готов: ${file} (${(size / 1024 / 1024).toFixed(1)} МБ). Экспорт в ${dir}.`);
};

handlers['mix_verify'] = async (registry, ctx) => {
  const entries = await registry.journal().read(60);
  const last = [...entries].reverse().find((entry) => entry.tool === 'mix_apply' && entry.ok);
  const before = asRecord(asRecord(last?.before)?.['before']) ?? null;
  const target = asRecord(asRecord(last?.before)?.['target']) ?? null;
  const currentRaw = await registry.tryCall('get_mixer_tracks_volume', { target_tracks: 'all' });
  const current = currentRaw.slice(0, 8000);
  let render: { file: string | null; lufs: number | null; peak: number | null; note: string } | null = null;
  if (ctx.args['render'] === true && !ctx.dryRun) {
    if (await flRunning()) {
      render = { file: null, lufs: null, peak: null, note: 'FL запущен — закрой FL и повтори /render' };
    } else {
      const projectPath = str(ctx.args, 'project') ?? process.env.FLAI_PROJECT?.trim();
      if (!projectPath) {
        render = { file: null, lufs: null, peak: null, note: 'не задан проект для рендера' };
      } else {
        const dir = str(ctx.args, 'dir') ?? join(projectPath.replace(/[\\/][^\\/]+$/, ''), 'rendered');
        try {
          const done = await performRender(projectPath, dir);
          const measured = done.file
            ? await measureWav(done.file)
            : { lufs: null, peak: null, note: done.text };
          render = { file: done.file, ...measured };
        } catch (err) {
          render = { file: null, lufs: null, peak: null, note: err instanceof Error ? err.message : String(err) };
        }
      }
    }
  }
  const rows = target
    ? Object.entries(target).map(([role, db]) => `  ${role}: цель ${db ?? '—'} dB`)
    : ['  (нет записи mix_apply в журнале — сравнивать не с чем)'];
  const text = [
    before?.volumes ? `До:\n${String(before.volumes).slice(0, 6000)}` : 'До: нет данных.',
    '',
    'После (текущее чтение):',
    current || 'нет данных',
    '',
    'Цели из последнего mix_apply:',
    ...rows,
    '',
    render
      ? `Рендер: ${render.file ?? 'нет файла'}${render.lufs !== null ? `, LUFS ${render.lufs}` : ''}${render.peak !== null ? `, пик ${render.peak} dBFS` : ''}${render.note ? ` (${render.note})` : ''}`
      : ctx.args['render'] === true
        ? 'Рендер не запускался (dry_run).'
        : 'Рендер выключен; для LUFS вызови mix_verify {render:true} при закрытом FL.',
    'Оценка: LUFS снимается ffmpeg ebur128 только по реальному wav; без него отчёт по read-back.',
  ].join('\n');
  await registry.record('mix_verify', ctx.args, ctx.planId, { entry: last?.ts ?? null }, { measured: Boolean(render?.file) }, true);
  return ok(text);
};

// ─── plugin params / note automation / transport / A-B / undo ─────────────────

function parseParameterList(text: string): Array<{ id: string; name: string; value?: number }> {
  const parsed = parseMaybeJson(text);
  const out: Array<{ id: string; name: string; value?: number }> = [];
  const push = (id: string, name: string, rawVal?: unknown): void => {
    let clean = name.trim();
    let val: number | undefined;
    const n = typeof rawVal === 'number' ? rawVal : typeof rawVal === 'string' ? Number(rawVal) : NaN;
    if (Number.isFinite(n)) {
      val = clamp(n, 0, 1);
    } else {
      const m = /\s*(?:\(|=\s*)([01](?:\.\d+)?)\s*\)?$/.exec(clean);
      if (m?.[1]) {
        val = clamp(Number(m[1]), 0, 1);
        clean = clean.slice(0, m.index).trim();
      }
    }
    if (clean) out.push({ id, name: clean, ...(val !== undefined ? { value: val } : {}) });
  };
  if (Array.isArray(parsed)) {
    parsed.forEach((entry, i) => {
      if (typeof entry === 'string') push(String(i + 1), entry);
      const record = asRecord(entry);
      if (record) {
        const name = record['name'] ?? record['label'] ?? record['param'];
        if (typeof name === 'string') push(String(record['index'] ?? i + 1), name, record['value'] ?? record['normalized']);
      }
    });
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:index\s*)?(\d+)\s*[.):\t-]\s*(.+?)\s*$/i.exec(line);
    if (match) push(match[1]!, match[2]!);
  }
  return out;
}

function parseNormalizedParamValue(raw: string): number {
  const norm = /Normalized\s+Value:\s*([-\d.]+)/i.exec(raw)?.[1];
  if (norm !== undefined) {
    const n = Number(norm);
    if (Number.isFinite(n)) return n;
  }
  const fallback = /([-\d.]+)/.exec(raw)?.[1];
  return fallback !== undefined ? Number(fallback) : NaN;
}

async function resolveSlotTarget(registry: Registry, target: string, slot: number): Promise<{ value: string; slot: number }> {
  if (slot < 0) {
    const channel = await registry.resolveChannel(target);
    return { value: String(channel.index), slot: -1 };
  }
  const session = await registry.session();
  const resolved = resolveMixerTrackTarget(session, target);
  if (resolved.trackNum !== null) return { value: String(resolved.trackNum), slot };
  throw new ToolError(`микшерная дорожка или канал «${target}» не найдены`);
}

function matchPluginParam(
  params: Array<{ id: string; name: string }>,
  wanted: string,
): { id: string; name: string } | undefined {
  const lower = wanted.trim().toLowerCase();
  return (
    params.find((param) => param.id.toLowerCase() === lower) ??
    params.find((param) => param.name.toLowerCase() === lower) ??
    params.find((param) => param.name.toLowerCase().includes(lower))
  );
}

handlers['plugin_inspect'] = async (registry, ctx) => {
  const target = String(ctx.args['target']);
  const slot = Math.round(numArg(ctx.args, 'slot') ?? -1);
  const filter = str(ctx.args, 'filter')?.toLowerCase() ?? '';
  const readValues = ctx.args['read_values'] === true;
  if (ctx.dryRun) {
    return ok(`DRY plugin_inspect: прочитать параметры «${target}» (слот ${slot})${filter ? `, фильтр "${filter}"` : ''}.`);
  }
  const resolved = await resolveSlotTarget(registry, target, slot);
  const rawList = await registry.call('get_plugin_parameter_list', {
    target: resolved.value,
    slot_number: resolved.slot,
  });
  const allParams = parseParameterList(rawList);
  const filtered = filter ? allParams.filter((p) => p.name.toLowerCase().includes(filter)) : allParams;
  if (filtered.length === 0) {
    return ok(`Параметры не найдены (всего ${allParams.length}, фильтр «${filter}»). Сырой ответ:\n${rawList.slice(0, 1200)}`);
  }
  const shown = filtered.slice(0, 60);
  const values: Array<{ id: string; name: string; value?: number; raw?: string }> = [];
  if (readValues) {
    for (const p of shown.slice(0, 12)) {
      const rawVal = await registry.tryCall('get_plugin_parameter_value', {
        target: resolved.value,
        param_identifier: p.id,
        slot_number: resolved.slot,
      });
      const val = parseNormalizedParamValue(rawVal);
      values.push({
        id: p.id,
        name: p.name,
        ...(Number.isFinite(val) ? { value: val } : {}),
        ...(rawVal ? { raw: rawVal.trim() } : {}),
      });
    }
  }
  const lines = readValues && values.length > 0
    ? values.map((v) => `• [${v.id}] ${v.name}: ${v.value !== undefined ? v.value : '?'}${v.raw ? ` (${v.raw})` : ''}`)
    : shown.map((p) => `• [${p.id}] ${p.name}`);
  return ok(
    [
      `Плагин (цель ${resolved.value}, слот ${resolved.slot}): всего параметров ${allParams.length}${filter ? `, по фильтру ${filtered.length}` : ''}.`,
      ...lines,
    ].join('\n'),
  );
};

handlers['plugin_set'] = async (registry, ctx) => {
  const target = String(ctx.args['target']);
  const wanted = String(ctx.args['param']);
  const value = clamp(Number(ctx.args['value']), 0, 1);
  const slot = Math.round(numArg(ctx.args, 'slot') ?? -1);
  const resolved = await resolveSlotTarget(registry, target, slot);
  const params = parseParameterList(await registry.call('get_plugin_parameter_list', { target: resolved.value, slot_number: resolved.slot }));
  const param = matchPluginParam(params, wanted);
  if (!param) throw new ToolError(`параметр «${wanted}» не найден. Есть: ${params.slice(0, 15).map((p) => p.name).join(', ')}`);
  const beforeRaw = await registry.call('get_plugin_parameter_value', {
    target: resolved.value,
    param_identifier: param.id,
    slot_number: resolved.slot,
  });
  const beforeValue = parseNormalizedParamValue(beforeRaw);
  if (ctx.dryRun) {
    return ok(`DRY plugin_set: «${param.name}» ${Number.isFinite(beforeValue) ? beforeValue : '?'} → ${value} (дорожка/канал ${resolved.value}, слот ${resolved.slot}).`);
  }
  await registry.call('set_plugin_parameter_value', {
    target: resolved.value,
    param_identifier: param.id,
    value,
    slot_number: resolved.slot,
  });
  const afterRaw = await registry.call('get_plugin_parameter_value', {
    target: resolved.value,
    param_identifier: param.id,
    slot_number: resolved.slot,
  });
  const afterValue = parseNormalizedParamValue(afterRaw);
  const verified =
    Number.isFinite(afterValue) &&
    (Math.abs(afterValue - value) <= 0.05 ||
      (Number.isFinite(beforeValue) && Math.abs(afterValue - value) < Math.abs(beforeValue - value)));
  await registry.record(
    'plugin_set',
    { ...ctx.args, target: resolved.value },
    ctx.planId,
    { target: resolved.value, param: param.name, value: beforeValue },
    { value: afterValue, verified },
    verified,
    verified ? undefined : 'значение после записи не совпало с целью',
  );
  if (!verified) return bad(`«${param.name}»: после записи ${afterValue}, цель ${value}`);
  return ok(`Параметр «${param.name}»: ${Number.isFinite(beforeValue) ? beforeValue : '?'} → ${afterValue} (проверено).`);
};

handlers['plugin_tweak'] = async (registry, ctx) => {
  const target = String(ctx.args['target']);
  const slot = Math.round(numArg(ctx.args, 'slot') ?? -1);
  const rawParams = asRecord(ctx.args['params']);
  if (!rawParams || Object.keys(rawParams).length === 0) {
    throw new ToolError('params должен быть непустым объектом { "имя": 0..1 }');
  }
  const resolved = await resolveSlotTarget(registry, target, slot);
  const list = parseParameterList(
    await registry.call('get_plugin_parameter_list', { target: resolved.value, slot_number: resolved.slot }),
  );
  const planned: Array<{ id: string; name: string; value: number }> = [];
  for (const [wanted, rawVal] of Object.entries(rawParams)) {
    const val = Number(rawVal);
    if (!Number.isFinite(val)) throw new ToolError(`params/${wanted}: ожидается число 0..1`);
    const hit = matchPluginParam(list, wanted);
    if (!hit) {
      throw new ToolError(
        `параметр «${wanted}» не найден. Доступны: ${list.slice(0, 15).map((p) => p.name).join(', ')}`,
      );
    }
    planned.push({ id: hit.id, name: hit.name, value: clamp(val, 0, 1) });
  }
  if (ctx.dryRun) {
    return ok(
      `DRY plugin_tweak (цель ${resolved.value}, слот ${resolved.slot}):\n` +
        planned.map((p) => `• ${p.name} → ${p.value}`).join('\n'),
    );
  }
  const before: Record<string, number> = {};
  const after: Record<string, number> = {};
  const lines: string[] = [];
  for (const p of planned) {
    const prevRaw = await registry.tryCall('get_plugin_parameter_value', {
      target: resolved.value,
      param_identifier: p.id,
      slot_number: resolved.slot,
    });
    const prev = parseNormalizedParamValue(prevRaw);
    if (Number.isFinite(prev)) before[p.name] = prev;
    await registry.call('set_plugin_parameter_value', {
      target: resolved.value,
      param_identifier: p.id,
      value: p.value,
      slot_number: resolved.slot,
    });
    const nextRaw = await registry.tryCall('get_plugin_parameter_value', {
      target: resolved.value,
      param_identifier: p.id,
      slot_number: resolved.slot,
    });
    const next = parseNormalizedParamValue(nextRaw);
    if (Number.isFinite(next)) after[p.name] = next;
    lines.push(`• ${p.name}: ${Number.isFinite(prev) ? prev : '?'} → ${Number.isFinite(next) ? next : p.value}`);
  }
  await registry.record(
    'plugin_tweak',
    { ...ctx.args, target: resolved.value, slot: resolved.slot },
    ctx.planId,
    before,
    after,
    true,
  );
  return ok(`Обновлено параметров (${planned.length}) для цели ${resolved.value}, слот ${resolved.slot}:\n${lines.join('\n')}`);
};

handlers['pattern_transform'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const action = String(ctx.args['action']);
  const semitones = Math.round(numArg(ctx.args, 'semitones') ?? 0);
  const amount = clamp(numArg(ctx.args, 'amount') ?? 0.25, 0, 1);
  const scale = clamp(numArg(ctx.args, 'scale') ?? 1, 0.1, 3);
  if (ctx.dryRun) {
    return ok(`DRY pattern_transform: канал «${channel.name}», действие ${action}.`);
  }
  if (action === 'quantize') {
    const res = await registry.call('quantize_channel', { channel_number: channel.index });
    await registry.record('pattern_transform', ctx.args, ctx.planId, { channel: channel.name }, { action, res }, true);
    return ok(`Квантизация канала «${channel.name}» выполнена.`);
  }
  await registry.call('open_piano_roll_for_channel', { target_channel: String(channel.index) });
  let opLines: string[];
  switch (action) {
    case 'transpose':
      opLines = [
        `    n.number = max(0, min(131, int(n.number) + ${semitones}))`,
      ];
      break;
    case 'humanize':
      opLines = [
        `    jitter = int(round((rng.random() - 0.5) * 2.0 * ${amount} * (ppq / 12.0)))`,
        '    n.time = max(0, int(n.time) + jitter)',
        `    vdelta = (rng.random() - 0.5) * 2.0 * ${amount} * 0.22`,
        '    n.velocity = max(0.05, min(1.0, float(n.velocity) + vdelta))',
      ];
      break;
    case 'double_time':
      opLines = [
        '    n.time = max(0, int(round(n.time * 0.5)))',
        '    n.length = max(1, int(round(n.length * 0.5)))',
      ];
      break;
    case 'half_time':
      opLines = [
        '    n.time = max(0, int(round(n.time * 2.0)))',
        '    n.length = max(1, int(round(n.length * 2.0)))',
      ];
      break;
    case 'velocity_scale':
      opLines = [
        `    n.velocity = max(0.02, min(1.0, float(n.velocity) * ${scale}))`,
      ];
      break;
    default:
      throw new ToolError(`неизвестное преобразование «${action}»`);
  }
  const source = [
    'import json',
    'import random',
    'import flpianoroll as flp',
    'score = flp.score',
    'ppq = score.PPQ if score.PPQ > 0 else 96',
    `rng = random.Random(${stableHash(`${channel.name}:${action}:${semitones}:${amount}:${scale}`)})`,
    'count = score.noteCount',
    'for i in range(count):',
    '    n = score.getNote(i)',
    ...opLines,
    "raise RuntimeError('FLAI_TRANSFORM:' + json.dumps({'count': count}))",
  ].join('\n');
  const raw = await registry.call('run_piano_roll_script', { source });
  if (/Traceback\s*\(|SyntaxError|NameError|TypeError|ValueError|AttributeError/i.test(raw) && !raw.includes('FLAI_TRANSFORM:')) {
    throw new ToolError(`Ошибка трансформации (${channel.name}): ${raw.slice(0, 400)}`);
  }
  const marker = /FLAI_TRANSFORM:(\{[^\n\r]*\})/.exec(raw)?.[1];
  const parsed = marker ? (parseMaybeJson(marker) as { count?: number } | null) : null;
  const count = parsed?.count ?? 0;
  await registry.record('pattern_transform', ctx.args, ctx.planId, { channel: channel.name }, { action, count }, true);
  return ok(`Паттерн канала «${channel.name}» преобразован (${action}, обработано нот: ${count}).`);
};

handlers['mixer_organize'] = async (registry, ctx) => {
  const useBuses = ctx.args['buses'] !== false;
  const addMasterLimiter = ctx.args['master_limiter'] === true;
  const session = await registry.session();
  if (session.channels.length === 0) throw new ToolError('в проекте нет каналов');
  const usedTracks = new Set<number>();
  const plan: Array<{ channel: ChannelInfo; track: number; bus: number }> = [];
  let nextFree = 1;
  for (const ch of session.channels) {
    const role = roleForChannel(ch);
    let track = ch.track && ch.track > 0 && !usedTracks.has(ch.track) ? ch.track : null;
    if (track === null && role && !usedTracks.has(ROLE_TRACK[role])) track = ROLE_TRACK[role];
    if (track === null) {
      while (usedTracks.has(nextFree) || nextFree === DRUM_BUS || nextFree === MUSIC_BUS) nextFree += 1;
      track = nextFree;
    }
    usedTracks.add(track);
    const isDrum = role ? ['kick', 'snare', 'hats', 'perc'].includes(role) : DRUM_NAME_RE.test(ch.name);
    plan.push({ channel: ch, track, bus: isDrum ? DRUM_BUS : MUSIC_BUS });
  }
  if (ctx.dryRun) {
    return ok(
      [
        `DRY mixer_organize: каналов ${plan.length}${useBuses ? `, шины ${DRUM_BUS} (Drums) и ${MUSIC_BUS} (Music)` : ''}.`,
        ...plan.map((p) => `• ${p.channel.name} → Insert ${p.track} (шина ${p.bus})`),
      ].join('\n'),
    );
  }
  const before = session.raw;
  const trackNames: Record<string, string> = {};
  const trackColours: Record<string, string> = {};
  for (const item of plan) {
    await registry.call('route_channels_to_mixer', {
      target_channels: String(item.channel.index),
      mixer_track_target: String(item.track),
    });
    trackNames[String(item.track)] = item.channel.name;
    const role = roleForChannel(item.channel);
    if (role) trackColours[String(item.track)] = ROLE_COLOUR[role];
  }
  if (useBuses) {
    trackNames[String(DRUM_BUS)] = 'FLAI Drums';
    trackNames[String(MUSIC_BUS)] = 'FLAI Music';
    for (const item of plan) {
      await registry.tryCall('set_mixer_routing', { source_track: String(item.track), dest_track: String(item.bus), active: 1, level: 0.85 });
    }
    await registry.tryCall('set_mixer_routing', { source_track: String(DRUM_BUS), dest_track: '0', active: 1, level: 1 });
    await registry.tryCall('set_mixer_routing', { source_track: String(MUSIC_BUS), dest_track: '0', active: 1, level: 1 });
  }
  await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify(trackNames) });
  if (Object.keys(trackColours).length > 0) {
    await registry.tryCall('set_mixer_tracks_colour', { target_tracks: 'mapping', colour: JSON.stringify(trackColours) });
  }
  if (addMasterLimiter) {
    const occupied = occupiedMixerSlots(session.raw, 0);
    let slot = 1;
    while (slot <= 10 && occupied.has(slot)) slot += 1;
    if (slot <= 10) {
      await registry.tryCall('add_effect', { plugin: 'Fruity Limiter', target_tracks: '0', slot_number: slot });
    }
  }
  await registry.record('mixer_organize', ctx.args, ctx.planId, { raw: before.slice(0, 4000) }, { organized: plan.length }, true);
  return ok(
    [
      `Микшер организован (${plan.length} каналов)${useBuses ? ', шины FLAI Drums (21) и FLAI Music (22) подключены к Master' : ''}.`,
      ...plan.map((p) => `• ${p.channel.name} → Insert ${p.track}`),
    ].join('\n'),
  );
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

handlers['web_search'] = async (_registry, ctx) => {
  const query = str(ctx.args, 'query');
  if (!query) throw new ToolError('query обязателен');
  const limit = clamp(Math.round(numArg(ctx.args, 'limit') ?? 5), 1, 10);
  if (ctx.dryRun) {
    return ok(`DRY web_search: «${query}» (до ${limit} результатов).`);
  }
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  let html: string;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FLAI-Agent/1.0',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new ToolError(`поисковик вернул HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`ошибка веб-поиска: ${err instanceof Error ? err.message : String(err)}`);
  }
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const blockRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>)([\s\S]*?)(?:<\/a>|<\/div>)/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) !== null && results.length < limit) {
    let href = match[1] ?? '';
    const uddg = /[?&]uddg=([^&]+)/.exec(href)?.[1];
    if (uddg) {
      try {
        href = decodeURIComponent(uddg);
      } catch {
        // keep original href
      }
    }
    const title = decodeHtmlEntities(match[2] ?? '');
    const snippet = decodeHtmlEntities(match[3] ?? '');
    if (title) results.push({ title, url: href, snippet });
  }
  if (results.length === 0) {
    return ok(`По запросу «${query}» ничего не найдено.`);
  }
  return ok(
    [
      `Результаты поиска по «${query}» (${results.length}):`,
      ...results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.snippet}\n   ${r.url}`),
    ].join('\n'),
  );
};

handlers['skills_list'] = async (registry, ctx) => {
  if (ctx.dryRun) return ok('DRY skills_list: показать список скиллов.');
  const list = await registry.skills().list();
  if (list.length === 0) return ok('Скиллы пока не найдены.');
  return ok(
    [
      `Доступные скиллы (${list.length}):`,
      ...list.map((s) => `• ${s.name} [${s.source}]: ${s.description}`),
    ].join('\n'),
  );
};

handlers['skill_read'] = async (registry, ctx) => {
  const name = str(ctx.args, 'name');
  if (!name) throw new ToolError('name обязателен');
  if (ctx.dryRun) return ok(`DRY skill_read: прочитать скилл «${name}».`);
  const { skill, content } = await registry.skills().read(name);
  return ok(`Скилл «${skill.name}» [${skill.source}]:\n\n${content}`);
};

handlers['skill_install'] = async (registry, ctx) => {
  const name = str(ctx.args, 'name');
  if (!name) throw new ToolError('name обязателен');
  const description = str(ctx.args, 'description') ?? undefined;
  const content = str(ctx.args, 'content') ?? undefined;
  const url = str(ctx.args, 'url') ?? undefined;
  if (ctx.dryRun) {
    return ok(`DRY skill_install: установить скилл «${name}»${url ? ` из ${url}` : ''}.`);
  }
  const installed = await registry.skills().install({ name, description, content, url });
  await registry.record('skill_install', ctx.args, ctx.planId, undefined, installed, true);
  return ok(`Скилл «${installed.name}» установлен (${installed.path}): ${installed.description}`);
};

// ─── musical generators (chords / drums / bassline) & mixer / audit ───────────

const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11] as const;
const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10] as const;

function parseKeySpec(key: string): { rootPc: number; isMinor: boolean } {
  const m = /^([A-Ga-g])([#b]?)(m?)$/.exec(key.trim());
  if (!m || !m[1]) return { rootPc: 0, isMinor: true };
  const base = NOTE_BASE[m[1].toUpperCase()] ?? 0;
  const acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  return { rootPc: (base + acc + 12) % 12, isMinor: m[3] === 'm' };
}

function buildChordPitches(token: string, keySpec: { rootPc: number; isMinor: boolean }, octave: number): number[] {
  const trimmed = token.trim();
  const baseMidi = octave * 12;
  const romanMatch = /^([#b]?)(VII|VI|IV|V|III|II|I|vii|vi|iv|v|iii|ii|i)(m7|maj7|dim|aug|sus2|sus4|7|9)?$/i.exec(trimmed);
  if (romanMatch && romanMatch[2]) {
    const romanMap: Record<string, number> = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, vii: 6 };
    const numeral = romanMatch[2];
    const deg = romanMap[numeral.toLowerCase()] ?? 0;
    const scale = keySpec.isMinor ? MINOR_SCALE : MAJOR_SCALE;
    const acc = romanMatch[1] === '#' ? 1 : romanMatch[1] === 'b' ? -1 : 0;
    const root = baseMidi + ((keySpec.rootPc + scale[deg]! + acc + 12) % 12);
    const qual = (romanMatch[3] ?? '').toLowerCase();
    const isUpper = numeral === numeral.toUpperCase();
    let intervals: number[];
    if (qual === 'dim') intervals = [0, 3, 6];
    else if (qual === 'aug') intervals = [0, 4, 8];
    else if (qual === 'sus2') intervals = [0, 2, 7];
    else if (qual === 'sus4') intervals = [0, 5, 7];
    else if (qual === 'maj7') intervals = [0, 4, 7, 11];
    else if (qual === 'm7') intervals = [0, 3, 7, 10];
    else if (qual === '7') intervals = isUpper ? [0, 4, 7, 10] : [0, 3, 7, 10];
    else if (qual === '9') intervals = isUpper ? [0, 4, 7, 10, 14] : [0, 3, 7, 10, 14];
    else intervals = isUpper ? [0, 4, 7] : [0, 3, 7];
    return intervals.map((iv) => clamp(root + iv, 24, 108));
  }

  const nameMatch = /^([A-Ga-g])([#b]?)(maj7|min7|m7|m9|maj9|dim|aug|sus2|sus4|m|7|9)?$/i.exec(trimmed);
  if (nameMatch && nameMatch[1]) {
    const pc = ((NOTE_BASE[nameMatch[1].toUpperCase()] ?? 0) + (nameMatch[2] === '#' ? 1 : nameMatch[2] === 'b' ? -1 : 0) + 12) % 12;
    const root = baseMidi + pc;
    const qual = (nameMatch[3] ?? '').toLowerCase();
    let intervals: number[];
    if (qual === 'm') intervals = [0, 3, 7];
    else if (qual === 'm7' || qual === 'min7') intervals = [0, 3, 7, 10];
    else if (qual === 'm9') intervals = [0, 3, 7, 10, 14];
    else if (qual === 'maj7') intervals = [0, 4, 7, 11];
    else if (qual === 'maj9') intervals = [0, 4, 7, 11, 14];
    else if (qual === '7') intervals = [0, 4, 7, 10];
    else if (qual === '9') intervals = [0, 4, 7, 10, 14];
    else if (qual === 'dim') intervals = [0, 3, 6];
    else if (qual === 'aug') intervals = [0, 4, 8];
    else if (qual === 'sus2') intervals = [0, 2, 7];
    else if (qual === 'sus4') intervals = [0, 5, 7];
    else intervals = [0, 4, 7];
    return intervals.map((iv) => clamp(root + iv, 24, 108));
  }
  throw new ToolError(`аккорд «${token}» не распознан (примеры: i, VI, Am7, Fmaj7, G)`);
}

handlers['chord_progression'] = async (registry, ctx) => {
  const channel = await resolveOrEnsureChannel(registry, String(ctx.args['channel']), 'pad', ctx.dryRun);
  const key = str(ctx.args, 'key') ?? 'Am';
  const rawProg = Array.isArray(ctx.args['progression']) ? ctx.args['progression'].map(String) : [];
  if (rawProg.length === 0) throw new ToolError('progression должен быть непустым массивом аккордов');
  const bars = clamp(Math.round(numArg(ctx.args, 'bars') ?? rawProg.length), 1, 64);
  const voicing = str(ctx.args, 'voicing') ?? 'block';
  const octave = clamp(Math.round(numArg(ctx.args, 'octave') ?? 4), 2, 6);
  const velocity = clamp(Math.round(numArg(ctx.args, 'velocity') ?? 88), 1, 127);
  const mode = ctx.args['mode'] === 'append' ? 'append' : 'replace';

  const keySpec = parseKeySpec(key);
  const chords = rawProg.map((token) => buildChordPitches(token, keySpec, octave));
  const totalBeats = bars * 4;
  const beatsPerChord = totalBeats / bars;
  const notes: ScriptNote[] = [];

  for (let bar = 0; bar < bars; bar += 1) {
    const pitches = chords[bar % chords.length]!;
    const barStart = bar * beatsPerChord;
    if (voicing === 'arpeggio') {
      const step = 0.5;
      const count = Math.max(1, Math.floor(beatsPerChord / step));
      for (let i = 0; i < count; i += 1) {
        const pitch = pitches[i % pitches.length]!;
        notes.push({ pitch, start: barStart + i * step, length: step * 0.9, velocity });
      }
    } else if (voicing === 'staccato') {
      for (const offset of [0, 1.5, 2.5]) {
        if (offset >= beatsPerChord) break;
        for (const pitch of pitches) {
          notes.push({ pitch, start: barStart + offset, length: 0.4, velocity });
        }
      }
    } else if (voicing === 'strum') {
      pitches.forEach((pitch, idx) => {
        const strum = idx * 0.04;
        notes.push({
          pitch,
          start: barStart + strum,
          length: Math.max(0.25, beatsPerChord - strum - 0.05),
          velocity: clamp(velocity - idx * 3, 1, 127),
        });
      });
    } else {
      const len = voicing === 'pad' ? beatsPerChord : beatsPerChord - 0.05;
      for (const pitch of pitches) {
        notes.push({ pitch, start: barStart, length: len, velocity });
      }
    }
  }

  if (ctx.dryRun) {
    return ok(`DRY chord_progression: канал «${channel.name}», ${key}, ${rawProg.join(' → ')}, фактура ${voicing}, нот ${notes.length}.`);
  }
  const written = await registry.writeNotes(channel, notes, mode);
  await registry.record('chord_progression', ctx.args, ctx.planId, { channel: channel.name }, { key, written }, true);
  return ok(`Записана аккордовая прогрессия ${rawProg.join(' → ')} (${key}, ${voicing}, ${bars} такт.) в канал «${channel.name}» — нот: ${written}.`);
};

handlers['drum_pattern'] = async (registry, ctx) => {
  const roleRaw = String(ctx.args['role']);
  const fallbackRole: RoleName =
    roleRaw === 'snare' || roleRaw === 'hats' || roleRaw === 'perc'
      ? roleRaw
      : roleRaw === 'clap'
        ? 'snare'
        : 'kick';
  const channel = await resolveOrEnsureChannel(registry, String(ctx.args['channel']), fallbackRole, ctx.dryRun);
  const role = roleRaw as 'kick' | 'snare' | 'hats' | 'perc' | 'clap';
  const style = str(ctx.args, 'style') ?? 'trap';
  const bars = clamp(Math.round(numArg(ctx.args, 'bars') ?? 4), 1, 64);
  const rolls = ctx.args['rolls'] === true;
  const ghost = ctx.args['ghost_notes'] === true;
  const swing = clamp(numArg(ctx.args, 'swing') ?? 54, 50, 75);
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 1337);
  const rng = mulberry32(seed);
  const swingBeat = ((swing - 50) / 100) * 0.125;
  const isSampler = !channel.plugin || /sampler/i.test(channel.plugin);
  const pitch = isSampler ? 60 : role === 'kick' ? 36 : role === 'snare' ? 38 : role === 'clap' ? 39 : role === 'hats' ? 42 : 44;

  const notes: ScriptNote[] = [];
  const pushStep = (step16: number, lenBeats: number, vel: number): void => {
    const start = step16 * 0.25 + (step16 % 2 === 1 ? swingBeat : 0);
    notes.push({ pitch, start, length: lenBeats, velocity: clamp(Math.round(vel), 1, 127) });
  };

  for (let bar = 0; bar < bars; bar += 1) {
    const base = bar * 16;
    if (role === 'kick') {
      const steps =
        style === 'house' || style === 'techno'
          ? [0, 4, 8, 12]
          : style === 'drill'
            ? [0, 6, 10, ...(bar % 2 === 1 ? [14] : [])]
            : style === 'boom_bap' || style === 'lofi'
              ? [0, 3, 8, 11]
              : [0, 6, 10, ...(bar === bars - 1 ? [14] : [])];
      for (const s of steps) pushStep(base + s, 0.25, 110 + rng() * 14);
    } else if (role === 'snare' || role === 'clap') {
      const steps =
        style === 'drill'
          ? [4, 14]
          : style === 'house' || style === 'techno'
            ? [4, 12]
            : [4, 12];
      for (const s of steps) pushStep(base + s, 0.25, 108 + rng() * 14);
      if (ghost) {
        for (const gs of [7, 15]) pushStep(base + gs, 0.2, 46 + rng() * 18);
      }
    } else if (role === 'hats') {
      const stepInc = style === 'house' || style === 'boom_bap' || style === 'lofi' ? 2 : 2;
      for (let s = 0; s < 16; s += stepInc) {
        pushStep(base + s, 0.2, 74 + rng() * 26);
      }
      if (rolls || ['trap', 'drill', 'rage', 'phonk'].includes(style)) {
        const rollAt = bar % 2 === 1 ? 12 : 6;
        const sub = rolls ? 0.083 : 0.125;
        const count = rolls ? 6 : 4;
        for (let r = 0; r < count; r += 1) {
          notes.push({
            pitch,
            start: (base + rollAt) * 0.25 + r * sub,
            length: sub * 0.85,
            velocity: clamp(Math.round(70 + r * 7), 1, 127),
          });
        }
      }
    } else {
      const slots = style === 'techno' || style === 'phonk' ? [2, 6, 10, 14] : [3, 11];
      for (const s of slots) pushStep(base + s, 0.2, 68 + rng() * 24);
    }
  }

  const finalNotes = applyDropGapIfRequested(notes, bars, ctx.args['drop_gap'] === true, clamp(numArg(ctx.args, 'humanize') ?? 0, 0, 1), seed);

  if (ctx.dryRun) {
    return ok(`DRY drum_pattern: канал «${channel.name}» (${role}, ${style}, ${bars} такт.), нот ${finalNotes.length}.`);
  }
  const written = await registry.writeNotes(channel, finalNotes, 'replace');
  await registry.record('drum_pattern', ctx.args, ctx.planId, { channel: channel.name }, { role, style, written }, true);
  return ok(`Партия ударных (${role}, ${style}, ${bars} такт.) записана в «${channel.name}» — нот: ${written}.`);
};

handlers['bassline_write'] = async (registry, ctx) => {
  const channel = await resolveOrEnsureChannel(registry, String(ctx.args['channel']), 'bass', ctx.dryRun);
  const key = str(ctx.args, 'key') ?? 'Am';
  const style = str(ctx.args, 'style') ?? 'trap';
  const bars = clamp(Math.round(numArg(ctx.args, 'bars') ?? 4), 1, 64);
  const octave = clamp(Math.round(numArg(ctx.args, 'octave') ?? 3), 1, 5);
  const useSlides = ctx.args['slides'] !== undefined
    ? ctx.args['slides'] === true
    : ['trap', 'drill', 'rage', 'phonk', 'detroit'].includes(style);
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 808);
  const rng = mulberry32(seed);
  const keySpec = parseKeySpec(key);
  const scale = keySpec.isMinor ? MINOR_SCALE : MAJOR_SCALE;

  const rawRoots = Array.isArray(ctx.args['roots']) ? ctx.args['roots'].map(String) : [];
  const rootMidis: number[] =
    rawRoots.length > 0
      ? rawRoots.map((r) => {
          const m = /^([A-Ga-g])([#b]?)/.exec(r.trim());
          if (!m || !m[1]) throw new ToolError(`нота баса «${r}» не распознана`);
          const pc = ((NOTE_BASE[m[1].toUpperCase()] ?? 0) + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12) % 12;
          return octave * 12 + pc;
        })
      : [0, 5, 2, 4].map((deg) => octave * 12 + ((keySpec.rootPc + scale[deg]!) % 12));

  const notes: ScriptNote[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const root = rootMidis[bar % rootMidis.length]!;
    const barStart = bar * 4;
    if (style === 'house') {
      for (const offset of [0.5, 1.5, 2.5, 3.5]) {
        notes.push({ pitch: root, start: barStart + offset, length: 0.45, velocity: 108 });
      }
    } else if (style === 'drill') {
      notes.push({ pitch: root, start: barStart, length: 1.5, velocity: 118 });
      notes.push({ pitch: root, start: barStart + 1.5, length: 1.0, velocity: 110 });
      notes.push({ pitch: root + 7, start: barStart + 2.75, length: 0.5, velocity: 105 });
      if (useSlides) {
        notes.push({ pitch: root + 12, start: barStart + 3.25, length: 0.5, velocity: 112, slide: true });
      }
    } else {
      notes.push({ pitch: root, start: barStart, length: 1.25, velocity: 116 });
      notes.push({ pitch: root, start: barStart + 1.5, length: 0.75, velocity: 108 });
      notes.push({ pitch: root, start: barStart + 2.5, length: 1.0, velocity: 112 });
      if (useSlides && (bar % 2 === 1 || rng() < 0.5)) {
        const slideTarget = rng() < 0.5 ? root + 12 : root + 7;
        notes.push({ pitch: slideTarget, start: barStart + 3.5, length: 0.4, velocity: 105, slide: true });
      }
    }
  }

  const finalNotes = applyDropGapIfRequested(notes, bars, ctx.args['drop_gap'] === true, clamp(numArg(ctx.args, 'humanize') ?? 0, 0, 1), seed);

  if (ctx.dryRun) {
    return ok(`DRY bassline_write: канал «${channel.name}» (${key}, ${style}, ${bars} такт.), нот ${finalNotes.length}.`);
  }
  const written = await registry.writeNotes(channel, finalNotes, 'replace');
  await registry.record('bassline_write', ctx.args, ctx.planId, { channel: channel.name }, { key, style, written }, true);
  return ok(`Басовая линия (${key}, ${style}, ${bars} такт.${useSlides ? ', со слайдами' : ''}) записана в «${channel.name}» — нот: ${written}.`);
};

handlers['send_setup'] = async (registry, ctx) => {
  const sourcesRaw = Array.isArray(ctx.args['sources']) ? ctx.args['sources'].map(String) : [];
  const wantedPlugin = str(ctx.args, 'plugin');
  if (sourcesRaw.length === 0 || !wantedPlugin) throw new ToolError('нужны sources и plugin');
  let inventory = await registry.inventory();
  let matched = findPluginInInventory(wantedPlugin, inventory.effects);
  if (!matched) {
    inventory = await registry.inventory(true);
    matched = findPluginInInventory(wantedPlugin, inventory.effects);
  }
  if (!matched) throw new ToolError(`Эффект «${wantedPlugin}» не найден в базе плагинов`);

  const session = await registry.session();
  let sendTrack = numArg(ctx.args, 'send_track');
  if (sendTrack === null) {
    const busy = new Set(session.tracks.map((t) => t.number));
    let candidate = 30;
    while (candidate <= 100 && busy.has(candidate)) candidate += 1;
    sendTrack = candidate;
  }
  sendTrack = clamp(Math.round(sendTrack), 1, 125);
  const sendName = str(ctx.args, 'name') ?? matched.name;
  const level = clamp(numArg(ctx.args, 'level') ?? 0.35, 0, 1);

  const sourceTracks: Array<{ label: string; track: number }> = [];
  for (const src of sourcesRaw) {
    if (/^\d+$/.test(src.trim())) {
      sourceTracks.push({ label: `Insert ${src.trim()}`, track: clamp(Number(src.trim()), 0, 125) });
      continue;
    }
    const ch = session.channels.find((c) => nameMatches(c.name, src));
    if (ch && ch.track !== null && ch.track > 0) {
      sourceTracks.push({ label: ch.name, track: ch.track });
      continue;
    }
    const tr = session.tracks.find((t) => nameMatches(t.name, src));
    if (tr) {
      sourceTracks.push({ label: tr.name, track: tr.number });
      continue;
    }
    throw new ToolError(`Источник «${src}» не найден или не направлен на Insert-дорожку (используй mixer_organize)`);
  }

  if (ctx.dryRun) {
    return ok(
      `DRY send_setup: Send Insert ${sendTrack} «${sendName}» (${matched.name}), уровень ${level}, источники: ${sourceTracks.map((s) => `${s.label} (${s.track})`).join(', ')}.`,
    );
  }

  await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify({ [String(sendTrack)]: sendName }) });
  await registry.call('add_effect', { plugin: matched.name, target_tracks: String(sendTrack), slot_number: 1 });
  await registry.tryCall('set_mixer_routing', { source_track: String(sendTrack), dest_track: '0', active: 1, level: 1 });
  for (const src of sourceTracks) {
    await registry.call('set_mixer_routing', {
      source_track: String(src.track),
      dest_track: String(sendTrack),
      active: 1,
      level,
    });
  }
  await registry.record('send_setup', ctx.args, ctx.planId, undefined, { sendTrack, plugin: matched.name, level }, true);
  return ok(
    `Send-дорожка Insert ${sendTrack} «${sendName}» (${matched.name}) настроена: посылы от ${sourceTracks.map((s) => `${s.label} → ${Math.round(level * 100)}%`).join(', ')}.`,
  );
};

handlers['track_control'] = async (registry, ctx) => {
  const targetText = String(ctx.args['target'] ?? '').trim();
  if (!targetText) throw new ToolError('target обязателен');
  const session = await registry.session();
  const resolvedTarget = resolveMixerTrackTarget(session, targetText);
  const trackNum = resolvedTarget.trackNum;
  const channelHit = resolvedTarget.channelHit;
  if (trackNum === null && !channelHit) {
    const knownChannels = session.channels.map((c) => `${c.index}:${c.name}`).slice(0, 12).join(', ');
    const knownTracks = session.tracks.filter((t) => t.name).map((t) => `${t.number}:${t.name}`).slice(0, 12).join(', ');
    throw new ToolError(
      `Дорожка или канал «${targetText}» не найдены.${knownChannels ? ` Каналы: [${knownChannels}].` : ''}${knownTracks ? ` Дорожки: [${knownTracks}].` : ''}`,
    );
  }

  const deltaDb = numArg(ctx.args, 'delta_db');
  const absDb = numArg(ctx.args, 'volume_db');
  const pan = numArg(ctx.args, 'pan');
  const mute = typeof ctx.args['mute'] === 'boolean' ? ctx.args['mute'] : null;
  const solo = typeof ctx.args['solo'] === 'boolean' ? ctx.args['solo'] : null;

  let targetDb: number | null = absDb !== null ? round1(clamp(absDb, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB)) : null;
  let currentDb: number | null = null;

  // Fallback for Channel Rack channels that have no dedicated Insert track (routed to Master 0 / unrouted).
  if (trackNum === null && channelHit) {
    const chKey = String(channelHit.index);
    if (deltaDb !== null) {
      const volRaw = await registry.call('get_channel_volumes', { target_channels: chKey });
      const mappedDb = mappingFrom(volRaw, ['volume_db', 'volumeDb']);
      const mappedLin = mappingFrom(volRaw, ['volume']);
      const dBMatch = /(-?\d+(?:\.\d+)?)\s*dB/i.exec(volRaw);
      if (mappedDb[chKey] !== undefined) currentDb = mappedDb[chKey]!;
      else if (dBMatch) currentDb = Number(dBMatch[1]);
      else if (mappedLin[chKey] !== undefined && mappedLin[chKey]! > 0) currentDb = round1(20 * Math.log10(mappedLin[chKey]!));
      else currentDb = 0;
      targetDb = round1(clamp(currentDb + deltaDb, MIXER_AUDIO_FLOOR_DB, 0));
    } else if (targetDb !== null) {
      targetDb = round1(clamp(targetDb, MIXER_AUDIO_FLOOR_DB, 0));
    }

    if (ctx.dryRun) {
      return ok(
        `DRY track_control (канал ${channelHit.index} «${channelHit.name}»): ${targetDb !== null ? `громкость ${targetDb} dB ` : ''}${pan !== null ? `pan ${pan} ` : ''}${mute !== null ? `mute=${mute} ` : ''}${solo !== null ? `solo=${solo}` : ''}`.trim(),
      );
    }

    const changes: string[] = [];
    if (targetDb !== null) {
      await registry.call('set_channels_volume_db', {
        target_channels: chKey,
        volume_db: String(targetDb),
      });
      changes.push(currentDb !== null ? `громкость ${currentDb} → ${targetDb} dB` : `громкость ${targetDb} dB`);
    }
    if (pan !== null) {
      const clampedPan = clamp(pan, -1, 1);
      await registry.call('set_channels_pan', {
        target_channels: chKey,
        pan: String(clampedPan),
      });
      changes.push(`панорама ${clampedPan}`);
    }
    if (mute !== null) {
      await registry.call('mute_channels', { target_channels: chKey, muted: mute ? 1 : 0 });
      changes.push(mute ? 'mute вкл' : 'mute выкл');
    }
    if (solo !== null) {
      await registry.call('solo_channels', { target_channels: chKey, value: solo ? 1 : 0 });
      changes.push(solo ? 'solo вкл' : 'solo выкл');
    }
    await registry.record(
      'track_control',
      ctx.args,
      ctx.planId,
      { channel: channelHit.index, currentDb },
      { targetDb, pan, mute, solo },
      true,
    );
    return ok(`Канал ${channelHit.index} («${channelHit.name}», без отдельной дорожки микшера): ${changes.join(', ') || 'без изменений'}.`);
  }

  const mixerTrack = trackNum!;
  if (deltaDb !== null) {
    const volRaw = await registry.call('get_mixer_tracks_volume', { target_tracks: String(mixerTrack) });
    const mapped = mappingFrom(volRaw, ['volume_db', 'volumeDb']);
    const dBMatch = /(-?\d+(?:\.\d+)?)\s*dB/i.exec(volRaw);
    currentDb = mapped[String(mixerTrack)] ?? (dBMatch ? Number(dBMatch[1]) : 0);
    targetDb = round1(clamp(currentDb + deltaDb, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB));
  }

  if (ctx.dryRun) {
    return ok(
      `DRY track_control (дорожка ${mixerTrack}): ${targetDb !== null ? `громкость ${targetDb} dB ` : ''}${pan !== null ? `pan ${pan} ` : ''}${mute !== null ? `mute=${mute} ` : ''}${solo !== null ? `solo=${solo}` : ''}`.trim(),
    );
  }

  const changes: string[] = [];
  if (targetDb !== null) {
    await registry.call('set_mixer_tracks_volume_db', {
      target_tracks: String(mixerTrack),
      volume_db: String(targetDb),
    });
    changes.push(currentDb !== null ? `громкость ${currentDb} → ${targetDb} dB` : `громкость ${targetDb} dB`);
  }
  if (pan !== null) {
    const clampedPan = clamp(pan, -1, 1);
    await registry.call('set_mixer_tracks_pan', {
      target_tracks: String(mixerTrack),
      pan: String(clampedPan),
    });
    changes.push(`панорама ${clampedPan}`);
  }
  if (mute !== null) {
    await registry.call('mute_mixer_tracks', { target_tracks: String(mixerTrack), muted: mute ? 1 : 0 });
    changes.push(mute ? 'mute вкл' : 'mute выкл');
  }
  if (solo !== null) {
    await registry.call('solo_mixer_tracks', { target_tracks: String(mixerTrack), value: solo ? 1 : 0 });
    changes.push(solo ? 'solo вкл' : 'solo выкл');
  }
  await registry.record('track_control', ctx.args, ctx.planId, { track: mixerTrack, currentDb }, { targetDb, pan, mute, solo }, true);
  return ok(`Дорожка ${mixerTrack}${channelHit ? ` («${channelHit.name}»)` : ''}: ${changes.join(', ') || 'без изменений'}.`);
};

handlers['project_audit'] = async (registry, ctx) => {
  const checkNotes = ctx.args['check_notes'] !== false;
  if (ctx.dryRun) return ok('DRY project_audit: диагностика каналов, микшера, эффектов и паттернов.');
  const session = await registry.session();
  const parsed = asRecord(parseMaybeJson(session.raw)) ?? {};
  const rawTempo = parsed['tempo_bpm'] ?? parsed['tempo'];
  const tempo = typeof rawTempo === 'number' && Number.isFinite(rawTempo) ? rawTempo : null;
  const issues: string[] = [];

  const unrouted = session.channels.filter((c) => c.track === null || c.track === 0);
  if (unrouted.length > 0) {
    issues.push(`Каналы без отдельной Insert-дорожки (на Master/0): ${unrouted.map((c) => c.name).join(', ')} → исправляется mixer_organize.`);
  }
  const emptySamplers = session.channels.filter((c) => !c.plugin);
  if (emptySamplers.length > 0) {
    issues.push(`Каналы без генератора/сэмпла (пустой Sampler): ${emptySamplers.map((c) => c.name).join(', ')}.`);
  }
  const mutedChannels = session.channels.filter((c) => c.muted);
  if (mutedChannels.length > 0) {
    issues.push(`Замученные каналы: ${mutedChannels.map((c) => c.name).join(', ')}.`);
  }
  const hotTracks = session.tracks.filter((t) => t.volumeDb !== null && t.volumeDb > 0.2);
  if (hotTracks.length > 0) {
    issues.push(`Дорожки с перегрузом фейдера (>0 dB): ${hotTracks.map((t) => `${t.name} (${t.volumeDb} dB)`).join(', ')}.`);
  }
  const rawTracks = Array.isArray(parsed['active_mixer_tracks']) ? parsed['active_mixer_tracks'] : [];
  const master = rawTracks.map(asRecord).find((t) => Number(t?.['index']) === 0);
  const masterFx = Array.isArray(master?.['effect_plugins'])
    ? master['effect_plugins'].map(asRecord).map((fx) => String(fx?.['name'] ?? '')).filter(Boolean)
    : [];
  if (!masterFx.some((n) => /limiter|clipper|maximus|emphasizer/i.test(n))) {
    issues.push('На Master нет лимитера/клиппера (рекомендуется Fruity Limiter или Emphasizer).');
  }

  const noteCounts: string[] = [];
  if (checkNotes && session.channels.length > 0) {
    for (const ch of session.channels.slice(0, 10)) {
      await registry.tryCall('open_piano_roll_for_channel', { target_channel: String(ch.index) });
      const raw = await registry.tryCall('run_piano_roll_script', {
        source: "import flpianoroll as flp\nraise RuntimeError(f'CNT={flp.score.noteCount}')",
      });
      const cnt = /CNT=(\d+)/.exec(raw)?.[1];
      if (cnt !== undefined) noteCounts.push(`${ch.name}: ${cnt}`);
    }
  }

  return ok(
    [
      `Аудит проекта: темп ${tempo ?? '?'} BPM, каналов ${session.channels.length}, активных дорожек микшера ${session.tracks.length}.`,
      `Master FX: ${masterFx.join(', ') || 'пусто'}.`,
      noteCounts.length > 0 ? `Ноты в паттерне: ${noteCounts.join(', ')}.` : '',
      issues.length > 0 ? `Найдены проблемы (${issues.length}):\n${issues.map((i) => `• ${i}`).join('\n')}` : 'Проблем не обнаружено — проект настроен чисто.',
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

const NOTE_AUTOMATION: Record<string, { attr: string; convert: (value: number) => number }> = {
  velocity: { attr: 'velocity', convert: (value) => clamp(value <= 1 ? value : value / 127, 0, 1) },
  pan: { attr: 'pan', convert: (value) => clamp(value, 0, 1) },
  fcut: { attr: 'fcut', convert: (value) => clamp(value, 0, 1) },
  fres: { attr: 'fres', convert: (value) => clamp(value, 0, 1) },
  pitchofs: { attr: 'pitchofs', convert: (value) => Math.round(clamp(value, -120, 120)) },
};

handlers['automation_write'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const parameter = String(ctx.args['parameter']);
  const mapping = NOTE_AUTOMATION[parameter];
  if (!mapping) throw new ToolError(`параметр «${parameter}» не поддерживается огибающей нот`);
  const pointsRaw = ctx.args['points'];
  if (!Array.isArray(pointsRaw) || pointsRaw.length === 0) throw new ToolError('points обязателен');
  const points = pointsRaw.map((entry, i) => {
    const record = asRecord(entry);
    const beat = Number(record?.['beat']);
    const value = Number(record?.['value']);
    if (!Number.isFinite(beat) || beat < 0) throw new ToolError(`points/${i}: beat некорректен`);
    if (!Number.isFinite(value)) throw new ToolError(`points/${i}: value некорректен`);
    return { tick: Math.round(beat * PPQ), value: mapping.convert(value) };
  });
  if (ctx.dryRun) {
    return ok(`DRY automation_write: канал «${channel.name}», ${parameter}, точек ${points.length}; ближайшие ноты получат значения.`);
  }
  await registry.call('open_piano_roll_for_channel', { target_channel: String(channel.index) });
  const tuples = points.map((p) => [p.tick, p.value]);
  const source = [
    'import flpianoroll as flp',
    'score = flp.score',
    `for tick, val in ${JSON.stringify(tuples)}:`,
    '    best = None',
    '    best_distance = 10 ** 9',
    '    for i in range(score.noteCount):',
    '        note = score.getNote(i)',
    '        distance = abs(note.time - int(tick))',
    '        if distance < best_distance:',
    '            best = note',
    '            best_distance = distance',
    '    if best is not None and best_distance <= score.PPQ // 8:',
    `        best.${mapping.attr} = val`,
  ].join('\n');
  const autoRes = await registry.call('run_piano_roll_script', { source });
  if (/Traceback\s*\(|SyntaxError|NameError|TypeError|ValueError|RuntimeError|AttributeError/i.test(autoRes)) {
    throw new ToolError(`Piano Roll automation error (${channel.name}): ${autoRes.slice(0, 400)}`);
  }
  await registry.record('automation_write', ctx.args, ctx.planId, { channel: channel.name }, { parameter, points: points.length }, true);
  return ok(
    [
      `Огибающая ${parameter}: ${points.length} точек у канала «${channel.name}».`,
      `Ближайшие ноты в радиусе 1/8 доли получили значения (PAQ ${PPQ}).`,
      'Ограничение: это параметры нот. Для параметров плагинов используй plugin_set; автоматизационные клипы пока не создаются (нет штатного глагола).',
    ].join('\n'),
  );
};

const FPT: Record<string, number> = { copy: 51, paste: 52 };

handlers['transport'] = async (registry, ctx) => {
  const action = String(ctx.args['action']);
  if (action === 'play' || action === 'stop') {
    if (ctx.dryRun) return ok(`DRY transport: ${action}`);
    const text = await registry.call(action, {});
    await registry.record('transport', ctx.args, ctx.planId, { action }, { text }, true);
    return ok(text || `transport: ${action}`);
  }
  if (action === 'focus_playlist') {
    if (ctx.dryRun) return ok('DRY transport: focus_playlist');
    const text = await registry.call('show_or_hide_window', { window_name: 'playlist', state: 'show' });
    await registry.record('transport', ctx.args, ctx.planId, { action }, { text }, true);
    return ok(text || 'Плейлист открыт.');
  }
  if (ctx.dryRun) return ok(`DRY transport: ${action}`);
  throw new ToolError(`действие транспорта «${action}» недоступно через FL Studio 2026 MCP (доступны play, stop, focus_playlist)`);
};

handlers['ab_variant'] = async (registry, ctx) => {
  const base = numArg(ctx.args, 'seed') ?? 1;
  const seed = Math.imul((base ^ 0x9e3779b9) >>> 0, 1664525) >>> 0;
  const styleId = str(ctx.args, 'styleId');
  const channelArg = ctx.args['channel'];
  if (ctx.dryRun || channelArg === undefined || !styleId) {
    return ok(`Вариант B: seed ${base} → ${seed}${styleId ? '' : ' (укажи styleId для генерации)'}.`);
  }
  const profile = registry.style(styleId);
  const inventory = await registry.inventory();
  const scaffold = planScaffold(profile, seed);
  const channel = await registry.resolveChannel(String(channelArg));
  const role = roleForChannel(channel);
  if (!role) throw new ToolError(`роль канала «${channel.name}» не распознана`);
  const notes: ScriptNote[] = [];
  let offset = 0;
  for (const [name, bars] of scaffold.sections) {
    for (const block of scaffold.notes.filter((entry) => entry.pattern === name && entry.channel === role)) {
      for (const note of block.notes) {
        notes.push({ pitch: note.pitch, start: offset + note.start / 4, length: Math.max(0.01, note.length / 4), velocity: note.velocity });
      }
    }
    offset += bars * 4;
  }
  void inventory;
  const written = await registry.writeNotes(channel, notes, 'replace');
  await registry.record('ab_variant', { ...ctx.args, seed }, ctx.planId, { channel: channel.name }, { seed, written }, true);
  return ok(`Вариант B: новый seed ${seed}, переписано нот ${written} в «${channel.name}»; предыдущий seed ${base} сохранён в журнале.`);
};

handlers['undo_last'] = async (registry, ctx) => {
  if (ctx.dryRun) {
    const entries = await registry.journal().read(1);
    const last = entries[entries.length - 1];
    return ok(last ? `DRY undo_last: будет отменено «${last.tool}» (${last.ts}).` : 'DRY undo_last: журнал пуст.');
  }
  const report = await registry.journal().undoLast();
  await registry.record('undo_last', ctx.args, ctx.planId, { size: report.reversed.length }, report, true);
  return ok(`Откат: возвращено ${report.reversed.length}, пропущено ${report.skipped.length}.${report.skipped.length ? ` Причины: ${report.skipped.join('; ')}` : ''}`);
};

handlers['undo_to'] = async (registry, ctx) => {
  const ts = String(ctx.args['ts']);
  if (ctx.dryRun) {
    const entries = await registry.journal().read(1000);
    const count = entries.filter((entry) => entry.ts > ts).length;
    return ok(`DRY undo_to ${ts}: будет отменено записей: ${count}.`);
  }
  const report = await registry.journal().undoTo(ts);
  await registry.record('undo_to', ctx.args, ctx.planId, { ts }, report, true);
  return ok(`Откат до ${ts}: возвращено ${report.reversed.length}, пропущено ${report.skipped.length}.${report.skipped.length ? ` Причины: ${report.skipped.join('; ')}` : ''}`);
};

// ─── uploaded media: files_list, midi_import, audio_import ────────────────────

async function findUploadRecord(registry: Registry, fileId: string): Promise<UploadRecord> {
  const uploads = registry.uploads();
  await uploads.load();
  const hit = uploads.find(fileId);
  if (!hit) {
    const all = uploads.list(10);
    throw new ToolError(
      `Файл «${fileId}» не найден. Загружено: ${all.map((f) => `${f.name} (${f.id})`).join(', ') || 'пусто'}.`,
    );
  }
  return hit;
}

handlers['files_list'] = async (registry) => {
  const uploads = registry.uploads();
  await uploads.load();
  const list = uploads.list(30);
  if (list.length === 0) return ok('В этой сессии пока нет загруженных файлов.');
  return ok(
    [
      `Загружено файлов (${list.length}):`,
      ...list.map((f) => `• [${f.kind}] ${f.name} (id=${f.id}) — ${f.summary}${f.flBrowserPath ? ` · Browser: ${f.flBrowserPath}` : ''}`),
    ].join('\n'),
  );
};

handlers['midi_import'] = async (registry, ctx) => {
  const fileId = str(ctx.args, 'file_id');
  if (!fileId) throw new ToolError('file_id обязателен');
  const rec = await findUploadRecord(registry, fileId);
  if (rec.kind !== 'midi') throw new ToolError(`Файл «${rec.name}» имеет тип ${rec.kind}, ожидается MIDI (.mid).`);

  const buf = await registry.uploads().readBuffer(rec.id);
  const parsed = parseMidiFile(buf);
  if (parsed.tracks.length === 0) throw new ToolError(`MIDI «${rec.name}» не содержит нот`);

  const trackIndex = Math.round(numArg(ctx.args, 'track_index') ?? 0);
  const chosenTrack = parsed.tracks[trackIndex] ?? parsed.tracks[0]!;
  const mode = ctx.args['mode'] === 'append' ? 'append' : 'replace';
  const plugin = str(ctx.args, 'plugin');
  const channelArg = ctx.args['channel'];

  if (ctx.dryRun) {
    return ok(
      `DRY midi_import «${rec.name}»: дорожка #${trackIndex} «${chosenTrack.name}», нот ${chosenTrack.notes.length}${parsed.bpm ? `, BPM ${parsed.bpm}` : ''}.`,
    );
  }

  let channel: ChannelInfo;
  if (channelArg !== undefined && String(channelArg).trim()) {
    try {
      channel = await registry.resolveChannel(String(channelArg));
    } catch {
      const cleanName = String(channelArg).trim();
      const ensured = await registry.ensureChannel('lead', plugin, cleanName, '#4aa8d8', 16, false);
      channel = ensured.channel;
    }
  } else {
    const cleanName = rec.name.replace(/\.[^.]+$/, '').slice(0, 28) || 'MIDI Track';
    const ensured = await registry.ensureChannel('lead', plugin, cleanName, '#4aa8d8', 16, false);
    channel = ensured.channel;
  }

  if (ctx.args['set_tempo'] === true && parsed.bpm && parsed.bpm >= 40 && parsed.bpm <= 300) {
    await registry.tryCall('set_tempo', { bpm: parsed.bpm });
  }

  const notes = chosenTrack.notes.slice(0, 4000).map((n) => ({
    pitch: clamp(n.pitch, 0, 127),
    start: Math.max(0, n.start),
    length: Math.max(0.05, n.length),
    velocity: clamp(n.velocity, 1, 127),
  }));
  const written = await registry.writeNotes(channel, notes, mode);
  await registry.record(
    'midi_import',
    ctx.args,
    ctx.planId,
    { file: rec.name, channel: channel.name },
    { written, bars: parsed.bars, bpm: parsed.bpm },
    true,
  );
  return ok(
    `MIDI «${rec.name}» импортирован в канал «${channel.name}»: записано нот ${written} (${parsed.bars} такт.${parsed.bpm ? `, BPM файла ${parsed.bpm}` : ''}).`,
  );
};

async function dropFileToFlStudio(filePath: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const escaped = filePath.replace(/'/g, "''");
  const ps = [
    '$src = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class FlDrop {',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("shell32.dll")] public static extern void DragAcceptFiles(IntPtr hWnd, bool fAccept);',
    '  [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);',
    '  [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr hMem);',
    '  [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr hMem);',
    '  public static bool SendDrop(IntPtr hwnd, string path) {',
    '    if (hwnd == IntPtr.Zero) return false;',
    '    byte[] bytes = Encoding.Unicode.GetBytes(path + "\\0\\0");',
    '    int size = 20 + bytes.Length;',
    '    IntPtr hGlobal = GlobalAlloc(0x0042, (UIntPtr)size);',
    '    if (hGlobal == IntPtr.Zero) return false;',
    '    IntPtr ptr = GlobalLock(hGlobal);',
    '    if (ptr == IntPtr.Zero) return false;',
    '    try {',
    '      Marshal.WriteInt32(ptr, 0, 20);',
    '      Marshal.WriteInt32(ptr, 4, 140);',
    '      Marshal.WriteInt32(ptr, 8, 140);',
    '      Marshal.WriteInt32(ptr, 12, 0);',
    '      Marshal.WriteInt32(ptr, 16, 1);',
    '      Marshal.Copy(bytes, 0, IntPtr.Add(ptr, 20), bytes.Length);',
    '    } finally { GlobalUnlock(hGlobal); }',
    '    DragAcceptFiles(hwnd, true);',
    '    return PostMessage(hwnd, 0x0233, hGlobal, IntPtr.Zero);',
    '  }',
    '}',
    '"@',
    'Add-Type -TypeDefinition $src -Language CSharp',
    '$p = Get-Process -Name FL64 -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
    'if (-not $p) { Write-Output "NO_WINDOW"; exit 0 }',
    `$ok = [FlDrop]::SendDrop($p.MainWindowHandle, '${escaped}')`,
    'Write-Output ($(if ($ok) { "DROPPED" } else { "FAILED" }))',
  ].join('\n');
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 6000,
      windowsHide: true,
    });
    return /DROPPED/.test(stdout);
  } catch {
    return false;
  }
}

const AUDIO_ROLE_TRACK: Record<'vocal' | 'beat' | 'bass' | 'drums' | 'melody', number> = {
  vocal: 18,
  beat: 19,
  bass: 15,
  drums: 21,
  melody: 16,
};

const AUDIO_ROLE_COLOR: Record<'vocal' | 'beat' | 'bass' | 'drums' | 'melody', string> = {
  vocal: '#f472b6',
  beat: '#38bdf8',
  bass: '#7a6fe0',
  drums: '#e05252',
  melody: '#4aa8d8',
};

const AUDIO_ROLE_LABEL: Record<'vocal' | 'beat' | 'bass' | 'drums' | 'melody', string> = {
  vocal: 'Vocals',
  beat: 'Beat',
  bass: 'Bass Audio',
  drums: 'Drums Loop',
  melody: 'Melody Loop',
};

handlers['audio_import'] = async (registry, ctx) => {
  const fileId = str(ctx.args, 'file_id');
  if (!fileId) throw new ToolError('file_id обязателен');
  const rec = await findUploadRecord(registry, fileId);
  if (rec.kind !== 'audio') throw new ToolError(`Файл «${rec.name}» имеет тип ${rec.kind}, ожидается аудио.`);

  const rawRole = str(ctx.args, 'role') ?? rec.audio?.roleHint ?? 'vocal';
  const role: 'vocal' | 'beat' | 'bass' | 'drums' | 'melody' =
    rawRole === 'beat' || rawRole === 'bass' || rawRole === 'drums' || rawRole === 'melody' ? rawRole : 'vocal';
  const trackNum = clamp(Math.round(numArg(ctx.args, 'track') ?? AUDIO_ROLE_TRACK[role]), 1, 125);
  const trackName = str(ctx.args, 'name') ?? (rec.name.replace(/\.[^.]+$/, '').slice(0, 24) || AUDIO_ROLE_LABEL[role]);
  const applyChain = ctx.args['apply_chain'] !== false;
  const allowDrop = ctx.args['drop'] !== false;
  const targetPath = rec.flPath ?? rec.path;

  if (ctx.dryRun) {
    return ok(
      `DRY audio_import «${rec.name}» (${rec.summary}) → дорожка ${trackNum} («${trackName}», роль ${role}).`,
    );
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const hasDirectLoad = liveTools.has('fl_load_channel_file');
  const hasNativeDrop = liveTools.has('fl_drop_file');
  const hasClipAdd = liveTools.has('playlist_clip_add');
  const playlistTrack = clamp(
    Math.round(numArg(ctx.args, 'playlist_track') ?? (role === 'vocal' ? 1 : role === 'beat' ? 2 : 3)),
    1,
    500,
  );
  const tempoText = await registry.tryCall('get_tempo');
  const tempoMatch = /(\d+(?:\.\d+)?)/.exec(tempoText);
  const projectBpm = tempoMatch ? clamp(Number(tempoMatch[1]), 40, 300) : 130;
  const audioBars =
    typeof rec.audio?.durationSec === 'number' && rec.audio.durationSec > 0
      ? clamp(Math.ceil((rec.audio.durationSec * projectBpm) / 240), 4, 128)
      : 16;

  const beforeChannels = await registry.channels();
  let droppedChannel: ChannelInfo | null = null;
  let dropAttempted = false;
  let placedInPlaylist = false;
  if (allowDrop) {
    // Prefer FL Studio's native drop handler first so Playlist receives a real Audio Clip (type=4).
    if (hasNativeDrop) {
      const nativeRes = await registry.tryCall('fl_drop_file', { file_path: targetPath });
      const parsedDrop = asRecord(parseMaybeJson(nativeRes));
      dropAttempted = Boolean(parsedDrop?.['ok'] ?? nativeRes.includes('"ok":true'));
    }
    if (!dropAttempted && !process.env.NODE_TEST_CONTEXT && (await flRunning())) {
      dropAttempted = await dropFileToFlStudio(targetPath);
    }
    if (dropAttempted) {
      if (!process.env.NODE_TEST_CONTEXT) await new Promise((r) => setTimeout(r, 900));
      const afterChannels = await registry.channels();
      const added = afterChannels.filter(
        (c) => !beforeChannels.some((old) => old.index === c.index && old.name === c.name),
      );
      if (added.length > 0) {
        droppedChannel = added[added.length - 1]!;
      }
    }
    if (!droppedChannel && hasDirectLoad) {
      const loadRes = await registry.tryCall('fl_load_channel_file', { file_path: targetPath });
      const parsed = asRecord(parseMaybeJson(loadRes));
      const chOneBased = Number(parsed?.['channel_1based'] ?? NaN);
      if (parsed?.['ok'] === true && Number.isFinite(chOneBased) && chOneBased >= 1) {
        dropAttempted = true;
        const afterChannels = await registry.channels();
        droppedChannel =
          afterChannels.find((c) => c.index === chOneBased) ?? {
            index: chOneBased,
            name: trackName,
            plugin: '',
            track: trackNum,
          };
      }
    }
    if (droppedChannel) {
      await registry.tryCall('route_channels_to_mixer', {
        target_channels: String(droppedChannel.index),
        mixer_track_target: String(trackNum),
      });
      await registry.tryCall('rename_channels', {
        channel_mapping: JSON.stringify({ [String(droppedChannel.index)]: trackName }),
      });
      await registry.tryCall('set_channels_colour', {
        target_channels: String(droppedChannel.index),
        colour: AUDIO_ROLE_COLOR[role],
      });
      if (hasClipAdd) {
        let alreadyOnPlaylist = false;
        if (liveTools.has('playlist_clips_list')) {
          const existingClips = asRecord(parseMaybeJson(await registry.tryCall('playlist_clips_list', {})));
          const clips = Array.isArray(existingClips?.['clips']) ? existingClips['clips'] : [];
          alreadyOnPlaylist = clips.some((c) => {
            const cr = asRecord(c);
            return Number(cr?.['channel'] ?? -1) === Math.max(0, droppedChannel!.index - 1);
          });
        }
        if (alreadyOnPlaylist) {
          placedInPlaylist = true;
        } else {
          const clipRes = await registry.tryCall('playlist_clip_add', {
            track: playlistTrack,
            position_bars: 1,
            length_bars: audioBars,
            channel: Math.max(0, droppedChannel.index - 1),
          });
          const parsedClip = asRecord(parseMaybeJson(clipRes));
          placedInPlaylist = parsedClip?.['ok'] === true;
        }
      }
    }
  }

  await registry.tryCall('rename_mixer_tracks', {
    track_mapping: JSON.stringify({ [String(trackNum)]: trackName }),
  });
  await registry.tryCall('set_mixer_tracks_colour', {
    target_tracks: String(trackNum),
    colour: AUDIO_ROLE_COLOR[role],
  });
  await registry.tryCall('set_mixer_routing', {
    source_track: String(trackNum),
    dest_track: '0',
    active: 1,
    level: 1,
  });

  const chainNotes: string[] = [];
  if (applyChain) {
    const inventory = await registry.inventory();
    const session = await registry.session();
    const occupied = occupiedMixerSlots(session.raw, trackNum);
    const wantedEffects =
      role === 'vocal'
        ? ['Fruity Parametric EQ 2', 'Fruity Compressor', 'Fruity Reeverb 2', 'Fruity Delay 3']
        : ['Fruity Parametric EQ 2', 'Fruity Compressor'];
    const presetRole: RoleName | null = role === 'vocal' ? 'lead' : role === 'drums' ? 'kick' : role === 'melody' ? 'lead' : role === 'bass' ? 'bass' : null;
    for (const fxName of wantedEffects) {
      const fx = chooseEffect(fxName, inventory);
      if (!fx) continue;
      let slot = 1;
      while (slot <= 10 && occupied.has(slot)) slot += 1;
      if (slot > 10) break;
      occupied.add(slot);
      try {
        await registry.call('add_effect', { plugin: fx, target_tracks: String(trackNum), slot_number: slot });
        const tuned = await configureEffectPreset(registry, trackNum, slot, fx, presetRole);
        chainNotes.push(`${fx} (слот ${slot}${tuned.length > 0 ? `: ${tuned.join(', ')}` : ''})`);
      } catch {
        // non-fatal if plugin unavailable
      }
    }
  }

  await registry.record(
    'audio_import',
    ctx.args,
    ctx.planId,
    { file: rec.name, role },
    { trackNum, trackName, droppedChannel: droppedChannel?.name ?? null, chainNotes },
    true,
  );

  const lines = [
    `Аудио «${rec.name}» (${rec.summary}) подготовлено для микшера:`,
    `• Дорожка микшера: Insert ${trackNum} («${trackName}»), маршрут → Master.`,
    droppedChannel
      ? `• Вставлено в Channel Rack: «${droppedChannel.name}» (#${droppedChannel.index}), привязано к Insert ${trackNum}${placedInPlaylist ? ` и размещено в Playlist Track ${playlistTrack}` : ''}.`
      : `• Файл готов в браузере FL (${rec.flBrowserPath ?? targetPath})${dropAttempted ? ', но авто-дроп не создал новый канал' : ''}: можно перетащить его вручную или через fl_interact(action="drop_file") и разместить через playlist_clip_add.`,
    chainNotes.length > 0 ? `• Эффекты: ${chainNotes.join('; ')}.` : '',
  ].filter(Boolean);
  return ok(lines.join('\n'));
};

// ─── workspace tabs, playlist tracks, channel rack, step sequencer ────────────

const WINDOW_ALIAS: Record<string, string> = {
  mixer: 'mixer',
  channel_rack: 'channel rack',
  playlist: 'playlist',
  piano_roll: 'piano roll',
  browser: 'browser',
};

handlers['window_control'] = async (registry, ctx) => {
  const winRaw = String(ctx.args['window'] ?? '').trim().toLowerCase();
  const action = String(ctx.args['action'] ?? 'show').trim().toLowerCase();
  const windowName = WINDOW_ALIAS[winRaw] ?? winRaw;
  if (ctx.dryRun) return ok(`DRY window_control: ${windowName} → ${action}.`);
  const res = await registry.call('show_or_hide_window', { window_name: windowName, state: action });
  await registry.record('window_control', ctx.args, ctx.planId, { windowName }, { action, res }, true);
  return ok(`Окно «${windowName}»: ${action}.`);
};

handlers['playlist_organize'] = async (registry, ctx) => {
  const rawTracks = Array.isArray(ctx.args['tracks']) ? ctx.args['tracks'] : [];
  const items = rawTracks
    .map((entry) => asRecord(entry))
    .filter((r): r is Record<string, unknown> => r !== null)
    .map((r) => ({
      track: clamp(Math.round(Number(r['track'] ?? 1)), 1, 500),
      name: String(r['name'] ?? '').trim(),
      colour: typeof r['colour'] === 'string' && r['colour'].trim() ? r['colour'].trim() : undefined,
    }))
    .filter((t) => t.name.length > 0);
  if (items.length === 0) throw new ToolError('tracks должен содержать хотя бы одну дорожку');

  if (ctx.dryRun) {
    return ok(`DRY playlist_organize: оформить ${items.length} дорож. (${items.map((t) => `#${t.track} «${t.name}»`).join(', ')}).`);
  }

  const before = await registry.tryCall('get_playlist_track_names');
  const mapping = Object.fromEntries(items.map((t) => [String(t.track), t.name]));
  await registry.call('rename_playlist_tracks', { track_mapping: JSON.stringify(mapping) });

  const colored = items.filter((t): t is typeof t & { colour: string } => Boolean(t.colour));
  if (colored.length > 0) {
    const colorMap = Object.fromEntries(colored.map((t) => [String(t.track), t.colour]));
    await registry.tryCall('set_playlist_tracks_colour', {
      target_tracks: colored.map((t) => String(t.track)).join(','),
      colour: JSON.stringify(colorMap),
    });
  }
  if (ctx.args['open_playlist'] !== false) {
    await registry.tryCall('show_or_hide_window', { window_name: 'playlist', state: 'show' });
  }
  await registry.record('playlist_organize', ctx.args, ctx.planId, { before }, { mapping }, true);
  return ok(`Плейлист оформлен (${items.length}): ${items.map((t) => `${t.track} → «${t.name}»`).join(', ')}.`);
};

handlers['channel_control'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const newName = str(ctx.args, 'name');
  const volumeDb = numArg(ctx.args, 'volume_db');
  const pan = numArg(ctx.args, 'pan');
  const mute = typeof ctx.args['mute'] === 'boolean' ? ctx.args['mute'] : null;
  const solo = typeof ctx.args['solo'] === 'boolean' ? ctx.args['solo'] : null;
  const colour = str(ctx.args, 'colour');
  const track = numArg(ctx.args, 'track');

  if (ctx.dryRun) {
    return ok(`DRY channel_control «${channel.name}» (#${channel.index}).`);
  }

  const target = String(channel.index);
  const actions: string[] = [];
  if (volumeDb !== null) {
    const db = round1(clamp(volumeDb, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB));
    await registry.call('set_channels_volume_db', { target_channels: target, volume_db: String(db) });
    actions.push(`громкость ${db} dB`);
  }
  if (pan !== null) {
    const p = Math.round(clamp(pan, -1, 1) * 100) / 100;
    await registry.call('set_channels_pan', { target_channels: target, pan: String(p) });
    actions.push(`панорама ${p}`);
  }
  if (mute !== null) {
    await registry.call('mute_channels', { target_channels: target, muted: mute ? 1 : 0 });
    actions.push(mute ? 'mute ON' : 'mute OFF');
  }
  if (solo !== null) {
    await registry.call('solo_channels', { target_channels: target, solo: solo ? 1 : 0 });
    actions.push(solo ? 'solo ON' : 'solo OFF');
  }
  if (colour) {
    await registry.call('set_channels_colour', { target_channels: target, colour });
    actions.push(`цвет ${colour}`);
  }
  if (track !== null) {
    const tr = clamp(Math.round(track), 0, 125);
    await registry.call('route_channels_to_mixer', { target_channels: target, mixer_track_target: String(tr) });
    actions.push(`микшер → ${tr}`);
  }
  if (newName) {
    await registry.call('rename_channels', { channel_mapping: JSON.stringify({ [target]: newName }) });
    actions.push(`имя «${newName}»`);
  }
  await registry.record('channel_control', ctx.args, ctx.planId, { channel }, { actions }, true);
  return ok(`Канал «${channel.name}» (#${channel.index}) обновлён: ${actions.join(', ') || 'без изменений'}.`);
};

handlers['step_sequencer_write'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const rawSteps = ctx.args['steps'];
  const bits = Array.from({ length: 16 }, () => '0');

  if (typeof rawSteps === 'string') {
    const cleaned = rawSteps.replace(/\s+/g, '');
    for (let i = 0; i < Math.min(16, cleaned.length); i += 1) {
      const ch = cleaned[i]!;
      if (ch === '1' || ch === 'x' || ch === 'X' || ch === '*') bits[i] = '1';
    }
  } else if (Array.isArray(rawSteps)) {
    for (const entry of rawSteps) {
      const n = Number(entry);
      if (Number.isInteger(n) && n >= 0) bits[n % 16] = '1';
    }
  } else {
    throw new ToolError('steps должен быть массивом шагов [0,4,8,12] или строкой "x...x..."');
  }
  const pattern = bits.join('');
  if (ctx.dryRun) {
    return ok(`DRY step_sequencer_write «${channel.name}»: ${pattern}.`);
  }
  await registry.call('set_step_sequencer_pattern', { target_channels: String(channel.index), pattern });
  await registry.record('step_sequencer_write', ctx.args, ctx.planId, { channel: channel.name }, { pattern }, true);
  return ok(`Step Sequencer «${channel.name}» (#${channel.index}): ${pattern}.`);
};

// ─── smart producer tools: song_arrange, harmony_layer, vocal_pocket_mix, reference_match, drum_fill ─

async function readChannelNotesRaw(
  registry: Registry,
  channel: ChannelInfo,
  limit = 400,
): Promise<{ total: number; notes: ScriptNote[] }> {
  await registry.call('open_piano_roll_for_channel', { target_channel: String(channel.index) });
  const source = [
    'import json',
    'import flpianoroll as flp',
    'score = flp.score',
    'ppq = score.PPQ if score.PPQ > 0 else 96',
    'notes = []',
    `for i in range(min(score.noteCount, ${limit})):`,
    '    n = score.getNote(i)',
    '    notes.append([int(n.number), round(n.time / ppq, 3), round(n.length / ppq, 3), round(n.velocity, 3), 1 if n.slide else 0])',
    "raise RuntimeError('FLAI_NOTES:' + json.dumps({'ppq': ppq, 'total': score.noteCount, 'notes': notes}))",
  ].join('\n');
  const raw = await registry.call('run_piano_roll_script', { source });
  const marker = /FLAI_NOTES:(\{[^\n\r]*\})/.exec(raw)?.[1];
  if (!marker) throw new ToolError(`Не удалось прочитать ноты канала «${channel.name}»`);
  const parsed = parseMaybeJson(marker) as { total?: number; notes?: Array<[number, number, number, number, number]> } | null;
  const rows = Array.isArray(parsed?.notes) ? parsed.notes : [];
  return {
    total: parsed?.total ?? rows.length,
    notes: rows.map(([pitch, start, length, vel, slide]) => ({
      pitch: clamp(Math.round(pitch), 0, 131),
      start: Math.max(0, start),
      length: Math.max(0.05, length),
      velocity: clamp(Math.round(vel * 127), 1, 127),
      ...(slide ? { slide: true } : {}),
    })),
  };
}

handlers['song_arrange'] = async (registry, ctx) => {
  const styleId = str(ctx.args, 'styleId');
  const requestedKey = str(ctx.args, 'key');
  const profile = registry.style(styleId);
  const effectiveProfile = requestedKey ? { ...profile, keys: [requestedKey] } : profile;
  const seed = Math.round(numArg(ctx.args, 'seed') ?? stableHash(effectiveProfile.id + (requestedKey ?? '')));
  const bpm = clamp(Math.round(numArg(ctx.args, 'bpm') ?? (profile.bpm[0] + profile.bpm[1]) / 2), 40, 300);

  type ParsedSection = { name: string; bars: number; track?: number | undefined; pattern?: number | undefined; channel?: number | undefined };
  const rawSections = Array.isArray(ctx.args['sections']) ? ctx.args['sections'] : null;
  const parsedSections: ParsedSection[] = rawSections
    ? rawSections
        .map((s): ParsedSection | null => {
          if (Array.isArray(s) && s.length >= 2) {
            return {
              name: String(s[0]).trim() || 'Section',
              bars: clamp(Math.round(Number(s[1]) || 4), 1, 32),
            };
          }
          if (s && typeof s === 'object') {
            const o = s as Record<string, unknown>;
            const name = String(o['name'] ?? o['section'] ?? 'Section').trim() || 'Section';
            const bars = clamp(Math.round(Number(o['bars'] ?? o['length'] ?? 4) || 4), 1, 32);
            const track = typeof o['track'] === 'number' && Number.isFinite(o['track']) ? clamp(Math.round(o['track']), 1, 500) : undefined;
            const pattern = typeof o['pattern'] === 'number' && Number.isFinite(o['pattern']) ? clamp(Math.round(o['pattern']), 1, 999) : undefined;
            const channel = typeof o['channel'] === 'number' && Number.isFinite(o['channel']) ? clamp(Math.round(o['channel']), 0, 999) : undefined;
            return { name, bars, track, pattern, channel };
          }
          return null;
        })
        .filter((s): s is ParsedSection => s !== null)
    : [
        { name: 'Intro', bars: 4 },
        { name: 'Verse', bars: 8 },
        { name: 'Hook', bars: 8 },
        { name: 'Outro', bars: 4 },
      ];

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const hasPatternCreate = ctx.args['create_patterns'] !== false && liveTools.has('pattern_create');
  const hasMarkers = ctx.args['add_markers'] !== false && liveTools.has('arrangement_marker_add');
  const hasClipAdd = ctx.args['place_clips'] !== false && liveTools.has('playlist_clip_add');

  if (ctx.dryRun) {
    return ok(
      `DRY song_arrange «${effectiveProfile.id}» (${bpm} BPM, ${parsedSections.map((s) => `${s.name}:${s.bars}`).join(', ')}), multi-pattern=${hasPatternCreate}, markers=${hasMarkers}, place_clips=${hasClipAdd}.`,
    );
  }

  const inventory = await registry.inventory();
  const scaffold = planScaffold({ ...effectiveProfile, sections: parsedSections.map((s) => [s.name.toLowerCase(), s.bars]) }, seed);
  await registry.call('set_tempo', { bpm });

  const resolvedByRole = new Map<RoleName, ChannelInfo>();
  for (const ch of scaffold.channels) {
    const role = ch.role as RoleName;
    const ensured = await registry.ensureChannel(
      role,
      chooseGenerator(role, inventory),
      ROLE_DISPLAY[role] ?? role,
      ch.colour,
      ROLE_TRACK[role] ?? 10,
    );
    resolvedByRole.set(role, ensured.channel);
  }

  const plMapping: Record<string, string> = {};
  const plColours: Record<string, string> = {};
  parsedSections.slice(0, 12).forEach((sec, idx) => {
    const targetTr = sec.track ?? idx + 1;
    plMapping[String(targetTr)] = sec.name;
    plColours[String(targetTr)] = idx % 2 === 0 ? '#38bdf8' : '#ff8c38';
  });
  await registry.tryCall('rename_playlist_tracks', { track_mapping: JSON.stringify(plMapping) });
  await registry.tryCall('set_playlist_tracks_colour', {
    target_tracks: Object.keys(plColours).join(','),
    colour: JSON.stringify(plColours),
  });

  const createdPatterns: string[] = [];
  const addedMarkers: string[] = [];
  const placedClips: string[] = [];
  let currentBar = 1;
  let totalNotesWritten = 0;

  if (hasPatternCreate) {
    for (const [idx, sec] of parsedSections.slice(0, 8).entries()) {
      const secColor = idx % 2 === 0 ? '#38bdf8' : '#ff8c38';
      const patRes = await registry.tryCall('pattern_create', { name: sec.name, colour: secColor, length_steps: sec.bars * 16 });
      const createdPatIdx = parsePatternCreateId(patRes);
      createdPatterns.push(sec.name);
      if (hasMarkers) {
        await registry.tryCall('arrangement_marker_add', { name: sec.name, bar: currentBar });
        addedMarkers.push(`${sec.name}@${currentBar}`);
      }
      const lower = sec.name.toLowerCase();
      const blocks = scaffold.notes.filter((b) => b.pattern === lower);
      for (const block of blocks) {
        const role = block.channel as RoleName;
        if (lower.startsWith('intro') && (role === 'kick' || role === 'bass')) continue;
        if (lower.startsWith('outro') && (role === 'kick' || role === 'snare')) continue;
        const ch = resolvedByRole.get(role);
        if (!ch) continue;
        const isSampler = !ch.plugin || /sampler/i.test(ch.plugin);
        const drumRole = ['kick', 'snare', 'hats', 'perc'].includes(role);
        const notes = block.notes.slice(0, 4000).map((n) => ({
          pitch: drumRole && isSampler ? 60 : n.pitch,
          start: n.start / 4,
          length: Math.max(0.05, n.length / 4),
          velocity: n.velocity,
        }));
        totalNotesWritten += await registry.writeNotes(ch, notes, 'replace');
      }
      if (hasClipAdd) {
        const targetTrack = sec.track ?? idx + 1;
        const clipPat = sec.pattern ?? createdPatIdx;
        if (sec.channel !== undefined) {
          const clipRes = await registry.tryCall('playlist_clip_add', {
            track: targetTrack,
            position_bars: currentBar,
            length_bars: sec.bars,
            channel: sec.channel,
          });
          if (parseClipAddOk(clipRes).ok) {
            placedClips.push(`ch:${sec.channel}@Tr${targetTrack}:${currentBar}`);
          }
        } else if (clipPat > 0) {
          const clipRes = await registry.tryCall('playlist_clip_add', {
            track: targetTrack,
            position_bars: currentBar,
            length_bars: sec.bars,
            pattern: clipPat,
          });
          if (parseClipAddOk(clipRes).ok) {
            placedClips.push(`pat:${clipPat}@Tr${targetTrack}:${currentBar}`);
          }
        }
      }
      currentBar += sec.bars;
    }
  } else {
    const hookBlockName = scaffold.sections.find(([n]) => n.includes('hook'))?.[0] ?? scaffold.sections[0]?.[0] ?? 'hook';
    for (const block of scaffold.notes.filter((b) => b.pattern === hookBlockName)) {
      const role = block.channel as RoleName;
      const ch = resolvedByRole.get(role);
      if (!ch) continue;
      const isSampler = !ch.plugin || /sampler/i.test(ch.plugin);
      const drumRole = ['kick', 'snare', 'hats', 'perc'].includes(role);
      const notes = block.notes.slice(0, 4000).map((n) => ({
        pitch: drumRole && isSampler ? 60 : n.pitch,
        start: n.start / 4,
        length: Math.max(0.05, n.length / 4),
        velocity: n.velocity,
      }));
      totalNotesWritten += await registry.writeNotes(ch, notes, 'replace');
    }
    if (hasClipAdd) {
      let clipBar = 1;
      for (const [idx, sec] of parsedSections.slice(0, 12).entries()) {
        const targetTrack = sec.track ?? idx + 1;
        if (sec.channel !== undefined) {
          await registry.tryCall('playlist_clip_add', {
            track: targetTrack,
            position_bars: clipBar,
            length_bars: sec.bars,
            channel: sec.channel,
          });
          placedClips.push(`ch:${sec.channel}@Tr${targetTrack}:${clipBar}`);
        } else if (sec.pattern !== undefined) {
          await registry.tryCall('playlist_clip_add', {
            track: targetTrack,
            position_bars: clipBar,
            length_bars: sec.bars,
            pattern: sec.pattern,
          });
          placedClips.push(`pat:${sec.pattern}@Tr${targetTrack}:${clipBar}`);
        }
        clipBar += sec.bars;
      }
    }
  }

  await registry.record('song_arrange', ctx.args, ctx.planId, { styleId: effectiveProfile.id }, { bpm, createdPatterns, addedMarkers, placedClips, totalNotesWritten }, true);
  return ok(
    [
      `Аранжировка «${effectiveProfile.name || effectiveProfile.id}» (${bpm} BPM) готова:`,
      `• Каналов: ${resolvedByRole.size}, записано нот: ${totalNotesWritten}.`,
      createdPatterns.length > 0
        ? `• Создано паттернов по секциям (${createdPatterns.length}): ${createdPatterns.join(', ')}.`
        : '• Секции размечены в Playlist; для автосоздания отдельных паттернов и маркеров установи расширенный MCP (`scripts/install-mcp-ext.ps1`).',
      addedMarkers.length > 0 ? `• Маркеры Playlist: ${addedMarkers.join(', ')}.` : '',
      placedClips.length > 0 ? `• Размещено клипов в Playlist: ${placedClips.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

function pickHarmonyPriority(channels: ChannelInfo[]): ChannelInfo[] {
  const score = (c: ChannelInfo): number => {
    const r = roleForChannel(c);
    if (r === 'lead' || r === 'pad') return 0;
    if (r === 'bass') return 1;
    if (c.plugin && !/sampler/i.test(c.plugin) && !DRUM_NAME_RE.test(c.name)) return 2;
    if (!DRUM_NAME_RE.test(c.name)) return 3;
    return 4;
  };
  return [...channels].sort((a, b) => score(a) - score(b));
}

handlers['harmony_layer'] = async (registry, ctx) => {
  const requestedSource = String(ctx.args['source_channel'] ?? '').trim();
  const layerType = String(ctx.args['layer_type'] ?? 'counter_melody');
  const octaveShift = clamp(Math.round(numArg(ctx.args, 'octave_shift') ?? 0), -2, 2);
  const velScale = clamp(numArg(ctx.args, 'velocity_scale') ?? 0.85, 0.3, 1.3);
  const plugin = str(ctx.args, 'plugin');
  const targetArg = ctx.args['target_channel'] !== undefined ? String(ctx.args['target_channel']).trim() : '';

  const allChannels = await registry.channels();
  let source: ChannelInfo | undefined;
  try {
    source = await registry.resolveChannel(requestedSource);
  } catch {
    source = pickHarmonyPriority(allChannels)[0];
  }
  if (!source) {
    source = { index: 0, name: requestedSource || 'Lead', plugin: 'Sytrus', track: ROLE_TRACK.lead };
  }

  let fallbackNote = '';
  let sourceNotes: ScriptNote[] = [];
  if (source.index > 0) {
    try {
      sourceNotes = (await readChannelNotesRaw(registry, source, 400)).notes;
    } catch {
      sourceNotes = [];
    }
  }
  if (sourceNotes.length === 0) {
    const candidates = pickHarmonyPriority(allChannels).filter((c) => c.index !== source!.index);
    for (const candidate of candidates) {
      try {
        const candRead = await readChannelNotesRaw(registry, candidate, 400);
        if (candRead.notes.length > 0) {
          fallbackNote = ` (в «${requestedSource || source.name}» нот не было — использована партия «${candidate.name}»)`;
          source = candidate;
          sourceNotes = candRead.notes;
          break;
        }
      } catch {
        // skip unreadable candidate and continue scan
      }
    }
  }
  if (sourceNotes.length === 0) {
    const seedPitches = [69, 72, 76, 74, 72, 69, 67, 69];
    sourceNotes = seedPitches.map((pitch, idx) => ({
      pitch,
      start: idx * 2,
      length: 1.5,
      velocity: 92,
    }));
    fallbackNote = ' (в проекте ещё не было нот — построен базовый гармонический слой Am)';
  }

  const pitches = sourceNotes.map((n) => n.pitch);
  const minPitch = Math.min(...pitches);
  const rootClass = pitches[0]! % 12;
  const maxEnd = sourceNotes.reduce((m, n) => Math.max(m, n.start + n.length), 4);
  const bars = Math.max(1, Math.min(32, Math.ceil(maxEnd / 4)));
  const layerNotes: ScriptNote[] = [];

  if (layerType === 'octave_double') {
    const shift = (octaveShift === 0 ? 1 : octaveShift) * 12;
    for (const n of sourceNotes) {
      layerNotes.push({
        pitch: clamp(n.pitch + shift, 24, 108),
        start: n.start,
        length: n.length,
        velocity: clamp(Math.round(n.velocity * velScale), 1, 127),
      });
    }
  } else if (layerType === 'pad_chords') {
    const baseOct = Math.floor(clamp(minPitch - 12, 36, 60) / 12) * 12;
    const prog = [0, 8, 5, 7]; // i, VI, iv, v semitone roots around minor rootClass
    for (let bar = 0; bar < bars; bar += 1) {
      const barNotes = sourceNotes.filter((n) => n.start >= bar * 4 && n.start < (bar + 1) * 4);
      const r = barNotes[0] ? (barNotes[0].pitch % 12) : ((rootClass + prog[bar % prog.length]!) % 12);
      const chordRoot = baseOct + r + octaveShift * 12;
      for (const iv of [0, 3, 7]) {
        layerNotes.push({
          pitch: clamp(chordRoot + iv, 24, 96),
          start: bar * 4,
          length: 3.9,
          velocity: clamp(Math.round(78 * velScale), 1, 127),
        });
      }
    }
  } else if (layerType === 'arp') {
    for (let bar = 0; bar < bars; bar += 1) {
      const barNotes = sourceNotes.filter((n) => n.start >= bar * 4 && n.start < (bar + 1) * 4);
      const r = barNotes[0] ? barNotes[0].pitch : clamp(minPitch + octaveShift * 12, 48, 84);
      const pattern = [0, 3, 7, 12, 7, 3, 10, 7];
      for (let step = 0; step < 8; step += 1) {
        layerNotes.push({
          pitch: clamp(r + octaveShift * 12 + pattern[step]!, 24, 108),
          start: bar * 4 + step * 0.5,
          length: 0.45,
          velocity: clamp(Math.round((step % 2 === 0 ? 92 : 74) * velScale), 1, 127),
        });
      }
    }
  } else {
    // counter_melody: harmonic 3rds/5ths in rhythmic gaps or offbeats
    const intervals = [3, 7, 5, 10, 7, 3];
    sourceNotes.forEach((n, idx) => {
      const interval = intervals[idx % intervals.length]!;
      const offset = idx % 2 === 1 ? 0.25 : 0;
      layerNotes.push({
        pitch: clamp(n.pitch + interval + octaveShift * 12, 36, 108),
        start: Math.max(0, n.start + offset),
        length: Math.max(0.25, n.length * 0.85),
        velocity: clamp(Math.round(n.velocity * velScale), 1, 127),
      });
    });
  }

  if (ctx.dryRun) {
    return ok(`DRY harmony_layer (${layerType}): из «${source.name}» сгенерировано ${layerNotes.length} нот.${fallbackNote}`);
  }

  let targetCh: ChannelInfo;
  if (targetArg) {
    try {
      targetCh = await registry.resolveChannel(targetArg);
    } catch {
      const role: RoleName = layerType === 'pad_chords' ? 'pad' : 'lead';
      targetCh = (await registry.ensureChannel(role, plugin, targetArg, ROLE_COLOUR[role], ROLE_TRACK[role], false)).channel;
    }
  } else {
    const role: RoleName = layerType === 'pad_chords' ? 'pad' : 'lead';
    const defName = layerType === 'pad_chords' ? 'Harmony Pad' : layerType === 'arp' ? 'Harmony Arp' : 'Counter Lead';
    targetCh = (await registry.ensureChannel(role, plugin, defName, ROLE_COLOUR[role], ROLE_TRACK[role], false)).channel;
  }

  const written = await registry.writeNotes(targetCh, layerNotes, 'replace');
  await registry.record('harmony_layer', ctx.args, ctx.planId, { source: source.name }, { target: targetCh.name, layerType, written }, true);
  return ok(`Создан гармонический слой «${layerType}» в «${targetCh.name}» по партии «${source.name}»: нот ${written}.${fallbackNote}`);
};

handlers['vocal_pocket_mix'] = async (registry, ctx) => {
  const vocalText = String(ctx.args['vocal_target'] ?? '').trim();
  if (!vocalText) throw new ToolError('vocal_target обязателен');
  const cutAmount = clamp(numArg(ctx.args, 'cut_amount') ?? 0.12, 0.04, 0.25);
  const useReverb = ctx.args['reverb_send'] !== false;
  const useDelay = ctx.args['delay_send'] !== false;

  const session = await registry.session();
  const vocalRes = resolveMixerTrackTarget(session, vocalText);
  let vocalTrack = vocalRes.trackNum;
  if (vocalTrack === null || vocalTrack === 0) vocalTrack = 18;

  const beatRaw = Array.isArray(ctx.args['beat_targets']) ? ctx.args['beat_targets'].map(String) : [];
  const beatTracks: number[] = [];
  if (beatRaw.length > 0) {
    for (const bt of beatRaw) {
      const hit = resolveMixerTrackTarget(session, bt);
      if (hit.trackNum !== null && hit.trackNum > 0 && hit.trackNum !== vocalTrack) beatTracks.push(hit.trackNum);
    }
  } else {
    for (const ch of session.channels) {
      const r = roleForChannel(ch);
      if ((r === 'lead' || r === 'pad') && ch.track && ch.track > 0 && ch.track !== vocalTrack) {
        beatTracks.push(ch.track);
      }
    }
    if (beatTracks.length === 0) {
      const musicTrack = session.tracks.find((t) => /music|beat|lead|pad/i.test(t.name));
      if (musicTrack && musicTrack.number > 0 && musicTrack.number !== vocalTrack) beatTracks.push(musicTrack.number);
    }
  }
  const uniqueBeatTracks = [...new Set(beatTracks)];

  if (ctx.dryRun) {
    return ok(
      `DRY vocal_pocket_mix: вокал Insert ${vocalTrack}, карман 1–4 кГц на дорожках [${uniqueBeatTracks.join(', ') || 'нет'}], sends: reverb=${useReverb}, delay=${useDelay}.`,
    );
  }

  const inventory = await registry.inventory();
  const notes: string[] = [];
  const eqPlugin = chooseEffect('Fruity Parametric EQ 2', inventory);
  const compPlugin = chooseEffect('Fruity Compressor', inventory);
  const revPlugin = useReverb ? chooseEffect('Fruity Reeverb 2', inventory) : null;
  const delPlugin = useDelay ? chooseEffect('Fruity Delay 3', inventory) : null;

  // 1. Vocal EQ + Compression
  const vocalOccupied = occupiedMixerSlots(session.raw, vocalTrack);
  const nextFreeSlot = (occ: Set<number>): number | null => {
    for (let s = 1; s <= 10; s += 1) if (!occ.has(s)) { occ.add(s); return s; }
    return null;
  };

  if (eqPlugin) {
    const s = nextFreeSlot(vocalOccupied);
    if (s) {
      await registry.tryCall('add_effect', { plugin: eqPlugin, target_tracks: String(vocalTrack), slot_number: s });
      const tuned = await configureEffectPreset(registry, vocalTrack, s, eqPlugin, 'lead');
      notes.push(`Вокал Insert ${vocalTrack}: ${eqPlugin} (${tuned.join(', ') || 'слот ' + s})`);
    }
  }
  if (compPlugin) {
    const s = nextFreeSlot(vocalOccupied);
    if (s) {
      await registry.tryCall('add_effect', { plugin: compPlugin, target_tracks: String(vocalTrack), slot_number: s });
      const tuned = await configureEffectPreset(registry, vocalTrack, s, compPlugin, 'snare');
      notes.push(`Вокал Insert ${vocalTrack}: ${compPlugin} (${tuned.join(', ') || 'слот ' + s})`);
    }
  }

  // 2. Carve mid pocket on beat tracks
  if (eqPlugin) {
    const pocketLevel = Math.round((0.5 - cutAmount) * 100) / 100;
    for (const bt of uniqueBeatTracks) {
      const occ = occupiedMixerSlots(session.raw, bt);
      const s = nextFreeSlot(occ);
      if (!s) continue;
      await registry.tryCall('add_effect', { plugin: eqPlugin, target_tracks: String(bt), slot_number: s });
      const rawParams = await registry.tryCall('get_plugin_parameter_list', { target: String(bt), slot_number: s });
      const params = parseParameterList(rawParams);
      for (const band of [4, 5]) {
        const hit = params.find((p) => new RegExp(`^band\\s*${band}\\b.*(level|gain)`, 'i').test(p.name));
        if (hit) {
          await registry.tryCall('set_plugin_parameter_value', {
            target: String(bt),
            param_identifier: hit.id,
            value: pocketLevel,
            slot_number: s,
          });
        }
      }
      notes.push(`Карман 1–4 кГц на Insert ${bt}: Band 4/5 = ${pocketLevel}`);
    }
  }

  // 3. Reverb & Delay Sends from vocal
  const addSend = async (plugin: string, sendTrack: number, title: string, level: number): Promise<void> => {
    await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify({ [String(sendTrack)]: title }) });
    await registry.tryCall('add_effect', { plugin, target_tracks: String(sendTrack), slot_number: 1 });
    await configureEffectPreset(registry, sendTrack, 1, plugin, 'pad');
    await registry.tryCall('set_mixer_routing', { source_track: String(vocalTrack), dest_track: String(sendTrack), active: 1, level });
    await registry.tryCall('set_mixer_routing', { source_track: String(sendTrack), dest_track: '0', active: 1, level: 1 });
    notes.push(`Посыл «${title}» (Insert ${sendTrack}, level ${level})`);
  };
  if (revPlugin) await addSend(revPlugin, 31, 'Vocal Reverb', 0.32);
  if (delPlugin) await addSend(delPlugin, 32, 'Vocal Delay', 0.24);

  await registry.record('vocal_pocket_mix', ctx.args, ctx.planId, { vocalTrack, beatTracks: uniqueBeatTracks }, { notes }, true);
  return ok([`Вокал (Insert ${vocalTrack}) посажен в микс:`, ...notes.map((n) => `• ${n}`)].join('\n'));
};

handlers['reference_match'] = async (registry, ctx) => {
  const fileId = str(ctx.args, 'file_id');
  if (!fileId) throw new ToolError('file_id обязателен');
  const rec = await findUploadRecord(registry, fileId);
  if (rec.kind !== 'audio') throw new ToolError(`Файл «${rec.name}» не является аудиофайлом.`);

  const buf = await registry.uploads().readBuffer(rec.id);
  const spec = analyzeWavSpectrum(buf);
  const rmsDb = spec?.rmsDb ?? rec.audio?.rmsDb ?? -14;
  const peakDb = spec?.peakDb ?? rec.audio?.peakDb ?? -1;

  // Derive gentle EQ targets on Parametric EQ 2 (0.5 = 0 dB) around spectral balance
  let band1 = 0.5;
  let band2 = 0.5;
  let band4 = 0.5;
  let band7 = 0.5;
  if (spec) {
    if (spec.subDb - spec.lowDb > 1.5) band1 = 0.54;
    else if (spec.subDb - spec.lowDb < -3.0) band1 = 0.46;
    if (spec.lowDb - spec.midDb > 3.5) band2 = 0.53;
    else if (spec.lowDb - spec.midDb < -2.0) band2 = 0.47;
    if (spec.highDb - spec.midDb > -5.0) band7 = 0.55;
    else if (spec.highDb - spec.midDb < -12.0) band7 = 0.45;
  }

  if (ctx.dryRun) {
    return ok(
      `DRY reference_match «${rec.name}»: RMS=${rmsDb} dB, Peak=${peakDb} dB${spec ? `, Sub=${spec.subDb}/Low=${spec.lowDb}/Mid=${spec.midDb}/High=${spec.highDb} dB` : ''}.`,
    );
  }

  const applied: string[] = [];
  if (ctx.args['apply_eq'] !== false) {
    const inventory = await registry.inventory();
    const eqPlugin = chooseEffect('Fruity Parametric EQ 2', inventory);
    if (eqPlugin) {
      const session = await registry.session();
      const occ = occupiedMixerSlots(session.raw, 0);
      let slot = 1;
      while (slot <= 10 && occ.has(slot)) slot += 1;
      if (slot <= 10) {
        await registry.tryCall('add_effect', { plugin: eqPlugin, target_tracks: '0', slot_number: slot });
        const params = parseParameterList(
          await registry.tryCall('get_plugin_parameter_list', { target: '0', slot_number: slot }),
        );
        for (const [b, val] of [
          [1, band1],
          [2, band2],
          [4, band4],
          [7, band7],
        ] as const) {
          const hit = params.find((p) => new RegExp(`^band\\s*${b}\\b.*(level|gain)`, 'i').test(p.name));
          if (hit) {
            await registry.tryCall('set_plugin_parameter_value', {
              target: '0',
              param_identifier: hit.id,
              value: val,
              slot_number: slot,
            });
            applied.push(`Band ${b}=${val}`);
          }
        }
      }
    }
  }

  await registry.record('reference_match', ctx.args, ctx.planId, { file: rec.name }, { spec, applied }, true);
  return ok(
    [
      `Анализ референса «${rec.name}»: RMS ${rmsDb} dB, Peak ${peakDb} dB${spec ? `, Crest ${spec.crestDb} dB` : ''}.`,
      spec ? `• Спектр: Sub ${spec.subDb} dB · Low ${spec.lowDb} dB · Mid ${spec.midDb} dB · High ${spec.highDb} dB.` : '',
      applied.length > 0 ? `• Master EQ (${applied.join(', ')}) настроен под баланс референса.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

handlers['drum_fill'] = async (registry, ctx) => {
  const channel = await registry.resolveChannel(String(ctx.args['channel']));
  const style = str(ctx.args, 'style') ?? 'trap';
  const bar = clamp(Math.round(numArg(ctx.args, 'bar') ?? 4), 1, 64);
  const role = (str(ctx.args, 'role') ?? roleForChannel(channel) ?? 'snare') as 'snare' | 'hats' | 'kick' | 'perc';

  const isSampler = !channel.plugin || /sampler/i.test(channel.plugin);
  const pitch = isSampler ? 60 : role === 'kick' ? 36 : role === 'hats' ? 42 : role === 'perc' ? 44 : 38;
  const barStart = (bar - 1) * 4;
  const fillStart = barStart + 2;
  const barEnd = bar * 4;

  const fillNotes: ScriptNote[] = [];
  if (role === 'hats' || style === 'trap' || style === 'rage' || style === 'drill') {
    const steps = style === 'drill' ? [0, 0.25, 0.5, 0.875, 1.125, 1.375, 1.625, 1.875] : [0, 0.25, 0.5, 0.75, 1.0, 1.167, 1.333, 1.5, 1.667, 1.833];
    steps.forEach((off, idx) => {
      fillNotes.push({
        pitch,
        start: Math.round((fillStart + off) * 1000) / 1000,
        length: 0.16,
        velocity: clamp(Math.round(70 + idx * 5), 1, 127),
      });
    });
  } else {
    for (let i = 0; i < 8; i += 1) {
      fillNotes.push({
        pitch,
        start: fillStart + i * 0.25,
        length: 0.22,
        velocity: clamp(68 + i * 7, 1, 127),
      });
    }
  }

  if (ctx.dryRun) {
    return ok(`DRY drum_fill «${channel.name}»: такт ${bar} (${style}), нот сбивки ${fillNotes.length}.`);
  }

  let existing: ScriptNote[] = [];
  try {
    existing = (await readChannelNotesRaw(registry, channel, 400)).notes;
  } catch {
    existing = [];
  }
  const kept = existing.filter((n) => n.start < fillStart || n.start >= barEnd);
  const combined = [...kept, ...fillNotes].sort((a, b) => a.start - b.start);
  const written = await registry.writeNotes(channel, combined, 'replace');
  await registry.record('drum_fill', ctx.args, ctx.planId, { channel: channel.name, bar }, { fillNotes: fillNotes.length, written }, true);
  return ok(`Сбивка (${style}) добавлена в конец ${bar}-го такта канала «${channel.name}» (${fillNotes.length} ударов, всего нот ${written}).`);
};

// ─── full-access FX remove/control & native UI interaction ───────────────────

function textOrNumArg(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  if (typeof v === 'number' && Number.isFinite(v)) return String(Math.round(v));
  return str(args, key);
}

handlers['effect_remove'] = async (registry, ctx) => {
  const targetText = textOrNumArg(ctx.args, 'track');
  if (!targetText) throw new ToolError('track обязателен');
  const session = await registry.session();
  const resolved = resolveMixerTrackTarget(session, targetText);
  if (resolved.trackNum === null) throw new ToolError(`Дорожка микшера «${targetText}» не найдена`);
  const trackNum = resolved.trackNum;
  const removeAll = ctx.args['all'] === true;
  const slotNum = numArg(ctx.args, 'slot');
  if (!removeAll && (slotNum === null || slotNum < 1 || slotNum > 10)) {
    throw new ToolError('Укажи slot (1..10) или all: true');
  }
  const slots = removeAll
    ? Array.from(occupiedMixerSlots(session.raw, trackNum)).sort((a, b) => b - a)
    : [clamp(Math.round(slotNum!), 1, 10)];

  if (ctx.dryRun) {
    return ok(`DRY effect_remove: Insert ${trackNum}, слоты [${slots.join(', ') || 'нет занятых'}].`);
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (!liveTools.has('mixer_fx_control')) {
    throw new ToolError('Для удаления эффектов установи расширенный MCP (scripts/install-mcp-ext.ps1).');
  }
  if (slots.length === 0) {
    return ok(`На дорожке ${trackNum} нет занятых FX-слотов.`);
  }
  const removed: number[] = [];
  for (const s of slots) {
    await registry.call('mixer_fx_control', { track: trackNum, slot: s, action: 'remove' });
    removed.push(s);
  }
  await registry.record('effect_remove', ctx.args, ctx.planId, { trackNum }, { removed }, true);
  return ok(`Удалены FX-слоты [${removed.join(', ')}] на дорожке микшера ${trackNum}.`);
};

handlers['effect_control'] = async (registry, ctx) => {
  const targetText = textOrNumArg(ctx.args, 'track');
  if (!targetText) throw new ToolError('track обязателен');
  const slotRaw = numArg(ctx.args, 'slot');
  if (slotRaw === null) throw new ToolError('slot (1..10) обязателен');
  const slot = clamp(Math.round(slotRaw), 1, 10);
  const session = await registry.session();
  const resolved = resolveMixerTrackTarget(session, targetText);
  if (resolved.trackNum === null) throw new ToolError(`Дорожка микшера «${targetText}» не найдена`);
  const trackNum = resolved.trackNum;

  const mixRaw = numArg(ctx.args, 'mix');
  const mixNorm = mixRaw !== null ? clamp(mixRaw > 1 ? mixRaw / 100 : mixRaw, 0, 1) : undefined;
  const mutedArg = typeof ctx.args['muted'] === 'boolean' ? ctx.args['muted'] : undefined;

  if (ctx.dryRun) {
    return ok(`DRY effect_control: Insert ${trackNum} слот ${slot}, mix=${mixNorm ?? 'keep'}, muted=${mutedArg ?? 'keep'}.`);
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (!liveTools.has('mixer_fx_control')) {
    throw new ToolError('Для управления FX-слотом установи расширенный MCP (scripts/install-mcp-ext.ps1).');
  }

  const results: string[] = [];
  if (mixNorm !== undefined) {
    const r = await registry.call('mixer_fx_control', { track: trackNum, slot, action: 'set_mix', mix_level: mixNorm });
    results.push(r);
  }
  if (mutedArg !== undefined) {
    const r = await registry.call('mixer_fx_control', { track: trackNum, slot, action: 'set_mute', muted: mutedArg ? 1 : 0 });
    results.push(r);
  }
  if (results.length === 0) {
    const r = await registry.call('mixer_fx_control', { track: trackNum, slot, action: 'info' });
    results.push(r);
  }
  await registry.record('effect_control', ctx.args, ctx.planId, { trackNum, slot }, { mixNorm, mutedArg }, true);
  return ok(`Insert ${trackNum} слот ${slot}: ${results.join(' | ')}`);
};

handlers['fl_interact'] = async (registry, ctx) => {
  const action = str(ctx.args, 'action');
  if (!action) throw new ToolError('action обязателен');
  const liveTools = new Set(registry.catalog().map((t) => t.name));

  if (ctx.dryRun) {
    return ok(`DRY fl_interact: action=${action}.`);
  }

  if (action === 'hotkey') {
    const shortcut = str(ctx.args, 'shortcut');
    if (!shortcut) throw new ToolError('shortcut обязателен для action=hotkey');
    if (!liveTools.has('fl_hotkey')) throw new ToolError('fl_hotkey недоступен — переустанови MCP-расширение и перезапусти FL.');
    const res = await registry.call('fl_hotkey', { shortcut });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { shortcut }, false);
    return ok(`Клавиша «${shortcut}» отправлена в FL Studio: ${res}`);
  }

  if (action === 'click') {
    const x = numArg(ctx.args, 'x');
    const y = numArg(ctx.args, 'y');
    if (x === null || y === null) throw new ToolError('x и y обязательны для action=click');
    if (!liveTools.has('fl_click')) throw new ToolError('fl_click недоступен — переустанови MCP-расширение и перезапусти FL.');
    const button = str(ctx.args, 'button') ?? 'left';
    const doubleClick = ctx.args['double_click'] === true ? 1 : 0;
    const res = await registry.call('fl_click', { x, y, button, double_click: doubleClick });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { x, y, button, doubleClick }, false);
    return ok(`Клик (${button}) по FL Studio: ${res}`);
  }

  if (action === 'drag') {
    const x1 = numArg(ctx.args, 'x');
    const y1 = numArg(ctx.args, 'y');
    const x2 = numArg(ctx.args, 'x2');
    const y2 = numArg(ctx.args, 'y2');
    if (x1 === null || y1 === null || x2 === null || y2 === null) {
      throw new ToolError('x, y, x2 и y2 обязательны для action=drag');
    }
    if (!liveTools.has('fl_drag')) throw new ToolError('fl_drag недоступен — переустанови MCP-расширение и перезапусти FL.');
    const button = str(ctx.args, 'button') ?? 'left';
    const steps = clamp(Math.round(numArg(ctx.args, 'steps') ?? 10), 2, 40);
    const res = await registry.call('fl_drag', { x1, y1, x2, y2, button, steps });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { x1, y1, x2, y2, button }, false);
    return ok(`Drag (${button}) в FL Studio: ${res}`);
  }

  if (action === 'type_text') {
    const text = str(ctx.args, 'text');
    if (!text) throw new ToolError('text обязателен для action=type_text');
    if (!liveTools.has('fl_type_text')) throw new ToolError('fl_type_text недоступен — переустанови MCP-расширение и перезапусти FL.');
    const res = await registry.call('fl_type_text', { text });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { text }, false);
    return ok(`Введён текст в FL Studio: ${res}`);
  }

  if (action === 'scroll') {
    const x = numArg(ctx.args, 'x') ?? 0.5;
    const y = numArg(ctx.args, 'y') ?? 0.5;
    const delta = clamp(Math.round(numArg(ctx.args, 'delta') ?? 3), -50, 50);
    if (!liveTools.has('fl_scroll')) throw new ToolError('fl_scroll недоступен — переустанови MCP-расширение и перезапусти FL.');
    const res = await registry.call('fl_scroll', { x, y, delta });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { x, y, delta }, false);
    return ok(`Scroll (${delta}) в FL Studio: ${res}`);
  }

  if (action === 'focus_window') {
    const q = str(ctx.args, 'window_query') ?? str(ctx.args, 'text') ?? str(ctx.args, 'message');
    if (!q) throw new ToolError('window_query обязателен для action=focus_window');
    if (!liveTools.has('fl_focus_window')) throw new ToolError('fl_focus_window недоступен — переустанови MCP-расширение и перезапусти FL.');
    const res = await registry.call('fl_focus_window', { query: q });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { q }, false);
    return ok(`Окно в фокусе («${q}»): ${res}`);
  }

  if (action === 'screenshot') {
    if (!liveTools.has('fl_windows_list')) throw new ToolError('fl_windows_list недоступен — переустанови MCP-расширение и перезапусти FL.');
    const winsRaw = await registry.call('fl_windows_list', {});
    const parsedWins = asRecord(parseMaybeJson(winsRaw));
    const wins: Array<{ hwnd?: number; class?: string; title?: string; rect?: [number, number, number, number] }> =
      Array.isArray(parsedWins?.['windows']) ? (parsedWins['windows'] as Array<{ hwnd?: number; class?: string; title?: string; rect?: [number, number, number, number] }>) : [];
    const q = (str(ctx.args, 'window_query') ?? '').toLowerCase();
    const target =
      (q ? wins.find((w) => (w.title ?? '').toLowerCase().includes(q) || (w.class ?? '').toLowerCase().includes(q)) : undefined) ??
      wins.find((w) => w.class === 'TFruityLoopsMainForm') ??
      wins[0];
    if (!target || !Array.isArray(target.rect) || target.rect.length < 4) {
      throw new ToolError('Не найдено видимое окно FL Studio для скриншота.');
    }
    const [l, t, r, b] = target.rect;
    const width = clamp(Math.round(r - l), 64, 4096);
    const height = clamp(Math.round(b - t), 64, 4096);
    const outPath = join(tmpdir(), `flai-shot-${Date.now()}.png`);
    const ps = [
      'Add-Type -AssemblyName System.Drawing;',
      `$bmp = New-Object System.Drawing.Bitmap(${width}, ${height});`,
      '$g = [System.Drawing.Graphics]::FromImage($bmp);',
      `$g.CopyFromScreen(${Math.round(l)}, ${Math.round(t)}, 0, 0, $bmp.Size);`,
      `$bmp.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
      '$g.Dispose(); $bmp.Dispose();',
    ].join(' ');
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 8000 });
    const buf = await readFile(outPath);
    await unlink(outPath).catch(() => undefined);
    const saved = await registry.uploads().save({
      name: `fl_screen_${(target.title || target.class || 'window').replace(/[^\w.-]+/g, '_').slice(0, 32)}.png`,
      mime: 'image/png',
      buffer: buf,
    });
    return ok(`Скриншот окна «${target.title || target.class}» [${l},${t},${r},${b}] сохранён: file_id=${saved.id}, path=${saved.path}`);
  }

  if (action === 'drop_file') {
    const rawPath = str(ctx.args, 'file_path');
    if (!rawPath) throw new ToolError('file_path обязателен для action=drop_file');
    let targetPath = rawPath;
    try {
      await stat(targetPath);
    } catch {
      const rec = await findUploadRecord(registry, rawPath);
      targetPath = rec.flPath ?? rec.path;
    }
    if (!liveTools.has('fl_drop_file')) throw new ToolError('fl_drop_file недоступен — переустанови MCP-расширение и перезапусти FL.');
    const res = await registry.call('fl_drop_file', { file_path: targetPath });
    await registry.record('fl_interact', ctx.args, ctx.planId, { action }, { targetPath }, false);
    return ok(`Файл передан в окно FL Studio: ${res}`);
  }

  if (action === 'windows') {
    if (!liveTools.has('fl_windows_list')) throw new ToolError('fl_windows_list недоступен — переустанови MCP-расширение.');
    const res = await registry.call('fl_windows_list', {});
    return ok(res);
  }

  if (!liveTools.has('channel_groove_quantize')) {
    throw new ToolError('channel_groove_quantize недоступен — переустанови MCP-расширение.');
  }
  const ch = numArg(ctx.args, 'channel');
  const msg = str(ctx.args, 'message') ?? '';
  const mappedAction = action === 'edison' ? 'launch_audio_editor' : action === 'picker' ? 'show_picker' : 'show_notification';
  const res = await registry.call('channel_groove_quantize', {
    action: mappedAction,
    ...(ch !== null ? { channel: Math.round(ch) } : {}),
    ...(msg ? { message: msg } : {}),
  });
  return ok(res);
};

// ─── vocal_beat_session & auto_mix_master ───────────────────────────────────

handlers['vocal_beat_session'] = async (registry, ctx) => {
  const fileId = str(ctx.args, 'file_id');
  const vocalTrack = clamp(Math.round(numArg(ctx.args, 'vocal_track') ?? 1), 1, 500);
  const beatTrack = clamp(Math.round(numArg(ctx.args, 'beat_track') ?? 2), 1, 500);
  const beatBarsArg = numArg(ctx.args, 'beat_bars');
  const totalBarsArg = numArg(ctx.args, 'total_bars');
  const beatPatternArg = numArg(ctx.args, 'beat_pattern');
  const vocalMixerTrack = clamp(Math.round(numArg(ctx.args, 'vocal_mixer_track') ?? 18), 1, 125);
  const replaceBeat = ctx.args['replace_beat_clips'] !== false;
  const doMix = ctx.args['mix'] !== false;
  const autoPlay = ctx.args['auto_play'] !== false;

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (ctx.dryRun) {
    return ok(
      `DRY vocal_beat_session: vocalTr=${vocalTrack} (mixer ${vocalMixerTrack}), beatTr=${beatTrack}, file=${fileId ?? 'on_track'}, mix=${doMix}, play=${autoPlay}.`,
    );
  }

  const actions: string[] = [];
  let importLengthBars = 0;
  if (fileId) {
    try {
      const rec = await findUploadRecord(registry, fileId);
      if (rec.audio?.durationSec && rec.audio.durationSec > 0) {
        const tempoText = await registry.tryCall('get_tempo');
        const m = /(\d+(?:\.\d+)?)/.exec(tempoText);
        const bpm = m ? clamp(Number(m[1]), 40, 300) : 130;
        importLengthBars = clamp(Math.ceil((rec.audio.durationSec * bpm) / 240), 4, 128);
      }
    } catch {
      // let audio_import throw descriptive error if invalid
    }
    const imp = await registry.execute('audio_import', {
      file_id: fileId,
      role: 'vocal',
      track: vocalMixerTrack,
      playlist_track: vocalTrack,
      apply_chain: true,
      drop: true,
    });
    if (!imp.ok) return imp;
    actions.push(`Вокал импортирован на Playlist Track ${vocalTrack} и Insert ${vocalMixerTrack}`);
  }

  let vocalClipIdx: number | null = null;
  let detectedVocalBars = 0;
  if (liveTools.has('playlist_clips_list')) {
    const rawClips = await registry.tryCall('playlist_clips_list', { track: vocalTrack });
    const parsed = asRecord(parseMaybeJson(rawClips));
    if (parsed?.['ok'] === true && Array.isArray(parsed['clips']) && parsed['clips'].length > 0) {
      const clips = parsed['clips'] as Array<Record<string, unknown>>;
      vocalClipIdx = typeof clips[0]?.['index'] === 'number' ? Number(clips[0]!['index']) : null;
      detectedVocalBars = clips.reduce((acc, c) => acc + Math.max(0, Number(c?.['length_bars'] ?? 0)), 0);
    }
  }

  let beatPattern = beatPatternArg !== null ? clamp(Math.round(beatPatternArg), 1, 999) : 0;
  if (beatPattern <= 0 && liveTools.has('pattern_list')) {
    const plist = await registry.tryCall('pattern_list', {});
    const activeMatch = /\*\s*#?(\d+)|#(\d+)/.exec(plist);
    if (activeMatch) {
      beatPattern = clamp(Number(activeMatch[1] ?? activeMatch[2]), 1, 999);
    }
  }
  if (beatPattern <= 0) beatPattern = 1;

  const beatBars = clamp(beatBarsArg ?? 4, 1, 64);
  const totalBars = clamp(
    totalBarsArg ?? (detectedVocalBars > 0 ? Math.ceil(detectedVocalBars) : importLengthBars > 0 ? importLengthBars : 16),
    4,
    128,
  );

  await registry.tryCall('rename_playlist_tracks', {
    track_mapping: JSON.stringify({ [String(vocalTrack)]: 'Вокал', [String(beatTrack)]: 'Бит' }),
  });
  await registry.tryCall('set_playlist_tracks_colour', {
    target_tracks: `${vocalTrack},${beatTrack}`,
    colour: JSON.stringify({ [String(vocalTrack)]: '#f43f5e', [String(beatTrack)]: '#38bdf8' }),
  });
  if (liveTools.has('playlist_track_control')) {
    await registry.tryCall('playlist_track_control', { track: vocalTrack, mute: 0, solo: 0 });
    await registry.tryCall('playlist_track_control', { track: beatTrack, mute: 0, solo: 0 });
  }

  let placedBeatCount = 0;
  if (liveTools.has('playlist_clip_add')) {
    if (replaceBeat && liveTools.has('playlist_clip_delete')) {
      await registry.tryCall('playlist_clip_delete', { clip_index: -1, track: beatTrack });
    }
    for (let bar = 1; bar < 1 + totalBars && placedBeatCount < 32; bar += beatBars) {
      const segLen = Math.min(beatBars, 1 + totalBars - bar);
      const res = await registry.tryCall('playlist_clip_add', {
        track: beatTrack,
        position_bars: bar,
        length_bars: segLen,
        pattern: beatPattern,
      });
      if (res.includes('"ok":true') || res.includes('"ok": true')) placedBeatCount += 1;
    }
    actions.push(`Паттерн бита #${beatPattern} расставлен на Track ${beatTrack} (${placedBeatCount} клипов, ${totalBars} тактов)`);
  } else {
    actions.push('playlist_clip_add недоступен в мосте — переустанови MCP-расширение');
  }

  if (doMix) {
    if (vocalClipIdx !== null && liveTools.has('playlist_clip_fades')) {
      await registry.tryCall('playlist_clip_fades', { clip_index: vocalClipIdx, fade_in_ms: 20, fade_out_ms: 40 });
    }
    const pocket = await registry.execute('vocal_pocket_mix', { vocal_target: vocalMixerTrack });
    if (pocket.ok) {
      actions.push('Выполнено сведение вокала с битом (vocal_pocket_mix + антикликовые фейды)');
    }
  }

  if (liveTools.has('ui_action')) {
    await registry.tryCall('ui_action', { action: 'focus_playlist' });
  }
  if (liveTools.has('transport_mode')) {
    await registry.tryCall('transport_mode', { mode: 'song', bar: 1 });
  }
  if (autoPlay && liveTools.has('play')) {
    await registry.tryCall('play', {});
    actions.push('Включён режим Song и запущено воспроизведение');
  }

  await registry.record(
    'vocal_beat_session',
    ctx.args,
    ctx.planId,
    { vocalTrack, beatTrack, beatPattern },
    { totalBars, placedBeatCount, doMix, autoPlay },
    true,
  );
  return ok(`Сессия «Вокал + Бит» собрана:\n${actions.map((a) => `• ${a}.`).join('\n')}`);
};

handlers['auto_mix_master'] = async (registry, ctx) => {
  const headroomDb = clamp(numArg(ctx.args, 'target_headroom_db') ?? -6, -12, 0);
  const monoBass = ctx.args['mono_bass'] !== false;
  const masterChain = ctx.args['master_chain'] !== false;
  const vocalTargetText = textOrNumArg(ctx.args, 'vocal_track');

  const session = await registry.session();
  const vocalResolved = vocalTargetText ? resolveMixerTrackTarget(session, vocalTargetText) : { trackNum: null };
  let activeTracks = session.tracks.filter((t) => t.number > 0);
  const autoRoutedNotes: string[] = [];

  if (activeTracks.length === 0 && session.channels.length > 0) {
    const usedTracks = new Set<number>();
    const trackNames: Record<string, string> = {};
    const inferredTracks: MixerInfo[] = [];
    for (const ch of session.channels) {
      const chRole = roleForChannel(ch);
      let tr = ch.track !== null && ch.track > 0 ? ch.track : 0;
      if (tr <= 0) {
        const pref = chRole ? (ROLE_TRACK[chRole] ?? 1) : 1;
        tr = pref;
        while (usedTracks.has(tr) && tr < 125) tr += 1;
        if (!ctx.dryRun) {
          await registry.tryCall('route_channels_to_mixer', {
            target_channels: String(ch.index),
            mixer_track_target: String(tr),
          });
        }
        ch.track = tr;
        autoRoutedNotes.push(`${ch.name} → Insert ${tr}`);
      }
      if (!usedTracks.has(tr)) {
        usedTracks.add(tr);
        trackNames[String(tr)] = ch.name;
        inferredTracks.push({
          number: tr,
          name: ch.name,
          volumeDb: null,
          pan: null,
        });
      }
    }
    if (!ctx.dryRun && Object.keys(trackNames).length > 0) {
      await registry.tryCall('rename_mixer_tracks', { track_mapping: JSON.stringify(trackNames) });
    }
    activeTracks = inferredTracks;
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const shift = clamp(headroomDb + 6, -6, 4);
  const volumeMap: Record<string, number> = {};
  const roleDefaults: Record<string, number> = {
    kick: -2.5, bass: -4.0, snare: -3.5, hats: -7.5, perc: -8.0, lead: -6.0, pad: -9.5, chords: -7.5, fx: -10.0,
  };

  const trackSummaries: string[] = [];
  const eqTargets: Array<{ track: number; role: string }> = [];
  const stereoTargets: Array<{ track: number; sep: number }> = [];

  for (const t of activeTracks) {
    const isVocal =
      (vocalResolved.trackNum !== null && t.number === vocalResolved.trackNum) ||
      /vocal|vox|voice|голос|вокал|acapella/i.test(t.name);
    const linkedCh = session.channels.find((c) => c.track === t.number);
    const detectedRole: string = isVocal
      ? 'vocal'
      : normalizeRole(t.name) ?? (linkedCh ? roleForChannel(linkedCh) : null) ?? 'other';
    const baseDb = detectedRole === 'vocal' ? -2.0 : roleDefaults[detectedRole] ?? -6.0;
    const targetDb = round1(clamp(baseDb + shift, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB));
    volumeMap[String(t.number)] = targetDb;
    eqTargets.push({ track: t.number, role: detectedRole });
    if (monoBass && (detectedRole === 'kick' || detectedRole === 'bass')) {
      stereoTargets.push({ track: t.number, sep: -0.7 });
    } else if (detectedRole === 'pad' || detectedRole === 'lead' || detectedRole === 'chords') {
      stereoTargets.push({ track: t.number, sep: 0.25 });
    } else if (detectedRole === 'vocal') {
      stereoTargets.push({ track: t.number, sep: 0.0 });
    }
    trackSummaries.push(`${t.name || `Insert ${t.number}`} (${detectedRole}): ${targetDb} dB`);
  }

  if (ctx.dryRun) {
    return ok(`DRY auto_mix_master (${activeTracks.length} дорожек, headroom ${headroomDb} dB): ${trackSummaries.slice(0, 8).join(', ') || 'Master Track 0'}.`);
  }

  if (Object.keys(volumeMap).length > 0) {
    await registry.call('set_mixer_tracks_volume_db', {
      target_tracks: 'mapping',
      volume_db: JSON.stringify(volumeMap),
    });
  }

  if (liveTools.has('mixer_eq_set')) {
    for (const { track, role } of eqTargets.slice(0, 16)) {
      if (role !== 'kick' && role !== 'bass') {
        await registry.tryCall('mixer_eq_set', { target_track: String(track), band: 1, gain: -0.22, freq: 0.2, bandwidth: 0.45 });
      }
      if (role === 'vocal') {
        await registry.tryCall('mixer_eq_set', { target_track: String(track), band: 2, gain: 0.14, freq: 0.62, bandwidth: 0.5 });
        await registry.tryCall('mixer_eq_set', { target_track: String(track), band: 3, gain: 0.16, freq: 0.82, bandwidth: 0.5 });
      }
    }
  }

  if (liveTools.has('mixer_track_advanced')) {
    for (const { track, sep } of stereoTargets.slice(0, 16)) {
      await registry.tryCall('mixer_track_advanced', { target_track: String(track), stereo_separation: sep });
    }
  }

  const masterNotes: string[] = [];
  if (masterChain) {
    const inventory = await registry.inventory();
    const occupiedMaster = occupiedMixerSlots(session.raw, 0);
    for (const want of ['Fruity Parametric EQ 2', 'Fruity Soft Clipper', 'Fruity Limiter']) {
      if (masterNotes.length >= 2) break;
      const fx = chooseEffect(want, inventory);
      if (!fx) continue;
      let slot = 1;
      while (slot <= 10 && occupiedMaster.has(slot)) slot += 1;
      if (slot > 10) break;
      occupiedMaster.add(slot);
      try {
        await registry.call('add_effect', { plugin: fx, target_tracks: '0', slot_number: slot });
        await configureEffectPreset(registry, 0, slot, fx, null);
        masterNotes.push(`${fx} (слот ${slot})`);
      } catch {
        // non-fatal
      }
    }
  }

  let metersText = '';
  if (liveTools.has('mix_meters')) {
    metersText = await registry.tryCall('mix_meters', { max_tracks: 12 });
  }

  await registry.record(
    'auto_mix_master',
    ctx.args,
    ctx.planId,
    { trackCount: activeTracks.length },
    { headroomDb, masterNotes },
    true,
  );
  return ok(
    [
      `Автосведение и мастер завершены (${activeTracks.length > 0 ? `${activeTracks.length} дорожек` : 'Master Track 0'}, запас ${headroomDb} dB):`,
      autoRoutedNotes.length > 0 ? `• Авто-маршрутизация каналов: ${autoRoutedNotes.slice(0, 10).join(', ')}.` : '',
      trackSummaries.length > 0 ? `• Уровни: ${trackSummaries.slice(0, 10).join(', ')}.` : '• Каналы не назначены — настроена базовая мастер-цепь на Master Track 0.',
      masterNotes.length > 0 ? `• Master Track 0: ${masterNotes.join(', ')}.` : '',
      metersText ? `• Метры: ${metersText.split('\n')[0]}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

// ─── live_audio_listen, automation_curve, audio_clip_process, project_export ─

handlers['live_audio_listen'] = async (registry, ctx) => {
  const durationMs = clamp(Math.round(numArg(ctx.args, 'duration_ms') ?? 800), 200, 2500);
  if (ctx.dryRun) {
    return ok(`DRY live_audio_listen: WASAPI loopback ${durationMs} ms.`);
  }
  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (!liveTools.has('live_audio_analyze')) {
    throw new ToolError('live_audio_analyze недоступен — переустанови MCP-расширение и перезапусти FL.');
  }
  const raw = await registry.call('live_audio_analyze', { duration_ms: durationMs });
  const parsed = asRecord(parseMaybeJson(raw));
  if (!parsed || parsed['ok'] !== true) {
    throw new ToolError(`Ошибка живого анализа звука: ${String(parsed?.['error'] ?? raw)}`);
  }
  const bands = (parsed['bands'] as Record<string, number> | undefined) ?? {};
  const diag = Array.isArray(parsed['diagnostics']) ? (parsed['diagnostics'] as string[]) : [];
  const isSilent = parsed['silent'] === true;
  return ok(
    [
      `Живой звук (${durationMs} мс, ${String(parsed['sample_rate'])} Гц):`,
      isSilent ? '• Тишина на выходе — нажми ▶ Play в FL Studio или проверь устройство вывода Windows.' : '',
      `• Динамика: Peak ${parsed['peak_db']} dB | RMS ${parsed['rms_db']} dB | ~${parsed['lufs_approx']} LUFS | Crest ${parsed['crest_db']} dB.`,
      `• Стерео: корреляция фазы ${parsed['correlation']} | ширина ${parsed['stereo_width']}.`,
      `• Спектр: Sub ${bands['sub_db']} | Bass ${bands['bass_db']} | LowMid ${bands['low_mid_db']} | Mid ${bands['mid_db']} | Pres ${bands['presence_db']} | Air ${bands['air_db']} dB.`,
      `• Диагностика: ${diag.length > 0 ? diag.join(', ') : 'чистый баланс без перегруза и фазовых конфликтов'}.`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

handlers['automation_curve'] = async (registry, ctx) => {
  const eventId = numArg(ctx.args, 'event_id');
  if (eventId === null) throw new ToolError('event_id обязателен');
  const startBar = clamp(numArg(ctx.args, 'start_bar') ?? 1, 1, 500);
  const endBar = clamp(numArg(ctx.args, 'end_bar') ?? startBar + 4, startBar + 0.25, 500);
  const startVal = Math.round(numArg(ctx.args, 'start_val') ?? 0);
  const endVal = Math.round(numArg(ctx.args, 'end_val') ?? 65536);
  const shape = str(ctx.args, 'shape') ?? 'linear';
  const points = clamp(Math.round(numArg(ctx.args, 'points') ?? 16), 2, 64);
  const asClip = ctx.args['as_clip'] !== false;

  if (ctx.dryRun) {
    return ok(`DRY automation_curve: event=${Math.round(eventId)}, bars ${startBar}..${endBar}, ${startVal}->${endVal} (${shape}, ${points} pts, as_clip=${asClip}).`);
  }
  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (asClip && liveTools.has('playlist_automation_clip')) {
    const res = await registry.call('playlist_automation_clip', {
      event_id: Math.round(eventId),
      start_bar: startBar,
      end_bar: endBar,
      start_val: startVal,
      end_val: endVal,
      shape,
      points,
    });
    await registry.record('automation_curve', ctx.args, ctx.planId, { eventId, startBar, endBar }, { shape, points, asClip: true }, true);
    return ok(`Playlist Automation Clip (${shape}, ${points} точек) создан для event ${Math.round(eventId)}: ${res}`);
  }
  if (!liveTools.has('mixer_automate_curve')) {
    throw new ToolError('mixer_automate_curve недоступен — переустанови MCP-расширение и перезапусти FL.');
  }
  const res = await registry.call('mixer_automate_curve', {
    event_id: Math.round(eventId),
    start_bar: startBar,
    end_bar: endBar,
    start_val: startVal,
    end_val: endVal,
    shape,
    points,
  });
  let clipNote = '';
  if (asClip && liveTools.has('fl_engine_action')) {
    const conv = await registry.tryCall('fl_engine_action', { action: 'auto_to_clip' });
    if (conv) clipNote = ` (Automation Clip: ${conv})`;
  }
  await registry.record('automation_curve', ctx.args, ctx.planId, { eventId, startBar, endBar }, { shape, points, asClip }, true);
  return ok(`Кривая автоматизации (${shape}, ${points} точек) записана для event ${Math.round(eventId)}: ${res}${clipNote}`);
};

handlers['audio_clip_process'] = async (registry, ctx) => {
  const clipIndex = numArg(ctx.args, 'clip_index');
  const chText = textOrNumArg(ctx.args, 'channel');
  const sourceBpm = numArg(ctx.args, 'source_bpm');
  const targetBpm = numArg(ctx.args, 'target_bpm');
  const semitonesArg = numArg(ctx.args, 'semitones');
  const fadeInMs = numArg(ctx.args, 'fade_in_ms');
  const fadeOutMs = numArg(ctx.args, 'fade_out_ms');
  const gainDb = numArg(ctx.args, 'gain_db');
  const sliceAtBar = numArg(ctx.args, 'slice_at_bar');
  const openEdison = ctx.args['open_edison'] === true;
  const openSettings = ctx.args['open_settings'] === true;

  let totalSemitones = semitonesArg ?? 0;
  if (sourceBpm !== null && targetBpm !== null && sourceBpm > 0 && targetBpm > 0) {
    totalSemitones += 12 * Math.log2(targetBpm / sourceBpm);
  }
  const hasPitchChange = semitonesArg !== null || (sourceBpm !== null && targetBpm !== null);
  const hasFadesOrGain = fadeInMs !== null || fadeOutMs !== null || gainDb !== null;

  if (ctx.dryRun) {
    return ok(
      `DRY audio_clip_process: clip=${clipIndex ?? '-'}, ch=${chText ?? '-'}, semitones=${round1(totalSemitones)}, fades/gain=${hasFadesOrGain}, slice=${sliceAtBar ?? '-'}.`,
    );
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const summary: string[] = [];

  if (clipIndex !== null && hasFadesOrGain) {
    if (!liveTools.has('playlist_clip_fades')) throw new ToolError('playlist_clip_fades недоступен — переустанови MCP-расширение.');
    const r = await registry.call('playlist_clip_fades', {
      clip_index: Math.round(clipIndex),
      ...(fadeInMs !== null ? { fade_in_ms: fadeInMs } : {}),
      ...(fadeOutMs !== null ? { fade_out_ms: fadeOutMs } : {}),
      ...(gainDb !== null ? { gain_db: gainDb } : {}),
    });
    summary.push(`Фейды/гейн клипа #${Math.round(clipIndex)}: ${r}`);
  }

  if (clipIndex !== null && sliceAtBar !== null) {
    if (!liveTools.has('playlist_clip_slice')) throw new ToolError('playlist_clip_slice недоступен — переустанови MCP-расширение.');
    const r = await registry.call('playlist_clip_slice', {
      clip_index: Math.round(clipIndex),
      at_bar: sliceAtBar,
    });
    summary.push(`Разрезание в такте ${sliceAtBar}: ${r}`);
  }

  if (chText && (hasPitchChange || openSettings || openEdison)) {
    const ch = await registry.resolveChannel(chText);
    if (hasPitchChange || openSettings) {
      if (liveTools.has('channel_advanced')) {
        const pitchNorm = clamp(totalSemitones / 12, -1, 1);
        const r = await registry.call('channel_advanced', {
          target_channel: String(ch.index),
          ...(hasPitchChange ? { pitch: pitchNorm } : {}),
          ...(openSettings ? { open_settings: 1 } : {}),
        });
        summary.push(hasPitchChange ? `${r} (сдвиг ${round1(totalSemitones)} полутон.)` : r);
      }
    }
    if (openEdison && liveTools.has('channel_groove_quantize')) {
      const r = await registry.call('channel_groove_quantize', {
        action: 'launch_audio_editor',
        channel: Math.max(0, ch.index - 1),
      });
      summary.push(r);
    }
  }

  if (summary.length === 0) {
    throw new ToolError('Укажи параметры обработки (clip_index с фейдами/гейном/slice или channel с BPM/pitch/settings/edison).');
  }
  await registry.record('audio_clip_process', ctx.args, ctx.planId, { clipIndex, chText }, { summary }, true);
  return ok(summary.join('\n'));
};

handlers['project_export_action'] = async (registry, ctx) => {
  const action = str(ctx.args, 'action');
  if (!action) throw new ToolError('action обязателен');
  const shortcutMap: Record<string, string> = {
    save_new_version: 'Ctrl+N',
    save: 'Ctrl+S',
    consolidate_track: 'Ctrl+Alt+C',
    export_wav: 'Ctrl+R',
    export_mp3: 'Ctrl+Shift+R',
    export_midi: 'Ctrl+Shift+M',
    export_stems: 'Ctrl+R',
    split_by_channel: 'Ctrl+Shift+C',
    make_unique: 'Ctrl+U',
  };
  const nativeActionMap: Record<string, { engineAction: string; label: string }> = {
    export_stems: { engineAction: 'export_stems', label: 'Export all playlist tracks (Stems)' },
    switch_stretch_mode: { engineAction: 'switch_stretch', label: 'Switch all audio clips to Stretch' },
    switch_stretch_pro: { engineAction: 'switch_stretch_pro', label: 'Switch all audio clips to Stretch Pro' },
    smart_disable: { engineAction: 'smart_disable', label: 'Switch smart disable for all plugins' },
    purge_unused_clips: { engineAction: 'purge_unused_clips', label: 'Purge unused audio clips' },
    reverse_selected_clips: { engineAction: 'reverse_selected_clips', label: 'Reverse selected audio clips' },
    render_all_tracks: { engineAction: 'render_all_tracks', label: 'Render all Playlist tracks' },
    enable_auto_crossfades: { engineAction: 'enable_auto_crossfades', label: 'Toggle Automatic Crossfades' },
    auto_to_clip: { engineAction: 'auto_to_clip', label: 'Convert event automation to Clip' },
  };
  if (ctx.dryRun) {
    return ok(`DRY project_export_action: ${action}.`);
  }
  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (action === 'extract_stems') {
    if (liveTools.has('ui_action')) await registry.tryCall('ui_action', { action: 'focus_playlist' });
    if (liveTools.has('channel_groove_quantize')) {
      await registry.tryCall('channel_groove_quantize', {
        action: 'show_notification',
        message: 'FLAI: выбери клип → Menu → Extract stems from sample',
      });
    }
    return ok('Playlist в фокусе для извлечения стемов (Меню клипа → Extract stems from sample).');
  }

  const nativeSpec = nativeActionMap[action];
  if (nativeSpec && liveTools.has('fl_engine_action')) {
    const res = await registry.tryCall('fl_engine_action', { action: nativeSpec.engineAction });
    if (res && (res.includes('"ok":true') || res.includes('"ok": true'))) {
      await registry.record('project_export_action', ctx.args, ctx.planId, { action }, { native: nativeSpec.engineAction }, true);
      return ok(`Нативно выполнен макрос FL Studio «${nativeSpec.label}»: ${res}`);
    }
  }

  if (nativeSpec && action !== 'export_stems') {
    if (liveTools.has('channel_groove_quantize')) {
      await registry.tryCall('channel_groove_quantize', {
        action: 'show_notification',
        message: `FLAI макрос: ${nativeSpec.label}`,
      });
    }
    return ok(`Макрос FL Studio готов: ${nativeSpec.label} (установи расширение MCP для прямого нативного вызова).`);
  }

  const sc = shortcutMap[action];
  if (!sc) throw new ToolError(`Неизвестное действие project_export_action: ${action}`);
  if (!liveTools.has('fl_hotkey')) throw new ToolError('fl_hotkey недоступен — переустанови MCP-расширение.');
  if ((action === 'consolidate_track' || action === 'make_unique') && liveTools.has('ui_action')) {
    await registry.tryCall('ui_action', { action: 'focus_playlist' });
  }
  const res = await registry.call('fl_hotkey', { shortcut: sc });
  const extraNote = action === 'export_stems' ? ' (в окне рендера включи "Split mixer tracks")' : '';
  await registry.record('project_export_action', ctx.args, ctx.planId, { action }, { shortcut: sc }, false);
  return ok(`Выполнена команда проекта «${action}» (${sc})${extraNote}: ${res}`);
};

function sampleRoleMeta(role: string): { role: RoleName; label: string; track: number; cut: boolean } {
  switch (role) {
    case 'kick': return { role: 'kick', label: 'Kick', track: 11, cut: false };
    case '808':
    case 'bass': return { role: 'bass', label: '808', track: 15, cut: true };
    case 'snare': return { role: 'snare', label: 'Snare', track: 12, cut: false };
    case 'clap': return { role: 'snare', label: 'Clap', track: 12, cut: false };
    case 'hat': return { role: 'hats', label: 'HiHat', track: 13, cut: false };
    case 'open_hat': return { role: 'hats', label: 'OpenHat', track: 13, cut: true };
    case 'cowbell': return { role: 'lead', label: 'Cowbell', track: 16, cut: false };
    case 'riser':
    case 'impact':
    case 'crash':
    case 'fx': return { role: 'perc', label: 'FX', track: 14, cut: false };
    default: return { role: 'perc', label: 'Perc', track: 14, cut: false };
  }
}

function dspKindForSampleRole(role: string, genre?: string): OneShotKind | null {
  switch (role) {
    case '808':
    case 'bass':
      return genre && /phonk|rage|drill/.test(genre.toLowerCase()) ? '808_dist' : '808_spinz';
    case 'kick':
      return 'kick';
    case 'snare':
      return 'snare';
    case 'clap':
      return 'clap';
    case 'hat':
      return 'hihat';
    case 'open_hat':
      return 'hihat_open';
    case 'cowbell':
      return 'cowbell';
    case 'riser':
      return 'riser';
    case 'impact':
    case 'crash':
    case 'fx':
      return 'fx_impact';
    default:
      return null;
  }
}

handlers['sample_load'] = async (registry, ctx) => {
  const role = (str(ctx.args, 'role') ?? 'kick').toLowerCase();
  const query = str(ctx.args, 'query') ?? undefined;
  const genre = str(ctx.args, 'genre') ?? undefined;
  const meta = sampleRoleMeta(role);
  const channelArg = str(ctx.args, 'channel');
  const trackArg = numArg(ctx.args, 'track');
  const cutItself = ctx.args['cut_itself'] !== undefined ? ctx.args['cut_itself'] === true : meta.cut;

  const lib = await registry.sampleLibrary(false);
  const match = findBestSample(lib, {
    ...(query ? { query } : {}),
    role,
    ...(genre ? { genre } : {}),
  });
  const synthKind = !match ? dspKindForSampleRole(role, genre) : null;

  if (ctx.dryRun) {
    return ok(
      match
        ? `DRY sample_load (${role}): найден «${match.name}${match.ext}» [${match.isCustom ? 'мой кит' : 'штатный'}] → ${channelArg ?? meta.label}.`
        : synthKind
          ? `DRY sample_load (${role}): файл не найден — сгенерирует DSP-ваншот (${synthKind}) → ${channelArg ?? meta.label}.`
          : `DRY sample_load (${role}): сэмплы в просканированных папках не найдены (будет пустой Sampler).`,
    );
  }

  let ch: ChannelInfo;
  if (channelArg) {
    ch = await resolveOrEnsureChannel(registry, channelArg, meta.role, false);
  } else {
    ch = (await registry.ensureChannel(meta.role, 'Sampler', meta.label, ROLE_COLOUR[meta.role], trackArg ?? meta.track, false)).channel;
  }
  if (trackArg !== null && ch.track !== trackArg) {
    await registry.tryCall('route_channels_to_mixer', { target_channels: String(ch.index), mixer_track_target: String(trackArg) });
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  let loadedMsg = 'подходящий .wav не найден (добавлен чистый Sampler)';
  let usedPath: string | null = match?.path ?? null;
  if (match) {
    if (liveTools.has('fl_load_channel_file')) {
      const r = await registry.tryCall('fl_load_channel_file', {
        file_path: match.path,
        target_channel: String(ch.index),
      });
      loadedMsg = `загружен «${match.name}${match.ext}» (${match.isCustom ? 'пользовательский кит' : match.folder}): ${r}`;
    } else if (liveTools.has('fl_drop_file')) {
      const r = await registry.tryCall('fl_drop_file', { file_path: match.path });
      loadedMsg = `передан «${match.name}${match.ext}»: ${r}`;
    } else {
      loadedMsg = `найден «${match.name}${match.ext}» (${match.path}), но fl_load_channel_file недоступен`;
    }
  } else if (synthKind && liveTools.has('fl_load_channel_file')) {
    const outDir = await registry.synthOutputDir();
    const gen = await renderOneShotToDisk({ kind: synthKind, seed: ch.index * 97 + 2026 }, outDir);
    usedPath = gen.path;
    const r = await registry.tryCall('fl_load_channel_file', {
      file_path: gen.path,
      target_channel: String(ch.index),
    });
    loadedMsg = `сгенерирован DSP-ваншот «${gen.fileName}» (${gen.durationSec}с): ${r}`;
  }

  let cutMsg = '';
  if (cutItself && liveTools.has('channel_cut_itself')) {
    await registry.tryCall('channel_cut_itself', { target_channel: String(ch.index), cut_group: ch.index });
    cutMsg = ' [Cut Itself вкл]';
  }
  await registry.record('sample_load', ctx.args, ctx.planId, { channel: ch.name }, { sample: usedPath, cutItself }, true);
  return ok(`Канал «${ch.name}» (#${ch.index}): ${loadedMsg}${cutMsg}.`);
};

handlers['preset_load'] = async (registry, ctx) => {
  const ch = await registry.resolveChannel(String(ctx.args['channel']));
  const plugin = str(ctx.args, 'plugin') ?? (ch.plugin || undefined);
  const query = str(ctx.args, 'query') ?? undefined;
  const role = str(ctx.args, 'role') ?? roleForChannel(ch) ?? undefined;
  const genre = str(ctx.args, 'genre') ?? undefined;

  const lib = await registry.sampleLibrary(false);
  const preset = findBestPreset(lib, {
    ...(plugin ? { plugin } : {}),
    ...(query ? { query } : {}),
    ...(role ? { role } : {}),
    ...(genre ? { genre } : {}),
  });

  if (ctx.dryRun) {
    return ok(
      preset
        ? `DRY preset_load: найден «${preset.name}.fst» (${preset.plugin}) для «${ch.name}».`
        : `DRY preset_load: .fst не найден — переключит пресет через plugin_preset_next.`,
    );
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (preset && liveTools.has('fl_load_channel_file')) {
    const r = await registry.tryCall('fl_load_channel_file', {
      file_path: preset.path,
      target_channel: String(ch.index),
    });
    await registry.record('preset_load', ctx.args, ctx.planId, { channel: ch.name }, { preset: preset.path }, true);
    return ok(`Загружен пресет «${preset.name}» (${preset.plugin}) в «${ch.name}»: ${r}`);
  }
  if (liveTools.has('plugin_preset_next')) {
    const r = await registry.tryCall('plugin_preset_next', { target: ch.name, slot_number: -1, steps: 1 });
    return ok(`Точный .fst не найден — переключён встроенный пресет «${ch.name}»: ${r}`);
  }
  return ok(`Подходящий .fst пресет для «${ch.name}» не найден в базе (сохраните канал как .fst или укажите query).`);
};

handlers['sidechain_setup'] = async (registry, ctx) => {
  const srcText = String(ctx.args['source'] ?? '').trim();
  const dstText = String(ctx.args['target'] ?? '').trim();
  if (!srcText || !dstText) throw new ToolError('нужны source и target');
  const depth = clamp(numArg(ctx.args, 'depth') ?? 0.65, 0.1, 1.0);
  const release = clamp(numArg(ctx.args, 'release') ?? 0.25, 0.05, 0.8);

  const session = await registry.session();
  const usedTracks = new Set(session.tracks.filter((t) => t.number > 0).map((t) => t.number));
  for (const ch of session.channels) {
    if (ch.track !== null && ch.track > 0) usedTracks.add(ch.track);
  }
  const ensureTrackForSidechain = async (
    label: string,
    avoidTrack?: number,
  ): Promise<{ trackNum: number; autoRouted?: string } | null> => {
    const resolved = resolveMixerTrackTarget(session, label);
    if (resolved.trackNum !== null && resolved.trackNum > 0) {
      return { trackNum: resolved.trackNum };
    }
    const role = inferRoleFromText(label);
    const ch =
      resolved.channelHit ??
      session.channels.find((c) => nameMatches(c.name, label)) ??
      (role ? findExistingChannelForRole(session.channels, role, label) : undefined) ??
      (role === 'bass' ? session.channels.find(isBassPluginCandidate) : undefined);
    if (!ch) return null;
    if (ch.track !== null && ch.track > 0 && ch.track !== avoidTrack) {
      return { trackNum: ch.track };
    }
    const chRole = role ?? roleForChannel(ch);
    let tr = chRole ? (ROLE_TRACK[chRole] ?? 1) : 1;
    while ((usedTracks.has(tr) || tr === avoidTrack) && tr < 125) tr += 1;
    usedTracks.add(tr);
    if (!ctx.dryRun) {
      await registry.tryCall('route_channels_to_mixer', {
        target_channels: String(ch.index),
        mixer_track_target: String(tr),
      });
      await registry.tryCall('rename_mixer_tracks', {
        track_mapping: JSON.stringify({ [String(tr)]: ch.name }),
      });
    }
    ch.track = tr;
    return { trackNum: tr, autoRouted: `${ch.name} → Insert ${tr}` };
  };

  const srcEnsured = await ensureTrackForSidechain(srcText);
  const dstEnsured = await ensureTrackForSidechain(dstText, srcEnsured?.trackNum);
  const srcTrack = srcEnsured?.trackNum ?? null;
  const dstTrack = dstEnsured?.trackNum ?? null;
  if (srcTrack === null || dstTrack === null) {
    throw new ToolError(`Не удалось определить дорожки микшера для сайдчейна: source=«${srcText}» (${srcTrack ?? '?'}), target=«${dstText}» (${dstTrack ?? '?'})`);
  }
  const autoNotes = [srcEnsured?.autoRouted, dstEnsured?.autoRouted].filter((v): v is string => Boolean(v));

  if (ctx.dryRun) {
    return ok(`DRY sidechain_setup: Insert ${srcTrack} → Insert ${dstTrack} (depth=${depth}, release=${release}, Fruity Limiter).`);
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (liveTools.has('mixer_sidechain_route')) {
    await registry.call('mixer_sidechain_route', {
      source_track: String(srcTrack),
      dest_track: String(dstTrack),
      level: 0.0,
      active: 1,
    });
  } else {
    await registry.call('set_mixer_routing', {
      source_track: String(srcTrack),
      dest_track: String(dstTrack),
      active: 1,
      level: 0,
    });
  }

  let limiterSlot = 0;
  const parsedRaw = asRecord(parseMaybeJson(session.raw));
  const rawTracks = Array.isArray(parsedRaw?.['active_mixer_tracks']) ? parsedRaw['active_mixer_tracks'] : [];
  for (const tr of rawTracks) {
    const trRec = asRecord(tr);
    if (Number(trRec?.['index'] ?? trRec?.['track'] ?? -1) === dstTrack && Array.isArray(trRec?.['effect_plugins'])) {
      for (const fx of trRec['effect_plugins']) {
        const fxRec = asRecord(fx);
        if (/limiter/i.test(String(fxRec?.['name'] ?? ''))) {
          limiterSlot = Number(fxRec?.['slot'] ?? 0);
          break;
        }
      }
    }
  }
  if (!limiterSlot) {
    const busy = occupiedMixerSlots(session.raw, dstTrack);
    limiterSlot = 1;
    while (limiterSlot <= 10 && busy.has(limiterSlot)) limiterSlot += 1;
    if (limiterSlot <= 10) {
      await registry.call('add_effect', { plugin: 'Fruity Limiter', target_tracks: String(dstTrack), slot_number: limiterSlot });
    }
  }

  const applied: string[] = [];
  if (limiterSlot >= 1 && limiterSlot <= 10) {
    const rawParams = await registry.tryCall('get_plugin_parameter_list', { target: String(dstTrack), slot_number: limiterSlot });
    const params = parseParameterList(rawParams);
    const wanted: Array<[RegExp, number]> = [
      [/comp.*thresh|threshold/i, round2(clamp(0.75 - depth * 0.45, 0.15, 0.85))],
      [/comp.*ratio|ratio/i, round2(clamp(0.25 + depth * 0.45, 0.2, 0.85))],
      [/comp.*rel|release/i, round2(release)],
      [/comp.*att|attack/i, 0.04],
    ];
    for (const [pat, val] of wanted) {
      const hit = params.find((p) => pat.test(p.name));
      if (!hit) continue;
      await registry.tryCall('set_plugin_parameter_value', {
        target: String(dstTrack),
        param_identifier: hit.id,
        value: val,
        slot_number: limiterSlot,
      });
      applied.push(`${hit.name}=${val}`);
    }
  }

  await registry.record('sidechain_setup', ctx.args, ctx.planId, undefined, { srcTrack, dstTrack, limiterSlot, depth, autoNotes }, true);
  return ok(
    `Сайдчейн настроен: Insert ${srcTrack} («${srcText}») → Insert ${dstTrack} («${dstText}», silent send 0%), Fruity Limiter слот ${limiterSlot}${applied.length ? ` (${applied.join(', ')})` : ''}${autoNotes.length ? ` [авто-маршрут: ${autoNotes.join(', ')}]` : ''}.`,
  );
};

interface TrackBuildSectionSpec {
  name: string;
  bars: number;
  kind: 'intro' | 'verse' | 'predrop' | 'hook' | 'bridge' | 'outro';
}

interface PlaylistClipInfo {
  index: number;
  track: number;
  position_bars: number;
  length_bars: number;
  kind: string;
  pattern?: number;
  channel?: number;
  name?: string;
}

async function readPlaylistTimeline(registry: Registry): Promise<{ clips: PlaylistClipInfo[]; endBar: number }> {
  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (!liveTools.has('playlist_clips_list')) return { clips: [], endBar: 1 };
  const raw = await registry.tryCall('playlist_clips_list', {});
  const parsed = asRecord(parseMaybeJson(raw));
  const list = Array.isArray(parsed?.['clips']) ? (parsed!['clips'] as unknown[]) : [];
  const clips: PlaylistClipInfo[] = [];
  let maxEnd = 1;
  for (const entry of list) {
    const r = asRecord(entry);
    if (!r || typeof r['index'] !== 'number') continue;
    const pos = Math.max(1, Number(r['position_bars'] ?? 1));
    const len = Math.max(0.25, Number(r['length_bars'] ?? 4));
    const pat = typeof r['pattern'] === 'number' ? Number(r['pattern']) : undefined;
    const ch = typeof r['channel'] === 'number' ? Number(r['channel']) : undefined;
    const name = typeof r['name'] === 'string' ? r['name'] : undefined;
    clips.push({
      index: Number(r['index']),
      track: Math.max(1, Number(r['track'] ?? 1)),
      position_bars: pos,
      length_bars: len,
      kind: String(r['kind'] ?? 'pattern'),
      ...(pat !== undefined ? { pattern: pat } : {}),
      ...(ch !== undefined ? { channel: ch } : {}),
      ...(name !== undefined ? { name } : {}),
    });
    const end = Math.ceil(pos + len);
    if (end > maxEnd) maxEnd = end;
  }
  return { clips, endBar: maxEnd };
}

async function readProjectTempoSafe(registry: Registry): Promise<number | null> {
  const raw = await registry.tryCall('get_tempo');
  const m = /(\d+(?:\.\d+)?)/.exec(raw);
  if (!m) return null;
  const val = Math.round(Number(m[1]));
  return val >= 40 && val <= 250 ? val : null;
}

function buildSectionMusicalHelpers(keySpec: ReturnType<typeof parseKeySpec>, profileId: string, seed: number, channelsByRole: Map<string, ChannelInfo>) {
  const rng = mulberry32(seed);
  const scale = keySpec.isMinor ? MINOR_SCALE : MAJOR_SCALE;

  const buildChordNotes = (bars: number, oct: number, vel: number): ScriptNote[] => {
    const degs = [0, 5, 2, 4];
    const out: ScriptNote[] = [];
    for (let b = 0; b < bars; b += 1) {
      const r = oct * 12 + keySpec.rootPc + scale[degs[b % degs.length]!]!;
      const third = r + (keySpec.isMinor ? 3 : 4);
      const fifth = r + 7;
      for (const p of [r, third, fifth]) {
        out.push({ pitch: p, start: b * 4, length: 3.75, velocity: vel });
      }
    }
    return out;
  };

  const buildLeadNotes = (bars: number, octaveUp: boolean): ScriptNote[] => {
    const baseOct = (octaveUp ? 6 : 5) * 12 + keySpec.rootPc;
    const out: ScriptNote[] = [];
    const motif = [0, 3, 7, 5, 3, 2, 0, 7].map((idx) => baseOct + scale[idx % scale.length]!);
    for (let b = 0; b < bars; b += 1) {
      for (let step = 0; step < 4; step += 1) {
        const pitch = motif[(b * 4 + step + Math.floor(rng() * 2)) % motif.length]!;
        if (step === 2 && rng() < 0.25) continue;
        out.push({
          pitch: clamp(pitch, 48, 100),
          start: b * 4 + step,
          length: step === 3 ? 0.8 : 0.65,
          velocity: clamp(92 + Math.round(rng() * 24), 60, 124),
        });
      }
    }
    return humanizeNotes(out, 0.35, seed + 11);
  };

  const buildDrumBlock = (bars: number, role: 'kick' | 'snare' | 'hats' | 'perc', dropGap: boolean): ScriptNote[] => {
    const ch = channelsByRole.get(role === 'hats' ? 'hat' : role) ?? channelsByRole.get(role);
    const isSampler = !ch?.plugin || /sampler/i.test(ch.plugin);
    const pitch = isSampler ? 60 : role === 'kick' ? 36 : role === 'snare' ? 38 : role === 'hats' ? 42 : 44;
    const raw: ScriptNote[] = [];
    for (let b = 0; b < bars; b += 1) {
      const base = b * 4;
      if (role === 'kick') {
        const slots = profileId === 'house' || profileId === 'techno' ? [0, 1, 2, 3] : [0, 1.75, 2.5];
        for (const s of slots) raw.push({ pitch, start: base + s, length: 0.35, velocity: 118 });
      } else if (role === 'snare') {
        for (const s of [1, 3]) raw.push({ pitch, start: base + s, length: 0.25, velocity: 112 });
      } else if (role === 'hats') {
        for (let s = 0; s < 8; s += 1) raw.push({ pitch, start: base + s * 0.5, length: 0.2, velocity: 80 + (s % 2 === 0 ? 15 : -8) });
        if (b % 2 === 1) {
          for (let r = 0; r < 4; r += 1) raw.push({ pitch, start: base + 3 + r * 0.125, length: 0.1, velocity: 72 + r * 8 });
        }
      } else {
        for (const s of [0.5, 2.25, 3.5]) raw.push({ pitch, start: base + s, length: 0.2, velocity: 78 });
      }
    }
    return applyDropGapIfRequested(raw, bars, dropGap, 0.3, seed + 33);
  };

  return { buildChordNotes, buildLeadNotes, buildDrumBlock };
}

async function runFullTrackBuild(
  registry: Registry,
  ctx: Ctx,
  opts: {
    styleArg: string | null;
    bpmArg: number | null;
    keyArg: string | null;
    targetBars: number;
    seed: number;
    withRisers: boolean;
    withSidechain: boolean;
    withAutomix: boolean;
    mode?: 'auto' | 'extend' | 'new';
    customSections?: TrackBuildSectionSpec[];
    sourceTool: string;
  },
): Promise<{
  profile: StyleProfile;
  bpm: number;
  key: string;
  totalBars: number;
  startBar: number;
  endBar: number;
  totalClips: number;
  sections: string[];
  logLines: string[];
}> {
  const styleList = registry.stylesStore().list();
  const matchedProfile = opts.styleArg
    ? styleList.find((s) => s.id.toLowerCase() === opts.styleArg!.toLowerCase() || s.id.toLowerCase().includes(opts.styleArg!.toLowerCase()))
    : styleList[0];
  const profile = matchedProfile ?? styleList[0];
  if (!profile) {
    throw new ToolError('Не найдено ни одного профиля стиля для сборки трека.');
  }

  const seed = opts.seed;
  const mode = opts.mode ?? 'auto';
  const existingChannels = await registry.channels().catch(() => [] as ChannelInfo[]);
  const timeline = await readPlaylistTimeline(registry).catch(() => ({ clips: [] as PlaylistClipInfo[], endBar: 1 }));
  const hasExistingWork = existingChannels.length >= 2 || timeline.clips.length > 0;
  const preserveExisting = mode === 'extend' || (mode === 'auto' && hasExistingWork);
  const existingTempo = opts.bpmArg === null && preserveExisting ? await readProjectTempoSafe(registry) : null;

  const bpm = Math.round(
    clamp(opts.bpmArg ?? existingTempo ?? Math.round((profile.bpm[0] + profile.bpm[1]) / 2), 60, 200),
  );
  const key = opts.keyArg ?? profile.keys[seed % profile.keys.length] ?? 'Am';
  const targetBars = opts.targetBars;
  const secPlan: TrackBuildSectionSpec[] = opts.customSections && opts.customSections.length > 0
    ? opts.customSections
    : [
        { name: 'Intro', bars: 8, kind: 'intro' },
        { name: 'Verse 1', bars: 12, kind: 'verse' },
        { name: 'Pre-Drop', bars: 4, kind: 'predrop' },
        { name: 'Hook 1', bars: 16, kind: 'hook' },
        { name: 'Verse 2', bars: 8, kind: 'verse' },
        { name: 'Bridge', bars: 4, kind: 'bridge' },
        { name: 'Hook 2', bars: Math.max(8, Math.min(16, targetBars - 56)), kind: 'hook' },
        { name: 'Outro', bars: 4, kind: 'outro' },
      ];

  const logLines: string[] = [];
  registry.emitProgress('[1/5] Подбираю сэмплы, DSP-ваншоты и пресеты…', 1, 5, 'sounds');
  if (!existingTempo || opts.bpmArg !== null || mode === 'new') {
    await registry.call('set_tempo', { bpm });
  }
  const inv = await registry.inventory();
  const lib = await registry.sampleLibrary(false);
  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const synthDir = await registry.synthOutputDir();
  const keySpec = parseKeySpec(key);
  const CHROMA_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
  const rootMidiName = `${CHROMA_SHARP[keySpec.rootPc]!}1`;

  // [1/5] Звуки: при preserveExisting бережно переиспользуем уже добавленные каналы по ролям
  const drumRoles: Array<{ role: 'kick' | 'snare' | 'hat' | 'perc'; name: string; track: number; synth?: OneShotKind }> = [
    { role: 'kick', name: 'Kick', track: 11, synth: 'kick' },
    { role: 'snare', name: 'Snare', track: 12, synth: 'snare' },
    { role: 'hat', name: 'Hats', track: 13, synth: 'hihat' },
    { role: 'perc', name: 'Perc', track: 14, synth: 'clap' },
  ];
  const channelsByRole = new Map<string, ChannelInfo>();
  for (const d of drumRoles) {
    const mappedRole = d.role === 'hat' ? 'hats' : (d.role as RoleName);
    const matched = preserveExisting ? findExistingChannelForRole(existingChannels, mappedRole, d.name) : undefined;
    if (matched) {
      channelsByRole.set(d.role, matched);
      continue;
    }
    const sample = findBestSample(lib, { role: d.role, genre: profile.id });
    const ch = (await registry.ensureChannel(mappedRole, 'Sampler', d.name, ROLE_COLOUR[mappedRole], d.track, false)).channel;
    if (sample && liveTools.has('fl_load_channel_file')) {
      await registry.tryCall('fl_load_channel_file', { file_path: sample.path, target_channel: String(ch.index) });
    } else if (d.synth && liveTools.has('fl_load_channel_file')) {
      const gen = await renderOneShotToDisk({ kind: d.synth, seed: seed + d.track }, synthDir);
      await registry.tryCall('fl_load_channel_file', { file_path: gen.path, target_channel: String(ch.index) });
    }
    channelsByRole.set(d.role, ch);
  }

  // 808: reuse existing bass/808 if preserveExisting, otherwise load sample / DSP 808
  const matchedBass = preserveExisting ? findExistingChannelForRole(existingChannels, 'bass', '808') : undefined;
  let chBass: ChannelInfo;
  let bassDesc: string;
  if (matchedBass) {
    chBass = matchedBass;
    bassDesc = `${matchedBass.name} (${matchedBass.plugin || 'Sampler'})`;
  } else {
    const bassSample = findBestSample(lib, { role: '808', genre: profile.id });
    chBass = (await registry.ensureChannel('bass', liveTools.has('fl_load_channel_file') ? 'Sampler' : chooseGenerator('bass', inv), '808', ROLE_COLOUR.bass, 15, false)).channel;
    bassDesc = chBass.plugin || 'Sampler';
    if (bassSample && liveTools.has('fl_load_channel_file')) {
      await registry.tryCall('fl_load_channel_file', { file_path: bassSample.path, target_channel: String(chBass.index) });
      bassDesc = bassSample.name;
    } else if (liveTools.has('fl_load_channel_file')) {
      const kind808: OneShotKind = /phonk|rage|drill/.test(profile.id) ? '808_dist' : '808_spinz';
      const gen808 = await renderOneShotToDisk({ kind: kind808, note: rootMidiName, seed }, synthDir);
      await registry.tryCall('fl_load_channel_file', { file_path: gen808.path, target_channel: String(chBass.index) });
      bassDesc = `DSP ${kind808} (${key})`;
    }
    if (liveTools.has('channel_cut_itself')) {
      await registry.tryCall('channel_cut_itself', { target_channel: String(chBass.index), cut_group: chBass.index });
    }
  }
  channelsByRole.set('bass', chBass);

  const matchedLead = preserveExisting ? findExistingChannelForRole(existingChannels, 'lead', 'Lead') : undefined;
  let leadDesc: string;
  if (matchedLead) {
    channelsByRole.set('lead', matchedLead);
    leadDesc = `${matchedLead.name} (${matchedLead.plugin || 'Synth'})`;
  } else {
    const synthLead = chooseGenerator('lead', inv);
    const chLead = (await registry.ensureChannel('lead', synthLead, 'Lead', ROLE_COLOUR.lead, 16, false)).channel;
    const leadPreset = findBestPreset(lib, {
      plugin: synthLead,
      role: 'lead',
      genre: profile.id,
      ...(profile.id === 'phonk' ? { query: 'cowbell' } : {}),
    });
    leadDesc = synthLead;
    if (leadPreset && liveTools.has('fl_load_channel_file')) {
      await registry.tryCall('fl_load_channel_file', { file_path: leadPreset.path, target_channel: String(chLead.index) });
      leadDesc = `${synthLead}:${leadPreset.name}`;
    } else if (profile.id === 'phonk' && liveTools.has('fl_load_channel_file')) {
      const cow = await renderOneShotToDisk({ kind: 'cowbell', note: `${CHROMA_SHARP[keySpec.rootPc]!}5`, seed }, synthDir);
      const chCow = (await registry.ensureChannel('lead', 'Sampler', 'Phonk Cowbell', '#fbbf24', 16, false)).channel;
      await registry.tryCall('fl_load_channel_file', { file_path: cow.path, target_channel: String(chCow.index) });
      channelsByRole.set('lead', chCow);
      leadDesc = `DSP Cowbell (${key})`;
    }
    if (!channelsByRole.has('lead')) channelsByRole.set('lead', chLead);
  }

  const matchedPad = preserveExisting ? findExistingChannelForRole(existingChannels, 'pad', 'Pad') : undefined;
  let chPad: ChannelInfo;
  let padDesc: string;
  if (matchedPad) {
    chPad = matchedPad;
    padDesc = `${matchedPad.name} (${matchedPad.plugin || 'Synth'})`;
  } else {
    const synthPad = chooseGenerator('pad', inv);
    chPad = (await registry.ensureChannel('pad', synthPad, 'Pad', ROLE_COLOUR.pad, 17, false)).channel;
    const padPreset = findBestPreset(lib, { plugin: synthPad, role: 'pad', genre: profile.id });
    if (padPreset && liveTools.has('fl_load_channel_file')) {
      await registry.tryCall('fl_load_channel_file', { file_path: padPreset.path, target_channel: String(chPad.index) });
    }
    padDesc = padPreset ? `${synthPad}:${padPreset.name}` : synthPad;
  }
  channelsByRole.set('pad', chPad);

  if (opts.withRisers && liveTools.has('fl_load_channel_file')) {
    const matchedRiser = preserveExisting ? existingChannels.find((c) => /riser|fx|Sweep/i.test(c.name)) : undefined;
    if (matchedRiser) {
      channelsByRole.set('riser', matchedRiser);
    } else {
      const riser = findBestSample(lib, { role: 'riser', genre: profile.id });
      const chFx = (await registry.ensureChannel('perc', 'Sampler', 'Riser FX', '#38bdf8', 14, false)).channel;
      if (riser) {
        await registry.tryCall('fl_load_channel_file', { file_path: riser.path, target_channel: String(chFx.index) });
      } else {
        const genRiser = await renderOneShotToDisk({ kind: 'riser', bpm, bars: 4, seed }, synthDir);
        await registry.tryCall('fl_load_channel_file', { file_path: genRiser.path, target_channel: String(chFx.index) });
      }
      channelsByRole.set('riser', chFx);
    }
  }
  logLines.push(
    `[1/5] Звуки${preserveExisting ? ' (сохранены текущие каналы)' : ''}: 808(${bassDesc}), Lead(${leadDesc}), Pad(${padDesc})`,
  );

  // [2/5] Раздельные паттерны под секции + пауза перед дропом (1 бар = 16 шагов в FL!)
  registry.emitProgress('[2/5] Сочиняю секционные паттерны и сбивки…', 2, 5, 'patterns');
  const activeLead = channelsByRole.get('lead')!;
  const scaffold = planScaffold(profile, seed);
  const { buildChordNotes, buildLeadNotes, buildDrumBlock } = buildSectionMusicalHelpers(keySpec, profile.id, seed, channelsByRole);
  const writePart = async (ch: ChannelInfo | undefined, notes: ScriptNote[]): Promise<void> => {
    if (ch && notes.length > 0) await registry.writeNotes(ch, notes, 'replace');
  };

  const makePat = async (patName: string, colour: string, bars: number): Promise<number> => {
    if (!liveTools.has('pattern_create')) return 0;
    const res = await registry.tryCall('pattern_create', { name: patName, colour, length_steps: bars * 16 });
    let id = parsePatternCreateId(res);
    if (id <= 0 && liveTools.has('pattern_list')) {
      const listRaw = await registry.tryCall('pattern_list', {});
      const matches = [...listRaw.matchAll(/(?:^|\n|#)(\d+)/g)].map((x) => Number(x[1])).filter((n) => Number.isFinite(n) && n > 0);
      if (matches.length > 0) id = Math.max(...matches);
    }
    if (id <= 0) {
      logLines.push(`[2/5] Предупреждение: pattern_create не вернул номер для «${patName}» (${res.slice(0, 80)}).`);
    }
    return id;
  };

  const patMap = new Map<string, number>();
  const patChords = await makePat('Chords Intro/Bridge', '#a855f7', 4);
  if (patChords > 0 || !liveTools.has('pattern_create')) {
    await writePart(chPad, buildChordNotes(4, 4, 82));
    patMap.set('chords', patChords);
  }
  const patVerse = await makePat('Verse Groove', '#38bdf8', 4);
  if (patVerse > 0 || !liveTools.has('pattern_create')) {
    await writePart(chPad, buildChordNotes(4, 4, 78));
    await writePart(activeLead, buildLeadNotes(4, false));
    await writePart(chBass, applyDropGapIfRequested(buildChordNotes(4, 3, 114).filter((_, i) => i % 3 === 0), 4, false, 0.2, seed));
    await writePart(channelsByRole.get('kick'), buildDrumBlock(4, 'kick', false));
    await writePart(channelsByRole.get('snare'), buildDrumBlock(4, 'snare', false));
    await writePart(channelsByRole.get('hat'), buildDrumBlock(4, 'hats', false));
    patMap.set('verse', patVerse);
  }
  const patPreDrop = await makePat('Pre-Drop Tension', '#f59e0b', 4);
  if (patPreDrop > 0 || !liveTools.has('pattern_create')) {
    await writePart(chPad, buildChordNotes(4, 4, 88));
    await writePart(channelsByRole.get('snare'), buildDrumBlock(4, 'snare', false));
    await writePart(channelsByRole.get('kick'), buildDrumBlock(4, 'kick', true));
    if (channelsByRole.has('riser')) {
      await writePart(channelsByRole.get('riser'), [{ pitch: 60, start: 0, length: 15.5, velocity: 105 }]);
    }
    patMap.set('predrop', patPreDrop);
  }
  const patHook1 = await makePat('Hook Drop 1', '#ff8c38', 4);
  if (patHook1 > 0 || !liveTools.has('pattern_create')) {
    await writePart(chPad, buildChordNotes(4, 4, 86));
    await writePart(activeLead, buildLeadNotes(4, false));
    await writePart(chBass, applyDropGapIfRequested(buildChordNotes(4, 3, 120).filter((_, i) => i % 3 === 0), 4, false, 0.25, seed + 5));
    await writePart(channelsByRole.get('kick'), buildDrumBlock(4, 'kick', false));
    await writePart(channelsByRole.get('snare'), buildDrumBlock(4, 'snare', false));
    await writePart(channelsByRole.get('hat'), buildDrumBlock(4, 'hats', false));
    await writePart(channelsByRole.get('perc'), buildDrumBlock(4, 'perc', false));
    patMap.set('hook1', patHook1);
  }
  const patHook2 = await makePat('Hook Drop 2 (Climax)', '#ef4444', 4);
  if (patHook2 > 0 || !liveTools.has('pattern_create')) {
    await writePart(chPad, buildChordNotes(4, 4, 90));
    await writePart(activeLead, buildLeadNotes(4, true));
    await writePart(chBass, applyDropGapIfRequested(buildChordNotes(4, 3, 122).filter((_, i) => i % 3 === 0), 4, false, 0.25, seed + 9));
    await writePart(channelsByRole.get('kick'), buildDrumBlock(4, 'kick', false));
    await writePart(channelsByRole.get('snare'), buildDrumBlock(4, 'snare', false));
    await writePart(channelsByRole.get('hat'), buildDrumBlock(4, 'hats', false));
    await writePart(channelsByRole.get('perc'), buildDrumBlock(4, 'perc', false));
    patMap.set('hook2', patHook2);
  }
  logLines.push(`[2/5] Паттерны и сбивки собраны (${patMap.size} секционных паттернов, ${scaffold.channels.length} ролей).`);

  // [3/5] Полная раскладка в Playlist + маркеры
  registry.emitProgress('[3/5] Раскладываю трек по Playlist с маркерами…', 3, 5, 'playlist');
  const startBar = mode === 'extend' && timeline.clips.length > 0 ? timeline.endBar : 1;
  let curBar = startBar;
  let totalClips = 0;
  let failedClips = 0;
  let lastClipError = '';
  const plNames: Record<string, string> = { '1': 'Chords / Intro', '2': 'Verse', '3': 'Pre-Drop / FX', '4': 'Hook / Drop' };
  await registry.tryCall('rename_playlist_tracks', { track_mapping: JSON.stringify(plNames) });
  for (const sec of secPlan) {
    if (liveTools.has('arrangement_marker_add')) {
      await registry.tryCall('arrangement_marker_add', { name: sec.name, bar: curBar });
    }
    const patKey =
      sec.kind === 'intro' || sec.kind === 'bridge' || sec.kind === 'outro'
        ? 'chords'
        : sec.kind === 'predrop'
          ? 'predrop'
          : sec.kind === 'hook'
            ? (sec.name.includes('2') ? 'hook2' : 'hook1')
            : 'verse';
    const trackNum = sec.kind === 'hook' ? 4 : sec.kind === 'predrop' ? 3 : sec.kind === 'verse' ? 2 : 1;
    const patId = patMap.get(patKey) ?? 0;
    if (patId > 0 && liveTools.has('playlist_clip_add')) {
      const copies = Math.max(1, Math.round(sec.bars / 4));
      for (let c = 0; c < copies; c += 1) {
        const clipRes = await registry.tryCall('playlist_clip_add', {
          track: trackNum,
          position_bars: curBar + c * 4,
          length_bars: 4,
          pattern: patId,
        });
        const status = parseClipAddOk(clipRes);
        if (status.ok) {
          totalClips += 1;
        } else {
          failedClips += 1;
          if (status.error) lastClipError = status.error;
        }
      }
    }
    curBar += sec.bars;
  }
  const arrangedBars = curBar - startBar;
  logLines.push(
    `[3/5] Аранжировка в Playlist: такты ${startBar}–${curBar - 1} (${arrangedBars} такт.), клипов ${totalClips}, маркеров ${secPlan.length}${failedClips > 0 ? `, ошибок клипов: ${failedClips} (${lastClipError})` : ''}.`,
  );

  // [4/5] Сайдчейн + автосведение/мастер
  registry.emitProgress('[4/5] Настраиваю сайдчейн и автосведение…', 4, 5, 'mix');
  if (opts.withSidechain) {
    try {
      const srcTrack = String(channelsByRole.get('kick')?.track ?? 11);
      const dstTrack = String(chBass.track || 15);
      await handlers['sidechain_setup']!(registry, { ...ctx, args: { source: srcTrack, target: dstTrack, depth: 0.65 } });
      logLines.push(`[4/5] Сайдчейн Kick (${srcTrack}) → 808 (${dstTrack}) включён.`);
    } catch {
      logLines.push('[4/5] Сайдчейн пропущен (дорожки не активны).');
    }
  }
  if (opts.withAutomix && handlers['auto_mix_master']) {
    try {
      await handlers['auto_mix_master']!(registry, { ...ctx, args: { target_headroom_db: -6 } });
      logLines.push('[4/5] Автосведение и мастер-цепь применены.');
    } catch {
      // non-fatal
    }
  }

  // [5/5] Song mode + старт
  registry.emitProgress('[5/5] Включаю Song mode и запускаю трек…', 5, 5, 'play');
  if (liveTools.has('transport_mode')) {
    await registry.tryCall('transport_mode', { mode: 'song', song_pos_bars: startBar });
  }
  await registry.tryCall('play', {});
  logLines.push(`[5/5] Воспроизведение запущено в Song mode (${bpm} BPM, ${key}).`);

  const sections = secPlan.map((s) => `${s.name}(${s.bars})`);
  await registry.record(
    opts.sourceTool,
    ctx.args,
    ctx.planId,
    undefined,
    { style: profile.id, bpm, key, totalBars: curBar - 1, totalClips, sections },
    true,
  );
  return { profile, bpm, key, totalBars: arrangedBars, startBar, endBar: curBar, totalClips, sections, logLines };
}

handlers['full_track_build'] = async (registry, ctx) => {
  const styleArg = str(ctx.args, 'style');
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 2026);
  const targetBars = clamp(Math.round(numArg(ctx.args, 'bars') ?? 64), 32, 96);
  const bpmArg = numArg(ctx.args, 'bpm');
  const keyArg = str(ctx.args, 'key');
  const withRisers = ctx.args['with_risers'] !== false;
  const withSidechain = ctx.args['with_sidechain'] !== false;
  const withAutomix = ctx.args['with_automix'] !== false;
  const rawMode = str(ctx.args, 'mode');
  const mode: 'auto' | 'extend' | 'new' = rawMode === 'extend' || rawMode === 'new' ? rawMode : 'auto';

  if (ctx.dryRun) {
    const profile = registry.stylesStore().list().find((s) => !styleArg || s.id.toLowerCase().includes(styleArg.toLowerCase())) ?? registry.stylesStore().list()[0];
    const bpm = Math.round(clamp(bpmArg ?? (profile ? (profile.bpm[0] + profile.bpm[1]) / 2 : 140), 60, 200));
    const key = keyArg ?? profile?.keys[0] ?? 'Am';
    return ok(
      `DRY full_track_build «${profile?.id ?? styleArg ?? 'trap'}» (${bpm} BPM, ${key}, ~${targetBars} такт., mode=${mode}): [1/5] Сэмплы+DSP → [2/5] Паттерны+паузы → [3/5] Playlist → [4/5] Сайдчейн+микс → [5/5] Song Play.`,
    );
  }

  const out = await runFullTrackBuild(registry, ctx, {
    styleArg,
    bpmArg,
    keyArg,
    targetBars,
    seed,
    withRisers,
    withSidechain,
    withAutomix,
    mode,
    sourceTool: 'full_track_build',
  });
  return ok(`Полный трек «${out.profile.name}» (${out.bpm} BPM, ${out.key}, ${out.totalBars} такт.) собран:\n${out.logLines.join('\n')}`);
};

handlers['section_add'] = async (registry, ctx) => {
  const rawSection = (str(ctx.args, 'section') ?? 'extend').toLowerCase();
  const validSections = new Set(['intro', 'verse', 'predrop', 'hook', 'bridge', 'outro', 'extend']);
  const section = (validSections.has(rawSection) ? rawSection : 'extend') as
    | 'intro'
    | 'verse'
    | 'predrop'
    | 'hook'
    | 'bridge'
    | 'outro'
    | 'extend';
  const rawBars = clamp(Math.round(numArg(ctx.args, 'bars') ?? (section === 'predrop' || section === 'bridge' || section === 'outro' ? 4 : 8)), 4, 32);
  const bars = Math.max(4, Math.round(rawBars / 4) * 4);
  const posArg = (str(ctx.args, 'position') ?? 'auto').trim().toLowerCase();
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 2027);
  const styleArg = str(ctx.args, 'style');
  const keyArg = str(ctx.args, 'key');
  const bpmArg = numArg(ctx.args, 'bpm');
  const customName = str(ctx.args, 'name');

  const styleList = registry.stylesStore().list();
  const profile =
    (styleArg
      ? styleList.find((s) => s.id.toLowerCase() === styleArg.toLowerCase() || s.id.toLowerCase().includes(styleArg.toLowerCase()))
      : styleList[0]) ?? styleList[0];
  if (!profile) throw new ToolError('Не найдено ни одного профиля стиля.');

  const labelByKind: Record<typeof section, string> = {
    intro: 'Intro',
    verse: 'Verse',
    predrop: 'Pre-Drop',
    hook: 'Hook Drop',
    bridge: 'Bridge',
    outro: 'Outro',
    extend: 'Extension',
  };
  const label = customName || labelByKind[section];

  if (ctx.dryRun) {
    return ok(`DRY section_add «${label}» (${section}, ${bars} такт., position=${posArg}): добавит секцию с сохранением существующих клипов и каналов.`);
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const timeline = await readPlaylistTimeline(registry);
  const existingTempo = bpmArg === null ? await readProjectTempoSafe(registry) : null;
  const bpm = Math.round(clamp(bpmArg ?? existingTempo ?? Math.round((profile.bpm[0] + profile.bpm[1]) / 2), 60, 200));
  const key = keyArg ?? profile.keys[seed % profile.keys.length] ?? 'Am';
  if (bpmArg !== null) {
    await registry.call('set_tempo', { bpm });
  }

  let insertBar: number;
  if (posArg === 'start' || (posArg === 'auto' && section === 'intro')) {
    insertBar = 1;
  } else if (posArg === 'end' || posArg === 'auto') {
    insertBar = timeline.endBar;
  } else {
    const numPos = Number(posArg);
    insertBar = Number.isFinite(numPos) ? Math.max(1, Math.round(numPos)) : timeline.endBar;
  }

  const defaultShift = posArg === 'start' || (posArg === 'auto' && section === 'intro') || Number.isFinite(Number(posArg));
  const shouldShift = ctx.args['shift_existing'] === undefined ? defaultShift : ctx.args['shift_existing'] !== false;
  let shiftedClips = 0;
  if (shouldShift && timeline.clips.length > 0 && liveTools.has('playlist_clip_move')) {
    const toMove = timeline.clips
      .filter((c) => c.position_bars >= insertBar - 0.01)
      .sort((a, b) => b.position_bars - a.position_bars || b.index - a.index);
    for (const c of toMove) {
      const mvRes = await registry.tryCall('playlist_clip_move', {
        clip_index: c.index,
        new_position_bars: c.position_bars + bars,
      });
      if (parseClipAddOk(mvRes).ok) shiftedClips += 1;
    }
  }

  // Переиспользуем существующие каналы или досоздаём только нужные роли для секции
  const existingChannels = await registry.channels().catch(() => [] as ChannelInfo[]);
  const inv = await registry.inventory();
  const channelsByRole = new Map<string, ChannelInfo>();
  const ensureRole = async (role: RoleName, display: string, track: number, pluginHint: string | null): Promise<ChannelInfo> => {
    const matched = findExistingChannelForRole(existingChannels, role, display);
    if (matched) {
      channelsByRole.set(role === 'hats' ? 'hat' : role, matched);
      return matched;
    }
    const ch = (await registry.ensureChannel(role, pluginHint ?? chooseGenerator(role, inv), display, ROLE_COLOUR[role], track, false)).channel;
    channelsByRole.set(role === 'hats' ? 'hat' : role, ch);
    return ch;
  };

  const chPad = await ensureRole('pad', 'Pad', 17, null);
  const needsFullSection = section !== 'intro' && section !== 'bridge' && section !== 'outro';
  let chLead: ChannelInfo | undefined;
  let chBass: ChannelInfo | undefined;
  if (needsFullSection) {
    chLead = await ensureRole('lead', 'Lead', 16, null);
    chBass = await ensureRole('bass', '808', 15, liveTools.has('fl_load_channel_file') ? 'Sampler' : null);
    await ensureRole('kick', 'Kick', 11, 'Sampler');
    await ensureRole('snare', 'Snare', 12, 'Sampler');
    await ensureRole('hats', 'Hats', 13, 'Sampler');
    await ensureRole('perc', 'Perc', 14, 'Sampler');
  } else if (section === 'intro') {
    await ensureRole('hats', 'Hats', 13, 'Sampler');
  }

  const keySpec = parseKeySpec(key);
  const { buildChordNotes, buildLeadNotes, buildDrumBlock } = buildSectionMusicalHelpers(keySpec, profile.id, seed, channelsByRole);
  const writePart = async (ch: ChannelInfo | undefined, notes: ScriptNote[]): Promise<void> => {
    if (ch && notes.length > 0) await registry.writeNotes(ch, notes, 'replace');
  };

  const patLenBars = 4;
  const createSectionPat = async (patLabel: string, kindForNotes: typeof section, colour: string, octaveUp: boolean): Promise<number> => {
    let patId = 0;
    if (liveTools.has('pattern_create')) {
      const patRes = await registry.tryCall('pattern_create', { name: patLabel, colour, length_steps: patLenBars * 16 });
      patId = parsePatternCreateId(patRes);
    }
    if (kindForNotes === 'intro' || kindForNotes === 'bridge' || kindForNotes === 'outro') {
      await writePart(chPad, buildChordNotes(patLenBars, 4, kindForNotes === 'outro' ? 72 : 82));
      if (kindForNotes === 'intro') {
        await writePart(channelsByRole.get('hat'), buildDrumBlock(patLenBars, 'hats', false).filter((_, idx) => idx % 2 === 0));
      }
    } else if (kindForNotes === 'predrop') {
      await writePart(chPad, buildChordNotes(patLenBars, 4, 88));
      await writePart(channelsByRole.get('snare'), buildDrumBlock(patLenBars, 'snare', false));
      await writePart(channelsByRole.get('kick'), buildDrumBlock(patLenBars, 'kick', true));
    } else if (kindForNotes === 'verse') {
      await writePart(chPad, buildChordNotes(patLenBars, 4, 78));
      await writePart(chLead, buildLeadNotes(patLenBars, false));
      await writePart(chBass, applyDropGapIfRequested(buildChordNotes(patLenBars, 3, 114).filter((_, i) => i % 3 === 0), patLenBars, false, 0.2, seed));
      await writePart(channelsByRole.get('kick'), buildDrumBlock(patLenBars, 'kick', false));
      await writePart(channelsByRole.get('snare'), buildDrumBlock(patLenBars, 'snare', false));
      await writePart(channelsByRole.get('hat'), buildDrumBlock(patLenBars, 'hats', false));
    } else {
      await writePart(chPad, buildChordNotes(patLenBars, 4, 88));
      await writePart(chLead, buildLeadNotes(patLenBars, octaveUp));
      await writePart(chBass, applyDropGapIfRequested(buildChordNotes(patLenBars, 3, 120).filter((_, i) => i % 3 === 0), patLenBars, false, 0.25, seed + 5));
      await writePart(channelsByRole.get('kick'), buildDrumBlock(patLenBars, 'kick', false));
      await writePart(channelsByRole.get('snare'), buildDrumBlock(patLenBars, 'snare', false));
      await writePart(channelsByRole.get('hat'), buildDrumBlock(patLenBars, 'hats', false));
      await writePart(channelsByRole.get('perc'), buildDrumBlock(patLenBars, 'perc', false));
    }
    return patId;
  };

  let placedClips = 0;
  let failedClips = 0;
  const subParts: Array<{ name: string; bars: number; kind: typeof section; track: number; colour: string; octaveUp: boolean }> =
    section === 'extend' && bars >= 16
      ? [
          { name: `${label} A (Verse)`, bars: Math.floor(bars / 8) * 4, kind: 'verse', track: 2, colour: '#38bdf8', octaveUp: false },
          { name: `${label} B (Drop)`, bars: bars - Math.floor(bars / 8) * 4, kind: 'hook', track: 4, colour: '#ff8c38', octaveUp: true },
        ]
      : [
          {
            name: label,
            bars,
            kind: section,
            track: section === 'hook' || section === 'extend' ? 4 : section === 'predrop' ? 3 : section === 'verse' ? 2 : 1,
            colour: section === 'intro' ? '#a855f7' : section === 'hook' ? '#ff8c38' : '#38bdf8',
            octaveUp: section === 'hook',
          },
        ];

  let writeBar = insertBar;
  for (const part of subParts) {
    if (liveTools.has('arrangement_marker_add')) {
      await registry.tryCall('arrangement_marker_add', { name: part.name, bar: writeBar });
    }
    const patId = await createSectionPat(part.name, part.kind, part.colour, part.octaveUp);
    if (patId > 0 && liveTools.has('playlist_clip_add')) {
      const copies = Math.max(1, Math.round(part.bars / 4));
      for (let c = 0; c < copies; c += 1) {
        const res = await registry.tryCall('playlist_clip_add', {
          track: part.track,
          position_bars: writeBar + c * 4,
          length_bars: 4,
          pattern: patId,
        });
        if (parseClipAddOk(res).ok) placedClips += 1;
        else failedClips += 1;
      }
    }
    writeBar += part.bars;
  }

  if (liveTools.has('transport_mode')) {
    await registry.tryCall('transport_mode', { mode: 'song', song_pos_bars: insertBar });
  }
  const updatedTimeline = await readPlaylistTimeline(registry).catch(() => ({ clips: [], endBar: writeBar }));
  const newTotalBars = Math.max(writeBar - 1, updatedTimeline.endBar - 1);

  await registry.record(
    'section_add',
    ctx.args,
    ctx.planId,
    undefined,
    { section, label, style: profile.id, bpm, key, insertBar, bars, shiftedClips, placedClips, totalBars: newTotalBars },
    true,
  );
  return ok(
    [
      `Секция «${label}» (${section}, ${bars} такт., такты ${insertBar}–${writeBar - 1}) добавлена.`,
      `• Темп: ${bpm} BPM, тональность: ${key}.`,
      shiftedClips > 0 ? `• Сдвинуто существующих клипов вправо на ${bars} такт.: ${shiftedClips}.` : null,
      `• Размещено новых клипов в Playlist: ${placedClips}${failedClips > 0 ? ` (ошибок: ${failedClips})` : ''}.`,
      `• Текущая длина трека: ~${newTotalBars} такт.`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
};

handlers['auto_mix_critic'] = async (registry, ctx) => {
  const genre = (str(ctx.args, 'genre') ?? 'trap').toLowerCase();
  const defaultLufs = /phonk|rage|drill/.test(genre) ? -8.5 : /lofi|ambient/.test(genre) ? -12.0 : -9.5;
  const targetLufs = clamp(numArg(ctx.args, 'target_lufs') ?? defaultLufs, -24, -4);
  const iterations = clamp(Math.round(numArg(ctx.args, 'iterations') ?? 2), 1, 3);
  const durationMs = clamp(Math.round(numArg(ctx.args, 'duration_ms') ?? 700), 300, 2000);

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  if (!liveTools.has('live_audio_analyze')) {
    throw new ToolError('live_audio_analyze недоступен — переустанови MCP-расширение и перезапусти FL.');
  }
  if (ctx.dryRun) {
    return ok(`DRY auto_mix_critic: жанр=${genre}, цель=${targetLufs} LUFS, циклов=${iterations}, окно=${durationMs}мс.`);
  }

  await registry.tryCall('play', {});
  const reports: string[] = [];
  let firstSnap: Record<string, unknown> | null = null;
  let lastSnap: Record<string, unknown> | null = null;

  for (let it = 1; it <= iterations; it += 1) {
    registry.emitProgress(`Живой критик сведения: замер ${it}/${iterations}…`, it, iterations, 'critic');
    const raw = await registry.call('live_audio_analyze', { duration_ms: durationMs });
    const data = asRecord(parseMaybeJson(raw));
    if (!data || data['ok'] !== true) {
      throw new ToolError(`Не удалось разобрать WASAPI-анализ: ${raw.slice(0, 120)}`);
    }
    if (!firstSnap) firstSnap = data;
    lastSnap = data;
    const tweaks: string[] = [];
    if (data['silent'] === true) {
      reports.push(`Итерация ${it}: тишина на выходе (проверь ▶ в FL Studio).`);
      break;
    }
    const peakDb = Number(data['peak_db'] ?? -6);
    const lufs = Number(data['lufs_approx'] ?? -12);
    const corr = Number(data['correlation'] ?? 1);
    const bands = asRecord(data['bands']) ?? {};
    const subDb = Number(bands['sub_db'] ?? -24);
    const lowMidDb = Number(bands['low_mid_db'] ?? -20);
    const midDb = Number(bands['mid_db'] ?? -18);
    const highDb = Number(bands['high_db'] ?? -22);

    if (peakDb >= -0.3) {
      const drop = round1(Math.max(-3, -1.0 - peakDb));
      await registry.tryCall('set_mixer_tracks_volume_db', { target_tracks: '0', volume_db: String(clamp(drop, -12, 0)) });
      tweaks.push(`Master ${drop} dB (снят клиппинг Peak ${round1(peakDb)} dBFS)`);
    } else if (lufs < targetLufs - 2.0) {
      const boost = round1(Math.min(2.5, (targetLufs - lufs) * 0.5));
      if (liveTools.has('mixer_eq_set')) {
        await registry.tryCall('mixer_eq_set', { target_track: '0', band: 0, gain: round2(clamp(boost * 0.08, -0.5, 0.35)) });
      }
      tweaks.push(`Поднята плотность (LUFS ${round1(lufs)} → цель ${targetLufs})`);
    }
    if (lowMidDb > midDb + 5.5 && lowMidDb > -38 && liveTools.has('mixer_eq_set')) {
      await registry.tryCall('mixer_eq_set', { target_track: '0', band: 1, gain: -0.22 });
      tweaks.push('EQ Master Mid -0.22 (убрана муть 200–500 Гц)');
    }
    if (subDb < midDb - 16 && midDb > -40 && liveTools.has('mixer_eq_set')) {
      await registry.tryCall('mixer_eq_set', { target_track: '15', band: 0, gain: 0.28 });
      tweaks.push('808 Sub +0.28 (поднята опора саба)');
    }
    if (highDb < midDb - 14 && midDb > -40 && liveTools.has('mixer_eq_set')) {
      await registry.tryCall('mixer_eq_set', { target_track: '0', band: 2, gain: 0.18 });
      tweaks.push('Master High +0.18 (добавлен воздух 8+ кГц)');
    }
    if (corr < 0.25 && liveTools.has('mixer_phase_stereo')) {
      await registry.tryCall('mixer_track_advanced', { target_track: '15', stereo_separation: -0.95 });
      tweaks.push(`Моно-сборка низа (фаза ${round2(corr)} была узкой)`);
    }
    reports.push(
      `Итерация ${it}: LUFS=${round1(lufs)}, Peak=${round1(peakDb)} dBFS, Corr=${round2(corr)} → ${tweaks.length ? tweaks.join('; ') : 'баланс в норме'}`,
    );
    if (tweaks.length === 0) break;
  }

  await registry.record('auto_mix_critic', ctx.args, ctx.planId, firstSnap, lastSnap, true);
  return ok(`Живой критик сведения (${genre}, цель ${targetLufs} LUFS):\n${reports.join('\n')}`);
};

handlers['synth_oneshot'] = async (registry, ctx) => {
  const kind = (str(ctx.args, 'kind') ?? '808_spinz') as OneShotKind;
  const note = str(ctx.args, 'note') ?? undefined;
  const bpm = numArg(ctx.args, 'bpm');
  const bars = numArg(ctx.args, 'bars');
  const drive = numArg(ctx.args, 'drive');
  const decay = numArg(ctx.args, 'decay');
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 2026);
  const channelArg = str(ctx.args, 'channel');
  const trackArg = numArg(ctx.args, 'track');

  const roleMap: Record<OneShotKind, { role: RoleName; label: string; track: number; cut: boolean }> = {
    '808_spinz': { role: 'bass', label: 'Spinz 808', track: 15, cut: true },
    '808_dist': { role: 'bass', label: 'Dist 808', track: 15, cut: true },
    cowbell: { role: 'lead', label: 'Memphis Cowbell', track: 16, cut: false },
    kick: { role: 'kick', label: 'Trap Kick', track: 11, cut: true },
    snare: { role: 'snare', label: 'Tight Snare', track: 12, cut: false },
    clap: { role: 'snare', label: 'Wide Clap', track: 12, cut: false },
    hihat: { role: 'hats', label: 'Closed Hat', track: 13, cut: true },
    hihat_open: { role: 'hats', label: 'Open Hat', track: 13, cut: true },
    riser: { role: 'perc', label: 'Sync Riser', track: 14, cut: false },
    sub_drop: { role: 'bass', label: 'Sub Drop', track: 15, cut: true },
    fx_impact: { role: 'perc', label: 'FX Impact', track: 14, cut: false },
  };
  const meta = roleMap[kind];
  const cutItself = ctx.args['cut_itself'] !== undefined ? ctx.args['cut_itself'] === true : meta.cut;

  if (ctx.dryRun) {
    return ok(`DRY synth_oneshot: синтез ${kind}${note ? ` (${note})` : ''} → ${channelArg ?? meta.label} (Insert ${trackArg ?? meta.track}).`);
  }

  const outDir = await registry.synthOutputDir();
  const rendered = await renderOneShotToDisk(
    {
      kind,
      ...(note ? { note } : {}),
      ...(bpm !== null ? { bpm } : {}),
      ...(bars !== null ? { bars } : {}),
      ...(drive !== null ? { drive } : {}),
      ...(decay !== null ? { decay } : {}),
      seed,
    },
    outDir,
  );

  const ch = channelArg
    ? await resolveOrEnsureChannel(registry, channelArg, meta.role, false)
    : (await registry.ensureChannel(meta.role, 'Sampler', meta.label, ROLE_COLOUR[meta.role], trackArg ?? meta.track, false)).channel;
  if (trackArg !== null && ch.track !== trackArg) {
    await registry.tryCall('route_channels_to_mixer', { target_channels: String(ch.index), mixer_track_target: String(trackArg) });
  }

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  let loadInfo = rendered.path;
  if (liveTools.has('fl_load_channel_file')) {
    loadInfo = await registry.tryCall('fl_load_channel_file', {
      file_path: rendered.path,
      target_channel: String(ch.index),
    });
  } else if (liveTools.has('fl_drop_file')) {
    loadInfo = await registry.tryCall('fl_drop_file', { file_path: rendered.path });
  }
  if (cutItself && liveTools.has('channel_cut_itself')) {
    await registry.tryCall('channel_cut_itself', { target_channel: String(ch.index), cut_group: ch.index });
  }
  await registry.record('synth_oneshot', ctx.args, ctx.planId, { channel: ch.name }, { file: rendered.path, kind }, true);
  return ok(
    `DSP-ваншот «${rendered.fileName}» (${rendered.durationSec}с${rendered.pitchHz ? `, ${rendered.pitchHz} Гц` : ''}) сгенерирован и загружен в «${ch.name}» (#${ch.index})${cutItself ? ' [Cut Itself]' : ''}: ${loadInfo}`,
  );
};

async function findAudioUpload(registry: Registry, fileArg: string | null): Promise<UploadRecord> {
  const uploads = registry.uploads();
  await uploads.load();
  if (fileArg) {
    const rec = uploads.find(fileArg);
    if (!rec) throw new ToolError(`Загруженный файл «${fileArg}» не найден.`);
    if (rec.kind !== 'audio') throw new ToolError(`Файл «${rec.name}» имеет тип ${rec.kind}, нужен аудиофайл (.wav).`);
    return rec;
  }
  const latestAudio = uploads.list(30).find((r) => r.kind === 'audio' && r.audio?.roleHint === 'vocal')
    ?? uploads.list(30).find((r) => r.kind === 'audio');
  if (!latestAudio) {
    throw new ToolError('Не найден загруженный аудиофайл — сначала перетащи WAV в чат.');
  }
  return latestAudio;
}

handlers['vocal_to_chords'] = async (registry, ctx) => {
  const fileArg = str(ctx.args, 'file');
  const rec = await findAudioUpload(registry, fileArg);
  const buf = await registry.uploads().readBuffer(rec.id);
  const bpmArg = numArg(ctx.args, 'bpm') ?? rec.audio?.bpmHint;
  const keyArg = str(ctx.args, 'key') ?? rec.audio?.keyHint;
  const analysis = analyzeVocalContour(buf, bpmArg, keyArg);
  if (!analysis) {
    throw new ToolError(`Не удалось разобрать вокальный контур WAV для «${rec.name}» (поддерживается PCM/float .wav).`);
  }

  const maxBars = clamp(Math.round(numArg(ctx.args, 'bars') ?? analysis.totalBars), 4, analysis.totalBars);
  const chordsChannelName = str(ctx.args, 'chords_channel') ?? 'Chords Pad';
  const bassChannelName = str(ctx.args, 'bass_channel') ?? '808';
  const counterChannelName = str(ctx.args, 'counter_channel');
  const barsSlice = analysis.bars.slice(0, maxBars);

  if (ctx.dryRun) {
    return ok(
      `DRY vocal_to_chords «${rec.name}» (${analysis.bpm} BPM, ${analysis.key}, ${maxBars} такт., пауз: ${analysis.phraseGaps.length}): аккорды ${barsSlice.slice(0, 8).map((b) => b.suggestedChord).join(' – ')}.`,
    );
  }

  await registry.call('set_tempo', { bpm: analysis.bpm });
  const chordCh = await resolveOrEnsureChannel(registry, chordsChannelName, 'pad', false);
  const bassCh = await resolveOrEnsureChannel(registry, bassChannelName, 'bass', false);

  const chordNotes: ScriptNote[] = [];
  const bassNotes: ScriptNote[] = [];
  for (let i = 0; i < barsSlice.length; i += 1) {
    const barInfo = barsSlice[i]!;
    const r = 4 * 12 + barInfo.chordRootPc; // oct 4
    const third = r + (barInfo.chordQuality === 'maj' ? 4 : 3);
    const fifth = r + (barInfo.chordQuality === 'dim' ? 6 : 7);
    const barStart = i * 4;
    for (const p of [r, third, fifth]) {
      chordNotes.push({ pitch: p, start: barStart, length: 3.75, velocity: barInfo.isPause ? 86 : 78 });
    }
    const bassRoot = 3 * 12 + barInfo.chordRootPc;
    bassNotes.push({ pitch: bassRoot, start: barStart, length: 1.5, velocity: 118 });
    bassNotes.push({ pitch: bassRoot, start: barStart + 2.5, length: 1.25, velocity: 110 });
  }

  const chordsWritten = await registry.writeNotes(chordCh, chordNotes, 'replace');
  const bassWritten = await registry.writeNotes(bassCh, bassNotes, 'replace');

  let counterSummary = '';
  if (counterChannelName && analysis.phraseGaps.length > 0) {
    const counterCh = await resolveOrEnsureChannel(registry, counterChannelName, 'lead', false);
    const scale = analysis.isMinor ? MINOR_SCALE : MAJOR_SCALE;
    const counterNotes: ScriptNote[] = [];
    for (const gap of analysis.phraseGaps) {
      if (gap.bar > maxBars) continue;
      const barInfo = barsSlice[gap.bar - 1];
      const base = 5 * 12 + (barInfo?.chordRootPc ?? analysis.rootPc);
      const t0 = (gap.bar - 1) * 4 + gap.startBeat;
      const steps = Math.max(1, Math.min(4, Math.floor(gap.durationBeats * 2)));
      for (let k = 0; k < steps; k += 1) {
        const degIdx = (gap.bar + k * 2) % scale.length;
        counterNotes.push({
          pitch: clamp(base + scale[degIdx]!, 60, 88),
          start: round2(t0 + k * 0.5),
          length: 0.42,
          velocity: 96,
        });
      }
    }
    if (counterNotes.length > 0) {
      const cntWritten = await registry.writeNotes(counterCh, counterNotes, 'replace');
      counterSummary = ` Контр-мелодия в паузах вокала → «${counterCh.name}» (${cntWritten} нот в ${analysis.phraseGaps.length} окнах).`;
    }
  }

  await registry.record('vocal_to_chords', ctx.args, ctx.planId, { file: rec.name }, { bpm: analysis.bpm, key: analysis.key, bars: maxBars }, true);
  return ok(
    `Вокал «${rec.name}» разобран (${analysis.bpm} BPM, тональность ${analysis.key}, пауз: ${analysis.phraseGaps.length}):\n` +
      `• Аккорды (${barsSlice.slice(0, 8).map((b) => b.suggestedChord).join(' – ')}${maxBars > 8 ? '…' : ''}) → «${chordCh.name}» (${chordsWritten} нот).\n` +
      `• 808 бас по корням → «${bassCh.name}» (${bassWritten} нот).${counterSummary}`,
  );
};

handlers['reference_clone'] = async (registry, ctx) => {
  const fileArg = str(ctx.args, 'file');
  const rec = await findAudioUpload(registry, fileArg);
  const buf = await registry.uploads().readBuffer(rec.id);
  const bpmOverride = numArg(ctx.args, 'bpm');
  const keyOverride = str(ctx.args, 'key');
  const analysis = analyzeReferenceStructure(buf, bpmOverride ?? rec.audio?.bpmHint, keyOverride ?? rec.audio?.keyHint);
  if (!analysis) {
    throw new ToolError(`Не удалось проанализировать референс «${rec.name}» (поддерживается .wav).`);
  }

  const styleArg = str(ctx.args, 'style') ?? 'trap_dark';
  const seed = Math.round(numArg(ctx.args, 'seed') ?? 2026);
  const applyEq = ctx.args['apply_eq'] !== false;
  const customSections: TrackBuildSectionSpec[] = analysis.sections.map((s) => ({
    name: s.name,
    bars: s.bars,
    kind: s.kind,
  }));

  if (ctx.dryRun) {
    return ok(
      `DRY reference_clone «${rec.name}»: ${analysis.bpm} BPM, ${analysis.key}, ${analysis.totalBars} такт., секций ${customSections.length} (${customSections.map((s) => `${s.name}:${s.bars}`).join(' → ')}).`,
    );
  }

  const out = await runFullTrackBuild(registry, ctx, {
    styleArg,
    bpmArg: analysis.bpm,
    keyArg: analysis.key,
    targetBars: clamp(analysis.totalBars, 32, 96),
    seed,
    withRisers: true,
    withSidechain: true,
    withAutomix: true,
    customSections,
    sourceTool: 'reference_clone',
  });

  const liveTools = new Set(registry.catalog().map((t) => t.name));
  const eqNotes: string[] = [];
  if (applyEq && liveTools.has('mixer_eq_set')) {
    const sp = analysis.spectrum;
    const subTilt = clamp((sp.subDb - sp.midDb + 6) * 0.03, -0.35, 0.35);
    const midTilt = clamp((sp.lowMidDb - sp.midDb) * -0.025, -0.3, 0.25);
    const airTilt = clamp((sp.airDb - sp.midDb + 12) * 0.03, -0.3, 0.35);
    await registry.tryCall('mixer_eq_set', { target_track: '0', band: 0, gain: round2(subTilt) });
    await registry.tryCall('mixer_eq_set', { target_track: '0', band: 1, gain: round2(midTilt) });
    await registry.tryCall('mixer_eq_set', { target_track: '0', band: 2, gain: round2(airTilt) });
    eqNotes.push(`EQ Master подогнан под тон референса (Sub ${round2(subTilt)}, Mid ${round2(midTilt)}, Air ${round2(airTilt)})`);
  }

  return ok(
    [
      `Референс «${rec.name}» деконструирован и собран новый трек (${out.bpm} BPM, ${out.key}, ${out.totalBars} такт.):`,
      `• Структура (${customSections.length}): ${customSections.map((s) => `${s.name}(${s.bars}т)`).join(' → ')}`,
      ...out.logLines,
      ...eqNotes,
    ].join('\n'),
  );
};

handlers['chain_preset'] = async (registry, ctx) => {
  const action = (str(ctx.args, 'action') ?? 'list').toLowerCase();
  const chains = registry.chains();
  await chains.load();

  if (action === 'list') {
    const list = chains.list();
    return ok(
      list.length > 0
        ? `Сохранённые цепочки (${list.length}):\n${list.map((c) => `• ${c.name} [${c.kind}] — FX: ${c.effects.map((e) => e.plugin).join(' + ') || 'нет'}`).join('\n')}`
        : 'Сохранённых цепочек пока нет.',
    );
  }

  const name = str(ctx.args, 'name');
  if (!name) throw new ToolError('Для save/apply/delete укажи name цепочки.');

  if (action === 'delete') {
    if (ctx.dryRun) return ok(`DRY chain_preset delete «${name}».`);
    const removed = await chains.remove(name);
    if (!removed) throw new ToolError(`Цепочка «${name}» не найдена.`);
    return ok(`Цепочка «${name}» удалена.`);
  }

  const targetText = textOrNumArg(ctx.args, 'target') ?? 'Master';
  const session = await registry.session();
  const resolved = resolveMixerTrackTarget(session, targetText);
  if (resolved.trackNum === null) {
    throw new ToolError(`Дорожка микшера для «${targetText}» не найдена.`);
  }
  const trackNum = resolved.trackNum;

  if (action === 'save') {
    const kindRaw = str(ctx.args, 'kind');
    const kind: 'mixer' | 'vocal' | 'master' | 'channel' =
      kindRaw === 'vocal' || kindRaw === 'master' || kindRaw === 'channel'
        ? kindRaw
        : trackNum === 0
          ? 'master'
          : /vocal|vox|голос|вокал/i.test(targetText)
            ? 'vocal'
            : 'mixer';

    const parsedRaw = asRecord(parseMaybeJson(session.raw));
    const rawTracks = Array.isArray(parsedRaw?.['active_mixer_tracks']) ? parsedRaw['active_mixer_tracks'] : [];
    const trackMeta = session.tracks.find((t) => t.number === trackNum);
    const fxRawList: Array<{ slot: number; name: string }> = [];
    for (const tr of rawTracks) {
      const trRec = asRecord(tr);
      if (Number(trRec?.['index'] ?? trRec?.['track'] ?? -1) === trackNum && Array.isArray(trRec?.['effect_plugins'])) {
        for (const fx of trRec['effect_plugins']) {
          const fxRec = asRecord(fx);
          const fxName = typeof fxRec?.['name'] === 'string' ? fxRec['name'].trim() : '';
          const slot = Number(fxRec?.['slot'] ?? 0);
          if (fxName && slot >= 1 && slot <= 10) fxRawList.push({ slot, name: fxName });
        }
      }
    }
    if (ctx.dryRun) {
      return ok(`DRY chain_preset save «${name}» (${kind}) с Insert ${trackNum}: ${fxRawList.map((f) => f.name).join(' + ') || 'нет эффектов'}.`);
    }

    const savedEffects: SavedChainEffect[] = [];
    for (const fx of fxRawList.slice(0, 10)) {
      const paramsMap: Record<string, number> = {};
      const pListRaw = await registry.tryCall('get_plugin_parameter_list', { target: String(trackNum), slot_number: fx.slot });
      const params = parseParameterList(pListRaw);
      for (const p of params.slice(0, 16)) {
        if (p.value !== undefined) paramsMap[p.name] = p.value;
      }
      savedEffects.push({
        plugin: fx.name,
        slot: fx.slot,
        ...(Object.keys(paramsMap).length > 0 ? { params: paramsMap } : {}),
      });
    }
    const saved = await chains.save({
      name,
      kind,
      ...(trackMeta?.volumeDb !== null && trackMeta?.volumeDb !== undefined ? { volumeDb: trackMeta.volumeDb } : {}),
      ...(trackMeta?.pan !== null && trackMeta?.pan !== undefined ? { pan: trackMeta.pan } : {}),
      effects: savedEffects,
    });
    return ok(
      `Цепочка «${saved.name}» [${saved.kind}] сохранена (Insert ${trackNum}): ${saved.effects.map((e) => `${e.plugin} [сл.${e.slot}]`).join(', ') || 'пустые слоты, только громкость/пан'}.`,
    );
  }

  // apply
  const found = chains.get(name);
  if (!found) throw new ToolError(`Цепочка «${name}» не найдена.`);
  if (ctx.dryRun) {
    return ok(`DRY chain_preset apply «${found.name}» → дорожка ${trackNum === 0 ? 'Master' : `Insert ${trackNum}`} (${found.effects.length} FX).`);
  }
  const inv = await registry.inventory();
  const appliedFx: string[] = [];
  for (const fx of found.effects) {
    const matched = findPluginInInventory(fx.plugin, inv.effects)?.name ?? chooseEffect(fx.plugin, inv);
    if (!matched) continue;
    await registry.tryCall('add_effect', { plugin: matched, target_tracks: String(trackNum), slot_number: fx.slot });
    if (fx.params && Object.keys(fx.params).length > 0) {
      const pListRaw = await registry.tryCall('get_plugin_parameter_list', { target: String(trackNum), slot_number: fx.slot });
      const parsedParams = parseParameterList(pListRaw);
      for (const [pName, pVal] of Object.entries(fx.params)) {
        const hit = matchPluginParam(parsedParams, pName);
        if (hit && Number.isFinite(pVal)) {
          await registry.tryCall('set_plugin_parameter_value', {
            target: String(trackNum),
            param_identifier: hit.id,
            value: clamp(pVal, 0, 1),
            slot_number: fx.slot,
          });
        }
      }
    }
    appliedFx.push(`${matched} [сл.${fx.slot}]`);
  }
  if (found.volumeDb !== undefined) {
    await registry.tryCall('set_mixer_tracks_volume_db', {
      target_tracks: String(trackNum),
      volume_db: String(clamp(found.volumeDb, MIXER_AUDIO_FLOOR_DB, MIXER_AUDIO_CEIL_DB)),
    });
  }
  if (found.pan !== undefined) {
    await registry.tryCall('set_mixer_tracks_pan', {
      target_tracks: String(trackNum),
      pan: String(clamp(found.pan, -1, 1)),
    });
  }
  await registry.record('chain_preset', ctx.args, ctx.planId, { trackNum }, { chain: found.name, appliedFx }, true);
  return ok(`Цепочка «${found.name}» применена на ${trackNum === 0 ? 'Master' : `Insert ${trackNum}`}: ${appliedFx.join(', ') || 'громкость/пан обновлены'}.`);
};
