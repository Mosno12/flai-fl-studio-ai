import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore } from '../../apps/agent/src/chats.ts';

test('ChatStore persists messages, auto-titles, switches, deletes, and reloads from disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-chats-'));
  const file = join(dir, 'chats.json');
  try {
    const store = new ChatStore(file);
    await store.load();
    const firstId = store.activeId();
    assert.equal(store.active().title, 'Новый чат');

    await store.append('user', 'Сделай агрессивный дрилл 142 BPM в Fm');
    await store.append('assistant', 'Собираю дрилл на 142 BPM в Fm.');
    assert.match(store.active().title, /^Сделай агрессивный дрилл/);
    assert.equal(store.llmHistory().length, 2);

    const second = await store.create();
    assert.notEqual(second.id, firstId);
    assert.equal(store.activeId(), second.id);
    assert.equal(store.active().messages.length, 0);

    await store.append('user', 'Подключи ValhallaVintageVerb на Lead');
    assert.equal(store.list().length, 2);

    const reloaded = new ChatStore(file);
    await reloaded.load();
    assert.equal(reloaded.activeId(), second.id);
    assert.equal(reloaded.list().length, 2);

    const switched = await reloaded.select(firstId);
    assert.ok(switched);
    assert.equal(switched.messages.length, 2);

    const remaining = await reloaded.remove(firstId);
    assert.equal(remaining.id, second.id);
    assert.equal(reloaded.list().length, 1);

    const fallback = await reloaded.remove(second.id);
    assert.equal(fallback.messages.length, 0);
    assert.equal(reloaded.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
