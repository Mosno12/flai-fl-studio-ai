import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { synthesizeOneShotWav } from '../../apps/agent/src/synth-dsp.ts';
import { analyzeReferenceStructure, analyzeVocalContour, UploadStore } from '../../apps/agent/src/uploads.ts';
import { ChainStore } from '../../apps/agent/src/chains.ts';
import { createToolRegistry } from '../../apps/agent/src/tools.ts';
import { FileJournal } from '../../apps/agent/src/journal.ts';
import { loadStyles } from '../../apps/agent/src/styles.ts';
import { loadConfig } from '../../apps/agent/src/config.ts';
import { parsePlan } from '../../apps/agent/src/llm.ts';
import { CATALOG_SEED } from '../../apps/agent/src/tool-schemas.ts';
import { startServer } from '../../apps/agent/src/server.ts';

function buildPcm16MonoWav(sampleRate, samples) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-0.999, Math.min(0.999, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

test('DSP one-shot synthesizer produces valid 24-bit WAV buffers for 808, cowbell, kick, riser', () => {
  for (const kind of ['808_spinz', '808_dist', 'cowbell', 'kick', 'snare', 'clap', 'hihat', 'riser', 'sub_drop']) {
    const out = synthesizeOneShotWav({ kind, note: 'F1', bpm: 130, bars: 2, seed: 777 });
    assert.equal(out.buffer.toString('ascii', 0, 4), 'RIFF');
    assert.equal(out.buffer.toString('ascii', 8, 12), 'WAVE');
    assert.equal(out.buffer.readUInt16LE(34), 24); // 24-bit PCM
    assert.ok(out.buffer.length > 1000, `${kind} WAV too small`);
    assert.ok(out.durationSec > 0.04);
  }
});

test('analyzeVocalContour detects pitch classes, bar pause, and phrase gaps', () => {
  const sr = 22050;
  const bpm = 120; // 1 bar = 2s, 4 bars = 8s
  const totalSamples = sr * 8;
  const samples = new Float64Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sr;
    const bar = Math.floor(t / 2);
    if (bar === 0 || bar === 3) {
      // Bar 1 & 4: A4 (440 Hz, pitch class 9) + 2nd harmonic
      samples[i] = 0.55 * Math.sin(2 * Math.PI * 440 * t) + 0.15 * Math.sin(2 * Math.PI * 880 * t);
    } else if (bar === 2) {
      // Bar 3: E4 (329.63 Hz, pitch class 4)
      samples[i] = 0.55 * Math.sin(2 * Math.PI * 329.63 * t) + 0.15 * Math.sin(2 * Math.PI * 659.25 * t);
    }
    // Bar 2 is silent pause!
  }
  const wav = buildPcm16MonoWav(sr, samples);
  const analysis = analyzeVocalContour(wav, bpm, 'Am');
  assert.ok(analysis);
  assert.equal(analysis.bpm, 120);
  assert.equal(analysis.key, 'Am');
  assert.equal(analysis.bars.length, 4);
  assert.equal(analysis.bars[0].isPause, false);
  assert.equal(analysis.bars[0].dominantPitchClass, 9); // A
  assert.equal(analysis.bars[1].isPause, true);
  assert.equal(analysis.bars[2].dominantPitchClass, 4); // E
  assert.ok(analysis.phraseGaps.some((g) => g.bar === 2 && g.durationBeats >= 3.0));
});

test('analyzeReferenceStructure detects quiet intro, loud hook drop, quiet outro and 6-band spectrum', () => {
  const sr = 22050;
  const bpm = 120; // 4 bars = 8s; 16 bars = 32s (4 blocks of 4 bars)
  const totalSamples = sr * 32;
  const samples = new Float64Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sr;
    const block = Math.floor(t / 8); // 0=intro, 1=hook, 2=hook, 3=outro
    const amp = block === 1 || block === 2 ? 0.72 : 0.12;
    samples[i] = amp * (0.7 * Math.sin(2 * Math.PI * 60 * t) + 0.3 * Math.sin(2 * Math.PI * 440 * t));
  }
  const wav = buildPcm16MonoWav(sr, samples);
  const ref = analyzeReferenceStructure(wav, bpm, 'Am');
  assert.ok(ref);
  assert.equal(ref.bpm, 120);
  assert.equal(ref.totalBars, 16);
  assert.ok(ref.sections.some((s) => s.kind === 'intro'));
  assert.ok(ref.sections.some((s) => s.kind === 'hook'));
  assert.ok(ref.sections.some((s) => s.kind === 'outro'));
  assert.ok(Number.isFinite(ref.spectrum.subDb));
  assert.ok(Number.isFinite(ref.spectrum.airDb));
});

test('ChainStore + new domain tools (synth_oneshot, vocal_to_chords, reference_clone, chain_preset, native macros)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-up7-'));
  try {
    const home = join(dir, 'home');
    const uploads = new UploadStore(join(home, 'uploads'), null);
    await uploads.load();
    const chains = new ChainStore(home);
    await chains.load();
    const styles = loadStyles(join(process.cwd(), 'styles'));
    const progressEvents = [];
    const calls = [];
    const channels = [
      { index: 1, name: 'Chords Pad', plugin: 'Sytrus', routed_to_mixer_track: 17 },
      { index: 2, name: '808', plugin: 'Sampler', routed_to_mixer_track: 15 },
    ];
    let patId = 0;
    const bridge = {
      status: () => ({ state: 'ready', flVersion: '2026', tempo: 140 }),
      async getCatalog() {
        return [
          { name: 'get_session_context', description: 'ctx', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_browser_names', description: 'br', inputSchema: { type: 'object', properties: {} } },
          { name: 'list_channel_names', description: 'ch', inputSchema: { type: 'object', properties: {} } },
          { name: 'add_channel', description: 'ac', inputSchema: { type: 'object', properties: {} } },
          { name: 'rename_channels', description: 'rc', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_channels_colour', description: 'cc', inputSchema: { type: 'object', properties: {} } },
          { name: 'route_channels_to_mixer', description: 'rm', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_tempo', description: 'st', inputSchema: { type: 'object', properties: {} } },
          { name: 'open_piano_roll_for_channel', description: 'opr', inputSchema: { type: 'object', properties: {} } },
          { name: 'run_piano_roll_script', description: 'rps', inputSchema: { type: 'object', properties: {} } },
          { name: 'add_effect', description: 'ae', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_plugin_parameter_list', description: 'gpl', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_plugin_parameter_value', description: 'spv', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_mixer_tracks_volume_db', description: 'mv', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_mixer_tracks_pan', description: 'mp', inputSchema: { type: 'object', properties: {} } },
          { name: 'fl_load_channel_file', description: 'lcf', inputSchema: { type: 'object', properties: {} } },
          { name: 'channel_cut_itself', description: 'cut', inputSchema: { type: 'object', properties: {} } },
          { name: 'fl_engine_action', description: 'fea', inputSchema: { type: 'object', properties: {} } },
          { name: 'playlist_automation_clip', description: 'pac', inputSchema: { type: 'object', properties: {} } },
          { name: 'pattern_create', description: 'pc', inputSchema: { type: 'object', properties: {} } },
          { name: 'playlist_clip_add', description: 'pca', inputSchema: { type: 'object', properties: {} } },
          { name: 'arrangement_marker_add', description: 'ama', inputSchema: { type: 'object', properties: {} } },
          { name: 'rename_playlist_tracks', description: 'rpt', inputSchema: { type: 'object', properties: {} } },
          { name: 'mixer_sidechain_route', description: 'msr', inputSchema: { type: 'object', properties: {} } },
          { name: 'mixer_eq_set', description: 'meq', inputSchema: { type: 'object', properties: {} } },
          { name: 'transport_mode', description: 'tm', inputSchema: { type: 'object', properties: {} } },
          { name: 'play', description: 'p', inputSchema: { type: 'object', properties: {} } },
        ];
      },
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'get_browser_names') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify([
              'Plugin database/Generators/Synth/Sytrus',
              'Plugin database/Generators/Synth/3x Osc',
              'Plugin database/Effects/Fruity Soft Clipper',
              'Plugin database/Effects/Fruity Limiter',
              'Plugin database/Effects/Fruity Reeverb 2',
            ]),
          };
        }
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              tempo: 140,
              active_channels: channels,
              active_mixer_tracks: [
                {
                  index: 0,
                  name: 'Master',
                  volume_db: 0,
                  pan: 0,
                  effect_plugins: [{ slot: 1, name: 'Fruity Soft Clipper' }],
                },
                { index: 11, name: 'Kick', volume_db: -2 },
                { index: 15, name: '808', volume_db: -4 },
                { index: 16, name: 'Lead', volume_db: -6 },
                { index: 17, name: 'Pad', volume_db: -8 },
              ],
            }),
          };
        }
        if (name === 'list_channel_names') return { ok: true, isError: false, text: JSON.stringify(channels) };
        if (name === 'add_channel') {
          channels.push({ index: channels.length + 1, name: String(args?.plugin ?? 'Sampler'), plugin: String(args?.plugin ?? 'Sampler'), routed_to_mixer_track: 1 });
          return { ok: true, isError: false, text: 'added' };
        }
        if (name === 'rename_channels') {
          const map = JSON.parse(String(args?.channel_mapping ?? '{}'));
          for (const [id, nm] of Object.entries(map)) {
            const hit = channels.find((c) => c.index === Number(id));
            if (hit) hit.name = String(nm);
          }
          return { ok: true, isError: false, text: 'renamed' };
        }
        if (name === 'get_plugin_parameter_list') {
          return { ok: true, isError: false, text: JSON.stringify([{ index: 1, name: 'Threshold', value: 0.45 }]) };
        }
        if (name === 'pattern_create') {
          patId += 1;
          return { ok: true, isError: false, text: `Created pattern #${patId}` };
        }
        if (name === 'fl_engine_action') {
          return { ok: true, isError: false, text: JSON.stringify({ ok: true, action: args?.action }) };
        }
        if (name === 'playlist_automation_clip') {
          return { ok: true, isError: false, text: JSON.stringify({ ok: true, clip_converted: true }) };
        }
        return { ok: true, isError: false, text: JSON.stringify({ ok: true }) };
      },
    };
    const journal = new FileJournal(join(home, 'journal.jsonl'));
    const reg = createToolRegistry(
      bridge,
      journal,
      styles,
      undefined,
      uploads,
      async () => [],
      chains,
      (ev) => progressEvents.push(ev),
      home,
    );

    // 1. synth_oneshot generates Spinz 808 and loads + Cut Itself
    const oneshotRes = await reg.execute('synth_oneshot', { kind: '808_spinz', note: 'F1', seed: 11 });
    assert.equal(oneshotRes.ok, true);
    assert.match(oneshotRes.text, /DSP-ваншот/);
    assert.ok(calls.some(([n]) => n === 'fl_load_channel_file'));
    assert.ok(calls.some(([n]) => n === 'channel_cut_itself'));

    // 2. Save a vocal WAV and run vocal_to_chords with counter-melody in pauses
    const sr = 22050;
    const samples = new Float64Array(sr * 8);
    for (let i = 0; i < samples.length; i += 1) {
      const t = i / sr;
      if (t < 2 || t >= 4) samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * t);
    }
    const vocRec = await uploads.save({ name: 'lead_vocal_120bpm_Am.wav', mime: 'audio/wav', buffer: buildPcm16MonoWav(sr, samples) });
    const v2cRes = await reg.execute('vocal_to_chords', { file: vocRec.id, counter_channel: 'Counter' });
    assert.equal(v2cRes.ok, true);
    assert.match(v2cRes.text, /Контр-мелодия в паузах вокала/);

    // 3. reference_clone emits 5-phase progress events & matches sections
    const refSamples = new Float64Array(sr * 32);
    for (let i = 0; i < refSamples.length; i += 1) {
      const t = i / sr;
      const amp = t >= 8 && t < 24 ? 0.7 : 0.12;
      refSamples[i] = amp * Math.sin(2 * Math.PI * 110 * t);
    }
    const refRec = await uploads.save({ name: 'ref_120bpm_Am.wav', mime: 'audio/wav', buffer: buildPcm16MonoWav(sr, refSamples) });
    const refRes = await reg.execute('reference_clone', { file: refRec.id, style: 'phonk' });
    assert.equal(refRes.ok, true);
    assert.match(refRes.text, /Референс.*деконструирован/);
    assert.equal(progressEvents.length >= 5, true);

    // 4. chain_preset save -> list -> apply -> delete
    const saveCh = await reg.execute('chain_preset', { action: 'save', name: 'Фонк Мастер', target: 'Master' });
    assert.equal(saveCh.ok, true);
    assert.equal(chains.list().length, 1);
    const applyCh = await reg.execute('chain_preset', { action: 'apply', name: 'Фонк Мастер', target: '0' });
    assert.equal(applyCh.ok, true);
    assert.match(applyCh.text, /Fruity Soft Clipper/);
    const delCh = await reg.execute('chain_preset', { action: 'delete', name: 'Фонк Мастер' });
    assert.equal(delCh.ok, true);
    assert.equal(chains.list().length, 0);

    // 5. Native FLEngine macro dispatch + true Playlist automation clip
    const macRes = await reg.execute('project_export_action', { action: 'smart_disable' });
    assert.equal(macRes.ok, true);
    assert.match(macRes.text, /Нативно выполнен макрос/);
    const clipAuto = await reg.execute('automation_curve', { event_id: 123, shape: 'exp', as_clip: true });
    assert.equal(clipAuto.ok, true);
    assert.match(clipAuto.text, /Playlist Automation Clip/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server ReAct self-healing recovers from round-1 tool failure and exposes /chains + /audio/live', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-srv-react-'));
  let mockLlmServer;
  let server;
  try {
    let llmHits = 0;
    mockLlmServer = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      llmHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const planPayload =
        llmHits === 1
          ? {
              reply: 'Пробую первый вариант.',
              goal: 'раунд 1',
              styleId: 'trap_dark',
              seed: 1,
              items: [{ title: 'Проверить tempo', tool: 'set_tempo', args: { bpm: 140 }, destructive: false }],
            }
          : {
              reply: 'Исправил шаг и завершил.',
              goal: 'раунд 2',
              styleId: 'trap_dark',
              seed: 1,
              items: [{ title: 'Запустить play', tool: 'play', args: {}, destructive: false }],
            };
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(planPayload) } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
    const llmPort = mockLlmServer.address().port;

    const home = join(dir, 'home');
    const cfg = {
      ...loadConfig({ env: { FLAI_HOME: home }, port: 0, flVersion: '2026' }),
      token: 'test-token-123456',
    };
    await import('node:fs/promises').then(async ({ mkdir, writeFile }) => {
      await mkdir(home, { recursive: true });
      await writeFile(
        cfg.settingsPath,
        JSON.stringify({ authMode: 'api_key', baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'sk-test', model: 'gpt-4o-mini', temperature: 0.2 }),
        'utf8',
      );
    });

    const bridgeCalls = [];
    const bridge = {
      status: () => ({ state: 'ready', flVersion: '2026', tempo: 140 }),
      async getCatalog() {
        return [
          { name: 'set_tempo', description: 't', inputSchema: { type: 'object', properties: { bpm: { type: 'integer' } }, required: ['bpm'] } },
          { name: 'get_tempo', description: 'gt', inputSchema: { type: 'object', properties: {} } },
          { name: 'play', description: 'p', inputSchema: { type: 'object', properties: {} } },
          { name: 'live_audio_analyze', description: 'laa', inputSchema: { type: 'object', properties: { duration_ms: { type: 'integer' } } } },
          { name: 'get_session_context', description: 'gsc', inputSchema: { type: 'object', properties: {} } },
        ];
      },
      async call(name, args) {
        bridgeCalls.push(name);
        if (name === 'set_tempo') return { ok: false, isError: true, text: 'temporary busy' };
        if (name === 'live_audio_analyze') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              ok: true,
              silent: false,
              lufs_approx: -9.2,
              peak_db: -1.1,
              correlation: 0.85,
              bands: { sub_db: -20, bass_db: -18, low_mid_db: -22, mid_db: -19, presence_db: -21, air_db: -25 },
            }),
          };
        }
        return { ok: true, isError: false, text: 'ok' };
      },
    };
    const journal = new FileJournal(join(home, 'journal.jsonl'));
    server = await startServer({ config: cfg, bridge, journal });

    // Check /audio/live and /chains endpoints
    const liveRes = await fetch(`${server.url}/audio/live?duration_ms=300`, {
      headers: { 'X-FLAI-Token': 'test-token-123456' },
    }).then((r) => r.json());
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.meter.lufs_approx, -9.2);

    const chainsRes = await fetch(`${server.url}/chains`, {
      headers: { 'X-FLAI-Token': 'test-token-123456' },
    }).then((r) => r.json());
    assert.equal(chainsRes.ok, true);
    assert.deepEqual(chainsRes.chains, []);

    // Trigger chat and confirm round 1 failure self-heals into round 2
    const events = [];
    const esCtrl = new AbortController();
    const sseReady = (async () => {
      const sseRes = await fetch(`${server.url}/events?token=test-token-123456`, { signal: esCtrl.signal });
      const reader = sseRes.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const chunk of buf.split('\n\n').slice(0, -1)) {
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) {
            const ev = JSON.parse(dataLine.slice(5).trim());
            events.push(ev);
            if (ev.type === 'done') return;
          }
        }
        buf = buf.split('\n\n').at(-1) ?? '';
      }
    })();

    const chatRes = await fetch(`${server.url}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FLAI-Token': 'test-token-123456' },
      body: JSON.stringify({ text: 'Поставь 140 BPM и запусти' }),
    });
    assert.equal(chatRes.status, 202);
    await Promise.race([sseReady, new Promise((_, rej) => setTimeout(() => rej(new Error('SSE done timeout')), 6000))]);
    esCtrl.abort();

    assert.equal(llmHits >= 2, true);
    assert.ok(bridgeCalls.includes('set_tempo'));
    assert.ok(bridgeCalls.includes('play'));
    assert.ok(events.some((e) => e.type === 'notice' && String(e.text).includes('Раунд 2/3')));
    assert.equal(events.filter((e) => e.type === 'done').length, 1);
  } finally {
    await new Promise((r) => setTimeout(r, 80));
    await server?.close().catch(() => {});
    if (mockLlmServer) await new Promise((r) => mockLlmServer.close(() => r()));
    await new Promise((r) => setTimeout(r, 50));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('auto_mix_master auto-routes unrouted channels & live_audio_listen handles unescaped JSON-RPC envelope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-automix-fallback-'));
  try {
    const home = join(dir, 'home');
    const styles = loadStyles(join(process.cwd(), 'styles'));
    const calls = [];
    let channelsState = [
      { index: 1, name: 'Kick', plugin: 'Sampler', routed_to_mixer_track: 0 },
      { index: 2, name: '808', plugin: '3x Osc', routed_to_mixer_track: -1 },
    ];
    const bridge = {
      status: () => ({ state: 'ready', flVersion: '2026', tempo: 140 }),
      async getCatalog() {
        return [
          { name: 'get_session_context', description: 'gsc', inputSchema: { type: 'object', properties: {} } },
          { name: 'list_channel_names', description: 'lcn', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_browser_names', description: 'gbn', inputSchema: { type: 'object', properties: {} } },
          { name: 'route_channels_to_mixer', description: 'rcm', inputSchema: { type: 'object', properties: {} } },
          { name: 'rename_mixer_tracks', description: 'rmt', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_mixer_tracks_volume_db', description: 'smv', inputSchema: { type: 'object', properties: {} } },
          { name: 'add_effect', description: 'ae', inputSchema: { type: 'object', properties: {} } },
          { name: 'live_audio_analyze', description: 'laa', inputSchema: { type: 'object', properties: {} } },
        ];
      },
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({
              tempo: 140,
              active_channels: channelsState,
              active_mixer_tracks: [],
            }),
          };
        }
        if (name === 'list_channel_names') return { ok: true, isError: false, text: JSON.stringify(channelsState) };
        if (name === 'get_browser_names') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify(['Plugin database/Effects/Fruity Soft Clipper', 'Plugin database/Effects/Fruity Parametric EQ 2']),
          };
        }
        if (name === 'live_audio_analyze') {
          return {
            ok: true,
            isError: false,
            text: '{"jsonrpc":"2.0","id":"543","result":{"content":[{"type":"text","text":"{"ok":true,"sample_rate":96000,"silent":true,"peak_db":-96.0,"rms_db":-96.0,"lufs_approx":-96.0,"crest_db":0.0,"correlation":0.4,"stereo_width":0.548,"bands":{"sub_db":-96.0,"bass_db":-96.0,"low_mid_db":-96.0,"mid_db":-96.0,"presence_db":-96.0,"air_db":-96.0},"diagnostics":["silent"]}"}],"isError":false}}',
          };
        }
        return { ok: true, isError: false, text: 'ok' };
      },
    };
    const journal = new FileJournal(join(home, 'journal.jsonl'));
    const reg = createToolRegistry(bridge, journal, styles);

    // 1) auto_mix_master succeeds when active_mixer_tracks is initially empty
    const mixRes = await reg.execute('auto_mix_master', { target_headroom_db: -6 });
    assert.equal(mixRes.ok, true);
    assert.match(mixRes.text, /Авто-маршрутизация каналов/);
    assert.ok(calls.some(([n]) => n === 'route_channels_to_mixer'));
    assert.ok(calls.some(([n]) => n === 'set_mixer_tracks_volume_db'));

    // 2) auto_mix_master also succeeds cleanly on a completely empty project
    channelsState = [];
    const emptyMixRes = await reg.execute('auto_mix_master', { target_headroom_db: -6 });
    assert.equal(emptyMixRes.ok, true);
    assert.match(emptyMixRes.text, /Master Track 0/);

    // 3) live_audio_listen & auto_mix_critic parse unescaped JSON-RPC envelope cleanly
    const listenRes = await reg.execute('live_audio_listen', { duration_ms: 400 });
    assert.equal(listenRes.ok, true);
    assert.match(listenRes.text, /Тишина на выходе/);

    const criticRes = await reg.execute('auto_mix_critic', { genre: 'trap', iterations: 1 });
    assert.equal(criticRes.ok, true);
    assert.match(criticRes.text, /тишина на выходе/);
    await journal.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('sidechain_setup auto-routes unrouted channels, audio_import prefers fl_drop_file, and parsePlan handles dirty LLM JSON', async () => {
  // 1) parsePlan tolerates leading brace noise, raw multiline newlines, comments, and trailing commas
  const dirtyLlm = [
    'Думаю над планом {v:1}...',
    '```json',
    '{',
    '  // комментарий внутри JSON',
    '  "reply": "Строка 1',
    'Строка 2 с переносом",',
    '  "goal": "Тест",',
    '  "styleId": "trap_dark",',
    '  "seed": 42,',
    '  "items": [',
    '    { "title": "Темп", "tool": "set_tempo", "args": { "bpm": 140 }, "destructive": false, },',
    '  ],',
    '}',
    '```',
  ].join('\n');
  const parsedDirty = parsePlan(dirtyLlm, CATALOG_SEED);
  assert.deepEqual(parsedDirty.errors, []);
  assert.equal(parsedDirty.items.length, 1);
  assert.match(parsedDirty.reply, /Строка 1\nСтрока 2/);

  // 2) Truncated JSON plan still recovers valid items and reply
  const truncatedLlm = '{"reply":"Готово частично","items":[{"title":"Play","tool":"play","args":{},"destructive":false}';
  const parsedTrunc = parsePlan(truncatedLlm, CATALOG_SEED);
  assert.deepEqual(parsedTrunc.errors, []);
  assert.equal(parsedTrunc.items.length, 1);
  assert.equal(parsedTrunc.reply, 'Готово частично');

  // 3) sidechain_setup auto-routes unrouted Kick & 808 + audio_import prefers fl_drop_file
  const dir = mkdtempSync(join(tmpdir(), 'flai-sc-audio-'));
  try {
    const home = join(dir, 'home');
    const uploads = new UploadStore(join(home, 'uploads'), null);
    await uploads.load();
    const styles = loadStyles(join(process.cwd(), 'styles'));
    const calls = [];
    const channelsState = [
      { index: 1, name: 'Kick', plugin: 'Sampler', routed_to_mixer_track: 0 },
      { index: 2, name: '808', plugin: '3x Osc', routed_to_mixer_track: -1 },
    ];
    const vocRec = await uploads.save({
      name: 'my_vocal.wav',
      mime: 'audio/wav',
      buffer: buildPcm16MonoWav(22050, new Float64Array(22050)),
    });
    const bridge = {
      status: () => ({ state: 'ready', flVersion: '2026', tempo: 140 }),
      async getCatalog() {
        return [
          { name: 'get_session_context', description: 'gsc', inputSchema: { type: 'object', properties: {} } },
          { name: 'list_channel_names', description: 'lcn', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_browser_names', description: 'gbn', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_tempo', description: 'gt', inputSchema: { type: 'object', properties: {} } },
          { name: 'route_channels_to_mixer', description: 'rcm', inputSchema: { type: 'object', properties: {} } },
          { name: 'rename_mixer_tracks', description: 'rmt', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_mixer_tracks_colour', description: 'smc', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_mixer_routing', description: 'smr', inputSchema: { type: 'object', properties: {} } },
          { name: 'rename_channels', description: 'rc', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_channels_colour', description: 'scc', inputSchema: { type: 'object', properties: {} } },
          { name: 'mixer_sidechain_route', description: 'msr', inputSchema: { type: 'object', properties: {} } },
          { name: 'add_effect', description: 'ae', inputSchema: { type: 'object', properties: {} } },
          { name: 'get_plugin_parameter_list', description: 'gpl', inputSchema: { type: 'object', properties: {} } },
          { name: 'set_plugin_parameter_value', description: 'spv', inputSchema: { type: 'object', properties: {} } },
          { name: 'fl_drop_file', description: 'fdf', inputSchema: { type: 'object', properties: {} } },
          { name: 'fl_load_channel_file', description: 'flcf', inputSchema: { type: 'object', properties: {} } },
          { name: 'playlist_clips_list', description: 'pcl', inputSchema: { type: 'object', properties: {} } },
          { name: 'playlist_clip_add', description: 'pca', inputSchema: { type: 'object', properties: {} } },
        ];
      },
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'get_session_context') {
          return {
            ok: true,
            isError: false,
            text: JSON.stringify({ tempo: 140, active_channels: channelsState, active_mixer_tracks: [] }),
          };
        }
        if (name === 'list_channel_names') return { ok: true, isError: false, text: JSON.stringify(channelsState) };
        if (name === 'get_browser_names') {
          return { ok: true, isError: false, text: JSON.stringify(['Plugin database/Effects/Fruity Limiter', 'Plugin database/Effects/Fruity Parametric EQ 2']) };
        }
        if (name === 'fl_drop_file') {
          channelsState.push({ index: 3, name: 'my_vocal', plugin: 'AudioClip', routed_to_mixer_track: 0 });
          return { ok: true, isError: false, text: JSON.stringify({ ok: true }) };
        }
        if (name === 'playlist_clips_list') {
          return { ok: true, isError: false, text: JSON.stringify({ ok: true, clips: [{ index: 0, channel: 2, track: 1 }] }) };
        }
        if (name === 'get_plugin_parameter_list') {
          return { ok: true, isError: false, text: JSON.stringify([{ index: 1, name: 'Comp Threshold' }]) };
        }
        return { ok: true, isError: false, text: JSON.stringify({ ok: true }) };
      },
    };
    const journal = new FileJournal(join(home, 'journal.jsonl'));
    const reg = createToolRegistry(bridge, journal, styles, undefined, uploads);

    const sc = await reg.execute('sidechain_setup', { source: 'Kick', target: '808', depth: 0.65 });
    assert.equal(sc.ok, true);
    assert.match(sc.text, /авто-маршрут/);
    assert.ok(calls.some(([n]) => n === 'mixer_sidechain_route'));

    const imp = await reg.execute('audio_import', { file_id: vocRec.id, role: 'vocal', drop: true, apply_chain: false });
    assert.equal(imp.ok, true);
    assert.ok(calls.some(([n]) => n === 'fl_drop_file'));
    assert.equal(calls.some(([n]) => n === 'fl_load_channel_file'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
