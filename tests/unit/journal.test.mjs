import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileJournal, Snapshotter } from '../../apps/agent/src/journal.ts';

/** Records calls and returns the same shape the bridge contract uses. */
function fakeBridge(reply = () => ({ ok: true, text: 'ok', isError: false })) {
  const calls = [];
  return {
    calls,
    async call(name, args) {
      calls.push({ name, args });
      return reply(name, args);
    },
  };
}

async function tempJournal(t) {
  const dir = await mkdtemp(join(tmpdir(), 'flai-journal-'));
  const bridge = fakeBridge();
  const journal = new FileJournal(join(dir, 'journal.jsonl'), bridge);
  t.after(async () => {
    await journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, bridge, journal };
}

const tempo = (bpm, before) => ({
  tool: 'set_tempo',
  args: { bpm },
  before: { bpm: before },
  after: { bpm },
  ok: true,
});

test('undoLast reverses newest first and never repeats an entry', async (t) => {
  const { bridge, journal } = await tempJournal(t);
  const first = await journal.append(tempo(140, 120));
  const second = await journal.append({
    tool: 'set_channels_volume_db',
    args: { target_channels: '1', volume_db: '-6' },
    before: { target_channels: 'mapping', volume_db: '{"1":-12}' },
    after: { target_channels: 'mapping', volume_db: '{"1":-6}' },
    ok: true,
  });
  const third = await journal.append({
    tool: 'mute_channels',
    args: { target_channels: '2', muted: 1 },
    before: { target_channels: '2', muted: 0 },
    after: { target_channels: '2', muted: 1 },
    ok: true,
  });

  const one = await journal.undoLast();
  assert.deepEqual(one.reversed, ['mute_channels']);
  assert.deepEqual(bridge.calls.at(-1), { name: 'mute_channels', args: { target_channels: '2', muted: 0 } });

  const two = await journal.undoLast();
  assert.deepEqual(two.reversed, ['set_channels_volume_db']);
  assert.deepEqual(bridge.calls.at(-1), {
    name: 'set_channels_volume_db',
    args: { target_channels: 'mapping', volume_db: '{"1":-12}' },
  });

  // Already-compensated rows are not replayed a second time.
  const three = await journal.undoLast();
  assert.deepEqual(three.reversed, ['set_tempo']);
  assert.deepEqual(bridge.calls.at(-1), { name: 'set_tempo', args: { bpm: 120 } });

  const entries = await journal.read(100);
  const compensations = entries.filter((entry) => entry.tool === 'journal.undo');
  assert.deepEqual(
    compensations.map((entry) => entry.args.of),
    [third.ts, second.ts, first.ts],
  );
});

test('undoLast falls through snapshots and irreversible calls, reporting them', async (t) => {
  const { bridge, journal } = await tempJournal(t);
  await journal.append(tempo(110, 100));
  await journal.append({ tool: 'add_channel', args: { plugin: 'Sampler' }, ok: true });
  await journal.append({ tool: 'project_snapshot', args: {}, ok: true });
  await journal.append({
    tool: 'rename_channels',
    args: { channel_mapping: '{"1":"BASS"}' },
    before: { channel_mapping: '{"1":"808"}' },
    ok: true,
  });

  const report = await journal.undoLast();
  assert.deepEqual(report.reversed, ['rename_channels']);
  assert.ok(report.skipped.some((line) => line.startsWith('project_snapshot:')));
  assert.deepEqual(bridge.calls, [{ name: 'rename_channels', args: { channel_mapping: '{"1":"808"}' } }]);
  assert.equal((await journal.read(100)).filter((entry) => entry.tool === 'project_snapshot').length, 1);
});

test('undoTo stops at the target and walks newest-first', async (t) => {
  const { bridge, journal } = await tempJournal(t);
  const mark = await journal.append(tempo(125, 120));
  await journal.append({ tool: 'project_snapshot', args: {}, ok: true });
  const later = await journal.append({
    tool: 'set_channels_pan',
    args: { target_channels: '1', pan: '1' },
    before: { target_channels: '1', pan: '-0.5' },
    ok: true,
  });
  const newest = await journal.append({
    tool: 'set_mixer_routing',
    args: { source_track: '1', dest_track: '2', active: 1, level: 1 },
    before: { source_track: '1', dest_track: '2', active: 0, level: 0.5 },
    ok: true,
  });

  const report = await journal.undoTo(mark.ts);
  assert.deepEqual(report.reversed, ['set_mixer_routing', 'set_channels_pan']);
  assert.deepEqual(bridge.calls, [
    { name: 'set_mixer_routing', args: { source_track: '1', dest_track: '2', active: 0, level: 0.5 } },
    { name: 'set_channels_pan', args: { target_channels: '1', pan: '-0.5' } },
  ]);
  assert.deepEqual(report.skipped, ['project_snapshot: snapshot']);
  assert.ok(newest.ts > later.ts);
});

test('entries without before state and failed bridge calls are skipped, not reversed', async (t) => {
  const { bridge, journal } = await tempJournal(t);
  await journal.append(tempo(150, 140));
  await journal.append({ tool: 'set_channels_pan', args: { target_channels: '1', pan: '0' }, before: {}, ok: true });
  const withoutBefore = await journal.append({
    tool: 'set_channels_volume',
    args: { target_channels: '1', volume: '0.5' },
    ok: true,
  });

  const report = await journal.undoLast();
  assert.deepEqual(report.reversed, ['set_tempo']);
  assert.ok(report.skipped.some((line) => line === 'set_channels_volume: no before state'));
  assert.ok(report.skipped.some((line) => line === 'set_channels_pan: before state lacks target_channels'));
  assert.equal(withoutBefore.tool, 'set_channels_volume');

  bridge.call = async () => ({ ok: false, text: 'FL timeout', isError: true });
  await journal.append(tempo(160, 150));
  const failed = await journal.undoLast();
  assert.deepEqual(failed.reversed, []);
  assert.deepEqual(failed.skipped, ['set_tempo: FL timeout']);
});

test('read(limit) returns the newest entries on a torn file', async (t) => {
  const { journal } = await tempJournal(t);
  for (let i = 0; i < 4; i += 1) await journal.append(tempo(120 + i, 120 + i - 1));
  await appendFile(journal.path, '{"ts":"torn","tool":\n');
  const tail = await journal.read(2);
  assert.equal(tail.length, 2);
  assert.deepEqual(tail.map((entry) => entry.args.bpm), [122, 123]);
  assert.deepEqual(await journal.read(0), []);
  await assert.rejects(journal.undoTo('missing'), /not found/);
});

test('Snapshotter reads before-state once per plan and journals it', async (t) => {
  const { bridge, journal } = await tempJournal(t);
  bridge.call = async (name) => ({ ok: true, text: `read:${name}`, isError: false });
  const snapshots = new Snapshotter(bridge, journal);

  assert.equal(await snapshots.ensure('plan-1'), true);
  assert.equal(await snapshots.ensure('plan-1'), false);
  const entries = await journal.read(10);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tool, 'project_snapshot');
  assert.deepEqual(entries[0].before, {
    session: 'read:get_session_context',
    tempo: 'read:get_tempo',
    routing: 'read:get_mixer_routing',
  });

  const failing = { async call() { return { ok: false, text: 'down', isError: true }; } };
  const broken = new Snapshotter(failing, journal);
  await assert.rejects(broken.ensure('plan-2'), /snapshot failed/);
  assert.equal((await journal.read(10)).at(-1).ok, false);
});
