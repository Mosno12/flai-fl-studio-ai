import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StyleProfile } from '../../../shared/protocol.ts';
import { planScaffold } from './generator.ts';

export { planScaffold };
export type { Scaffold } from '../../../shared/protocol.ts';

/** FL stock plugins a profile insert chain may name. */
export const KNOWN_PLUGINS = [
  'Sampler',
  '3xOsc',
  'Sytrus',
  'FLEX',
  'GMS',
  'Fruity Parametric EQ 2',
  'Fruity Compressor',
  'Fruity Soft Clipper',
  'Fruity Limiter',
  'Fruity Reverb 2',
  'Fruity Delay 3',
  'Fruity Balance',
  'Maximus',
] as const;

export const PROFILE_FIELDS = [
  'id',
  'bpm',
  'swing',
  'keys',
  'sections',
  'drums',
  'bass',
  'harmony',
  'mix',
  'chains',
  'rules',
] as const;

const ID_RE = /^[a-z][a-z0-9_]*$/;
const KEY_RE = /^[A-G](#|b)?m?$/;

export class StyleValidationError extends Error {
  constructor(file: string, path: string, detail: string) {
    super(`${file}: ${path}: ${detail}`);
    this.name = 'StyleValidationError';
  }
}

export interface StyleTweaks {
  bpm?: number;
  key?: string;
  harder?: boolean;
  softer?: boolean;
  more_air?: boolean;
  darker?: boolean;
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(file: string, path: string, detail: string): never {
  throw new StyleValidationError(file, path, detail);
}

function text(file: string, path: string, value: unknown): string {
  if (typeof value !== 'string') fail(file, path, 'must be a string');
  if (value.trim().length === 0) fail(file, path, 'must be non-empty');
  return value;
}

function pair(file: string, path: string, value: unknown, lo: number, hi: number): [number, number] {
  if (!Array.isArray(value)) fail(file, path, 'must be an array');
  if (value.length !== 2) fail(file, path, 'must have exactly 2 items');
  const a = value[0];
  const b = value[1];
  for (const [i, n] of [a, b].entries()) {
    if (typeof n !== 'number' || !Number.isFinite(n)) fail(file, `${path}/${i}`, 'must be a finite number');
    if (n < lo || n > hi) fail(file, `${path}/${i}`, `must be within ${lo}..${hi}`);
  }
  if (a > b) fail(file, path, 'must be ordered ascending');
  return [a, b];
}

/** Validate one raw profile; returns a normalized StyleProfile (name derived from id). */
export function validateProfile(raw: unknown, file = '<inline>'): StyleProfile {
  if (!isRec(raw)) fail(file, '$', 'must be an object');
  for (const key of Object.keys(raw)) {
    if (key !== 'name' && !(PROFILE_FIELDS as readonly string[]).includes(key)) fail(file, key, 'unknown field');
  }
  for (const field of PROFILE_FIELDS) {
    if (!(field in raw)) fail(file, field, 'missing required field');
  }

  const id = text(file, 'id', raw['id']);
  if (!ID_RE.test(id)) fail(file, 'id', 'must match ^[a-z][a-z0-9_]*$');

  const bpm = pair(file, 'bpm', raw['bpm'], 40, 300);
  const swing = pair(file, 'swing', raw['swing'], 50, 75);

  if (!Array.isArray(raw['keys']) || raw['keys'].length === 0) fail(file, 'keys', 'must be a non-empty array');
  const keys = raw['keys'].map((k, i) => {
    const value = text(file, `keys/${i}`, k);
    if (!KEY_RE.test(value)) fail(file, `keys/${i}`, 'must be a note name such as C, F# or Am');
    return value;
  });

  if (!Array.isArray(raw['sections']) || raw['sections'].length === 0) fail(file, 'sections', 'must be a non-empty array');
  const sections = raw['sections'].map((s, i) => {
    const path = `sections/${i}`;
    if (!Array.isArray(s) || s.length !== 2) fail(file, path, 'must be [name, bars]');
    const name = text(file, `${path}/0`, s[0]);
    const bars = s[1];
    if (typeof bars !== 'number' || !Number.isInteger(bars)) fail(file, `${path}/1`, 'must be an integer');
    if (bars < 1 || bars > 64) fail(file, `${path}/1`, 'must be within 1..64');
    return [name, bars] as [string, number];
  });

  const drumsRaw = raw['drums'];
  if (!isRec(drumsRaw)) fail(file, 'drums', 'must be an object');
  for (const key of Object.keys(drumsRaw)) {
    if (!['kick', 'snare', 'hats', 'perc'].includes(key)) fail(file, `drums/${key}`, 'unknown field');
  }
  const drums = {
    kick: text(file, 'drums/kick', drumsRaw['kick']),
    snare: text(file, 'drums/snare', drumsRaw['snare']),
    hats: text(file, 'drums/hats', drumsRaw['hats']),
    perc: text(file, 'drums/perc', drumsRaw['perc']),
  };

  const bass = text(file, 'bass', raw['bass']);
  const harmony = text(file, 'harmony', raw['harmony']);

  const mixRaw = raw['mix'];
  if (!isRec(mixRaw)) fail(file, 'mix', 'must be an object');
  const mix: Record<string, number> = {};
  for (const [key, value] of Object.entries(mixRaw)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(file, `mix/${key}`, 'must be a finite number');
    if (value < -60 || value > 6) fail(file, `mix/${key}`, 'must be within -60..6 dB');
    mix[key] = value;
  }

  const chainsRaw = raw['chains'];
  if (!isRec(chainsRaw)) fail(file, 'chains', 'must be an object');
  const known = new Set<string>(KNOWN_PLUGINS);
  const chains: Record<string, string[]> = {};
  for (const [role, chain] of Object.entries(chainsRaw)) {
    if (!Array.isArray(chain)) fail(file, `chains/${role}`, 'must be an array of plugin names');
    chains[role] = chain.map((plugin, i) => {
      const value = text(file, `chains/${role}/${i}`, plugin);
      if (!known.has(value)) fail(file, `chains/${role}/${i}`, `unknown plugin "${value}"`);
      return value;
    });
  }

  if (!Array.isArray(raw['rules']) || raw['rules'].length === 0) fail(file, 'rules', 'must be a non-empty array');
  const rules = raw['rules'].map((r, i) => text(file, `rules/${i}`, r));

  return {
    id,
    name: id.replace(/_/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase()),
    bpm,
    swing,
    keys,
    sections,
    drums,
    bass,
    harmony,
    mix,
    chains,
    rules,
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function clampBpm(value: number): number {
  return Math.min(300, Math.max(40, Math.round(value)));
}

function displayName(id: string): string {
  return id.replace(/_/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

function pushRule(profile: StyleProfile, rule: string): void {
  if (!profile.rules.includes(rule)) profile.rules.push(rule);
}

function shiftMix(profile: StyleProfile, role: string, delta: number): void {
  const base = profile.mix[role] ?? -12;
  profile.mix[role] = Math.min(6, Math.max(-60, Math.round((base + delta) * 10) / 10));
}

export class StyleStore {
  private readonly profiles: Map<string, StyleProfile>;

  constructor(profiles: Iterable<StyleProfile>) {
    this.profiles = new Map();
    for (const profile of profiles) {
      if (this.profiles.has(profile.id)) throw new StyleValidationError(profile.id, 'id', 'duplicate style id');
      this.profiles.set(profile.id, clone(profile));
    }
  }

  get(id: string): StyleProfile {
    const profile = this.profiles.get(id);
    if (!profile) throw new Error(`unknown style "${id}"`);
    return clone(profile);
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  list(): StyleProfile[] {
    return [...this.profiles.values()].sort((a, b) => a.id.localeCompare(b.id)).map(clone);
  }

  validate(raw: unknown): StyleProfile {
    return validateProfile(raw);
  }

  /**
   * Clone a profile and apply human tweaks:
   * harder +4 BPM / +1.5 dB drums / +1 dB hats+lead (brighter);
   * softer -4 BPM / -1.5 dB drums / -1 dB hats+lead;
   * more_air +1.5 dB hats+pad and a short-reverb rule;
   * darker -1.5 dB hats+pad+lead. All numbers are clamped.
   */
  cloneWithTweaks(id: string, tweaks: StyleTweaks): StyleProfile {
    const profile = this.get(id);
    if (tweaks.bpm !== undefined) {
      if (!Number.isFinite(tweaks.bpm)) throw new Error('tweaks.bpm must be finite');
      const width = profile.bpm[1] - profile.bpm[0];
      const lo = clampBpm(tweaks.bpm - width / 2);
      profile.bpm = [lo, clampBpm(lo + width)];
    }
    if (tweaks.key !== undefined) {
      if (!KEY_RE.test(tweaks.key)) throw new Error(`invalid key "${tweaks.key}"`);
      profile.keys = [tweaks.key];
    }

    const harder = Boolean(tweaks.harder) && !tweaks.softer;
    const softer = Boolean(tweaks.softer) && !tweaks.harder;
    if (harder || softer) {
      const drift = harder ? 4 : -4;
      profile.bpm = [clampBpm(profile.bpm[0] + drift), clampBpm(profile.bpm[1] + drift)];
      if (profile.bpm[0] > profile.bpm[1]) profile.bpm = [profile.bpm[1], profile.bpm[0]];
      for (const role of ['kick', 'snare', 'hats', 'perc']) shiftMix(profile, role, harder ? 1.5 : -1.5);
      for (const role of ['hats', 'lead']) shiftMix(profile, role, harder ? 1 : -1);
    }
    if (tweaks.more_air) {
      shiftMix(profile, 'hats', 1.5);
      shiftMix(profile, 'pad', 1.5);
      pushRule(profile, 'воздух: короткий реверб на хэтах и пэде (≤1.2 c)');
    }
    if (tweaks.darker) {
      for (const role of ['hats', 'pad', 'lead']) shiftMix(profile, role, -1.5);
      pushRule(profile, 'темнее: приглушить хэты, пэд и лид');
    }

    profile.name = displayName(profile.id);
    return validateProfile(profile, id);
  }
}

const STYLE_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['rage', /\b(rage|yeat|playboi\s*carti|carti|opium|ken\s*carson|destroy\s*lonely|hyperpop|og\s*buda)\b|рейдж|опиум|гиперпоп/i],
  ['phonk', /\b(phonk|memphis|cowbell|kordhell|ghostface)\b|фонк|мемфис|каубелл/i],
  ['pluggnb', /\b(pluggnb|plugg|summrs|autumn|kankan)\b|плагг|плагнб|(?<![а-яё])плаг(?![а-яё])/i],
  ['detroit', /\b(detroit|babytron|peezy|scam\s*rap)\b|детройт/i],
  ['lofi', /\b(lo-?fi|chillhop|chill|study\s*beats)\b|лоу-?фай|чилл/i],
  ['techno', /\b(techno|rave|acid|industrial)\b|техно|рейв/i],
  ['drill', /\b(drill|uk\s*drill|ny\s*drill|pop\s*smoke|central\s*cee)\b|дрилл/i],
  ['boom_bap', /\b(boom[\s-]?bap|old[\s-]?school|90s|hip[\s-]?hop|wu[\s-]?tang|nas)\b|бум[\s-]?бэп|олдскул/i],
  ['house', /\b(house|deep\s*house|tech\s*house|edm|club)\b|хаус|дип[\s-]?хаус|клуб/i],
  ['trap_dark', /\b(trap|dark\s*trap|rap|metro\s*boomin|21\s*savage|future|travis)\b|трэп|рэп|реп|т[её]мн|808|басс/i],
];

/** Match user prompt (genre, mood, or artist reference) to an available styleId. */
export function matchStyleIntent(text: string, store: StyleStore): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const [id, pattern] of STYLE_PATTERNS) {
    if (store.has(id) && pattern.test(trimmed)) return id;
  }
  const lower = trimmed.toLowerCase();
  for (const profile of store.list()) {
    if (lower.includes(profile.id.toLowerCase()) || lower.includes(profile.name.toLowerCase())) {
      return profile.id;
    }
  }
  return null;
}

/** Load and validate every profile in a directory; throws on the first bad file. */
export function loadStyles(dir: string): StyleStore {
  const schemaFile = join(dir, '_schema.json');
  if (existsSync(schemaFile)) {
    const schema = JSON.parse(readFileSync(schemaFile, 'utf8')) as Rec;
    if (schema['$schema'] !== 'https://json-schema.org/draft/2020-12/schema') {
      throw new Error(`${schemaFile}: $: must be a JSON Schema draft 2020-12 document`);
    }
    const required = Array.isArray(schema['required']) ? [...schema['required']].sort() : [];
    const expected = [...PROFILE_FIELDS].sort();
    if (JSON.stringify(required) !== JSON.stringify(expected)) {
      throw new Error(`${schemaFile}: required: must list exactly ${expected.join(', ')}`);
    }
  }

  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== '_schema.json')
    .sort();
  if (files.length === 0) throw new Error(`${dir}: no style profiles`);

  const profiles: StyleProfile[] = [];
  const seen = new Set<string>();
  for (const name of files) {
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new StyleValidationError(file, '$', `invalid JSON: ${(error as Error).message}`);
    }
    const profile = validateProfile(raw, file);
    if (seen.has(profile.id)) throw new StyleValidationError(file, 'id', `duplicate style id "${profile.id}"`);
    seen.add(profile.id);
    profiles.push(profile);
  }
  return new StyleStore(profiles);
}
