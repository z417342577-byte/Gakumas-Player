import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateCloudSync, sanitizeSettingValue } from '../private-cloud-sync.js';

class MemoryStorage {
  constructor(initial = {}) { this.values = new Map(Object.entries(initial)); }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

function fakeChatStore(initial = []) {
  let rows = [...initial];
  let removals = [];
  return {
    async allExchangeRecords() { return [...rows]; },
    async importMany(list) { for (const row of list) if (!rows.some(item => item.id === row.id)) rows.push(row); },
    async removeMany(ids) { const set = new Set(ids); removals.push(...ids); rows = rows.filter(item => !set.has(item.id)); },
    get rows() { return rows; },
    get removals() { return removals; },
  };
}

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

const exchange = id => ({
  id, idolId: '藤田琴音', createdAt: 100,
  user: { role: 'user', content: 'hi', text: 'hi' },
  assistant: { role: 'assistant', content: 'hello', text: 'hello' },
});

test('settings snapshot omits API secrets while preserving portable settings', () => {
  const clean = JSON.parse(sanitizeSettingValue('hatsuFreeChatSettings', JSON.stringify({
    baseUrl: 'https://api.example/v1', model: 'demo', apiKey: 'secret', tavernPassword: 'pw', requestProtocol: 'meowssiah',
  })));
  assert.equal(clean.model, 'demo');
  assert.equal(clean.requestProtocol, 'meowssiah');
  assert.equal('apiKey' in clean, false);
  assert.equal('tavernPassword' in clean, false);
});

test('first sync uploads local settings, Irodori voices, profile, free sandbox and chat memory', async () => {
  const storage = new MemoryStorage({
    hatsuFreeChatSettings: JSON.stringify({ model: 'local', apiKey: 'do-not-upload' }),
    hatsuIrodoriTtsVoices: JSON.stringify({ kotone: 'voice-kotone' }),
    hatsuIrodoriTtsConnection: JSON.stringify({ port: 7862, protocol: 'openai' }),
    hatsuProducerProfileV1: '制作人档案',
    hatsuTrueFreeSandboxStateV1: JSON.stringify({ day: 4 }),
  });
  const chatStore = fakeChatStore([exchange('e1')]);
  const pushes = [];
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/pull')) return response({ ok: true, revision: 0, cursor: 0, domains: {} });
    if (url.includes('/push')) {
      const body = JSON.parse(options.body);
      pushes.push(body);
      return response({ ok: true, revision: 1, cursor: 1, applied: body.changes, conflicts: [] });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const sync = createPrivateCloudSync({ storage, chatStore, fetchImpl, page: 'test' });
  assert.equal(await sync.syncNow(), true);
  assert.equal(pushes.length, 1);
  const changes = pushes[0].changes;
  assert.equal(JSON.parse(changes.settings.entries.hatsuFreeChatSettings.value).model, 'local');
  assert.equal('apiKey' in JSON.parse(changes.settings.entries.hatsuFreeChatSettings.value), false);
  assert.equal(changes.irodori.entries['voice:kotone'].value, 'voice-kotone');
  assert.equal(changes.irodori.entries.connection.value, JSON.stringify({ port: 7862, protocol: 'openai' }));
  assert.equal(changes.profile.value, '制作人档案');
  assert.equal(changes.freeSandbox.value, JSON.stringify({ day: 4 }));
  assert.deepEqual(changes.chatMemory.exchanges.map(item => item.id), ['e1']);
  assert.equal(JSON.parse(storage.getItem('hatsuPrivateCloudSyncStateV1')).cursor, 1);
});

test('remote data is applied without overwriting local API keys and chat records merge by id', async () => {
  const storage = new MemoryStorage({
    hatsuFreeChatSettings: JSON.stringify({ model: 'old', apiKey: 'local-secret' }),
    hatsuPrivateCloudSyncStateV1: JSON.stringify({ deviceId: 'phone', cursor: 0, initialized: false }),
  });
  const chatStore = fakeChatStore([exchange('local-only')]);
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/pull')) return response({
      ok: true, revision: 9, cursor: 9,
      domains: {
        settings: { entries: { hatsuFreeChatSettings: { value: JSON.stringify({ model: 'remote' }), updatedAt: 500, revision: 9 } } },
        irodori: { entries: {
          'voice:kotone': { value: 'remote-voice', updatedAt: 500, revision: 9 },
          'voice:hiro': { value: 'remote-hiro', updatedAt: 500, revision: 9 },
        } },
        profile: { value: '远端档案', updatedAt: 500, revision: 9 },
        freeSandbox: { value: JSON.stringify({ day: 9 }), updatedAt: 500, revision: 9 },
        chatMemory: { exchanges: [exchange('e1')], tombstones: [{ id: 'old', deletedAt: 400, revision: 9 }] },
      },
    });
    if (url.includes('/push')) {
      const body = JSON.parse(options.body);
      return response({ ok: true, revision: 10, cursor: 10, applied: body.changes, conflicts: [] });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const sync = createPrivateCloudSync({ storage, chatStore, fetchImpl, page: 'test' });
  assert.equal(await sync.syncNow(), true);
  const settings = JSON.parse(storage.getItem('hatsuFreeChatSettings'));
  assert.equal(settings.model, 'remote');
  assert.equal(settings.apiKey, 'local-secret');
  assert.deepEqual(JSON.parse(storage.getItem('hatsuIrodoriTtsVoices')), { kotone: 'remote-voice', hiro: 'remote-hiro' });
  assert.equal(storage.getItem('hatsuProducerProfileV1'), '远端档案');
  assert.equal(storage.getItem('hatsuTrueFreeSandboxStateV1'), JSON.stringify({ day: 9 }));
  assert.ok(chatStore.rows.some(item => item.id === 'e1'));
  assert.ok(chatStore.rows.some(item => item.id === 'local-only'));
});

test('local setting changes are queued and pushed with timestamps', async () => {
  const storage = new MemoryStorage({ hatsuPrivateCloudSyncStateV1: JSON.stringify({ deviceId: 'pc', cursor: 3, initialized: true }) });
  const pushes = [];
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/pull')) return response({ ok: true, revision: 3, cursor: 3, domains: {} });
    if (url.includes('/push')) {
      const body = JSON.parse(options.body);
      pushes.push(body);
      return response({ ok: true, revision: 4, cursor: 4, applied: body.changes, conflicts: [] });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const sync = createPrivateCloudSync({ storage, chatStore: fakeChatStore(), fetchImpl, page: 'test' });
  storage.setItem('gpLastIdol', '"hski"');
  sync.handleStorageChange('gpLastIdol', '"kotone"', '"hski"');
  assert.equal(await sync.syncNow(), true);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].changes.settings.entries.gpLastIdol.value, '"hski"');
  assert.ok(pushes[0].changes.settings.entries.gpLastIdol.updatedAt > 0);
});
