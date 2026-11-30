import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ChatStore } from '../../apps/agent/src/chats.ts';
import { createToolRegistry } from '../../apps/agent/src/tools.ts';
import { FileJournal } from '../../apps/agent/src/journal.ts';
import { loadStyles } from '../../apps/agent/src/styles.ts';
import { loadConfig } from '../../apps/agent/src/config.ts';
import { planTurn } from '../../apps/agent/src/llm.ts';
import { CATALOG_SEED } from '../../apps/agent/src/tool-schemas.ts';
import { startServer } from '../../apps/agent/src/server.ts';

function createArrangementBridge(options = {}) {
  const calls = [];
  const channels = options.channels ? options.channels.map((c) => ({ ...c })) : [];
  const clips = options.clips ? options.clips.map((c) => ({ ...c })) : [];
  let tempo = options.tempo ?? 140;
  let patCounter = options.initialPatterns ?? 1;
  const failClipIndexes = new Set(options.failClipCalls ?? []);
  let clipAddAttempt = 0;

  const catalog = [
    ...CATALOG_SEED,
    { name: 'pattern_create', description: 'pc', inputSchema: { type: 'object', properties: { name: { type: 'string' }, colour: { type: 'string' }, length_steps: { type: 'integer' } }, required: [] } },
    { name: 'pattern_list', description: 'pl', inputSchema: { type: 'object', properties: {}, required: [] } },
    { name: 'playlist_clips_list', description: 'pcl', inputSchema: { type: 'object', properties: { track: { type: 'integer' } }, required: [] } },
    { name: 'playlist_clip_add', description: 'pca', inputSchema: { type: 'object', properties: { track: { type: 'integer' }, position_bars: { type: 'number' }, length_bars: { type: 'number' }, pattern: { type: 'integer' }, channel: { type: 'integer' } }, required: ['track'] } },
    { name: 'playlist_clip_move', description: 'pcm', inputSchema: { type: 'object', properties: { clip_index: { type: 'integer' }, new_track: { type: 'integer' }, new_position_bars: { type: 'number' } }, required: ['clip_index'] } },
    { name: 'arrangement_marker_add', description: 'ama', inputSchema: { type: 'object', properties: { name: { type: 'string' }, bar: { type: 'integer' } }, required: ['name'] } },
    { name: 'transport_mode', description: 'tm', inputSchema: { type: 'object', properties: { mode: { type: 'string' }, song_pos_bars: { type: 'integer' } }, required: [] } },
  ];

  const bridge = {
    status: () => ({ state: 'ready', tempo }),
    getCatalog: async () => catalog,
    async call(name, args = {}) {
      calls.push([name, { ...args }]);
      if (name === 'get_tempo') return { ok: true, isError: false, text: `Current tempo: ${tempo} BPM.` };
      if (name === 'set_tempo') {
        tempo = Number(args.bpm ?? tempo);
        return { ok: true, isError: false, text: `Tempo set to ${tempo} BPM.` };
      }
      if (name === 'get_browser_names') {
        if (args.name === 'Plugin database') return { ok: true, isError: false, text: 'Generators,Effects' };
        if (args.name === 'Plugin database/Installed/Generators') return { ok: true, isError: false, text: 'Fruity/Sytrus.fst\nFruity/FLEX.fst\nFruity/Sampler.fst' };
        if (args.name === 'Plugin database/Installed/Effects') return { ok: true, isError: false, text: 'Dynamics/Fruity Limiter.fst\nEQ/Fruity Parametric EQ 2.fst\nSaturation/Fruity Soft Clipper.fst' };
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
            active_mixer_tracks: [{ index: 0, name: 'Master', effect_plugins: [] }],
          }),
        };
      }
      if (name === 'get_playlist_track_names') {
        return { ok: true, isError: false, text: '1: Track 1\n2: Track 2\n3: Track 3\n4: Track 4' };
      }
      if (name === 'get_mixer_routing') {
        return { ok: true, isError: false, text: JSON.stringify({ routing: [] }) };
      }
      if (name === 'add_channel') {
        channels.push({ index: channels.length + 1, name: String(args.plugin ?? 'Sampler'), plugin: String(args.plugin ?? 'Sampler'), track: 10 });
        return { ok: true, isError: false, text: 'added' };
      }
      if (name === 'rename_channels') {
        const map = JSON.parse(String(args.channel_mapping ?? '{}'));
        for (const [idx, nm] of Object.entries(map)) {
          const hit = channels.find((c) => c.index === Number(idx));
          if (hit) hit.name = String(nm);
        }
        return { ok: true, isError: false, text: 'renamed' };
      }
      if (name === 'route_channels_to_mixer') {
        const idx = Number(args.target_channels);
        const tr = Number(args.mixer_track_target);
        const hit = channels.find((c) => c.index === idx);
        if (hit) hit.track = tr;
        return { ok: true, isError: false, text: 'routed' };
      }
      if (name === 'pattern_create') {
        patCounter += 1;
        return { ok: true, isError: false, text: `Created & selected pattern #${patCounter} ('${args.name ?? ''}').` };
      }
      if (name === 'playlist_clips_list') {
        return { ok: true, isError: false, text: JSON.stringify({ ok: true, ppq: 96, count: clips.length, clips }) };
      }
      if (name === 'playlist_clip_add') {
        clipAddAttempt += 1;
        if (failClipIndexes.has(clipAddAttempt)) {
          return { ok: true, isError: false, text: JSON.stringify({ ok: false, error: 'Simulated clip add failure' }) };
        }
        const entry = {
          index: clips.length,
          track: Number(args.track ?? 1),
          position_bars: Number(args.position_bars ?? 1),
          length_bars: Number(args.length_bars ?? 4),
          kind: args.channel !== undefined ? 'channel' : 'pattern',
          ...(args.pattern !== undefined ? { pattern: Number(args.pattern) } : {}),
          ...(args.channel !== undefined ? { channel: Number(args.channel) } : {}),
          name: `Pat ${args.pattern ?? args.channel ?? ''}`,
        };
        clips.push(entry);
        return { ok: true, isError: false, text: JSON.stringify({ ok: true, ...entry }) };
      }
      if (name === 'playlist_clip_move') {
        const idx = Number(args.clip_index);
        const hit = clips.find((c) => c.index === idx);
        if (!hit) return { ok: true, isError: false, text: JSON.stringify({ ok: false, error: 'clip not found' }) };
        if (Number(args.new_track ?? 0) > 0) hit.track = Number(args.new_track);
        if (Number(args.new_position_bars ?? -1) >= 0) hit.position_bars = Number(args.new_position_bars);
        return { ok: true, isError: false, text: JSON.stringify({ ok: true, ...hit }) };
      }
      return { ok: true, isError: false, text: 'ok' };
    },
  };

  return { bridge, calls, channels, clips, getTempo: () => tempo };
}

test('full_track_build uses length_steps=64 (16 steps/bar), places 64 bars (16 clips), and tracks clip errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-fulltrack-'));
  try {
    const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
    const styles = loadStyles(stylesDir);
    const journal = new FileJournal(join(dir, 'journal.jsonl'));
    const { bridge, calls, clips } = createArrangementBridge();
    const registry = createToolRegistry(bridge, journal, styles);

    const res = await registry.execute('full_track_build', { style: 'trap_dark', bars: 64, seed: 101 });
    assert.equal(res.ok, true);

    const patCalls = calls.filter(([n]) => n === 'pattern_create').map(([, a]) => a);
    assert.equal(patCalls.length, 5);
    for (const pc of patCalls) {
      assert.equal(pc.length_steps, 64, `Expected 4 bars = 64 steps, got ${pc.length_steps}`);
    }

    assert.equal(clips.length, 16);
    const positions = clips.map((c) => c.position_bars);
    assert.equal(positions[0], 1);
    assert.equal(positions[positions.length - 1], 61);
    assert.match(res.text, /такты 1–64 \(64 такт\.\), клипов 16/);

    // Verify failed playlist_clip_add is NOT counted as placed
    const partial = createArrangementBridge({ failClipCalls: [1, 2] });
    const journal2 = new FileJournal(join(dir, 'journal2.jsonl'));
    const reg2 = createToolRegistry(partial.bridge, journal2, styles);
    const res2 = await reg2.execute('full_track_build', { style: 'trap_dark', bars: 64, seed: 101 });
    assert.equal(res2.ok, true);
    assert.match(res2.text, /клипов 14, маркеров 8, ошибок клипов: 2/);
    await journal.close?.();
    await journal2.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full_track_build mode=auto preserves existing project BPM and channels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-preserve-'));
  try {
    const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
    const styles = loadStyles(stylesDir);
    const existingChannels = [
      { index: 1, name: 'Yeat Lead Saw', plugin: 'Serum', track: 5 },
      { index: 2, name: 'My 808 Heavy', plugin: 'Sampler', track: 6 },
      { index: 3, name: 'Punchy Kick', plugin: 'Sampler', track: 7 },
    ];
    const { bridge, calls, getTempo } = createArrangementBridge({ channels: existingChannels, tempo: 152 });
    const journal = new FileJournal(join(dir, 'journal.jsonl'), bridge);
    const registry = createToolRegistry(bridge, journal, styles);

    const res = await registry.execute('full_track_build', { style: 'trap_dark', bars: 64, seed: 7 });
    assert.equal(res.ok, true);
    assert.equal(getTempo(), 152);
    assert.match(res.text, /152 BPM/);
    assert.match(res.text, /сохранены текущие каналы/);
    assert.ok(calls.some(([n, a]) => n === 'open_piano_roll_for_channel' && String(a.target_channel) === '1'));
    await journal.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('section_add inserts intro by shifting existing clips right and appends hook at endBar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-section-'));
  try {
    const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
    const styles = loadStyles(stylesDir);
    const initialClips = [
      { index: 0, track: 2, position_bars: 1, length_bars: 4, kind: 'pattern', pattern: 1, name: 'Loop A' },
      { index: 1, track: 2, position_bars: 5, length_bars: 4, kind: 'pattern', pattern: 1, name: 'Loop B' },
    ];
    const { bridge, calls, clips } = createArrangementBridge({ clips: initialClips, tempo: 138, initialPatterns: 1 });
    const journal = new FileJournal(join(dir, 'journal.jsonl'));
    const registry = createToolRegistry(bridge, journal, styles);

    // Insert 8-bar Intro at start -> shifts clips at 5 then 1 right by +8 bars (13 and 9)
    const introRes = await registry.execute('section_add', { section: 'intro', bars: 8, position: 'auto', seed: 11 });
    assert.equal(introRes.ok, true);
    assert.match(introRes.text, /Сдвинуто существующих клипов вправо на 8 такт\.: 2/);

    const moveCalls = calls.filter(([n]) => n === 'playlist_clip_move').map(([, a]) => a);
    assert.deepEqual(
      moveCalls.map((m) => [m.clip_index, m.new_position_bars]),
      [
        [1, 13],
        [0, 9],
      ],
    );

    const introPat = calls.find(([n]) => n === 'pattern_create')?.[1];
    assert.equal(introPat?.length_steps, 64);

    // Clips 0 and 1 are now at 9 and 13 (ending at bar 17). Append an 8-bar Hook!
    const beforeMoves = calls.filter(([n]) => n === 'playlist_clip_move').length;
    const hookRes = await registry.execute('section_add', { section: 'hook', bars: 8, position: 'auto', seed: 12 });
    assert.equal(hookRes.ok, true);
    assert.match(hookRes.text, /такты 17–24/);
    const afterMoves = calls.filter(([n]) => n === 'playlist_clip_move').length;
    assert.equal(afterMoves, beforeMoves); // appending at end must NOT shift existing clips
    assert.ok(clips.some((c) => c.track === 4 && c.position_bars === 17));
    assert.ok(clips.some((c) => c.track === 4 && c.position_bars === 21));
    await journal.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatStore persists meta and llmHistory returns up to 16 messages without truncating recent turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-chatmeta-'));
  try {
    const file = join(dir, 'chats.json');
    const store = new ChatStore(file);
    await store.load();
    const id = store.activeId();

    for (let i = 1; i <= 18; i += 1) {
      await store.append(i % 2 === 1 ? 'user' : 'assistant', `msg-${i}`, id);
    }
    await store.updateMeta(id, {
      bpm: 146,
      key: 'Fm',
      styleId: 'phonk',
      totalBars: 64,
      sections: ['Intro', 'Hook 1'],
    });

    const hist = store.llmHistory(16, id);
    assert.equal(hist.length, 16);
    assert.equal(hist[0].content, 'msg-3');
    assert.equal(hist[15].content, 'msg-18');

    const reloaded = new ChatStore(file);
    await reloaded.load();
    const chat = reloaded.get(id);
    assert.deepEqual(chat?.meta, {
      bpm: 146,
      key: 'Fm',
      styleId: 'phonk',
      totalBars: 64,
      sections: ['Intro', 'Hook 1'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planTurn includes Timeline Summary in snapshot and server chat turn avoids duplicate user messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-timectx-'));
  const recordedPayloads = [];
  const fakeLlm = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        recordedPayloads.push(JSON.parse(body));
      } catch {
        // ignore
      }
      const planJson = JSON.stringify({
        reply: 'Добавил интро перед твоим битом.',
        goal: 'Добавить интро',
        styleId: 'trap_dark',
        seed: 9,
        items: [{ title: 'Добавить интро', tool: 'section_add', args: { section: 'intro', bars: 8 }, destructive: false }],
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: planJson } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => fakeLlm.listen(0, '127.0.0.1', resolve));
  const llmAddr = fakeLlm.address();
  const baseUrl = `http://127.0.0.1:${llmAddr.port}/v1`;

  let srv = null;
  const journals = [];
  try {
    const stylesDir = fileURLToPath(new URL('../../styles/', import.meta.url));
    const styles = loadStyles(stylesDir);
    const clips = [{ index: 0, track: 2, position_bars: 1, length_bars: 8, kind: 'pattern', pattern: 1, name: 'Main Beat' }];
    const { bridge } = createArrangementBridge({ clips, tempo: 142 });
    const regJournal = new FileJournal(join(dir, 'journal.jsonl'), bridge);
    journals.push(regJournal);
    const registry = createToolRegistry(bridge, regJournal, styles);

    // Direct planTurn check: Timeline Summary present & duplicate trailing user message stripped
    const evs = [];
    for await (const ev of planTurn(
      {
        text: 'сделай интро',
        catalog: await bridge.getCatalog(),
        messages: [
          { role: 'user', content: 'сделай трэп бит' },
          { role: 'assistant', content: 'Готово: трэп бит на 8 тактов.' },
          { role: 'user', content: 'сделай интро' },
        ],
      },
      {
        registry,
        styles,
        home: dir,
        settings: { baseUrl, apiKey: 'test', model: 'gpt-4o-mini', temperature: 0.2 },
      },
    )) {
      evs.push(ev);
    }
    assert.ok(evs.some((e) => e.type === 'plan'));
    assert.equal(recordedPayloads.length, 1);
    const msgsDirect = recordedPayloads[0].messages;
    assert.match(msgsDirect[0].content, /\[Timeline Summary\]/);
    assert.match(msgsDirect[0].content, /Текущая длина: 8 такт\./);
    assert.equal(msgsDirect.filter((m) => m.role === 'user' && m.content === 'сделай интро').length, 1);

    // Full server turn check: second turn preserves first turn and updates ChatStore.meta
    const srvDir = join(dir, 'srv-home');
    const cfg = {
      ...loadConfig({ env: { FLAI_HOME: srvDir }, port: 0, flVersion: '2026' }),
      token: 'test-token-123456',
    };
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(srvDir, { recursive: true });
    await writeFile(
      cfg.settingsPath,
      JSON.stringify({ authMode: 'api_key', baseUrl, apiKey: 'sk-test', model: 'gpt-4o-mini', temperature: 0.2 }),
      'utf8',
    );
    const srvJournal = new FileJournal(join(srvDir, 'journal.jsonl'), bridge);
    journals.push(srvJournal);
    srv = await startServer({ config: cfg, bridge, journal: srvJournal, stylesDir });
    const chatsMeta = await fetch(`${srv.url}/chats`, {
      headers: { 'X-FLAI-Token': 'test-token-123456' },
    }).then((r) => r.json());
    const chatId = chatsMeta.activeChatId;

    const r1 = await fetch(`${srv.url}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FLAI-Token': 'test-token-123456' },
      body: JSON.stringify({ text: 'сделай фонк', chatId }),
    });
    assert.equal(r1.status, 202);
    for (let i = 0; i < 60; i += 1) {
      if (recordedPayloads.length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 120));

    const r2 = await fetch(`${srv.url}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FLAI-Token': 'test-token-123456' },
      body: JSON.stringify({ text: 'сделай интро', chatId }),
    });
    assert.equal(r2.status, 202);

    for (let i = 0; i < 60; i += 1) {
      if (recordedPayloads.length >= 3) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(recordedPayloads.length >= 3);
    const srvMsgs = recordedPayloads[2].messages;
    assert.equal(srvMsgs.filter((m) => m.role === 'user' && m.content === 'сделай интро').length, 1);
    assert.ok(srvMsgs.some((m) => m.role === 'user' && m.content === 'сделай фонк'));
    assert.ok(srvMsgs.some((m) => m.role === 'assistant'));
  } finally {
    if (srv) await srv.close().catch(() => {});
    for (const j of journals) await j.close?.().catch(() => {});
    await new Promise((resolve) => fakeLlm.close(resolve));
    await new Promise((r) => setTimeout(r, 80));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
