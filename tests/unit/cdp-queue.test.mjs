import test from 'node:test';
import assert from 'node:assert/strict';
import { SerialQueue, deferred } from '../../apps/cdp/src/queue.ts';

test('tasks run strictly one at a time, in submission order', async () => {
  const q = new SerialQueue();
  const order = [];
  const gate = deferred();

  const first = q.run(async () => {
    order.push('a:start');
    await gate.promise;
    order.push('a:end');
  });
  const second = q.run(async () => {
    order.push('b:start');
    order.push('b:end');
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['a:start']);
  assert.equal(q.depth, 2);

  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end']);
  assert.equal(q.depth, 0);
});

test('a deadline rejects the caller and frees the slot for the next task', async () => {
  const q = new SerialQueue();
  const stuck = deferred();
  const timeoutMs = 25;

  const first = q.run(() => stuck.promise, timeoutMs);
  const second = q.run(async () => 'next');

  await assert.rejects(first, /queue task timeout/);
  assert.equal(await second, 'next');

  stuck.resolve('late');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(q.depth, 0);
});

test('a rejecting task does not wedge the queue', async () => {
  const q = new SerialQueue();
  await assert.rejects(
    q.run(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(await q.run(async () => 42), 42);
});
