// Pure-TS indexer & scorer for FL Studio stock Packs, user drum kits, and .fst generator presets.
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, relative, sep } from 'node:path';

export interface SampleEntry {
  name: string;
  path: string;
  ext: string;
  folder: string;
  isCustom: boolean;
}

export interface PresetEntry {
  name: string;
  path: string;
  plugin: string;
  folder: string;
  isCustom: boolean;
}

export interface SampleLibrary {
  samples: SampleEntry[];
  presets: PresetEntry[];
  scannedRoots: string[];
  scannedAt: number;
}

const SAMPLE_EXTS = new Set(['.wav', '.mp3', '.flac', '.ogg']);
const MAX_FILES_TOTAL = 8_000;
const MAX_DEPTH = 5;

const DEFAULT_FL_ROOT = 'C:\\Program Files\\Image-Line\\FL Studio 2026';

const ROLE_TOKENS: Record<string, readonly string[]> = {
  kick: ['kick', 'bd', 'bassdrum', 'punch', 'thump'],
  '808': ['808', 'sub', 'spinz', 'zay', 'glide', 'boomy'],
  bass: ['808', 'bass', 'sub', 'reese', 'moog'],
  snare: ['snare', 'sd', 'rim', 'crack'],
  clap: ['clap', 'cp'],
  hat: ['hat', 'hihat', 'hi-hat', 'hh', 'closed'],
  open_hat: ['open', 'oh', 'openhat', 'cymbal', 'ride'],
  perc: ['perc', 'shaker', 'conga', 'bongo', 'rim', 'chant', 'vox'],
  cowbell: ['cowbell', 'bell', 'memphis', '808 cowbell'],
  riser: ['riser', 'sweep', 'uplifter', 'downlifter', 'build', 'transition', 'whoosh'],
  impact: ['impact', 'hit', 'boom', 'subdrop', 'drop'],
  crash: ['crash', 'cymbal', 'splash'],
  fx: ['fx', 'riser', 'sweep', 'impact', 'crash', 'vox', 'siren'],
};

const GENRE_TOKENS: Record<string, readonly string[]> = {
  phonk: ['phonk', 'memphis', 'cowbell', '808', 'trap', 'dark', 'dirty', 'tape', 'drift'],
  trap: ['trap', '808', 'metro', 'atl', 'dark', 'hard', 'spinz', 'luger'],
  trap_dark: ['trap', '808', 'dark', 'hard', 'spinz', 'bell'],
  rage: ['rage', 'synth', 'saw', 'super', 'hyper', '808', 'clip', 'yeat', 'carti'],
  drill: ['drill', 'uk', 'ny', '808', 'glide', 'slide', 'counter', 'snare'],
  boom_bap: ['boom', 'bap', 'vinyl', 'break', 'acoustic', 'jazz', 'dusty', 'mpc', '90s'],
  house: ['house', 'club', 'edm', '909', 'deep', 'tech'],
  techno: ['techno', '909', 'industrial', 'acid', 'rave', 'rumble'],
  lofi: ['lofi', 'lo-fi', 'chill', 'vinyl', 'soft', 'dusty', 'fender', 'rhodes'],
  pluggnb: ['plugg', 'bell', 'zay', 'chill', 'pad', 'keys'],
  detroit: ['detroit', 'piano', 'bells', '808', 'punch'],
};

function defaultFlRoot(override?: string): string {
  return override?.trim() || process.env.FLAI_FL_ROOT?.trim() || DEFAULT_FL_ROOT;
}

function userAudioDir(): string {
  return join(homedir(), 'Documents', 'Image-Line', 'FL Studio', 'Audio');
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9а-яё]+/i)
    .filter((t) => t.length >= 2);
}

async function walkRoot(
  rootDir: string,
  opts: { isCustom: boolean; kind: 'samples' | 'presets' | 'both'; presetRoot?: string },
  state: { samples: SampleEntry[]; presets: PresetEntry[]; total: number },
  depth = 0,
): Promise<void> {
  if (depth > MAX_DEPTH || state.total >= MAX_FILES_TOTAL) return;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.total >= MAX_FILES_TOTAL) break;
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkRoot(fullPath, opts, state, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    const folder = basename(rootDir);
    if ((opts.kind === 'samples' || opts.kind === 'both') && SAMPLE_EXTS.has(ext)) {
      state.samples.push({
        name: entry.name.slice(0, entry.name.length - ext.length),
        path: fullPath,
        ext,
        folder,
        isCustom: opts.isCustom,
      });
      state.total += 1;
      continue;
    }
    if ((opts.kind === 'presets' || opts.kind === 'both') && ext === '.fst') {
      let plugin = folder;
      if (opts.presetRoot) {
        const rel = relative(opts.presetRoot, fullPath);
        const firstSeg = rel.split(sep)[0];
        if (firstSeg && firstSeg !== entry.name) plugin = firstSeg;
      }
      state.presets.push({
        name: entry.name.slice(0, entry.name.length - ext.length),
        path: fullPath,
        plugin,
        folder,
        isCustom: opts.isCustom,
      });
      state.total += 1;
    }
  }
}

/**
 * Scan user drum-kit folders + FL Studio stock Packs and Generator .fst presets.
 */
export async function scanSampleLibrary(
  extraDirs: string[] = [],
  flRootOverride?: string,
): Promise<SampleLibrary> {
  const flRoot = defaultFlRoot(flRootOverride);
  const state = { samples: [] as SampleEntry[], presets: [] as PresetEntry[], total: 0 };
  const scannedRoots: string[] = [];

  for (const rawDir of extraDirs) {
    const dir = rawDir.trim();
    if (!dir) continue;
    scannedRoots.push(dir);
    await walkRoot(dir, { isCustom: true, kind: 'both', presetRoot: dir }, state);
  }

  const userAudio = userAudioDir();
  scannedRoots.push(userAudio);
  await walkRoot(userAudio, { isCustom: true, kind: 'samples' }, state);

  const packFolders = ['Drums', 'Drums (ModeAudio)', 'Legacy', 'Risers', 'SFX', 'Instruments'];
  for (const sub of packFolders) {
    const dir = join(flRoot, 'Data', 'Patches', 'Packs', sub);
    scannedRoots.push(dir);
    await walkRoot(dir, { isCustom: false, kind: 'samples' }, state);
  }

  const presetRoot = join(flRoot, 'Data', 'Patches', 'Plugin presets', 'Generators');
  scannedRoots.push(presetRoot);
  await walkRoot(presetRoot, { isCustom: false, kind: 'presets', presetRoot }, state);

  return {
    samples: state.samples,
    presets: state.presets,
    scannedRoots,
    scannedAt: Date.now(),
  };
}

export function findBestSample(
  lib: SampleLibrary,
  opts: { query?: string; role?: string; genre?: string },
): SampleEntry | null {
  if (lib.samples.length === 0) return null;
  const queryTokens = opts.query ? tokenize(opts.query) : [];
  const roleKey = opts.role?.trim().toLowerCase() ?? '';
  const roleTokens = roleKey ? (ROLE_TOKENS[roleKey] ?? tokenize(roleKey)) : [];
  const genreKey = opts.genre?.trim().toLowerCase() ?? '';
  const genreTokens = genreKey ? (GENRE_TOKENS[genreKey] ?? tokenize(genreKey)) : [];

  let best: { entry: SampleEntry; score: number } | null = null;
  for (const entry of lib.samples) {
    const hay = `${entry.folder} ${entry.name}`.toLowerCase();
    let score = 0;

    for (const tok of queryTokens) {
      if (entry.name.toLowerCase().includes(tok)) score += 32;
      else if (hay.includes(tok)) score += 18;
    }
    for (const [i, tok] of roleTokens.entries()) {
      if (entry.name.toLowerCase().includes(tok)) score += 26 - Math.min(10, i * 2);
      else if (hay.includes(tok)) score += 14;
    }
    // Penalize wrong drum category when requesting a specific role
    if (roleKey === 'kick' && /\b(hat|hh|snare|clap|loop)\b/.test(hay)) score -= 20;
    if ((roleKey === '808' || roleKey === 'bass') && /\b(hat|hh|clap|snare|riser)\b/.test(hay)) score -= 20;
    if (roleKey === 'snare' && /\b(hat|hh|kick)\b/.test(hay)) score -= 12;
    if ((roleKey === 'hat' || roleKey === 'open_hat') && /\b(kick|808|sub)\b/.test(hay)) score -= 18;
    if (roleKey === 'hat' && /\bopen\b/.test(hay)) score -= 6;
    if (roleKey === 'open_hat' && /\bclosed\b/.test(hay)) score -= 8;
    if (/\bloop\b/.test(hay) && roleKey && !['fx', 'riser'].includes(roleKey)) score -= 6;

    for (const tok of genreTokens) {
      if (hay.includes(tok)) score += 8;
    }
    if (score > 0 && entry.isCustom) score += 25;
    if (score > 0 && entry.ext === '.wav') score += 2;

    if (
      score > 0 &&
      (!best || score > best.score || (score === best.score && entry.name.length < best.entry.name.length))
    ) {
      best = { entry, score };
    }
  }
  return best?.entry ?? null;
}

const PRESET_ROLE_TOKENS: Record<string, readonly string[]> = {
  lead: ['lead', 'saw', 'super', 'bell', 'cowbell', 'pluck', 'synth', 'arp'],
  pad: ['pad', 'atmo', 'strings', 'dark', 'warm', 'ambient', 'choir'],
  bass: ['808', 'bass', 'sub', 'reese', 'moog', 'acid'],
  '808': ['808', 'sub', 'bass'],
  keys: ['piano', 'keys', 'ep', 'rhodes', 'organ'],
  pluck: ['pluck', 'bell', 'harp', 'kalimba', 'guitar'],
};

export function findBestPreset(
  lib: SampleLibrary,
  opts: { plugin?: string; query?: string; role?: string; genre?: string },
): PresetEntry | null {
  if (lib.presets.length === 0) return null;
  const pluginWanted = opts.plugin?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';
  const queryTokens = opts.query ? tokenize(opts.query) : [];
  const roleKey = opts.role?.trim().toLowerCase() ?? '';
  const roleTokens = roleKey ? (PRESET_ROLE_TOKENS[roleKey] ?? tokenize(roleKey)) : [];
  const genreKey = opts.genre?.trim().toLowerCase() ?? '';
  const genreTokens = genreKey ? (GENRE_TOKENS[genreKey] ?? tokenize(genreKey)) : [];

  let best: { entry: PresetEntry; score: number } | null = null;
  for (const entry of lib.presets) {
    const plugNorm = entry.plugin.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (pluginWanted && plugNorm !== pluginWanted && !plugNorm.includes(pluginWanted) && !pluginWanted.includes(plugNorm)) {
      continue;
    }
    const hay = `${entry.folder} ${entry.name}`.toLowerCase();
    let score = pluginWanted ? 20 : 1;

    for (const tok of queryTokens) {
      if (entry.name.toLowerCase().includes(tok)) score += 35;
      else if (hay.includes(tok)) score += 20;
    }
    for (const [i, tok] of roleTokens.entries()) {
      if (entry.name.toLowerCase().includes(tok)) score += 22 - Math.min(10, i * 2);
      else if (hay.includes(tok)) score += 12;
    }
    for (const tok of genreTokens) {
      if (hay.includes(tok)) score += 8;
    }
    if (/default|init|empty/i.test(entry.name)) score -= 10;
    if (entry.isCustom) score += 15;

    if (!best || score > best.score || (score === best.score && entry.name.length < best.entry.name.length)) {
      best = { entry, score };
    }
  }
  return best?.entry ?? null;
}
