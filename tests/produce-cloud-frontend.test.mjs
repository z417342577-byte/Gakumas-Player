import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  cloudMetaFromBundle,
  cloudPayloadFromBundle,
  createProduceSavesClient,
  readActiveCloudSave,
  writeActiveCloudSave,
  clearActiveCloudSave,
} from '../sandbox/sandbox-cloud-saves.js';

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

test('produce cloud payload and active-save metadata use the existing full save format', () => {
  const bundle = {
    format: 'hatsu-sandbox-save', version: 2,
    state: { idolId: '藤田琴音', day: 7, time: { clockMinutes: 540 }, currentLocationId: 'idol_classroom', phone: { friends: [] } },
    phone: { friends: ['藤田琴音'], messages: {} },
    phoneMusicLiked: ['track.mp3'],
    meta: { idolId: '藤田琴音', day: 7, clockMinutes: 540, locationLabel: '偶像教室', counts: { chatTurns: 3 } },
  };
  const payload = cloudPayloadFromBundle(bundle);
  assert.equal(payload.format, 'hatsu-sandbox-save');
  assert.equal(payload.state.day, 7);
  assert.equal(payload.phone.friends[0], '藤田琴音');
  assert.deepEqual(payload.phoneMusicLiked, ['track.mp3']);
  const meta = cloudMetaFromBundle(bundle);
  assert.equal(meta.title, '藤田琴音 · 第7日 · 偶像教室');
  assert.equal(meta.clockMinutes, 540);

  const storage = new MemoryStorage();
  writeActiveCloudSave({ saveId: 'save-one', revision: 4, title: meta.title, idolId: meta.idolId, day: 7, dirty: true }, storage);
  assert.equal(readActiveCloudSave(storage).revision, 4);
  assert.equal(readActiveCloudSave(storage).dirty, true);
  clearActiveCloudSave(storage);
  assert.equal(readActiveCloudSave(storage), null);
});

test('produce save client performs authenticated revision-aware CRUD requests', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    return {
      ok: true,
      status: url.includes('/list') ? 200 : 200,
      json: async () => ({
        ok: true,
        save: { saveId: 'save-a', revision: 2, title: 't', idolId: '藤田琴音', day: 1 },
        saves: [{ saveId: 'save-a', revision: 2, title: 't', idolId: '藤田琴音', day: 1 }],
      }),
    };
  };
  const client = createProduceSavesClient({ fetchImpl });
  const list = await client.list();
  assert.equal(list.length, 1);
  const created = await client.create({ payload: { state: {} }, meta: { idolId: '藤田琴音', day: 1 }, deviceId: 'pc' });
  assert.equal(created.saveId, 'save-a');
  await client.get('save-a');
  await client.update('save-a', { payload: { state: {} }, meta: {}, deviceId: 'pc', expectedRevision: 2 });
  await client.remove('save-a', { expectedRevision: 2, deviceId: 'pc' });
  const updateCall = calls.find(call => call.options.method === 'PUT');
  assert.equal(updateCall.options.headers['If-Match'], '2');
  const deleteCall = calls.find(call => call.options.method === 'DELETE');
  assert.equal(deleteCall.options.headers['If-Match'], '2');
});

test('home entry forces the launcher and pages expose load, delete, PWA and private-cloud hooks', async () => {
  const playerHtml = await fs.readFile(new URL('../gakumas-player.html', import.meta.url), 'utf8');
  const sandboxHtml = await fs.readFile(new URL('../sandbox-home.html', import.meta.url), 'utf8');
  const sandboxJs = await fs.readFile(new URL('../sandbox/sandbox-home.js', import.meta.url), 'utf8');
  const serverJs = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(playerHtml, /sandbox-home\.html\?from=home/);
  assert.match(sandboxHtml, /id="sandboxStartLoadBtn"/);
  assert.match(sandboxHtml, /id="sandboxStartDeleteBtn"/);
  assert.match(sandboxHtml, /id="sandboxCloudSavesDialog"/);
  assert.match(sandboxHtml, /rel="manifest"/);
  assert.match(sandboxJs, /forceStartScreen/);
  assert.match(sandboxJs, /ensureCurrentRunUploadedForReplace/);
  assert.match(sandboxJs, /loadSelectedCloudSave/);
  assert.match(sandboxJs, /deleteSelectedCloudSaves/);
  assert.match(serverJs, /handleSyncRequest/);
  assert.match(serverJs, /section === 'data'/);
});
