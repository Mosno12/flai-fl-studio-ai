import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  MAX_INPUT_CHARS,
  SLASH_COMMANDS,
  applyCommand,
  clampText,
  escapeHtml,
  filterSlash,
  formatArgs,
  formatClock,
  isNearBottom,
  parseArgsJson,
  parseCfg,
  statusLabel,
  statusTone,
} from '../../inject/ui/pure.ts';

test('escapeHtml escapes markup and quotes', () => {
  assert.equal(escapeHtml(`<b class="x">O'Reilly & \`co\`</b>`), '&lt;b class=&quot;x&quot;&gt;O&#39;Reilly &amp; &#96;co&#96;&lt;/b&gt;');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(42), '42');
});

test('parseCfg accepts valid config including numeric string port', () => {
  assert.deepEqual(parseCfg({ port: 41234, token: ' abc ', version: '24.2' }), {
    port: 41234,
    token: 'abc',
    version: '24.2',
  });
  assert.deepEqual(parseCfg({ port: '41234', token: 'abc' }), { port: 41234, token: 'abc', version: '' });
});

test('parseCfg rejects missing/invalid config', () => {
  for (const raw of [null, undefined, '', 7, {}, { port: 0, token: 'a' }, { port: 70000, token: 'a' }, { port: 1.5, token: 'a' }, { port: 80, token: '   ' }, { port: 80, token: 'a'.repeat(300) }]) {
    assert.equal(parseCfg(raw), null, JSON.stringify(raw));
  }
});

test('clampText normalizes newlines and enforces the 2000 char limit', () => {
  assert.equal(MAX_INPUT_CHARS, 2000);
  assert.equal(clampText('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(clampText('x'.repeat(2500)).length, 2000);
  assert.equal(clampText('коротко'), 'коротко');
});

test('formatArgs pretty prints, truncates, and survives circular data', () => {
  assert.equal(formatArgs({ bpm: 140 }), '{\n  "bpm": 140\n}');
  assert.equal(formatArgs(undefined), '{}');
  assert.ok(formatArgs({ value: 'x'.repeat(4000) }, 100).endsWith('…'));
  const circular = {};
  circular.self = circular;
  assert.equal(formatArgs(circular), '[object Object]');
});

test('formatClock always renders HH:MM:SS', () => {
  assert.match(formatClock(Date.UTC(2024, 0, 1, 12, 5, 9)), /^\d{2}:\d{2}:\d{2}$/);
  assert.match(formatClock(Number.NaN), /^\d{2}:\d{2}:\d{2}$/);
});

test('status labels/tones map every bridge state', () => {
  assert.equal(statusLabel('ready'), 'мост: готов');
  assert.equal(statusLabel('busy'), 'мост: занят');
  assert.equal(statusLabel('connecting'), 'мост: подключение');
  assert.equal(statusLabel('down'), 'мост: нет');
  assert.equal(statusLabel(undefined), 'мост: неизвестно');
  assert.equal(statusLabel('weird'), 'мост: неизвестно');
  assert.equal(statusTone('ready'), 'ok');
  assert.equal(statusTone('busy'), 'warn');
  assert.equal(statusTone('connecting'), 'warn');
  assert.equal(statusTone('down'), 'bad');
  assert.equal(statusTone(undefined), 'bad');
});

test('isNearBottom respects scroll metrics and slack', () => {
  assert.equal(isNearBottom({ scrollTop: 900, clientHeight: 100, scrollHeight: 1000 }), true);
  assert.equal(isNearBottom({ scrollTop: 700, clientHeight: 100, scrollHeight: 1000 }), false);
  assert.equal(isNearBottom({ scrollTop: 860, clientHeight: 100, scrollHeight: 1000 }), true);
  assert.equal(isNearBottom({ scrollTop: 780, clientHeight: 100, scrollHeight: 1000 }, 10), false);
});

test('slash menu lists all commands before a space and filters by prefix', () => {
  assert.equal(SLASH_COMMANDS.length, 9);
  assert.deepEqual(SLASH_COMMANDS.map((c) => c.name), ['style', 'ref', 'bpm', 'key', 'snap', 'undo', 'render', 'ab', 'seed']);
  assert.deepEqual(filterSlash('/'), [...SLASH_COMMANDS]);
  assert.deepEqual(filterSlash('/b').map((c) => c.name), ['bpm']);
  assert.deepEqual(filterSlash('/bpm 120'), []);
  assert.deepEqual(filterSlash('bpm'), []);
  assert.deepEqual(filterSlash('/zzz'), []);
  const seed = SLASH_COMMANDS.find((c) => c.name === 'seed');
  assert.ok(seed);
  assert.equal(applyCommand(seed), '/seed ');
});

test('parseArgsJson accepts objects, rejects invalid JSON and non-objects', () => {
  assert.deepEqual(parseArgsJson(''), { ok: true, value: {} });
  assert.deepEqual(parseArgsJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.equal(parseArgsJson('{oops}').ok, false);
  assert.equal(parseArgsJson('[1,2]').ok, false);
  assert.equal(parseArgsJson('3').ok, false);
  assert.equal(parseArgsJson('null').ok, false);
});

test('ui bundle compiles to a self-contained browser IIFE', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../inject/ui/ui.ts', import.meta.url))],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    write: false,
    logLevel: 'silent',
  });
  assert.equal(result.errors.length, 0);
  const output = result.outputFiles[0]?.text ?? '';
  assert.ok(output.length > 10_000, 'bundle looks empty');
  assert.match(output, /attachShadow/);
  assert.match(output, /prefers-color-scheme/);
  assert.match(output, /X-FLAI-Token/);
  assert.doesNotMatch(output, /import\s+[{*]/);
});
