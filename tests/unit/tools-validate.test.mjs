import assert from 'node:assert/strict';
import test from 'node:test';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillStore } from '../../apps/agent/src/skills.ts';
import { findBestPreset, findBestSample, scanSampleLibrary } from '../../apps/agent/src/samples.ts';
import { buildSystemPrompt, PLAN_CONTRACT } from '../../apps/agent/src/prompt.ts';
import { loadStyles } from '../../apps/agent/src/styles.ts';
import { CATALOG_SEED, domainDescriptors } from '../../apps/agent/src/tool-schemas.ts';
import { clampResult, chooseGenerator, createToolRegistry, normalizeRole, validateArgs, validateToolCall } from '../../apps/agent/src/tools.ts';
import { validateSettings } from '../../apps/agent/src/config.ts';
import { applyPlan, extractPlanJson, parsePlan, resolveTemperature } from '../../apps/agent/src/llm.ts';
import { UploadStore } from '../../apps/agent/src/uploads.ts';

const domain = domainDescriptors();

test('schema validation accepts and rejects like the catalog', () => {
  const tempo = CATALOG_SEED.find((tool) => tool.name === 'set_tempo');
  assert.deepEqual(validateArgs(tempo.inputSchema, { bpm: 140 }), []);
  assert.ok(validateArgs(tempo.inputSchema, {}).length > 0);
  assert.ok(validateArgs(tempo.inputSchema, { bpm: 'fast' }).length > 0);
  const add = domain.find((tool) => tool.name === 'instrument_add');
  assert.deepEqual(validateArgs(add.inputSchema, { role: 'kick' }), []);
  assert.ok(validateArgs(add.inputSchema, { role: 'kazoo' }).length > 0);
  assert.ok(validateArgs(add.inputSchema, { role: 'kick', extra: 1 }).length > 0);
});

test('plan tool validation checks existence and args, domain names allowed', () => {
  assert.deepEqual(validateToolCall('set_tempo', { bpm: 120 }, CATALOG_SEED), []);
  assert.match(validateToolCall('nonsense', {}, CATALOG_SEED)[0], /неизвестный/);
  assert.match(validateToolCall('set_tempo', { bpm: 'x' }, CATALOG_SEED)[0], /ожидается/);
  assert.deepEqual(validateToolCall('project_snapshot', { dry_run: true }, CATALOG_SEED), []);
});

test('result clamp keeps the 45000 character cap', () => {
  assert.equal(clampResult('abc'), 'abc');
  const clamped = clampResult('x'.repeat(60_000));
  assert.ok(clamped.length <= 45_000);
  assert.ok(clamped.endsWith('…'));
});

test('profile role aliases normalize (808 is bass)', () => {
  assert.equal(normalizeRole('808'), 'bass');
  assert.equal(normalizeRole('hi-hat'), 'hats');
  assert.equal(normalizeRole('PAD'), 'pad');
  assert.equal(normalizeRole('master'), null);
});

test('inventory selector prefers role plugins and falls back to Sampler', () => {
  const inventory = {
    generators: [
      { name: 'Kick One', path: 'Plugin database/Generators/Drums/Kick One', category: 'Generators / Drums' },
      { name: 'FLEX', path: 'Plugin database/Generators/Synth/FLEX', category: 'Generators / Synth' },
      { name: 'String Pad', path: 'Plugin database/Generators/Pad/String Pad', category: 'Generators / Pad' },
    ],
    effects: [],
    scannedAt: Date.now(),
    warnings: [],
  };
  assert.equal(chooseGenerator('kick', inventory), 'Kick One');
  assert.equal(chooseGenerator('lead', inventory), 'FLEX');
  assert.equal(chooseGenerator('pad', inventory), 'String Pad');
  const empty = { generators: [], effects: [], scannedAt: 0, warnings: [] };
  assert.equal(chooseGenerator('hats', empty), 'Sampler');
});

test('plan parsing accepts fenced JSON and repairs trailing commas', () => {
  const fenced = '```json\n{"goal":"сделать бит","styleId":"trap_dark","seed":7,"items":[{"title":"темп","tool":"set_tempo","args":{"bpm":140}}]}\n```';
  const parsed = parsePlan(fenced, CATALOG_SEED);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.seed, 7);
  const broken = '{"items":[{"tool":"set_tempo","args":{"bpm":140},},]}';
  assert.equal(parsePlan(broken, CATALOG_SEED).items.length, 1);
  assert.strictEqual(extractPlanJson('нет json'), null);
  assert.equal(extractPlanJson('совсем без json'), null);
});

test('plan parsing reports garbage, unknown tools and bad args', () => {
  const garbage = parsePlan('привет, вот план', CATALOG_SEED);
  assert.ok(garbage.errors.length > 0);
  assert.equal(garbage.items.length, 0);
  const bad = parsePlan(JSON.stringify({ items: [
    { tool: 'unknown_tool', args: {} },
    { tool: 'set_tempo', args: { bpm: 'x' } },
  ] }), CATALOG_SEED);
  assert.equal(bad.items.length, 0);
  assert.ok(bad.errors.length >= 2);
});

test('plan parsing caps at 40 items with a warning', () => {
  const items = Array.from({ length: 45 }, () => ({ tool: 'set_tempo', args: { bpm: 120 } }));
  const parsed = parsePlan(JSON.stringify({ items }), CATALOG_SEED);
  assert.equal(parsed.items.length, 40);
  assert.ok(parsed.warnings.some((warning) => warning.includes('40')));
});

test('applyPlan runs in order, injects plan id, stops on failure and skips the rest', async () => {
  const calls = [];
  const registry = {
    async execute(name, args) {
      calls.push([name, args.__planId]);
      if (name === 'fail') return { ok: false, text: 'boom', isError: true };
      return { ok: true, text: 'ok', isError: false };
    },
  };
  const plan = {
    id: 'p1', prompt: 'x', styleId: null, seed: 1, createdAt: new Date().toISOString(),
    items: [
      { id: 'a', title: 'A', tool: 'one', args: {}, destructive: false, status: 'pending' },
      { id: 'b', title: 'B', tool: 'fail', args: {}, destructive: false, status: 'pending' },
      { id: 'c', title: 'C', tool: 'three', args: {}, destructive: false, status: 'pending' },
    ],
  };
  const events = [];
  const result = await applyPlan(plan, { registry, onEvent: (event) => events.push(event) });
  assert.deepEqual(calls.map(([name]) => name), ['one', 'fail']);
  assert.equal(calls[0][1], 'p1');
  assert.equal(result.items[0].status, 'done');
  assert.equal(result.items[1].status, 'failed');
  assert.equal(result.items[2].status, 'skipped');
  assert.ok(events.some((event) => event.type === 'error'));
});

test('applyPlan gates destructive items and snapshots before them', async () => {
  let snapshots = 0;
  const calls = [];
  const registry = {
    async execute(name) {
      calls.push(name);
      return { ok: true, text: 'ok', isError: false };
    },
  };
  const plan = {
    id: 'p2', prompt: 'x', styleId: null, seed: 1, createdAt: new Date().toISOString(),
    items: [
      { id: 'a', title: 'safe', tool: 'safe', args: {}, destructive: false, status: 'pending' },
      { id: 'b', title: 'danger', tool: 'danger', args: {}, destructive: true, status: 'pending' },
    ],
  };
  await applyPlan(plan, {
    registry,
    confirmDestructive: () => false,
    snapshot: async () => { snapshots += 1; },
  });
  assert.deepEqual(calls, ['safe']);
  assert.equal(snapshots, 0);
  assert.equal(plan.items[1].status, 'skipped');
});

function mockRegistry(generators = []) {
  const calls = [];
  const entries = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Effects,Generators' };
        if (args?.name === 'Plugin database/Generators') return { ok: true, isError: false, text: generators.join(',') };
        return { ok: true, isError: false, text: '' };
      }
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '' };
      if (name === 'get_tempo') return { ok: true, isError: false, text: 'Current tempo is 120.0 BPM.' };
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    entries,
    async append(entry) {
      const full = { ...entry, ts: new Date().toISOString() };
      entries.push(full);
      return full;
    },
    async read() { return entries; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const styles = { get: () => { throw new Error('no style'); }, list: () => [] };
  return { registry: createToolRegistry(bridge, journal, styles), calls, entries };
}

test('registry exposes 48 catalog tools plus all domain tools', () => {
  const { registry } = mockRegistry();
  assert.equal(registry.catalog().length, 48);
  assert.equal(registry.domains().length, domain.length);
  assert.equal(registry.domains().length, 62);
});

test('pass-through validates before touching the bridge', async () => {
  const { registry, calls } = mockRegistry();
  const rejected = await registry.execute('set_tempo', { bpm: 'fast' });
  assert.equal(rejected.ok, false);
  assert.equal(calls.length, 0);
  const unknown = await registry.execute('does_not_exist', {});
  assert.match(unknown.text, /Неизвестный/);
});

test('instrument_add dry_run uses inventory fallback and journals the dry run', async () => {
  const { registry, entries } = mockRegistry([]);
  const result = await registry.execute('instrument_add', { role: 'kick', dry_run: true });
  assert.equal(result.ok, true);
  assert.match(result.text, /Sampler/);
  assert.equal(entries.at(-1)?.tool, 'instrument_add');
  assert.equal(entries.at(-1)?.after?.dryRun, true);
});

test('instrument_add dry_run keeps an exact available plugin', async () => {
  const { registry } = mockRegistry(['Plugin database/Generators/Synth/FLEX.fst']);
  const result = await registry.execute('instrument_add', { role: 'lead', plugin: 'FLEX', dry_run: true });
  assert.equal(result.ok, true);
  assert.match(result.text, /FLEX/);
});


test('pass-through journals a valid inverse before mutating', async () => {
  const { registry, entries, calls } = mockRegistry();
  const result = await registry.execute('set_tempo', { bpm: 130 });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([name]) => name), ['get_tempo', 'set_tempo']);
  const entry = entries.at(-1);
  assert.equal(entry.tool, 'set_tempo');
  assert.deepEqual(entry.before, { bpm: 120 });
  assert.equal(entry.ok, true);
});

test('pattern_write emits headless valid Python and fails on Python traceback', async () => {
  const scripts = [];
  let failScript = false;
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '1: 808 Kick\n2: Lead [FLEX]' };
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({ active_channels: [{ index: 1, name: '808 Kick' }, { index: 2, name: 'Lead', plugin: 'FLEX' }] }),
        };
      }
      if (name === 'run_piano_roll_script') {
        scripts.push(String(args?.source ?? ''));
        return {
          ok: true,
          isError: false,
          text: failScript ? 'Traceback (most recent call last):\nNameError: boom' : 'Script executed without errors',
        };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });
  const okRes = await registry.execute('pattern_write', {
    channel: 'Lead',
    notes: [{ pitch: 'C5', start: 0, length: 1, velocity: 100, slide: false }],
  });
  assert.equal(okRes.ok, true);
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(scripts[0], /createDialog/);
  assert.doesNotMatch(scripts[0], /\b(true|false)\b/);
  assert.match(scripts[0], /\[60,0,1,0\.787,0\]/);

  failScript = true;
  const badRes = await registry.execute('pattern_write', {
    channel: 'Lead',
    notes: [{ pitch: 'C5', start: 0, length: 1, velocity: 100 }],
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.text, /Traceback/);
});

test('inventory scans Installed VST3/VST/CLAP roots and classifies effects vs generators', async () => {
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Effects,Generators' };
        if (args?.name === 'Plugin database/Generators') return { ok: true, isError: false, text: 'Synth/FLEX.fst' };
        if (args?.name === 'Plugin database/Effects') return { ok: true, isError: false, text: 'EQ/Fruity Parametric EQ 2.fst' };
        if (args?.name === 'Plugin database/Installed/Generators') return { ok: true, isError: false, text: 'VST3/Serum_x64.fst,CLAP/Vital.fst' };
        if (args?.name === 'Plugin database/Installed/Effects') return { ok: true, isError: false, text: 'VST3/FabFilter Pro-Q 3.fst,VST/ValhallaVintageVerb.fst' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });
  const inv = await registry.inventory(true);
  assert.ok(inv.generators.some((g) => g.name === 'Serum_x64' && g.format === 'VST3' && g.isCustom === true));
  assert.ok(inv.generators.some((g) => g.name === 'Vital' && g.format === 'CLAP' && g.isCustom === true));
  assert.ok(inv.effects.some((f) => f.name === 'FabFilter Pro-Q 3' && f.format === 'VST3' && f.isCustom === true));
  assert.ok(inv.effects.some((f) => f.name === 'ValhallaVintageVerb' && f.format === 'VST' && f.isCustom === true));
  assert.ok(!inv.generators.some((g) => g.name === 'FabFilter Pro-Q 3'));
});

test('effect_add fuzzy-matches custom VST3 effect, selects free slot, and connects to channel track', async () => {
  const calls = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Effects,Generators' };
        if (args?.name === 'Plugin database/Installed/Effects') return { ok: true, isError: false, text: 'VST3/FabFilter Pro-Q 3.fst' };
        return { ok: true, isError: false, text: '' };
      }
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            active_channels: [{ index: 1, name: 'Lead', plugin: 'Serum_x64', routed_to_mixer_track: 16 }],
            active_mixer_tracks: [{ index: 16, name: 'Lead', effect_plugins: [{ slot: 1, name: 'Fruity Compressor' }] }],
          }),
        };
      }
      if (name === 'get_plugin_parameter_list') {
        return { ok: true, isError: false, text: '1: Output Level\n2: Band 1 Frequency' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });
  const res = await registry.execute('effect_add', { plugin: 'pro-q 3', target: 'Lead' });
  assert.equal(res.ok, true);
  assert.match(res.text, /FabFilter Pro-Q 3/);
  assert.match(res.text, /Insert 16, слот 2/);
  const addCall = calls.find(([name]) => name === 'add_effect');
  assert.deepEqual(addCall?.[1], { plugin: 'FabFilter Pro-Q 3', target_tracks: '16', slot_number: 2 });
});

test('pattern_read parses FLAI_NOTES JSON from Piano Roll script', async () => {
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name) {
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '1: Lead [FLEX]' };
      if (name === 'run_piano_roll_script') {
        return {
          ok: true,
          isError: false,
          text: 'RuntimeError (FLAI_NOTES:{"ppq":96,"total":2,"notes":[[60,0,1,0.8,0],[67,1,0.5,0.75,1]]})',
        };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });
  const res = await registry.execute('pattern_read', { channel: 'Lead' });
  assert.equal(res.ok, true);
  assert.match(res.text, /всего нот 2/);
  assert.match(res.text, /"pitch":60/);
  assert.match(res.text, /"slide":true/);
});

test('parsePlan accepts conversational reply with empty items', () => {
  const parsed = parsePlan(
    JSON.stringify({
      reply: 'У тебя сейчас подключён Serum и FabFilter Pro-Q 3.',
      goal: 'Ответить на вопрос о плагинах',
      styleId: null,
      seed: 123,
      items: [],
    }),
    CATALOG_SEED,
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.reply, 'У тебя сейчас подключён Serum и FabFilter Pro-Q 3.');
  assert.equal(parsed.items.length, 0);
});

test('plugin_inspect, plugin_set, and plugin_tweak parse FL Studio Index/Normalized Value formats', async () => {
  const values = { '1': 0.0, '2': 0.5 };
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      if (name === 'get_plugin_parameter_list') {
        return {
          ok: true,
          isError: false,
          text: "Parameters for 'Emphasizer':\n  Index 1: Input gain\n  Index 2: Emphasis\n",
        };
      }
      if (name === 'get_plugin_parameter_value') {
        const id = String(args?.param_identifier ?? '1');
        return {
          ok: true,
          isError: false,
          text: `Value for 'Param' (Visual Index ${id}): Normalized Value: ${(values[id] ?? 0).toFixed(4)}, String Value: '0.0 dB'`,
        };
      }
      if (name === 'set_plugin_parameter_value') {
        const id = String(args?.param_identifier ?? '1');
        values[id] = Number(args?.value ?? 0);
        return { ok: true, isError: false, text: 'ok' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const insp = await registry.execute('plugin_inspect', { target: '0', slot: 10, read_values: true });
  assert.equal(insp.ok, true);
  assert.match(insp.text, /\[1\] Input gain: 0/);

  const setRes = await registry.execute('plugin_set', { target: 'Master', slot: 10, param: 'Input gain', value: 0.75 });
  assert.equal(setRes.ok, true);
  assert.match(setRes.text, /0 → 0\.75/);

  const tweakRes = await registry.execute('plugin_tweak', {
    target: '0',
    slot: 10,
    params: { 'Input gain': 0.4, Emphasis: 0.8 },
  });
  assert.equal(tweakRes.ok, true);
  assert.equal(values['1'], 0.4);
  assert.equal(values['2'], 0.8);
});

test('pattern_transform generates headless Python and skills_list/install/read round-trips', async () => {
  const scripts = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '1: Lead [FLEX]' };
      if (name === 'run_piano_roll_script') {
        scripts.push(String(args?.source ?? ''));
        return { ok: true, isError: false, text: 'RuntimeError (FLAI_TRANSFORM:{"count":8})' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const userDir = mkdtempSync(join(tmpdir(), 'flai-skills-'));
  try {
    const builtinDir = fileURLToPath(new URL('../../skills/', import.meta.url));
    const skills = new SkillStore(builtinDir, userDir);
    const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] }, skills);

    const tr = await registry.execute('pattern_transform', { channel: 'Lead', action: 'transpose', semitones: 12 });
    assert.equal(tr.ok, true);
    assert.match(tr.text, /обработано нот: 8/);
    assert.match(scripts[0], /int\(n\.number\) \+ 12/);

    const inst = await registry.execute('skill_install', {
      name: 'custom-mix',
      description: 'My custom chain',
      content: '# Custom Mix\nUse Soft Clipper.',
    });
    assert.equal(inst.ok, true);

    const listed = await registry.execute('skills_list', {});
    assert.equal(listed.ok, true);
    assert.match(listed.text, /mixing-mastering/);
    assert.match(listed.text, /custom-mix/);

    const read = await registry.execute('skill_read', { name: 'custom-mix' });
    assert.equal(read.ok, true);
    assert.match(read.text, /Use Soft Clipper/);
  } finally {
    rmSync(userDir, { recursive: true, force: true });
  }
});

test('chord_progression, drum_pattern, bassline_write, track_control, and project_audit work end-to-end', async () => {
  const scripts = [];
  const calls = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '1: Hats\n2: 808\n3: Lead [FLEX]' };
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            tempo_bpm: 140,
            active_channels: [
              { index: 1, name: 'Hats', generator_plugin: null, routed_to_mixer_track: 0, muted: false },
              { index: 2, name: '808', generator_plugin: '3x Osc', routed_to_mixer_track: 15, muted: false },
              { index: 3, name: 'Lead', generator_plugin: 'FLEX', routed_to_mixer_track: 16, muted: true },
            ],
            active_mixer_tracks: [
              { index: 0, name: 'Master', volume_db: 0, effect_plugins: [] },
              { index: 15, name: '808', volume_db: 1.5, effect_plugins: [] },
              { index: 16, name: 'Lead', volume_db: -6.0, effect_plugins: [] },
            ],
          }),
        };
      }
      if (name === 'get_mixer_tracks_volume') {
        return { ok: true, isError: false, text: 'Track 16: -6.0 dB' };
      }
      if (name === 'run_piano_roll_script') {
        const src = String(args?.source ?? '');
        scripts.push(src);
        if (src.includes('CNT=')) return { ok: true, isError: false, text: 'RuntimeError (CNT=4)' };
        return { ok: true, isError: false, text: 'Script executed without errors' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const chords = await registry.execute('chord_progression', {
    channel: 'Lead',
    key: 'Am',
    progression: ['i', 'VI', 'III', 'VII'],
    voicing: 'block',
  });
  assert.equal(chords.ok, true);
  assert.match(chords.text, /нот: 12/);

  const hats = await registry.execute('drum_pattern', {
    channel: 'Hats',
    role: 'hats',
    style: 'trap',
    bars: 2,
    rolls: true,
  });
  assert.equal(hats.ok, true);
  assert.match(scripts[1], /\[60,/);

  const bass = await registry.execute('bassline_write', {
    channel: '808',
    key: 'Am',
    style: 'drill',
    bars: 2,
    slides: true,
  });
  assert.equal(bass.ok, true);
  assert.match(scripts[2], /,1\]/);

  const ctrl = await registry.execute('track_control', { target: 'Lead', delta_db: -3 });
  assert.equal(ctrl.ok, true);
  const volCall = calls.find(([n]) => n === 'set_mixer_tracks_volume_db');
  assert.deepEqual(volCall?.[1], { target_tracks: '16', volume_db: '-9' });

  const audit = await registry.execute('project_audit', { check_notes: true });
  assert.equal(audit.ok, true);
  assert.match(audit.text, /без отдельной Insert-дорожки.*Hats/);
  assert.match(audit.text, /пустой Sampler.*Hats/);
  assert.match(audit.text, /перегрузом фейдера.*808/);
  assert.match(audit.text, /На Master нет лимитера/);
});

test('PLAN_CONTRACT example parses with zero errors and uses bespoke composition tools', () => {
  const parsed = parsePlan(PLAN_CONTRACT, CATALOG_SEED);
  assert.deepEqual(parsed.errors, []);
  assert.ok(parsed.items.length >= 6);
  assert.ok(parsed.items.some((i) => i.tool === 'pattern_write'));
  assert.ok(parsed.items.some((i) => i.tool === 'chord_progression'));
  assert.ok(parsed.items.some((i) => i.tool === 'bassline_write'));
  assert.ok(parsed.items.some((i) => i.tool === 'drum_pattern'));
  assert.equal(parsed.items.some((i) => i.tool === 'project_scaffold'), false);
});

test('project_scaffold respects key override and writes playable <=8-bar loop from beat 0', async () => {
  const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
  const styles = loadStyles(stylesDir);
  const writtenByChannel = new Map();
  let channels = [];
  const bridge = {
    async call(name, args) {
      if (name === 'get_browser_names') {
        return { ok: true, isError: false, text: 'Plugin database/Generators/Synth/FLEX\nPlugin database/Generators/Synth/Sytrus' };
      }
      if (name === 'list_channel_names') {
        return {
          ok: true,
          isError: false,
          text: channels.map((c) => `${c.index}: ${c.name} (${c.plugin})`).join('\n'),
        };
      }
      if (name === 'add_channel') {
        const idx = channels.length + 1;
        channels.push({ index: idx, name: String(args.plugin), plugin: String(args.plugin) });
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'rename_channels') {
        const map = JSON.parse(String(args.channel_mapping));
        for (const ch of channels) {
          if (map[String(ch.index)]) ch.name = map[String(ch.index)];
        }
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            tempo_bpm: 140,
            active_channels: channels.map((c) => ({ index: c.index, name: c.name, generator_plugin: c.plugin, routed_to_mixer_track: 0 })),
            active_mixer_tracks: [],
          }),
        };
      }
      if (name === 'open_piano_roll_for_channel') {
        bridge._activeChannel = channels.find((c) => String(c.index) === String(args.target_channel))?.name ?? '?';
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'run_piano_roll_script') {
        const match = /for n, t, l, v, s in (\[.*\]):/s.exec(String(args.source ?? ''));
        if (match && bridge._activeChannel) {
          writtenByChannel.set(bridge._activeChannel, JSON.parse(match[1]));
        }
        return { ok: true, isError: false, text: 'Script executed without errors' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, styles);
  const res = await registry.execute('project_scaffold', { styleId: 'trap_dark', seed: 123, key: 'F#m', bpm: 148 });
  assert.equal(res.ok, true);
  const leadNotes = writtenByChannel.get('Lead') ?? [];
  assert.ok(leadNotes.length > 0, 'lead should be written into active loop');
  assert.ok(leadNotes.every(([, start]) => start >= 0 && start < 32), 'lead should stay within 8 bars (0..32 beats)');
  // F#m has root MIDI 36 + 6 = 42 (mod 12 === 6 = F#); verify bass uses F# scale pitches
  const bassNotes = writtenByChannel.get('808') ?? [];
  assert.ok(bassNotes.some(([pitch]) => pitch % 12 === 6), `expected F# root (mod 12 == 6) in ${JSON.stringify(bassNotes)}`);
});

test('resolveChannel maps role aliases, pattern_read handles missing channels without failing, and plugin_set supports param indices and quantized readback', async () => {
  let cutoff = 0.25;
  const bridge = {
    async call(name, args) {
      if (name === 'list_channel_names') {
        return {
          ok: true,
          isError: false,
          text: '1: Kick\n2: [Transistor Bass]\n3: Lead [FLEX]',
        };
      }
      if (name === 'open_piano_roll_for_channel') {
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'run_piano_roll_script') {
        return { ok: true, isError: false, text: 'RuntimeError: FLAI_NOTES:{"ppq":96,"total":1,"notes":[[36,0.0,1.0,0.8,0]]}' };
      }
      if (name === 'get_plugin_parameter_list') {
        return { ok: true, isError: false, text: "Parameters for 'Transistor Bass':\n  Index 19: Filter cutoff" };
      }
      if (name === 'get_plugin_parameter_value') {
        return { ok: true, isError: false, text: `Normalized Value: ${cutoff}` };
      }
      if (name === 'set_plugin_parameter_value') {
        // Simulate slight quantized step inside 0.05 tolerance
        cutoff = Number((Number(args.value) - 0.03).toFixed(3));
        return { ok: true, isError: false, text: 'ok' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const bassRead = await registry.execute('pattern_read', { channel: '808' });
  assert.equal(bassRead.ok, true);
  assert.match(bassRead.text, /\[Transistor Bass\]/);

  const missingRead = await registry.execute('pattern_read', { channel: 'Pluck' });
  assert.equal(missingRead.ok, true);
  assert.match(missingRead.text, /пока не создан \(0 нот\)/);

  const paramSet = await registry.execute('plugin_set', { target: '808', param: '19', value: 0.72, slot: -1 });
  assert.equal(paramSet.ok, true);
  assert.match(paramSet.text, /Filter cutoff.*проверено/);
});

test('mix_apply configures stock effect knobs, effect_add applies explicit params, and numeric track name "808" resolves to track 15', async () => {
  const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
  const styles = loadStyles(stylesDir);
  const calls = [];
  const bridge = {
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_browser_names') {
        return {
          ok: true,
          isError: false,
          text: [
            'Plugin database/Effects/Filter/Fruity Parametric EQ 2',
            'Plugin database/Effects/Dynamics/Fruity Compressor',
            'Plugin database/Effects/Delay/Fruity Delay 3',
            'Plugin database/Effects/Distortion/Fruity Fast Dist',
          ].join('\n'),
        };
      }
      if (name === 'list_channel_names') {
        return { ok: true, isError: false, text: '1: Kick\n2: 808\n3: Lead' };
      }
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            tempo_bpm: 140,
            active_channels: [
              { index: 1, name: 'Kick', generator_plugin: 'Sampler', routed_to_mixer_track: 11 },
              { index: 2, name: '808', generator_plugin: '3x Osc', routed_to_mixer_track: 15 },
              { index: 3, name: 'Lead', generator_plugin: 'FLEX', routed_to_mixer_track: 16 },
            ],
            active_mixer_tracks: [
              { index: 11, name: 'Kick', volume_db: -4, effect_plugins: [{ slot: 1, name: 'Fruity Parametric EQ 2' }] },
              { index: 15, name: '808', volume_db: -6, effect_plugins: [{ slot: 1, name: 'Fruity Parametric EQ 2' }] },
              { index: 16, name: 'Lead', volume_db: -7, effect_plugins: [] },
            ],
          }),
        };
      }
      if (name === 'get_plugin_parameter_list') {
        return {
          ok: true,
          isError: false,
          text: [
            'Index 1: Band 1 level',
            'Index 2: Band 2 level',
            'Index 3: Band 5 level',
            'Index 4: Threshold',
            'Index 5: Ratio',
            'Index 6: Wet',
            'Index 7: Feedback level',
          ].join('\n'),
        };
      }
      if (name === 'get_mixer_tracks_volume') {
        return { ok: true, isError: false, text: 'Track 15: -6.0 dB' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, styles);

  const mix = await registry.execute('mix_apply', { styleId: 'trap_dark' });
  assert.equal(mix.ok, true);
  const knobCalls = calls.filter(([n]) => n === 'set_plugin_parameter_value');
  assert.ok(knobCalls.length >= 3, `expected mix_apply to tune effect parameters, got ${knobCalls.length}`);
  const scComp = calls.find(([n, a]) => n === 'add_effect' && a.target_tracks === '15' && a.plugin === 'Fruity Compressor');
  assert.ok(scComp, 'expected sidechain compressor added on track 15');
  assert.equal(scComp[1].slot_number, 2, 'sidechain compressor should pick free slot 2 when slot 1 is occupied');

  const fx = await registry.execute('effect_add', {
    plugin: 'Fruity Delay 3',
    target: 'Lead',
    params: { Wet: 0.25, 'Feedback level': 0.4 },
  });
  assert.equal(fx.ok, true);
  assert.match(fx.text, /Настроены ручки:.*Wet=0\.25.*Feedback level=0\.4/);

  const ctrl = await registry.execute('track_control', { target: '808', delta_db: 2 });
  assert.equal(ctrl.ok, true);
  const volCall = calls.filter(([n]) => n === 'set_mixer_tracks_volume_db').at(-1);
  assert.equal(volCall?.[1]?.target_tracks, '15');
});

test('resolveTemperature handles auto/manual modes, validateSettings validates temperatureMode, and bars accept up to 64', () => {
  assert.equal(resolveTemperature({ temperature: 0.4, temperatureMode: 'auto' }, 'Сделай агрессивный бит 145 BPM'), 0.85);
  assert.equal(resolveTemperature({ temperature: 0.4, temperatureMode: 'auto' }, 'Сведи проект и сделай 808 тише на -2 dB'), 0.25);
  assert.equal(resolveTemperature({ temperature: 0.4, temperatureMode: 'auto' }, 'Какие плагины загружены?'), 0.25);
  assert.equal(resolveTemperature({ temperature: 0.4, temperatureMode: 'manual' }, 'Сделай агрессивный бит 145 BPM'), 0.4);

  const base = { authMode: 'api_key', baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini', temperature: 0.7, temperatureMode: 'auto' };
  assert.equal(validateSettings({ temperatureMode: 'manual', temperature: 0.9 }, base).temperatureMode, 'manual');
  assert.equal(validateSettings({ temperatureMode: 'auto' }, base).temperatureMode, 'auto');
  assert.throws(() => validateSettings({ temperatureMode: 'turbo' }, base), /temperatureMode/);

  const drum = domain.find((t) => t.name === 'drum_pattern');
  assert.deepEqual(validateArgs(drum.inputSchema, { channel: 'Kick', role: 'kick', bars: 32 }), []);
});

test('files_list, midi_import, and audio_import work with UploadStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-media-tools-'));
  const us = Math.round(60_000_000 / 138);
  const ev = Buffer.from([0x00, 0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff, 0x00, 0x90, 72, 100, 0x60, 0x80, 72, 0, 0x00, 0x90, 76, 95, 0x60, 0x80, 76, 0, 0x00, 0xff, 0x2f, 0x00]);
  const midBuf = Buffer.concat([Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, 0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, ev.length]), ev]);
  try {
    const uploads = new UploadStore(join(dir, 'uploads'), null);
    await uploads.load();
    const midRec = await uploads.save({ name: 'melody.mid', mime: 'audio/midi', buffer: midBuf });
    const wavRec = await uploads.save({
      name: 'MainVocal_140bpm.wav',
      mime: 'audio/wav',
      buffer: Buffer.from(
        '524946462800000057415645666d7420100000000100010044ac00008858010002001000646174610400000000200020',
        'hex',
      ),
    });

    const calls = [];
    const channels = [];
    const bridge = {
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'get_browser_names') {
          return {
            ok: true,
            isError: false,
            text: [
              'Plugin database/Generators/Synth/FLEX',
              'Plugin database/Effects/Filter/Fruity Parametric EQ 2',
              'Plugin database/Effects/Dynamics/Fruity Compressor',
              'Plugin database/Effects/Delay/Fruity Reeverb 2',
            ].join('\n'),
          };
        }
        if (name === 'list_channel_names') {
          return { ok: true, isError: false, text: channels.map((c) => `${c.index}: ${c.name} (${c.plugin})`).join('\n') };
        }
        if (name === 'add_channel') {
          const idx = channels.length + 1;
          channels.push({ index: idx, name: String(args.plugin), plugin: String(args.plugin) });
          return { ok: true, isError: false, text: 'ok' };
        }
        if (name === 'rename_channels') {
          const map = JSON.parse(String(args.channel_mapping));
          for (const ch of channels) if (map[String(ch.index)]) ch.name = map[String(ch.index)];
          return { ok: true, isError: false, text: 'ok' };
        }
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({ tempo_bpm: 140, active_channels: [], active_mixer_tracks: [] }),
          };
        }
        if (name === 'get_plugin_parameter_list') {
          return { ok: true, isError: false, text: 'Index 1: Band 1 level\nIndex 2: Threshold\nIndex 3: Wet' };
        }
        if (name === 'run_piano_roll_script') {
          return { ok: true, isError: false, text: 'Script executed without errors' };
        }
        return { ok: true, isError: false, text: 'ok' };
      },
    };
    const journal = {
      async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
      async read() { return []; },
      async undoLast() { return { reversed: [], skipped: [] }; },
      async undoTo() { return { reversed: [], skipped: [] }; },
    };
    const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] }, undefined, uploads);

    const listed = await registry.execute('files_list', {});
    assert.equal(listed.ok, true);
    assert.match(listed.text, /melody\.mid/);
    assert.match(listed.text, /MainVocal_140bpm\.wav/);

    const midRes = await registry.execute('midi_import', { file_id: midRec.id, plugin: 'FLEX', set_tempo: true });
    assert.equal(midRes.ok, true);
    assert.match(midRes.text, /записано нот 2/);
    assert.ok(calls.some(([n, a]) => n === 'set_tempo' && a.bpm === 138));

    const audRes = await registry.execute('audio_import', { file_id: wavRec.id, role: 'vocal', drop: false });
    assert.equal(audRes.ok, true);
    assert.match(audRes.text, /Insert 18/);
    assert.ok(calls.some(([n, a]) => n === 'add_effect' && a.plugin === 'Fruity Parametric EQ 2'));
    assert.ok(calls.some(([n]) => n === 'set_plugin_parameter_value'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('window_control, playlist_organize, channel_control, and step_sequencer_write dispatch cleanly', async () => {
  const calls = [];
  const bridge = {
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'list_channel_names') return { ok: true, isError: false, text: '1: Kick\n2: [Transistor Bass]' };
      if (name === 'get_playlist_track_names') return { ok: true, isError: false, text: '1: Track 1\n2: Track 2' };
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const win = await registry.execute('window_control', { window: 'channel_rack', action: 'show' });
  assert.equal(win.ok, true);
  assert.deepEqual(calls.at(-1), ['show_or_hide_window', { window_name: 'channel rack', state: 'show' }]);

  const pl = await registry.execute('playlist_organize', {
    tracks: [
      { track: 1, name: 'Вокал', colour: '#f472b6' },
      { track: 2, name: 'Бит', colour: '#38bdf8' },
    ],
  });
  assert.equal(pl.ok, true);
  assert.ok(calls.some(([n, a]) => n === 'rename_playlist_tracks' && JSON.parse(a.track_mapping)['1'] === 'Вокал'));
  assert.ok(calls.some(([n, a]) => n === 'set_playlist_tracks_colour' && a.target_tracks === '1,2'));

  const ch = await registry.execute('channel_control', { channel: '808', volume_db: -3.5, pan: 0.1, track: 15, name: 'Sub 808' });
  assert.equal(ch.ok, true);
  assert.ok(calls.some(([n, a]) => n === 'set_channels_volume_db' && a.target_channels === '2' && a.volume_db === '-3.5'));
  assert.ok(calls.some(([n, a]) => n === 'route_channels_to_mixer' && a.target_channels === '2' && a.mixer_track_target === '15'));

  const seq = await registry.execute('step_sequencer_write', { channel: 'Kick', steps: [0, 4, 8, 12] });
  assert.equal(seq.ok, true);
  assert.deepEqual(calls.at(-1), ['set_step_sequencer_pattern', { target_channels: '1', pattern: '1000100010001000' }]);
});

test('song_arrange, harmony_layer, vocal_pocket_mix, reference_match, and drum_fill work end-to-end', async () => {
  const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
  const styles = loadStyles(stylesDir);
  const dir = mkdtempSync(join(tmpdir(), 'flai-smart-tools-'));
  try {
    const uploads = new UploadStore(join(dir, 'uploads'), null);
    await uploads.load();
    // Create valid 44.1kHz mono 0.2s sine WAV
    const sr = 44100;
    const samples = 8820;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + samples * 2, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sr, 24);
    wav.writeUInt32LE(sr * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i += 1) {
      wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 1000 * i) / sr) * 16000), 44 + i * 2);
    }
    const refRec = await uploads.save({ name: 'Reference_Master.wav', mime: 'audio/wav', buffer: wav });

    const calls = [];
    const channels = [
      { index: 1, name: 'Lead', plugin: 'FLEX' },
      { index: 2, name: 'Snare', plugin: 'Sampler' },
    ];
    const bridge = {
      async getCatalog() {
        return [
          ...CATALOG_SEED,
          { name: 'pattern_create', description: 'create pattern', inputSchema: { type: 'object', properties: { name: { type: 'string' }, colour: { type: 'string' }, length_steps: { type: 'integer' } }, required: [] } },
          { name: 'arrangement_marker_add', description: 'add marker', inputSchema: { type: 'object', properties: { name: { type: 'string' }, bar: { type: 'integer' } }, required: ['name'] } },
          { name: 'playlist_clip_add', description: 'add clip', inputSchema: { type: 'object', properties: { track: { type: 'integer' }, position_bars: { type: 'number' }, length_bars: { type: 'number' }, pattern: { type: 'integer' }, channel: { type: 'integer' } }, required: ['track'] } },
          { name: 'mixer_fx_control', description: 'fx control', inputSchema: { type: 'object', properties: { track: { type: 'integer' }, slot: { type: 'integer' }, action: { type: 'string' }, mix_level: { type: 'number' }, muted: { type: 'integer' } }, required: ['track', 'slot'] } },
          { name: 'fl_hotkey', description: 'hotkey', inputSchema: { type: 'object', properties: { shortcut: { type: 'string' } }, required: ['shortcut'] } },
          { name: 'fl_windows_list', description: 'windows', inputSchema: { type: 'object', properties: {}, required: [] } },
          { name: 'fl_drag', description: 'drag', inputSchema: { type: 'object', properties: { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, button: { type: 'string' }, steps: { type: 'integer' } }, required: ['x1', 'y1', 'x2', 'y2'] } },
          { name: 'fl_type_text', description: 'type', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
          { name: 'fl_scroll', description: 'scroll', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, delta: { type: 'integer' } }, required: ['x', 'y'] } },
          { name: 'fl_focus_window', description: 'focus', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
          { name: 'playlist_clips_list', description: 'list clips', inputSchema: { type: 'object', properties: { track: { type: 'integer' } }, required: [] } },
          { name: 'playlist_clip_fades', description: 'fades', inputSchema: { type: 'object', properties: { clip_index: { type: 'integer' }, fade_in_ms: { type: 'number' }, fade_out_ms: { type: 'number' } }, required: ['clip_index'] } },
          { name: 'playlist_clip_delete', description: 'delete clip', inputSchema: { type: 'object', properties: { clip_index: { type: 'integer' }, track: { type: 'integer' } }, required: [] } },
          { name: 'playlist_track_control', description: 'pl track', inputSchema: { type: 'object', properties: { track: { type: 'integer' }, mute: { type: 'integer' }, solo: { type: 'integer' } }, required: ['track'] } },
          { name: 'pattern_list', description: 'pat list', inputSchema: { type: 'object', properties: {}, required: [] } },
          { name: 'transport_mode', description: 'transport mode', inputSchema: { type: 'object', properties: { mode: { type: 'string' }, bar: { type: 'integer' } }, required: [] } },
          { name: 'ui_action', description: 'ui', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } },
          { name: 'mixer_eq_set', description: 'eq', inputSchema: { type: 'object', properties: { target_track: { type: 'string' }, band: { type: 'integer' }, gain: { type: 'number' }, freq: { type: 'number' }, bandwidth: { type: 'number' } }, required: ['target_track'] } },
          { name: 'mixer_track_advanced', description: 'adv', inputSchema: { type: 'object', properties: { target_track: { type: 'string' }, stereo_separation: { type: 'number' } }, required: ['target_track'] } },
          { name: 'mix_meters', description: 'meters', inputSchema: { type: 'object', properties: { max_tracks: { type: 'integer' } }, required: [] } },
          { name: 'live_audio_analyze', description: 'wasapi', inputSchema: { type: 'object', properties: { duration_ms: { type: 'integer' } }, required: [] } },
          { name: 'mixer_automate_curve', description: 'curve', inputSchema: { type: 'object', properties: { event_id: { type: 'integer' }, start_bar: { type: 'number' }, end_bar: { type: 'number' }, start_val: { type: 'integer' }, end_val: { type: 'integer' }, shape: { type: 'string' }, points: { type: 'integer' } }, required: ['event_id'] } },
          { name: 'playlist_clip_slice', description: 'slice', inputSchema: { type: 'object', properties: { clip_index: { type: 'integer' }, at_bar: { type: 'number' } }, required: ['clip_index', 'at_bar'] } },
          { name: 'channel_advanced', description: 'ch adv', inputSchema: { type: 'object', properties: { target_channel: { type: 'string' }, pitch: { type: 'number' }, open_settings: { type: 'integer' } }, required: ['target_channel'] } },
        ];
      },
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'live_audio_analyze') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              ok: true,
              sample_rate: 48000,
              peak_db: -3.2,
              rms_db: -14.5,
              lufs_approx: -15.2,
              crest_db: 11.3,
              correlation: 0.92,
              stereo_width: 0.28,
              bands: { sub_db: -24, bass_db: -18, low_mid_db: -21, mid_db: -19, presence_db: -22, air_db: -28 },
              diagnostics: [],
            }),
          };
        }
        if (name === 'playlist_clips_list') {
          return { ok: true, isError: false, text: JSON.stringify({ ok: true, clips: [{ index: 0, track: 1, length_bars: 12 }] }) };
        }
        if (name === 'playlist_clip_add') {
          return { ok: true, isError: false, text: '{"ok":true,"index":1}' };
        }
        if (name === 'pattern_list') {
          return { ok: true, isError: false, text: '* #2 Beat Main (16 steps)' };
        }
        if (name === 'pattern_create') {
          const idx = calls.filter(([n]) => n === 'pattern_create').length + 1;
          return { ok: true, isError: false, text: `Created & selected pattern #${idx} ('${args?.name ?? 'Pat'}').` };
        }
        if (name === 'get_browser_names') {
          return {
            ok: true,
            isError: false,
            text: [
              'Plugin database/Generators/Synth/FLEX',
              'Plugin database/Generators/Synth/Sytrus',
              'Plugin database/Effects/Filter/Fruity Parametric EQ 2',
              'Plugin database/Effects/Dynamics/Fruity Compressor',
              'Plugin database/Effects/Delay/Fruity Reeverb 2',
              'Plugin database/Effects/Delay/Fruity Delay 3',
            ].join('\n'),
          };
        }
        if (name === 'list_channel_names') {
          return { ok: true, isError: false, text: channels.map((c) => `${c.index}: ${c.name} (${c.plugin})`).join('\n') };
        }
        if (name === 'add_channel') {
          const idx = channels.length + 1;
          channels.push({ index: idx, name: String(args.plugin), plugin: String(args.plugin) });
          return { ok: true, isError: false, text: 'ok' };
        }
        if (name === 'rename_channels') {
          const map = JSON.parse(String(args.channel_mapping));
          for (const ch of channels) if (map[String(ch.index)]) ch.name = map[String(ch.index)];
          return { ok: true, isError: false, text: 'ok' };
        }
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              tempo_bpm: 140,
              active_channels: [
                { index: 1, name: 'Lead', generator_plugin: 'FLEX', routed_to_mixer_track: 16 },
                { index: 2, name: 'Snare', generator_plugin: 'Sampler', routed_to_mixer_track: 12 },
              ],
              active_mixer_tracks: [
                { index: 0, name: 'Master', volume_db: 0, effect_plugins: [] },
                { index: 16, name: 'Lead', volume_db: -6, effect_plugins: [] },
                { index: 18, name: 'Vocals', volume_db: -4, effect_plugins: [] },
              ],
            }),
          };
        }
        if (name === 'get_plugin_parameter_list') {
          return { ok: true, isError: false, text: 'Index 1: Band 1 level\nIndex 2: Band 2 level\nIndex 3: Band 4 level\nIndex 4: Band 5 level\nIndex 5: Band 7 level\nIndex 6: Threshold\nIndex 7: Wet' };
        }
        if (name === 'run_piano_roll_script') {
          const src = String(args?.source ?? '');
          if (src.includes('FLAI_NOTES:')) {
            return {
              ok: true,
              isError: false,
              text: 'RuntimeError: FLAI_NOTES:{"ppq":96,"total":4,"notes":[[69,0,1,0.8,0],[72,1,1,0.75,0],[76,2,1,0.85,0],[74,3,1,0.7,0]]}',
            };
          }
          return { ok: true, isError: false, text: 'Script executed without errors' };
        }
        return { ok: true, isError: false, text: 'ok' };
      },
    };
    const journal = {
      async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
      async read() { return []; },
      async undoLast() { return { reversed: [], skipped: [] }; },
      async undoTo() { return { reversed: [], skipped: [] }; },
    };
    const registry = createToolRegistry(bridge, journal, styles, undefined, uploads);

    const arr = await registry.execute('song_arrange', { styleId: 'trap_dark', bpm: 144, key: 'Am' });
    assert.equal(arr.ok, true);
    assert.match(arr.text, /Создано паттернов по секциям/);
    assert.match(arr.text, /Размещено клипов в Playlist/);
    assert.ok(calls.some(([n]) => n === 'pattern_create'));
    assert.ok(calls.some(([n]) => n === 'arrangement_marker_add'));
    assert.ok(calls.some(([n]) => n === 'playlist_clip_add'));

    const harm = await registry.execute('harmony_layer', { source_channel: 'Lead', target_channel: 'Pad Layer', layer_type: 'pad_chords' });
    assert.equal(harm.ok, true);
    assert.match(harm.text, /pad_chords/);

    const pocket = await registry.execute('vocal_pocket_mix', { vocal_target: 18, beat_targets: ['Lead'] });
    assert.equal(pocket.ok, true);
    assert.match(pocket.text, /Карман 1–4 кГц на Insert 16/);
    assert.match(pocket.text, /Vocal Reverb/);

    const ref = await registry.execute('reference_match', { file_id: refRec.id });
    assert.equal(ref.ok, true);
    assert.match(ref.text, /Спектр:/);
    assert.match(ref.text, /Master EQ/);

    const fill = await registry.execute('drum_fill', { channel: 'Snare', style: 'trap', bar: 4 });
    assert.equal(fill.ok, true);
    assert.match(fill.text, /Сбивка \(trap\)/);

    const fxc = await registry.execute('effect_control', { track: 16, slot: 1, mix: 45, muted: true });
    assert.equal(fxc.ok, true);
    assert.match(fxc.text, /Insert 16 слот 1/);

    const fxr = await registry.execute('effect_remove', { track: 16, slot: 1 });
    assert.equal(fxr.ok, true);
    assert.match(fxr.text, /Удалены FX-слоты \[1\]/);

    const hk = await registry.execute('fl_interact', { action: 'hotkey', shortcut: 'Ctrl+B' });
    assert.equal(hk.ok, true);
    assert.match(hk.text, /Клавиша «Ctrl\+B»/);
    const wl = await registry.execute('fl_interact', { action: 'windows' });
    assert.equal(wl.ok, true);

    const drg = await registry.execute('fl_interact', { action: 'drag', x: 0.3, y: 0.4, x2: 0.3, y2: 0.2 });
    assert.equal(drg.ok, true);
    assert.match(drg.text, /Drag/);

    const typ = await registry.execute('fl_interact', { action: 'type_text', text: 'Serum Pluck' });
    assert.equal(typ.ok, true);
    assert.match(typ.text, /Введён текст/);

    const scr = await registry.execute('fl_interact', { action: 'scroll', x: 0.5, y: 0.5, delta: 3 });
    assert.equal(scr.ok, true);
    assert.match(scr.text, /Scroll/);

    const foc = await registry.execute('fl_interact', { action: 'focus_window', window_query: 'Serum' });
    assert.equal(foc.ok, true);
    assert.match(foc.text, /Окно в фокусе/);

    const callsBeforeSession = calls.length;
    const vbs = await registry.execute('vocal_beat_session', { vocal_mixer_track: 18, beat_bars: 4 });
    assert.equal(vbs.ok, true);
    assert.match(vbs.text, /Сессия «Вокал \+ Бит» собрана/);
    assert.match(vbs.text, /Паттерн бита #2 расставлен на Track 2 \(3 клипов, 12 тактов\)/);
    const sessionCalls = calls.slice(callsBeforeSession);
    assert.equal(sessionCalls.filter(([n]) => n === 'playlist_clip_add').length, 3);
    assert.ok(sessionCalls.some(([n, a]) => n === 'transport_mode' && a.mode === 'song'));
    assert.ok(sessionCalls.some(([n]) => n === 'play'));

    const amm = await registry.execute('auto_mix_master', { vocal_track: 18, target_headroom_db: -6 });
    assert.equal(amm.ok, true);
    assert.match(amm.text, /Автосведение и мастер завершены/);
    assert.ok(calls.some(([n]) => n === 'mixer_eq_set'));
    assert.ok(calls.some(([n]) => n === 'mixer_track_advanced'));

    const live = await registry.execute('live_audio_listen', { duration_ms: 400 });
    assert.equal(live.ok, true);
    assert.match(live.text, /LUFS/);

    const ac = await registry.execute('automation_curve', { event_id: 42, start_bar: 1, end_bar: 5, shape: 'smooth', points: 12 });
    assert.equal(ac.ok, true);
    assert.match(ac.text, /Кривая автоматизации/);

    const acp = await registry.execute('audio_clip_process', { clip_index: 0, channel: 'Lead', source_bpm: 120, target_bpm: 140, fade_in_ms: 25, slice_at_bar: 3 });
    assert.equal(acp.ok, true);
    assert.match(acp.text, /Фейды\/гейн/);
    assert.match(acp.text, /Разрезание/);

    const exp = await registry.execute('project_export_action', { action: 'save_new_version' });
    assert.equal(exp.ok, true);
    assert.match(exp.text, /Ctrl\+N/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSystemPrompt stays slim without duplicate JSON schema dump and includes tool/genre guide', () => {
  const prompt = buildSystemPrompt({
    catalog: CATALOG_SEED,
    inventory: {
      generators: [{ name: 'Sytrus', category: 'Synth', isCustom: false }],
      effects: [{ name: 'Fruity Soft Clipper', category: 'Distortion', isCustom: false }],
    },
    goal: 'сделай фонк',
  });
  assert.equal(prompt.includes('Схемы доменных инструментов:'), false);
  assert.match(prompt, /## Карта инструментов и жанров/);
  assert.match(prompt, /Фонк \(Phonk\)/);
  assert.match(prompt, /НИКОГДА не используй пустой `Sampler`/);
});

test('track_control resolves "808" on unrouted channels via Channel Rack and matches role-named mixer tracks', async () => {
  const calls = [];
  let sessionMode = 'unrouted_channel';
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_session_context') {
        if (sessionMode === 'unrouted_channel') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              active_channels: [{ index: 2, name: 'Sub_808', plugin: '3x Osc', routed_to_mixer_track: 0 }],
              active_mixer_tracks: [{ index: 0, name: 'Master' }],
            }),
          };
        }
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            active_channels: [],
            active_mixer_tracks: [
              { index: 0, name: 'Master' },
              { index: 5, name: 'Phonk_Bass' },
            ],
          }),
        };
      }
      if (name === 'get_channel_volumes') {
        return { ok: true, isError: false, text: 'Channel 2: -4.0 dB' };
      }
      if (name === 'get_mixer_tracks_volume') {
        return { ok: true, isError: false, text: 'Track 5: -6.0 dB' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const chRes = await registry.execute('track_control', { target: '808', delta_db: 1 });
  assert.equal(chRes.ok, true);
  assert.match(chRes.text, /Канал 2 \(«Sub_808»/);
  assert.match(chRes.text, /-4 → -3 dB/);
  const chVolCall = calls.find(([n]) => n === 'set_channels_volume_db');
  assert.deepEqual(chVolCall?.[1], { target_channels: '2', volume_db: '-3' });
  assert.equal(calls.some(([n]) => n === 'set_mixer_tracks_volume_db'), false);

  sessionMode = 'role_mixer_track';
  const trRes = await registry.execute('track_control', { target: '808', delta_db: 1 });
  assert.equal(trRes.ok, true);
  assert.match(trRes.text, /Дорожка 5/);
  assert.match(trRes.text, /-6 → -5 dB/);
  const trVolCall = calls.find(([n]) => n === 'set_mixer_tracks_volume_db');
  assert.deepEqual(trVolCall?.[1], { target_tracks: '5', volume_db: '-5' });
});

test('validateSettings accepts reasoningEffort auto..max and rejects invalid levels', () => {
  const base = {
    authMode: 'api_key',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o',
    temperature: 0.7,
    temperatureMode: 'auto',
    reasoningEffort: 'auto',
  };
  for (const level of ['auto', 'low', 'medium', 'high', 'max']) {
    const next = validateSettings({ reasoningEffort: level }, base);
    assert.equal(next.reasoningEffort, level);
  }
  assert.throws(() => validateSettings({ reasoningEffort: 'ultra' }, base), /reasoningEffort/);
});

test('parseChannelNames preserves "808 Glide [3x Osc]" and extracts plugin tag for bassline_write', async () => {
  const calls = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'list_channel_names') {
        return {
          ok: true,
          isError: false,
          text: '1: Kick\n8: 808 Glide [3x Osc]',
        };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });
  const ch = await registry.resolveChannel('808 Glide');
  assert.equal(ch.index, 8);
  assert.equal(ch.name, '808 Glide');
  assert.equal(ch.plugin, '3x Osc');

  const bass = await registry.execute('bassline_write', {
    channel: '808 Glide',
    key: 'Fm',
    roots: ['F', 'Db', 'Bb', 'C'],
    style: 'phonk',
    bars: 4,
    slides: true,
  });
  assert.equal(bass.ok, true);
  assert.match(bass.text, /808 Glide/);
});

test('instrument_add with explicit name creates new channel instead of reusing template 808 channel, and inferRoleFromText resolves multi-word 808 targets', async () => {
  const channels = [
    { index: 1, name: '808 Kick', plugin: 'Sampler' },
    { index: 2, name: '808 Clap', plugin: 'Sampler' },
    { index: 3, name: '808 HiHat', plugin: 'Sampler' },
    { index: 4, name: '808 Snare', plugin: 'Sampler' },
    { index: 5, name: '808 Astronomic', plugin: 'FLEX' },
  ];
  const calls = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Generators,Effects' };
        if (args?.name === 'Plugin database/Installed/Generators') return { ok: true, isError: false, text: 'Fruity/3x Osc.fst' };
        return { ok: true, isError: false, text: '' };
      }
      if (name === 'list_channel_names') {
        return {
          ok: true,
          isError: false,
          text: channels.map((c) => `${c.index}: ${c.name} [${c.plugin}]`).join('\n'),
        };
      }
      if (name === 'add_channel') {
        channels.push({ index: channels.length + 1, name: String(args?.plugin ?? '3x Osc'), plugin: String(args?.plugin ?? '3x Osc') });
        return { ok: true, isError: false, text: 'added' };
      }
      if (name === 'rename_channels') {
        const map = JSON.parse(String(args?.channel_mapping ?? '{}'));
        for (const [idx, newName] of Object.entries(map)) {
          const hit = channels.find((c) => c.index === Number(idx));
          if (hit) hit.name = String(newName);
        }
        return { ok: true, isError: false, text: 'renamed' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const addRes = await registry.execute('instrument_add', { role: 'bass', plugin: '3x Osc', name: '808 Rage' });
  assert.equal(addRes.ok, true);
  assert.match(addRes.text, /Добавлен канал «808 Rage»/);
  assert.equal(channels.some((c) => c.name === '808 Rage'), true);

  const bassRes = await registry.execute('bassline_write', {
    channel: '808 Rage',
    key: 'Am',
    roots: ['A', 'F', 'G', 'E'],
    style: 'rage',
    bars: 4,
    slides: true,
  });
  assert.equal(bassRes.ok, true);
  assert.match(bassRes.text, /808 Rage/);

  // Multi-word lookup even when channel name differs ("Sub Rage 808" fallback to 808 Astronomic / 808 Rage via role)
  const resolvedFallback = await registry.resolveChannel('Sub Rage 808');
  assert.ok(['808 Astronomic', '808 Rage'].includes(resolvedFallback.name));
});

test('effect_add normalizes FL spelling ("Fruity Reverb 2" -> "Fruity Reeverb 2") and supports Russian effect aliases', async () => {
  const calls = [];
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Effects,Generators' };
        if (args?.name === 'Plugin database/Effects') return { ok: true, isError: false, text: 'Delay Reverb/Fruity Reeverb 2.fst' };
        return { ok: true, isError: false, text: '' };
      }
      if (name === 'get_session_context') {
        return {
          ok: true,
          isError: false,
          text: JSON.stringify({
            active_channels: [{ index: 1, name: 'Lead', plugin: 'FLEX', routed_to_mixer_track: 16 }],
            active_mixer_tracks: [{ index: 16, name: 'Lead', effect_plugins: [] }],
          }),
        };
      }
      if (name === 'get_plugin_parameter_list') {
        return { ok: true, isError: false, text: '1: Wet level\n2: Decay time' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  const rev = await registry.execute('effect_add', { plugin: 'Fruity Reverb 2', target: 'Lead' });
  assert.equal(rev.ok, true);
  assert.match(rev.text, /Fruity Reeverb 2/);
  const addCall = calls.find(([n]) => n === 'add_effect');
  assert.equal(addCall?.[1]?.plugin, 'Fruity Reeverb 2');

  const ruRev = await registry.execute('effect_add', { plugin: 'реверб', target: 'Lead' });
  assert.equal(ruRev.ok, true);
  assert.match(ruRev.text, /Fruity Reeverb 2/);
});

test('harmony_layer finds non-empty replacement channel or uses Am seed, and bassline_write auto-creates missing channel', async () => {
  let activeChannels = [
    { index: 1, name: 'Yeat Lead Saw', plugin: 'Sytrus' },
    { index: 2, name: 'Pad Rage', plugin: 'FLEX' },
  ];
  let notesByChannel = new Map([
    [1, []],
    [2, [[60, 0, 1, 0.8, 0], [63, 1, 1, 0.8, 0], [67, 2, 1, 0.8, 0]]],
  ]);
  let openedIndex = 1;
  const bridge = {
    status: () => ({ state: 'ready' }),
    getCatalog: async () => CATALOG_SEED,
    async call(name, args) {
      if (name === 'get_browser_names') {
        if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Generators,Effects' };
        if (args?.name === 'Plugin database/Generators') return { ok: true, isError: false, text: 'Fruity/3x Osc.fst\nFruity/Sytrus.fst' };
        return { ok: true, isError: false, text: '' };
      }
      if (name === 'list_channel_names') {
        return { ok: true, isError: false, text: activeChannels.map((c) => `${c.index}: ${c.name} [${c.plugin}]`).join('\n') };
      }
      if (name === 'open_piano_roll_for_channel') {
        openedIndex = Number(args?.target_channel ?? 1);
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'run_piano_roll_script') {
        const script = String(args?.source ?? '');
        if (script.includes('FLAI_NOTES:')) {
          const list = notesByChannel.get(openedIndex) ?? [];
          return {
            ok: true,
            isError: false,
            text: `RuntimeError (FLAI_NOTES:${JSON.stringify({ ppq: 96, total: list.length, notes: list })})`,
          };
        }
        return { ok: true, isError: false, text: 'ok' };
      }
      if (name === 'add_channel') {
        activeChannels.push({ index: activeChannels.length + 1, name: String(args?.plugin ?? '3x Osc'), plugin: String(args?.plugin ?? '3x Osc') });
        return { ok: true, isError: false, text: 'added' };
      }
      if (name === 'rename_channels') {
        const map = JSON.parse(String(args?.channel_mapping ?? '{}'));
        for (const [idx, newName] of Object.entries(map)) {
          const hit = activeChannels.find((c) => c.index === Number(idx));
          if (hit) hit.name = String(newName);
        }
        return { ok: true, isError: false, text: 'renamed' };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };
  const journal = {
    async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
    async read() { return []; },
    async undoLast() { return { reversed: [], skipped: [] }; },
    async undoTo() { return { reversed: [], skipped: [] }; },
  };
  const registry = createToolRegistry(bridge, journal, { get: () => { throw new Error('no style'); }, list: () => [] });

  // 1) Yeat Lead Saw has 0 notes -> auto-falls back to Pad Rage
  const res1 = await registry.execute('harmony_layer', { source_channel: 'Yeat Lead Saw', layer_type: 'counter_melody', target_channel: 'Counter Saw' });
  assert.equal(res1.ok, true);
  assert.match(res1.text, /Pad Rage/);

  // 2) ALL channels empty -> falls back cleanly to Am seed without failing
  notesByChannel = new Map([[1, []], [2, []], [3, []]]);
  const res2 = await registry.execute('harmony_layer', { source_channel: 'Yeat Lead Saw', layer_type: 'pad_chords', target_channel: 'Backup Pad' });
  assert.equal(res2.ok, true);
  assert.match(res2.text, /базовый гармонический слой Am/);

  // 3) bassline_write on non-existent channel auto-creates it instead of throwing "не найден"
  const res3 = await registry.execute('bassline_write', { channel: 'Fresh 808', key: 'Am', roots: ['A', 'F'], style: 'rage', bars: 2 });
  assert.equal(res3.ok, true);
  assert.equal(activeChannels.some((c) => c.name === 'Fresh 808'), true);
});

test('sample/preset indexer, sample_load, preset_load, sidechain_setup, full_track_build, auto_mix_critic, generator fallback, drop_gap & sampleDirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-samples-'));
  const customKit = join(dir, 'MyPhonkKit');
  const flRoot = join(dir, 'FLRoot');
  const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
  const styles = loadStyles(stylesDir);
  try {
    mkdirSync(join(customKit, '808'), { recursive: true });
    mkdirSync(join(customKit, 'Cowbells'), { recursive: true });
    mkdirSync(join(flRoot, 'Data', 'Patches', 'Packs', 'Drums', 'Kicks'), { recursive: true });
    mkdirSync(join(flRoot, 'Data', 'Patches', 'Packs', 'Risers'), { recursive: true });
    mkdirSync(join(flRoot, 'Data', 'Patches', 'Plugin presets', 'Generators', 'Sytrus'), { recursive: true });

    writeFileSync(join(customKit, '808', 'Phonk_Spinz_808.wav'), Buffer.alloc(16));
    writeFileSync(join(customKit, 'Cowbells', 'Memphis_Cowbell_1.wav'), Buffer.alloc(16));
    writeFileSync(join(flRoot, 'Data', 'Patches', 'Packs', 'Drums', 'Kicks', 'Punch_Kick.wav'), Buffer.alloc(16));
    writeFileSync(join(flRoot, 'Data', 'Patches', 'Packs', 'Risers', 'Dark_Riser_Sweep.wav'), Buffer.alloc(16));
    writeFileSync(join(flRoot, 'Data', 'Patches', 'Plugin presets', 'Generators', 'Sytrus', 'Memphis Cowbell.fst'), Buffer.alloc(16));
    writeFileSync(join(flRoot, 'Data', 'Patches', 'Plugin presets', 'Generators', 'Sytrus', 'Dark Pad.fst'), Buffer.alloc(16));

    const lib = await scanSampleLibrary([customKit], flRoot);
    const best808 = findBestSample(lib, { role: '808', genre: 'phonk' });
    assert.equal(best808?.name, 'Phonk_Spinz_808');
    assert.equal(best808?.isCustom, true);

    const bestPreset = findBestPreset(lib, { plugin: 'Sytrus', query: 'cowbell', genre: 'phonk' });
    assert.equal(bestPreset?.name, 'Memphis Cowbell');

    // validateSettings sampleDirs support
    const cfgNext = validateSettings(
      { sampleDirs: `${customKit}\n${customKit}\nD:\\Kits\\Trap` },
      { authMode: 'api_key', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-4o', temperature: 0.7, temperatureMode: 'auto', reasoningEffort: 'auto', sampleDirs: [] },
    );
    assert.deepEqual(cfgNext.sampleDirs, [customKit, 'D:\\Kits\\Trap']);

    const channels = [
      { index: 1, name: 'Kick', plugin: 'Sampler', track: 11 },
      { index: 2, name: '808', plugin: 'Sampler', track: 15 },
      { index: 3, name: 'Lead', plugin: 'Sytrus', track: 16 },
    ];
    const calls = [];
    let liveIter = 0;
    const extraCatalog = [
      ...CATALOG_SEED,
      { name: 'fl_load_channel_file', description: 'load', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, target_channel: { type: 'string' } }, required: [] } },
      { name: 'channel_cut_itself', description: 'cut', inputSchema: { type: 'object', properties: { target_channel: { type: 'string' }, cut_group: { type: 'integer' } }, required: [] } },
      { name: 'mixer_sidechain_route', description: 'sc', inputSchema: { type: 'object', properties: { source_track: { type: 'string' }, dest_track: { type: 'string' }, level: { type: 'number' }, active: { type: 'integer' } }, required: [] } },
      { name: 'pattern_create', description: 'pc', inputSchema: { type: 'object', properties: { name: { type: 'string' }, colour: { type: 'string' }, length_steps: { type: 'integer' } }, required: [] } },
      { name: 'playlist_clip_add', description: 'pca', inputSchema: { type: 'object', properties: { track: { type: 'integer' }, position_bars: { type: 'number' }, length_bars: { type: 'number' }, pattern: { type: 'integer' } }, required: [] } },
      { name: 'arrangement_marker_add', description: 'ama', inputSchema: { type: 'object', properties: { name: { type: 'string' }, bar: { type: 'integer' } }, required: [] } },
      { name: 'transport_mode', description: 'tm', inputSchema: { type: 'object', properties: { mode: { type: 'string' }, song_pos_bars: { type: 'integer' } }, required: [] } },
      { name: 'live_audio_analyze', description: 'laa', inputSchema: { type: 'object', properties: { duration_ms: { type: 'integer' } }, required: [] } },
      { name: 'mixer_eq_set', description: 'meq', inputSchema: { type: 'object', properties: { target_track: { type: 'string' }, band: { type: 'integer' }, gain: { type: 'number' } }, required: [] } },
      { name: 'mixer_track_advanced', description: 'mta', inputSchema: { type: 'object', properties: { target_track: { type: 'string' }, stereo_separation: { type: 'number' } }, required: [] } },
      { name: 'channel_groove_quantize', description: 'cgq', inputSchema: { type: 'object', properties: { action: { type: 'string' }, message: { type: 'string' } }, required: [] } },
    ];
    let patCounter = 1;
    const bridge = {
      status: () => ({ state: 'ready' }),
      getCatalog: async () => extraCatalog,
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'get_browser_names') {
          if (args?.name === 'Plugin database') return { ok: true, isError: false, text: 'Generators,Effects' };
          if (args?.name === 'Plugin database/Installed/Generators') return { ok: true, isError: false, text: 'Fruity/Sytrus.fst\nFruity/Sampler.fst' };
          if (args?.name === 'Plugin database/Installed/Effects') return { ok: true, isError: false, text: 'Dynamics/Fruity Limiter.fst\nEQ/Fruity Parametric EQ 2.fst\nSaturation/Fruity Soft Clipper.fst' };
          return { ok: true, isError: false, text: '' };
        }
        if (name === 'list_channel_names') {
          return { ok: true, isError: false, text: channels.map((c) => `${c.index}: ${c.name} [${c.plugin}]`).join('\n') };
        }
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              active_channels: channels.map((c) => ({ index: c.index, name: c.name, plugin: c.plugin, routed_to_mixer_track: c.track })),
              active_mixer_tracks: [
                { index: 0, name: 'Master', effect_plugins: [] },
                { index: 11, name: 'Kick', effect_plugins: [] },
                { index: 15, name: '808', effect_plugins: [] },
                { index: 16, name: 'Lead', effect_plugins: [] },
              ],
            }),
          };
        }
        if (name === 'get_plugin_parameter_list') {
          return { ok: true, isError: false, text: '1: COMP Threshold\n2: COMP Ratio\n3: COMP Release\n4: COMP Attack' };
        }
        if (name === 'add_channel') {
          channels.push({ index: channels.length + 1, name: String(args?.plugin ?? 'Sampler'), plugin: String(args?.plugin ?? 'Sampler'), track: 10 });
          return { ok: true, isError: false, text: 'added' };
        }
        if (name === 'rename_channels') {
          const map = JSON.parse(String(args?.channel_mapping ?? '{}'));
          for (const [idx, nm] of Object.entries(map)) {
            const hit = channels.find((c) => c.index === Number(idx));
            if (hit) hit.name = String(nm);
          }
          return { ok: true, isError: false, text: 'renamed' };
        }
        if (name === 'pattern_create') {
          patCounter += 1;
          return { ok: true, isError: false, text: `Created & selected pattern #${patCounter} ('${args?.name ?? ''}').` };
        }
        if (name === 'live_audio_analyze') {
          liveIter += 1;
          if (liveIter === 1) {
            return {
              ok: true,
              isError: false,
              text: JSON.stringify({
                ok: true,
                silent: false,
                peak_db: -0.1,
                lufs_approx: -13.5,
                correlation: 0.15,
                bands: { sub_db: -42, low_mid_db: -10, mid_db: -18, high_db: -38 },
              }),
            };
          }
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              ok: true,
              silent: false,
              peak_db: -1.5,
              lufs_approx: -8.6,
              correlation: 0.72,
              bands: { sub_db: -22, low_mid_db: -18, mid_db: -18, high_db: -21 },
            }),
          };
        }
        return { ok: true, isError: false, text: 'ok' };
      },
    };
    const journal = {
      async append(entry) { return { ...entry, ts: new Date().toISOString() }; },
      async read() { return []; },
      async undoLast() { return { reversed: [], skipped: [] }; },
      async undoTo() { return { reversed: [], skipped: [] }; },
    };

    const prevFlRoot = process.env.FLAI_FL_ROOT;
    process.env.FLAI_FL_ROOT = flRoot;
    try {
      const registry = createToolRegistry(bridge, journal, styles, undefined, undefined, async () => [customKit]);

      // Smart generator fallback (missing Serum -> falls back to Sytrus without throwing)
      const genFallback = await registry.execute('instrument_add', { role: 'lead', plugin: 'Serum', name: 'Serum Fallback' });
      assert.equal(genFallback.ok, true);
      assert.match(genFallback.text, /Sytrus/);
      assert.match(genFallback.text, /вместо отсутствующего «Serum»/);

      // sample_load loads custom 808 and triggers Cut Itself
      const smpRes = await registry.execute('sample_load', { role: '808', genre: 'phonk', channel: '808' });
      assert.equal(smpRes.ok, true);
      assert.match(smpRes.text, /Phonk_Spinz_808/);
      assert.match(smpRes.text, /Cut Itself вкл/);

      // preset_load loads Memphis Cowbell.fst into Sytrus channel
      const prsRes = await registry.execute('preset_load', { channel: 'Lead', plugin: 'Sytrus', query: 'cowbell' });
      assert.equal(prsRes.ok, true);
      assert.match(prsRes.text, /Memphis Cowbell/);

      // sidechain_setup routes Kick -> 808 silent send + Fruity Limiter COMP
      const scRes = await registry.execute('sidechain_setup', { source: 'Kick', target: '808', depth: 0.7 });
      assert.equal(scRes.ok, true);
      assert.match(scRes.text, /Insert 11.*→ Insert 15/);
      assert.ok(calls.some(([n, a]) => n === 'mixer_sidechain_route' && a.level === 0));

      // drop_gap + humanize on drum_pattern
      const drumGap = await registry.execute('drum_pattern', { channel: 'Kick', role: 'kick', style: 'phonk', bars: 4, drop_gap: true, humanize: 0.4 });
      assert.equal(drumGap.ok, true);
      const lastScriptCall = [...calls].reverse().find(([n, a]) => n === 'run_piano_roll_script' && String(a?.source ?? '').includes('addNote'));
      assert.ok(lastScriptCall);
      assert.equal(String(lastScriptCall[1].source).includes('15.'), false); // last 2 beats (14..16) gapped cleanly!

      // auto_mix_critic runs closed loop until balanced
      const criticRes = await registry.execute('auto_mix_critic', { genre: 'phonk', target_lufs: -8.5, iterations: 2 });
      assert.equal(criticRes.ok, true);
      assert.match(criticRes.text, /снят клиппинг/);
      assert.match(criticRes.text, /баланс в норме/);

      // full_track_build 5-stage build
      const fullRes = await registry.execute('full_track_build', { style: 'phonk', bars: 64, seed: 42 });
      assert.equal(fullRes.ok, true);
      assert.match(fullRes.text, /\[1\/5\].*\[5\/5\]/s);
      assert.ok(calls.some(([n]) => n === 'playlist_clip_add'));
      assert.ok(calls.some(([n]) => n === 'arrangement_marker_add'));

      // project_export_action macro
      const macroRes = await registry.execute('project_export_action', { action: 'switch_stretch_mode' });
      assert.equal(macroRes.ok, true);
      assert.match(macroRes.text, /Stretch/);
    } finally {
      if (prevFlRoot === undefined) delete process.env.FLAI_FL_ROOT;
      else process.env.FLAI_FL_ROOT = prevFlRoot;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
