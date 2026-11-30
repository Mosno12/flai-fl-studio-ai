import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../inject/fl-bridge.js', import.meta.url), 'utf8');

function makeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  class FakeDate extends Date {
    static now() {
      return now;
    }
  }
  return {
    Date: FakeDate,
    setTimeout(fn, ms) {
      const id = (seq += 1);
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let pick = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!pick || timer.at < pick.timer.at)) pick = { id, timer };
        }
        if (!pick) break;
        timers.delete(pick.id);
        now = pick.timer.at;
        pick.timer.fn();
      }
      now = end;
    },
    tick() {
      // run microtasks only
    }
  };
}

function boot({ host = true } = {}) {
  const clock = makeClock();
  const envelopes = [];
  const catalogRequests = [];
  const sh = {};
  Object.defineProperty(sh, 'runJson', {
    set(value) {
      envelopes.push(JSON.parse(value));
    }
  });
  Object.defineProperty(sh, 'MCPTools', {
    set(value) {
      catalogRequests.push(value);
    }
  });

  const sandbox = {
    console,
    JSON,
    Promise,
    Error,
    Date: clock.Date,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    __flaiCfg: undefined
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.chrome = { webview: { hostObjects: { script_handler: host ? sh : null } } };
  sandbox.flHelper = {};
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'fl-bridge.js' });
  return { sandbox, sh, envelopes, catalogRequests, clock };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
// vm values come from another realm: normalize prototypes before deep comparison.
const plain = (value) => JSON.parse(JSON.stringify(value));

test('success reply resolves ok:true with MCP text', async () => {
  const { sandbox, envelopes, clock } = boot();
  const pending = sandbox.__flai.call('get_tempo', {});
  assert.equal(envelopes.length, 1);
  assert.deepEqual(envelopes[0], {
    jsonrpc: '2.0',
    id: envelopes[0].id,
    method: 'tools/call',
    params: { name: 'get_tempo', arguments: {} }
  });
  sandbox.flHelper.onRunJson(
    JSON.stringify({ result: { content: [{ type: 'text', text: '128 BPM' }] } })
  );
  assert.deepEqual(plain(await pending), { ok: true, text: '128 BPM', isError: false });
  clock.advance(0);
});

test('bare string reply resolves as raw text', async () => {
  const { sandbox } = boot();
  const pending = sandbox.__flai.call('ping');
  sandbox.flHelper.onRunJson('pong');
  assert.deepEqual(plain(await pending), { ok: true, text: 'pong', isError: false });
});

test('isError result resolves ok:false', async () => {
  const { sandbox } = boot();
  const pending = sandbox.__flai.call('set_tempo', { bpm: 1 });
  sandbox.flHelper.onRunJson(
    JSON.stringify({ result: { content: [{ type: 'text', text: 'bad bpm' }], isError: true } })
  );
  assert.deepEqual(plain(await pending), { ok: false, text: 'bad bpm', isError: true });
});

test('JSON-RPC error envelope resolves ok:false', async () => {
  const { sandbox } = boot();
  const pending = sandbox.__flai.call('nope');
  sandbox.flHelper.onRunJson(JSON.stringify({ jsonrpc: '2.0', error: { message: 'unknown tool' } }));
  assert.deepEqual(plain(await pending), { ok: false, text: 'unknown tool', isError: true });
});

test('garbage reply resolves raw text', async () => {
  const { sandbox } = boot();
  const pending = sandbox.__flai.call('broken');
  sandbox.flHelper.onRunJson('<html>not json {');
  assert.deepEqual(plain(await pending), { ok: true, text: '<html>not json {', isError: false });
});

test('concurrent calls dispatch FIFO, one in flight', async () => {
  const { sandbox, envelopes } = boot();
  const first = sandbox.__flai.call('first');
  const second = sandbox.__flai.call('second', { n: 2 });
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].params.name, 'first');

  sandbox.flHelper.onRunJson('one');
  assert.equal(envelopes.length, 2);
  assert.equal(envelopes[1].params.name, 'second');
  assert.deepEqual(envelopes[1].params.arguments, { n: 2 });

  sandbox.flHelper.onRunJson('two');
  assert.equal((await first).text, 'one');
  assert.equal((await second).text, 'two');
});

test('timeout rejects and resets so the next call dispatches', async () => {
  const { sandbox, envelopes, clock } = boot();
  const timed = sandbox.__flai.call('slow', {}, 100);
  clock.advance(100);
  await assert.rejects(timed, /timed out/);
  assert.equal(sandbox.__flai.status().state, 'connecting');

  const next = sandbox.__flai.call('after', {}, 500);
  assert.equal(envelopes.length, 2);
  sandbox.flHelper.onRunJson('ok');
  assert.equal((await next).text, 'ok');
  clock.advance(500);
});

test('late replies are ignored', async () => {
  const { sandbox, envelopes, clock } = boot();
  const timed = sandbox.__flai.call('a', {}, 100);
  clock.advance(100);
  await assert.rejects(timed);

  // No in-flight at all: ignored.
  sandbox.flHelper.onRunJson('stale');
  assert.equal(sandbox.__flai.status().state, 'connecting');

  const current = sandbox.__flai.call('b', {}, 500);
  const staleId = envelopes.length === 2 ? envelopes[1].id - 1 : -1;
  sandbox.flHelper.onRunJson(JSON.stringify({ jsonrpc: '2.0', id: staleId, result: 'late' }));
  assert.equal(envelopes.length, 2, 'stale reply must not dispatch anything');
  let settled = false;
  current.then(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false, 'stale reply must not settle the current call');

  sandbox.flHelper.onRunJson(JSON.stringify({ jsonrpc: '2.0', id: envelopes[1].id, result: 'fresh' }));
  assert.equal((await current).text, 'fresh');
  clock.advance(500);
});

test('double injection preserves state and a single bridge', async () => {
  const { sandbox, envelopes } = boot();
  const bridge = sandbox.__flai;
  vm.runInContext(SOURCE, sandbox, { filename: 'fl-bridge.js' });
  assert.equal(sandbox.__flai, bridge);
  assert.equal(sandbox.__flai.version, 1);

  const pending = sandbox.__flai.call('once');
  assert.equal(envelopes.length, 1);
  sandbox.flHelper.onRunJson('done');
  assert.equal((await pending).text, 'done');
});

test('no reply before any call does not throw', () => {
  const { sandbox } = boot();
  assert.doesNotThrow(() => sandbox.flHelper.onRunJson('orphan'));
});

test('catalog caches, resolves waiters and expires after 60s', async () => {
  const { sandbox, catalogRequests, clock } = boot();
  const pending = sandbox.__flai.catalog();
  assert.deepEqual(catalogRequests, ['1']);

  const tools = [
    { name: 'get_tempo', description: 'Read tempo', inputSchema: { type: 'object' } }
  ];
  sandbox.flHelper.onMCPTools(JSON.stringify(tools));
  const cached = await pending;
  assert.deepEqual(plain(cached), [
    { name: 'get_tempo', description: 'Read tempo', inputSchema: { type: 'object' } }
  ]);
  assert.equal(sandbox.__flai.status().state, 'ready');

  assert.deepEqual(plain(await sandbox.__flai.catalog()), plain(cached));
  assert.equal(catalogRequests.length, 1, 'fresh catalog is served from cache');

  clock.advance(60_001);
  assert.equal(sandbox.__flai.status().state, 'connecting');
  const refreshed = sandbox.__flai.catalog();
  assert.equal(catalogRequests.length, 2, 'stale catalog is re-requested');
  sandbox.flHelper.onMCPTools(JSON.stringify(tools));
  assert.equal((await refreshed).length, 1);
});

test('catalog timeout rejects waiters', async () => {
  const { sandbox, clock } = boot();
  const pending = sandbox.__flai.catalog(50);
  clock.advance(50);
  await assert.rejects(pending, /catalog timed out/);
});

test('status/subscribe never throw and report transitions', async () => {
  const { sandbox, clock } = boot();
  const seen = [];
  const offThrowing = sandbox.__flai.subscribe(() => {
    throw new Error('subscriber blew up');
  });
  const off = sandbox.__flai.subscribe((state) => seen.push(state.state));

  assert.equal(seen[0], 'connecting');
  sandbox.flHelper.onMCPTools(JSON.stringify([{ name: 'x' }]));
  assert.equal(seen.at(-1), 'ready');
  assert.equal(sandbox.__flai.status().catalogCount, 1);

  offThrowing();
  off();
  sandbox.flHelper.onMCPTools(JSON.stringify([{ name: 'y' }]));
  assert.equal(seen.at(-1), 'ready');
  clock.advance(2100);
});

test('host absent derives down and rejects calls', async () => {
  const { sandbox } = boot({ host: false });
  assert.equal(sandbox.__flai.status().state, 'down');
  await assert.rejects(sandbox.__flai.call('x'), /unavailable/);
});

test('exposed pure parsers', () => {
  const { sandbox } = boot({ host: false });
  const { parseToolResult, parseCatalogPayload, parseHostPayload } = sandbox.__flaiInternals;
  assert.deepEqual(plain(parseToolResult('plain')), { ok: true, text: 'plain', isError: false });
  assert.deepEqual(plain(parseToolResult('{bad json')), { ok: true, text: '{bad json', isError: false });
  assert.deepEqual(plain(parseToolResult(JSON.stringify({ result: { content: [{ text: 'e' }], isError: true } }))), {
    ok: false,
    text: 'e',
    isError: true
  });
  assert.equal(parseHostPayload('{"result":"r"}').kind, 'result');
  assert.deepEqual(
    plain(parseCatalogPayload(JSON.stringify({ result: { tools: [{ name: 'a' }] } }))),
    [{ name: 'a', description: '', inputSchema: {} }]
  );
  const brokenEnvelope = '{"jsonrpc":"2.0","id":"543","result":{"content":[{"type":"text","text":"{"ok":true,"silent":true,"peak_db":-96.0}"}],"isError":false}}';
  assert.deepEqual(plain(parseToolResult(brokenEnvelope)), {
    ok: true,
    text: '{"ok":true,"silent":true,"peak_db":-96.0}',
    isError: false,
  });
});
