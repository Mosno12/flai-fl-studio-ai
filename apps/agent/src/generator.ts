import type { Scaffold, StyleNote, StyleProfile } from '../../../shared/protocol.ts';

/** Lowest/highest allowed MIDI pitch (C1..C7). */
export const MIN_PITCH = 24;
export const MAX_PITCH = 96;
const STEPS_PER_BAR = 16;
const MAX_BARS = 128;

const ROLE_ORDER = ['kick', 'snare', 'hats', 'perc', 'bass', 'lead', 'pad'] as const;
type Role = (typeof ROLE_ORDER)[number];

const PLUGIN_BY_ROLE: Record<Role, string> = {
  kick: 'Sampler',
  snare: 'Sampler',
  hats: 'Sampler',
  perc: 'Sampler',
  bass: 'Sampler',
  lead: 'FLEX',
  pad: 'Sytrus',
};

const COLOUR_BY_ROLE: Record<Role, string> = {
  kick: '#e05252',
  snare: '#e08952',
  hats: '#d8c452',
  perc: '#8fbf5a',
  bass: '#7a6fe0',
  lead: '#4aa8d8',
  pad: '#9b6fc4',
};

const NOTE_OFFSET: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const MINOR = [0, 2, 3, 5, 7, 8, 10] as const;

const PROGRESSIONS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 5, 3, 6], // i - VI - iv - VII
  [0, 3, 5, 4], // i - iv - VI - v
  [0, 6, 5, 4], // i - VII - VI - v
  [0, 2, 5, 3], // i - III - VI - iv
  [0, 4, 5, 6], // i - v - VI - VII
  [0, 5, 2, 6], // i - VI - III - VII
];

const LEAD_RHYTHMS: ReadonlyArray<readonly number[]> = [
  [0, 3, 6, 10, 12],
  [0, 2, 5, 8, 11, 14],
  [0, 4, 7, 10, 13],
  [1, 4, 8, 11, 14],
  [0, 3, 8, 10, 12],
  [0, 2, 6, 8, 12, 14],
];

function pick<T>(items: readonly T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)] ?? items[0]!;
}

function kickPoolFor(id: string): ReadonlyArray<readonly number[]> {
  if (id === 'house' || id === 'techno') return [[0, 4, 8, 12], [0, 4, 8, 12, 14]];
  if (id === 'drill') return [[0, 6, 11], [0, 3, 10, 14], [0, 6, 10, 13]];
  if (id === 'boom_bap' || id === 'lofi') return [[0, 7, 10], [0, 2, 7, 10], [0, 6, 8, 11], [0, 7, 9, 14]];
  if (id === 'detroit') return [[0, 3, 6, 10, 14], [0, 4, 7, 10, 13], [0, 2, 7, 10]];
  return [[0, 6, 10], [0, 3, 10, 14], [0, 6, 12], [0, 7, 10, 13]];
}

function snarePoolFor(id: string): ReadonlyArray<readonly number[]> {
  if (id === 'house' || id === 'techno' || id === 'boom_bap' || id === 'lofi') return [[4, 12]];
  if (id === 'detroit') return [[4, 12], [4, 12, 15]];
  if (id === 'drill') return [[8, 14], [8, 11], [6, 12]];
  return [[8], [8, 15], [8, 14]];
}

interface Note { pitch: number; start: number; length: number; velocity: number }

/** mulberry32: tiny deterministic 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function keyRoot(key: string): number {
  const letter = key[0] ?? 'C';
  const accidental = key[1] === '#' ? 1 : key[1] === 'b' ? -1 : 0;
  return (NOTE_OFFSET[letter] ?? 0) + accidental;
}

/**
 * Swing is baked into offbeat 16ths: each odd step is delayed by up to 0.05
 * of a 16th (52..60 swing), so the grid stays human without a groove plugin.
 */
function swingDelay(profile: StyleProfile): number {
  const mid = (profile.swing[0] + profile.swing[1]) / 2;
  return ((mid - 50) / 100) * 0.5;
}

function note(pitch: number, start: number, length: number, velocity: number): Note {
  return {
    pitch: Math.round(clamp(pitch, MIN_PITCH, MAX_PITCH)),
    start,
    length: Math.max(1, length),
    velocity: Math.round(clamp(velocity, 1, 127)),
  };
}

/** Section pattern for one channel. */
function buildSection(
  profile: StyleProfile,
  name: string,
  bars: number,
  rng: () => number,
  root: number,
  swing: number,
): Map<Role, Note[]> {
  const out = new Map<Role, Note[]>();
  const starts = new Map<Role, Set<number>>();
  const add = (role: Role, n: Note): void => {
    const start = n.start % 2 === 1 ? n.start + swing : n.start;
    const seen = starts.get(role) ?? new Set<number>();
    if (seen.has(start)) return;
    seen.add(start);
    starts.set(role, seen);
    const list = out.get(role);
    if (list) list.push({ ...n, start });
    else out.set(role, [{ ...n, start }]);
  };
  const rnd = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

  const progression = pick(PROGRESSIONS, rng);
  const kickPattern = pick(kickPoolFor(profile.id), rng);
  const kickAlt = pick(kickPoolFor(profile.id), rng);
  const snarePattern = pick(snarePoolFor(profile.id), rng);
  const leadRhythmA = pick(LEAD_RHYTHMS, rng);
  const leadRhythmB = pick(LEAD_RHYTHMS, rng);
  const contour = Math.floor(rng() * 4); // 0: arch, 1: arp, 2: step-down, 3: call-response
  const leadOctaveOffset = rng() < 0.35 ? 36 : 24;

  const kickSteps = new Set<number>();
  const lastBar = bars - 1;
  for (let bar = 0; bar < bars; bar += 1) {
    const base = bar * STEPS_PER_BAR;
    const pat = bar % 2 === 1 && rng() < 0.45 ? kickAlt : kickPattern;
    for (const step of pat) {
      kickSteps.add(base + step);
      add('kick', note(36, base + step, 1, rnd(102, 125)));
    }
    if (bar === lastBar && profile.id !== 'house') {
      const fillSteps = profile.id === 'drill' ? [12, 15] : [13, 15];
      for (const step of fillSteps) {
        if (!kickSteps.has(base + step)) {
          kickSteps.add(base + step);
          add('kick', note(36, base + step, 1, rnd(88, 108)));
        }
      }
    }
  }

  const snareRule = profile.drums.snare;
  const snareOffset = snareRule.includes('offset') ? 1 : 0;
  const ghost = snareRule.includes('ghost');
  for (let bar = 0; bar < bars; bar += 1) {
    const base = bar * STEPS_PER_BAR;
    for (const step of snarePattern) {
      const s = clamp(step + snareOffset, 0, STEPS_PER_BAR - 1);
      add('snare', note(38, base + s, 1, rnd(98, 120)));
    }
    if (ghost) {
      for (const g of [7, 15]) {
        if (!snarePattern.includes(g)) add('snare', note(38, base + g, 1, rnd(46, 64)));
      }
    }
  }

  const hatsRule = profile.drums.hats;
  const isFourFloor = profile.id === 'house' || profile.id === 'techno';
  const hatStep = hatsRule.startsWith('8ths') || isFourFloor ? 2 : 1;
  const rollBarBeat = rnd(1, 3) * 4;
  for (let bar = 0; bar < bars; bar += 1) {
    const base = bar * STEPS_PER_BAR;
    for (let step = 0; step < STEPS_PER_BAR; step += hatStep) {
      const isOffbeat = isFourFloor && step % 4 === 2;
      const open = (hatsRule.includes('open on 4') && step === 14) || isOffbeat;
      const inRoll = hatStep === 1 && bar % 2 === 1 && step >= rollBarBeat && step < rollBarBeat + 3;
      const vel = open ? rnd(90, 108) : inRoll ? rnd(84, 106) : rnd(60, 96);
      add('hats', note(42, base + step, open ? 2 : 1, vel));
    }
    if (!hatsRule.includes('open on 4') && hatStep === 1) {
      // Triplet accents on the nearest 16ths (5,10,14): same tick, louder.
      for (const step of [5, 10, 14]) {
        const start = base + step + (step % 2 === 1 ? swing : 0);
        const hit = out.get('hats')?.find((n) => n.start === start);
        if (hit) hit.velocity = Math.max(hit.velocity, rnd(75, 98));
      }
    }
  }

  if (profile.drums.perc.includes('16ths')) {
    for (let bar = 0; bar < bars; bar += 1) {
      const base = bar * STEPS_PER_BAR;
      const offset = rng() < 0.5 ? 0 : 1;
      for (let step = offset; step < STEPS_PER_BAR; step += 2) {
        add('perc', note(44, base + step, 1, rnd(48, 74)));
      }
    }
  } else {
    const slots = [1, 3, 6, 9, 11, 14];
    const s1 = pick(slots, rng);
    const s2 = pick(slots.filter((s) => Math.abs(s - s1) >= 4), rng);
    for (let bar = 0; bar < bars; bar += 1) {
      const base = bar * STEPS_PER_BAR;
      add('perc', note(44, base + s1, 1, rnd(60, 92)));
      add('perc', note(44, base + s2, 1, rnd(55, 84)));
    }
  }

  // 808/bass follows chord roots near kicks without colliding on kick ticks or overlapping itself.
  const glide = profile.bass.includes('glide');
  const kicks = [...kickSteps].sort((a, b) => a - b);
  const bassRaw: Array<{ step: number; pitch: number; velocity: number }> = [];
  let prevBassStep = -10;
  for (const step of kicks) {
    if (rng() > 0.78 && bassRaw.length > 0) continue;
    let start = step + 1;
    while ((kickSteps.has(start) || start - prevBassStep < 2) && start < bars * STEPS_PER_BAR) start += 1;
    if (start >= bars * STEPS_PER_BAR) continue;
    prevBassStep = start;
    const bar = Math.floor(start / STEPS_PER_BAR);
    const chordDeg = progression[bar % progression.length] ?? 0;
    const baseDegreePitch = root + (MINOR[chordDeg] ?? 0);
    const interval = glide && rng() < 0.22 ? 7 : rng() < 0.14 ? 12 : 0;
    bassRaw.push({ step: start, pitch: baseDegreePitch + interval, velocity: rnd(102, 122) });
  }
  if (bassRaw.length === 0) {
    let start = 1;
    while (kickSteps.has(start) && start < bars * STEPS_PER_BAR) start += 1;
    if (start < bars * STEPS_PER_BAR) bassRaw.push({ step: start, pitch: root, velocity: 110 });
  }
  for (let i = 0; i < bassRaw.length; i += 1) {
    const cur = bassRaw[i]!;
    const next = bassRaw[i + 1];
    const maxLen = next
      ? Math.max(1, next.step - cur.step - (cur.step % 2 === 1 ? 1 : 0))
      : Math.max(1, Math.min(4, bars * STEPS_PER_BAR - cur.step - (cur.step % 2 === 1 ? 1 : 0)));
    const len = profile.id === 'house' || profile.id === 'techno' ? 1 : Math.min(3, maxLen);
    add('bass', note(cur.pitch, cur.step, len, cur.velocity));
  }

  const isHook = name.startsWith('hook');
  if (isHook) {
    const motifOffsets = [
      pick([0, 2, 4, 5], rng),
      pick([2, 4, 5, 7], rng),
      pick([1, 3, 4, 6], rng),
      pick([0, 2, 3, 5], rng),
      pick([4, 2, 1, 0], rng),
      pick([2, 0, 4, 5], rng),
    ];
    const leadRaw: Array<{ step: number; pitch: number; velocity: number }> = [];
    for (let bar = 0; bar < bars; bar += 1) {
      const base = bar * STEPS_PER_BAR;
      const chordDeg = progression[bar % progression.length] ?? 0;
      const rhythm = bar % 2 === 0 ? leadRhythmA : leadRhythmB;
      for (let idx = 0; idx < rhythm.length; idx += 1) {
        if (rng() < 0.12 && rhythm.length > 3) continue;
        const stepInBar = rhythm[idx]!;
        const absStep = base + stepInBar;
        if (leadRaw.length > 0 && absStep - leadRaw[leadRaw.length - 1]!.step < 2) continue;
        let degShift = motifOffsets[idx % motifOffsets.length] ?? 0;
        if (contour === 1) degShift = (idx * 2) % 7;
        else if (contour === 2) degShift = Math.max(0, 6 - idx);
        else if (contour === 3 && bar % 2 === 1 && idx === rhythm.length - 1) degShift = 4;
        const deg = (chordDeg + degShift) % MINOR.length;
        const octaveBump = degShift >= 5 || (contour === 1 && idx === rhythm.length - 1) ? 12 : 0;
        leadRaw.push({
          step: absStep,
          pitch: root + leadOctaveOffset + (MINOR[deg] ?? 0) + octaveBump,
          velocity: rnd(84, 112),
        });
      }
    }
    if (leadRaw.length === 0) {
      leadRaw.push({ step: 0, pitch: root + 24, velocity: 96 });
    }
    for (let i = 0; i < leadRaw.length; i += 1) {
      const cur = leadRaw[i]!;
      const next = leadRaw[i + 1];
      const maxLen = next
        ? Math.max(1, next.step - cur.step - (cur.step % 2 === 1 ? 1 : 0))
        : Math.max(1, Math.min(4, bars * STEPS_PER_BAR - cur.step - (cur.step % 2 === 1 ? 1 : 0)));
      add('lead', note(cur.pitch, cur.step, Math.min(3, maxLen), cur.velocity));
    }
  } else {
    const padPulse = rng() < 0.45 ? [0, 8] : [0];
    for (let bar = 0; bar < bars; bar += 1) {
      const base = bar * STEPS_PER_BAR;
      const chordDeg = progression[bar % progression.length] ?? 0;
      const thirdDeg = (chordDeg + 2) % MINOR.length;
      for (const offset of padPulse) {
        const useThird = offset > 0 && rng() < 0.5;
        const deg = useThird ? thirdDeg : chordDeg;
        const len = padPulse.length === 1 ? STEPS_PER_BAR : 8;
        add('pad', note(root + 12 + (MINOR[deg] ?? 0), base + offset, len, rnd(56, 78)));
      }
    }
  }

  return out;
}

/**
 * Deterministic scaffold for a profile and seed: same seed + profile is deep
 * equal. Bass starts on the 16th after a kick; lead and pad never share a bar,
 * so at most two melodic voices (808 + one) sound at any tick.
 */
export function planScaffold(profile: StyleProfile, seed: number): Scaffold {
  if (!Number.isFinite(seed)) throw new Error('seed must be finite');
  const rng = mulberry32(seed);
  const key = profile.keys[Math.floor(rng() * profile.keys.length)] ?? 'C';
  const root = 36 + keyRoot(key);
  const swing = swingDelay(profile);

  const sections: Array<[string, number]> = [];
  let totalBars = 0;
  for (const [name, bars] of profile.sections) {
    if (totalBars >= MAX_BARS) break;
    const take = Math.min(bars, MAX_BARS - totalBars);
    sections.push([name, take]);
    totalBars += take;
  }
  if (sections.length === 0) throw new Error(`profile ${profile.id} has no sections`);

  const notes: StyleNote[] = [];
  for (const [name, bars] of sections) {
    const byRole = buildSection(profile, name, bars, rng, root, swing);
    const kickTicks = new Set((byRole.get('kick') ?? []).map((n) => n.start));
    for (const role of ROLE_ORDER) {
      const list = byRole.get(role);
      if (!list || list.length === 0) continue;
      notes.push({ channel: role, pattern: name, notes: list });
    }
    for (const n of byRole.get('bass') ?? []) {
      if (kickTicks.has(n.start)) {
        throw new Error(`${profile.id}: 808/kick collision at ${name}:${n.start}`);
      }
    }
  }

  return {
    name: `${profile.id}-${seed >>> 0}`,
    sections,
    channels: ROLE_ORDER.map((role) => ({
      role,
      plugin: PLUGIN_BY_ROLE[role],
      colour: COLOUR_BY_ROLE[role],
    })),
    notes,
  };
}
