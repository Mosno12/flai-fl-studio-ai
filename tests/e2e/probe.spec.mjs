// Live probe CLI smoke test. Requires a running FL Studio panel with CDP on the
// port (default 9222) and a built apps/probe/dist/cli.js; skips otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cli = join(root, 'apps', 'probe', 'dist', 'cli.js');
const port = process.env.FLAI_CDP_PORT || '9222';

function run(args) {
  return new Promise((done) => {
    execFile(process.execPath, [cli, ...args], { timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
      done({ code, stdout, stderr });
    });
  });
}

async function ready(t) {
  if (!existsSync(cli)) {
    t.skip('apps/probe/dist/cli.js is not built (npx esbuild apps/probe/src/cli.ts --bundle ...)');
    return false;
  }
  const res = await run(['targets', '--port', port]);
  if (res.code !== 0) {
    t.skip(`no CDP endpoint on port ${port}: ${res.stderr.trim() || `exit ${res.code}`}`);
    return false;
  }
  return true;
}

function tempoOf(text) {
  const match = /-?\d+(?:\.\d+)?/.exec(text);
  return match ? Number(match[0]) : undefined;
}

test('targets lists CDP page targets', async (t) => {
  if (!(await ready(t))) return;
  const res = await run(['targets', '--json', '--port', port]);
  assert.equal(res.code, 0, res.stderr);
  const targets = JSON.parse(res.stdout);
  assert.ok(Array.isArray(targets));
  for (const target of targets) {
    assert.equal(typeof target.webSocketDebuggerUrl, 'string');
    assert.ok(target.webSocketDebuggerUrl.length > 0);
  }
});

test('call get_tempo -> set_tempo 131 -> get_tempo, then restore', async (t) => {
  if (!(await ready(t))) return;

  const before = await run(['call', 'get_tempo', '--port', port]);
  assert.equal(before.code, 0, `get_tempo failed: ${before.stderr}`);
  const original = tempoOf(before.stdout);
  assert.ok(original !== undefined, `could not read tempo from: ${before.stdout}`);

  let changed = false;
  try {
    const set = await run(['call', 'set_tempo', '{"bpm":131}', '--port', port]);
    assert.equal(set.code, 0, `set_tempo failed: ${set.stderr}`);
    changed = true;

    const after = await run(['call', 'get_tempo', '--port', port]);
    assert.equal(after.code, 0, `get_tempo after set failed: ${after.stderr}`);
    assert.equal(tempoOf(after.stdout), 131, `tempo read-back: ${after.stdout}`);
  } finally {
    if (changed) {
      const restore = await run(['call', 'set_tempo', JSON.stringify({ bpm: original }), '--port', port]);
      assert.equal(restore.code, 0, `restore to ${original} failed: ${restore.stderr}`);
      const check = await run(['call', 'get_tempo', '--port', port]);
      assert.equal(tempoOf(check.stdout), original, `tempo restore read-back: ${check.stdout}`);
    }
  }
});
