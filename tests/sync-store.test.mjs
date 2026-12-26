import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSyncStore, SyncStoreError } from '../sync-store.mjs';

const sampleState = (idolId, day) => ({
  idolId,
  day,
  time: { clockMinutes: day * 60 },
  currentLocationId: 'idol_classroom',
  chatHistory: [{ role: 'assistant', text: `day ${day}` }],
});

const sampleBundle = (idolId, day) => ({
  format: 'hatsu-sandbox-save',
  version: 2,
  state: sampleState(idolId, day),
  phone: { friends: [], messages: {} },
  phoneMusicLiked: [],
  meta: { idolId, day, clockMinutes: day * 60, locationLabel: '偶像教室', counts: { chatTurns: 1 } },
});

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gakumas-sync-store-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return { dataDir, store: createSyncStore({ dataDir, maxSaves: 4, backupCopies: 3 }) };
}

test('produce saves support multiple records, optimistic updates and tombstones', async t => {
  const { store } = await fixture(t);
  const first = await store.createProduceSave({ deviceId: 'pc', payload: sampleBundle('藤田琴音', 1) });
  const second = await store.createProduceSave({ deviceId: 'phone', payload: sampleBundle('花海咲季', 3) });
  assert.notEqual(first.saveId, second.saveId);

  const listed = await store.listProduceSaves();
  assert.equal(listed.saves.length, 2);
  assert.ok(listed.saves.some(meta => meta.saveId === first.saveId && meta.title.includes('藤田琴音')));
  assert.ok(listed.saves.some(meta => meta.saveId === second.saveId && meta.day === 3));

  const loaded = await store.getProduceSave(first.saveId);
  assert.equal(loaded.save.payload.state.day, 1);
  const updated = await store.updateProduceSave(first.saveId, {
    deviceId: 'pc',
    payload: sampleBundle('藤田琴音', 2),
    expectedRevision: first.revision,
  });
  assert.ok(updated.revision > first.revision);

  await assert.rejects(
    store.updateProduceSave(first.saveId, { payload: sampleBundle('藤田琴音', 4), expectedRevision: first.revision }),
    error => error instanceof SyncStoreError && error.status === 409 && error.details.current.saveId === first.saveId,
  );

  const deleted = await store.deleteProduceSave(second.saveId, { expectedRevision: second.revision });
  assert.equal(deleted.ok, true);
  assert.equal((await store.listProduceSaves()).saves.length, 1);
  await assert.rejects(store.getProduceSave(second.saveId), error => error instanceof SyncStoreError && error.status === 410);
  await assert.rejects(
    store.updateProduceSave(second.saveId, { payload: sampleBundle('花海咲季', 5), expectedRevision: second.revision }),
    error => error instanceof SyncStoreError && error.status === 410,
  );
});

test('generic sync merges settings, Irodori voices, profile, chat memory and free sandbox', async t => {
  const { store } = await fixture(t);
  const first = await store.push({
    deviceId: 'pc',
    changes: {
      settings: { entries: {
        hatsuFreeChatSettings: { value: '{"model":"pc-model"}', updatedAt: 100 },
        gpLastIdol: { value: '"kotone"', updatedAt: 100 },
      } },
      irodori: { entries: {
        kotone: { value: 'voice-pc', updatedAt: 100 },
        hiro: { value: 'voice-hiro', updatedAt: 100 },
      } },
      profile: { value: '制作人甲', updatedAt: 100 },
      freeSandbox: { value: '{"day":2}', updatedAt: 100 },
      chatMemory: { exchanges: [{ id: 'e1', idolId: '藤田琴音', createdAt: 100, user: { content: 'a' }, assistant: { content: 'b' } }], tombstones: [] },
    },
  });
  assert.ok(first.revision > 0);

  const second = await store.push({
    deviceId: 'phone',
    changes: {
      settings: { entries: {
        hatsuFreeChatSettings: { value: '{"model":"stale"}', updatedAt: 90 },
        gpLastIdol: { value: '"hski"', updatedAt: 200 },
      } },
      irodori: { entries: {
        kotone: { value: 'voice-phone', updatedAt: 200 },
        hiro: { value: 'voice-stale', updatedAt: 90 },
      } },
      chatMemory: { exchanges: [
        { id: 'e1', idolId: '藤田琴音', createdAt: 100, user: { content: 'duplicate' }, assistant: { content: 'duplicate' } },
        { id: 'e2', idolId: '藤田琴音', createdAt: 200, user: { content: 'c' }, assistant: { content: 'd' } },
      ], tombstones: ['old-deleted'] },
    },
  });
  assert.ok(second.revision > first.revision);
  assert.ok(second.conflicts.some(item => item.domain === 'settings' && item.key === 'hatsuFreeChatSettings'));

  const pulled = await store.pull(0);
  assert.equal(pulled.domains.settings.entries.hatsuFreeChatSettings.value, '{"model":"pc-model"}');
  assert.equal(pulled.domains.settings.entries.gpLastIdol.value, '"hski"');
  assert.equal(pulled.domains.irodori.entries.kotone.value, 'voice-phone');
  assert.equal(pulled.domains.irodori.entries.hiro.value, 'voice-hiro');
  assert.equal(pulled.domains.profile.value, '制作人甲');
  assert.deepEqual(pulled.domains.chatMemory.exchanges.map(item => item.id).sort(), ['e1', 'e2']);
  assert.equal(pulled.domains.chatMemory.tombstones[0].id, 'old-deleted');
  assert.equal(pulled.domains.freeSandbox.value, '{"day":2}');

  const incremental = await store.pull(second.revision);
  assert.deepEqual(incremental.domains, {});
});

test('state survives reopening the store from disk', async t => {
  const { dataDir, store } = await fixture(t);
  const created = await store.createProduceSave({ payload: sampleBundle('藤田琴音', 6) });
  await store.push({ changes: { settings: { entries: { gpLastIdol: { value: '"kotone"', updatedAt: 123 } } } } });
  const reopened = createSyncStore({ dataDir });
  assert.equal((await reopened.listProduceSaves()).saves[0].saveId, created.saveId);
  assert.equal((await reopened.pull(0)).domains.settings.entries.gpLastIdol.value, '"kotone"');
});
