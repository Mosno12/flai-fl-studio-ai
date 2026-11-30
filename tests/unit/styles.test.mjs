import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStyles, matchStyleIntent } from '../../apps/agent/src/styles.ts';
import { MAX_PITCH, MIN_PITCH, planScaffold } from '../../apps/agent/src/generator.ts';

const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
const schema = JSON.parse(readFileSync(join(stylesDir, '_schema.json'), 'utf8'));

function withBroken(name, mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'flai-styles-'));
  copyFileSync(join(stylesDir, '_schema.json'), join(dir, '_schema.json'));
  const profile = JSON.parse(readFileSync(join(stylesDir, 'trap_dark.json'), 'utf8'));
  mutate(profile);
  writeFileSync(join(dir, name), JSON.stringify(profile));
  try {
    return { dir, store: loadStyles(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertBroken(name, mutate, path) {
  assert.throws(
    () => withBroken(name, mutate),
    (error) => {
      assert.match(error.message, new RegExp(name.replace('.', '\\.')));
      assert.ok(error.message.includes(path), `expected "${path}" in ${error.message}`);
      return true;
    },
  );
}

test('schema is draft 2020-12 with exact PROMPT fields', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(
    [...schema.required].sort(),
    ['bass', 'bpm', 'chains', 'drums', 'harmony', 'id', 'keys', 'mix', 'rules', 'sections', 'swing'],
  );
  assert.equal(schema.additionalProperties, false);
});

test('all ten profiles load and list', () => {
  const store = loadStyles(stylesDir);
  assert.deepEqual(
    store.list().map((p) => p.id),
    ['boom_bap', 'detroit', 'drill', 'house', 'lofi', 'phonk', 'pluggnb', 'rage', 'techno', 'trap_dark'],
  );
  for (const profile of store.list()) {
    assert.ok(profile.name.length > 0);
    assert.ok(profile.bpm[0] <= profile.bpm[1]);
    assert.ok(profile.swing[0] <= profile.swing[1]);
  }
});

test('rejects broken profiles with file and path', () => {
  assertBroken('extra.json', (p) => { p.extra = 1; }, 'extra');
  assertBroken('missing.json', (p) => { delete p.bpm; }, 'bpm');
  assertBroken('unordered_bpm.json', (p) => { p.bpm = [150, 136]; }, 'bpm');
  assertBroken('unordered_swing.json', (p) => { p.swing = [58, 52]; }, 'swing');
  assertBroken('plugin.json', (p) => { p.chains.kick = ['Fruity Reverb 9']; }, 'chains/kick/0');
  assertBroken('empty_key.json', (p) => { p.keys = ['']; }, 'keys/0');
  assertBroken('bad_mix.json', (p) => { p.mix.kick = 'loud'; }, 'mix/kick');
  assertBroken('bad_id.json', (p) => { p.id = 'Trap Dark'; }, 'id');
  assertBroken('empty_section.json', (p) => { p.sections = []; }, 'sections');
  assertBroken('bad_bars.json', (p) => { p.sections[0][1] = 0; }, 'sections/0/1');
  assertBroken('inf_mix.json', (p) => { p.mix.kick = 1e400; }, 'mix/kick');
});

test('store get/validate/has', () => {
  const store = loadStyles(stylesDir);
  assert.equal(store.has('house'), true);
  assert.equal(store.has('nope'), false);
  assert.throws(() => store.get('nope'), /unknown style/);
  assert.equal(store.validate(store.get('house')).id, 'house');
  const copy = store.get('house');
  copy.keys.push('Z');
  assert.equal(store.get('house').keys.includes('Z'), false);
});

test('cloneWithTweaks applies documented deltas and clamps', () => {
  const store = loadStyles(stylesDir);
  const base = store.get('trap_dark');
  const harder = store.cloneWithTweaks('trap_dark', { harder: true });
  const bpmDelta = harder.bpm[0] - base.bpm[0];
  assert.ok(bpmDelta >= 3 && bpmDelta <= 6, `bpm delta ${bpmDelta}`);
  for (const role of ['kick', 'snare', 'hats', 'perc']) {
    assert.ok(harder.mix[role] > base.mix[role], `${role} not louder`);
  }
  assert.ok(harder.mix.lead >= base.mix.lead);

  const softer = store.cloneWithTweaks('trap_dark', { softer: true });
  const softDelta = base.bpm[0] - softer.bpm[0];
  assert.ok(softDelta >= 3 && softDelta <= 6);
  assert.ok(softer.mix.kick < base.mix.kick);

  const house = store.get('house');
  const air = store.cloneWithTweaks('house', { more_air: true });
  assert.equal(Math.round((air.mix.hats - house.mix.hats) * 10) / 10, 1.5);
  assert.ok(air.mix.pad > house.mix.pad);
  assert.ok(air.rules.some((r) => r.includes('≤1.2 c')));

  const dark = store.cloneWithTweaks('house', { darker: true });
  assert.ok(dark.mix.lead < store.get('house').mix.lead);

  const keyed = store.cloneWithTweaks('house', { bpm: 124, key: 'Dm' });
  assert.deepEqual(keyed.keys, ['Dm']);
  assert.ok(keyed.bpm[0] <= 124 && keyed.bpm[1] >= 124);

  const fast = store.cloneWithTweaks('drill', { bpm: 900 });
  assert.ok(fast.bpm[1] <= 300);

  let hot = store.get('house');
  for (let i = 0; i < 40; i += 1) hot = store.cloneWithTweaks('house', { harder: true });
  assert.ok(hot.mix.master <= 6 && hot.mix.kick <= 6);
  assert.ok(hot.bpm[1] <= 300);
  assert.equal(base.bpm[0], 136);
});

test('scaffold is deterministic per seed and differs across seeds', () => {
  const profile = loadStyles(stylesDir).get('trap_dark');
  const a = planScaffold(profile, 12345);
  const b = planScaffold(profile, 12345);
  const c = planScaffold(profile, 54321);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(a.name, 'trap_dark-12345');
  assert.deepEqual(a.sections, profile.sections);
  assert.deepEqual(
    a.channels.map((ch) => ch.role),
    ['kick', 'snare', 'hats', 'perc', 'bass', 'lead', 'pad'],
  );
  for (const channel of a.channels) assert.ok(channel.plugin.length > 0);
});

test('scaffold notes are musically valid for all profiles and seeds', () => {
  const store = loadStyles(stylesDir);
  for (const profile of store.list()) {
    for (const seed of [1, 2, 99, 424242]) {
      const scaffold = planScaffold(profile, seed);
      const byPatternChannel = new Map();
      for (const part of scaffold.notes) {
        assert.ok(part.notes.length > 0, `${profile.id} ${part.channel} empty`);
        const key = `${part.pattern}/${part.channel}`;
        const starts = new Set(byPatternChannel.get(key) ?? []);
        for (const note of part.notes) {
          assert.ok(note.pitch >= MIN_PITCH && note.pitch <= MAX_PITCH, `pitch ${note.pitch}`);
          assert.ok(note.velocity >= 1 && note.velocity <= 127, `velocity ${note.velocity}`);
          assert.ok(note.start >= 0 && Number.isFinite(note.start), `start ${note.start}`);
          assert.ok(note.length >= 1, `length ${note.length}`);
          assert.equal(starts.has(note.start), false, `duplicate start ${key} ${note.start}`);
          starts.add(note.start);
        }
        byPatternChannel.set(key, starts);
      }
      const patterns = new Set(scaffold.notes.map((n) => n.pattern));
      for (const pattern of patterns) {
        const startsOf = (role) => new Set(
          (scaffold.notes.find((n) => n.pattern === pattern && n.channel === role)?.notes ?? [])
            .map((n) => n.start),
        );
        const kick = startsOf('kick');
        for (const start of startsOf('bass')) {
          assert.equal(kick.has(start), false, `808 overlaps kick at ${pattern}:${start}`);
        }
      }
    }
  }
});

test('at most two melodic elements sound at once', () => {
  const store = loadStyles(stylesDir);
  for (const profile of store.list()) {
    const scaffold = planScaffold(profile, 7);
    for (const pattern of new Set(scaffold.notes.map((n) => n.pattern))) {
      const spans = [];
      for (const part of scaffold.notes.filter((n) => n.pattern === pattern)) {
        if (!['bass', 'lead', 'pad'].includes(part.channel)) continue;
        for (const note of part.notes) spans.push([note.start, note.start + note.length]);
      }
      const ends = Math.max(...spans.map((s) => s[1]));
      for (let tick = 0; tick <= Math.ceil(ends); tick += 1) {
        const active = spans.filter(([s, e]) => tick >= s && tick < e).length;
        assert.ok(active <= 2, `${profile.id}/${pattern}: ${active} melodic voices at ${tick}`);
      }
    }
  }
});

test('swing delays offbeat 16ths', () => {
  for (const id of ['trap_dark', 'boom_bap', 'house', 'drill']) {
    const profile = loadStyles(stylesDir).get(id);
    const mid = (profile.swing[0] + profile.swing[1]) / 2;
    const expected = ((mid - 50) / 100) * 0.5;
    const scaffold = planScaffold(profile, 8);
    const shifted = scaffold.notes.flatMap((n) => n.notes).filter((n) => !Number.isInteger(n.start));
    assert.ok(shifted.length > 0, `${id}: no swung notes`);
    for (const note of shifted) {
      const fraction = note.start - Math.floor(note.start);
      assert.ok(Math.abs(fraction - expected) < 1e-9, `${id}: swing ${fraction} != ${expected}`);
    }
  }
});

test('planScaffold rejects non-finite seeds', () => {
  const profile = loadStyles(stylesDir).get('house');
  assert.throws(() => planScaffold(profile, Number.NaN), /seed/);
});

test('matchStyleIntent maps Russian/English genre and artist prompts', () => {
  const store = loadStyles(stylesDir);
  assert.equal(matchStyleIntent('сделай бит в стиле Yeat', store), 'rage');
  assert.equal(matchStyleIntent('агрессивный фонк на 135 bpm', store), 'phonk');
  assert.equal(matchStyleIntent('сделай фонк', store), 'phonk');
  assert.equal(matchStyleIntent('сделай рэп бит басс', store), 'trap_dark');
  assert.equal(matchStyleIntent('хочу мягкий лоуфай чилл', store), 'lofi');
  assert.equal(matchStyleIntent('UK drill 142 BPM', store), 'drill');
  assert.equal(matchStyleIntent('какие плагины открыты?', store), null);
});

test('different styles and seeds produce distinct drum grooves and lead motifs', () => {
  const store = loadStyles(stylesDir);
  const trap = planScaffold(store.get('trap_dark'), 101);
  const house = planScaffold(store.get('house'), 101);
  const drill = planScaffold(store.get('drill'), 101);

  const kicks = (s) => s.notes.find((n) => n.pattern === 'hook' && n.channel === 'kick')?.notes.map((n) => n.start) ?? [];
  const leads = (s) => s.notes.find((n) => n.pattern === 'hook' && n.channel === 'lead')?.notes.map((n) => [n.pitch, n.start]) ?? [];

  assert.notDeepEqual(kicks(trap), kicks(house));
  assert.notDeepEqual(kicks(house), kicks(drill));

  const trapB = planScaffold(store.get('trap_dark'), 202);
  assert.notDeepEqual(leads(trap), leads(trapB));
});
