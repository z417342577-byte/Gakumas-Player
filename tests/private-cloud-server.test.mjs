import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPlayerServer } from '../server.mjs';
import { createProduceSavesClient } from '../sandbox/sandbox-cloud-saves.js';

function request(server, { method = 'GET', path: requestPath = '/', headers = {}, body = '' } = {}) {
  const port = server.address().port;
  const requestHeaders = body ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: requestPath, method, headers: requestHeaders }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch {}
        resolve({ status: response.statusCode, headers: response.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function fixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gakumas-private-cloud-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const server = createPlayerServer({
    fetchImpl: options.fetchImpl,
    sync: {
      dataDir,
      publicOrigin: 'https://gakumas.example.ts.net',
      allowedTailscaleUsers: 'owner@example.com',
      ...(options.sync || {}),
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { server, dataDir };
}

const bundle = day => ({
  format: 'hatsu-sandbox-save',
  version: 2,
  state: { idolId: '藤田琴音', day, time: { clockMinutes: day * 60 } },
  phone: { friends: [], messages: {} },
  phoneMusicLiked: [],
  meta: { idolId: '藤田琴音', day, clockMinutes: day * 60, locationLabel: '偶像教室' },
});

test('local private-cloud API creates, lists, loads, updates and deletes multiple saves', async t => {
  const { server } = await fixture(t);
  const local = { Host: `127.0.0.1:${server.address().port}`, Origin: `http://127.0.0.1:${server.address().port}` };
  const health = await request(server, { path: '/api/sync/health', headers: local });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const create = day => request(server, {
    method: 'POST', path: '/api/sync/produce-saves',
    headers: { ...local, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'pc', payload: bundle(day) }),
  });
  const first = await create(1);
  const second = await create(2);
  assert.equal(first.status, 201);
  assert.notEqual(first.json.save.saveId, second.json.save.saveId);

  const list = await request(server, { path: '/api/sync/produce-saves', headers: local });
  assert.equal(list.json.saves.length, 2);

  const load = await request(server, { path: `/api/sync/produce-saves/${first.json.save.saveId}`, headers: local });
  assert.equal(load.status, 200);
  assert.equal(load.json.save.payload.state.day, 1);

  const update = await request(server, {
    method: 'PUT', path: `/api/sync/produce-saves/${first.json.save.saveId}`,
    headers: { ...local, 'Content-Type': 'application/json', 'If-Match': `"${first.json.save.revision}"` },
    body: JSON.stringify({ deviceId: 'pc', payload: bundle(3) }),
  });
  assert.equal(update.status, 200);
  assert.ok(update.json.save.revision > first.json.save.revision);

  const conflict = await request(server, {
    method: 'PUT', path: `/api/sync/produce-saves/${first.json.save.saveId}`,
    headers: { ...local, 'Content-Type': 'application/json', 'If-Match': `"${first.json.save.revision}"` },
    body: JSON.stringify({ payload: bundle(4) }),
  });
  assert.equal(conflict.status, 409);

  const remove = await request(server, {
    method: 'DELETE', path: `/api/sync/produce-saves/${second.json.save.saveId}`,
    headers: { ...local, 'Content-Type': 'application/json', 'If-Match': `"${second.json.save.revision}"` },
    body: '{}',
  });
  assert.equal(remove.status, 200);
  assert.equal((await request(server, { path: `/api/sync/produce-saves/${second.json.save.saveId}`, headers: local })).status, 410);
});

test('Tailscale public origin requires the configured identity and blocks direct data access', async t => {
  const { server, dataDir } = await fixture(t);
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'default.json'), '{}', 'utf8');
  const proxied = {
    Host: `127.0.0.1:${server.address().port}`,
    'X-Forwarded-Host': 'gakumas.example.ts.net',
    'X-Forwarded-Proto': 'https',
    Origin: 'https://gakumas.example.ts.net',
  };
  const noIdentity = await request(server, { path: '/api/sync/health', headers: proxied });
  assert.equal(noIdentity.status, 401);
  const wrong = await request(server, { path: '/api/sync/health', headers: { ...proxied, 'Tailscale-User-Login': 'other@example.com' } });
  assert.equal(wrong.status, 401);
  const allowed = await request(server, { path: '/api/sync/health', headers: { ...proxied, 'Tailscale-User-Login': 'owner@example.com' } });
  assert.equal(allowed.status, 200);

  const identityOnly = await request(server, {
    path: '/api/sync/health',
    headers: {
      Host: `127.0.0.1:${server.address().port}`,
      Origin: 'https://gakumas.example.ts.net',
      'Tailscale-User-Login': 'owner@example.com',
    },
  });
  assert.equal(identityOnly.status, 200);

  const data = await request(server, { path: '/data/sync/default.json', headers: { ...proxied, 'Tailscale-User-Login': 'owner@example.com' } });
  assert.equal(data.status, 403);
});

test('generic push and pull are available through the same private-cloud origin', async t => {
  const { server } = await fixture(t);
  const headers = {
    Host: `127.0.0.1:${server.address().port}`,
    'X-Forwarded-Host': 'gakumas.example.ts.net',
    'X-Forwarded-Proto': 'https',
    Origin: 'https://gakumas.example.ts.net',
    'Tailscale-User-Login': 'owner@example.com',
    'Content-Type': 'application/json',
  };
  const push = await request(server, {
    method: 'POST', path: '/api/sync/push', headers,
    body: JSON.stringify({ deviceId: 'phone', changes: { settings: { entries: { gpLastIdol: { value: '"hski"', updatedAt: 500 } } } } }),
  });
  assert.equal(push.status, 200);
  const pull = await request(server, { path: '/api/sync/pull?cursor=0', headers });
  assert.equal(pull.status, 200);
  assert.equal(pull.json.domains.settings.entries.gpLastIdol.value, '"hski"');
});

test('PWA manifest and service worker are served with suitable content types', async t => {
  const { server } = await fixture(t);
  const local = { Host: `127.0.0.1:${server.address().port}` };
  const manifest = await request(server, { path: '/manifest.webmanifest', headers: local });
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers['content-type'], /application\/manifest\+json/);
  assert.equal(JSON.parse(manifest.raw.toString()).display, 'standalone');
  const worker = await request(server, { path: '/service-worker.js', headers: local });
  assert.equal(worker.status, 200);
  assert.match(worker.headers['content-type'], /javascript/);
});

test('Irodori proxy accepts authenticated Tailscale requests from the private-cloud origin', async t => {
  const { server } = await fixture(t, {
    fetchImpl: async () => new Response(Buffer.from('RIFFdemo'), { headers: { 'content-type': 'audio/wav' } }),
  });
  const headers = {
    Host: `127.0.0.1:${server.address().port}`,
    'X-Forwarded-Host': 'gakumas.example.ts.net',
    'X-Forwarded-Proto': 'https',
    Origin: 'https://gakumas.example.ts.net',
    'Tailscale-User-Login': 'owner@example.com',
    'Content-Type': 'application/json',
  };
  const response = await request(server, {
    method: 'POST', path: '/api/irodori-tts', headers,
    body: JSON.stringify({ input: 'おはよう', voice: 'kotone' }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /audio\/wav/);
});

test('browser produce-save client and sync server agree on CRUD payloads', async t => {
  const { server } = await fixture(t);
  const port = server.address().port;
  const client = createProduceSavesClient({ baseUrl: `http://127.0.0.1:${port}/api/sync/produce-saves` });
  const created = await client.create({
    payload: bundle(1),
    meta: { idolId: '藤田琴音', day: 1, locationLabel: '偶像教室' },
    deviceId: 'pc',
  });
  assert.equal(created.day, 1);
  assert.equal((await client.list()).length, 1);
  const loaded = await client.get(created.saveId);
  assert.equal(loaded.payload.state.day, 1);
  const updated = await client.update(created.saveId, {
    payload: bundle(2), meta: loaded.meta, deviceId: 'pc', expectedRevision: created.revision,
  });
  assert.ok(updated.revision > created.revision);
  await client.remove(created.saveId, { expectedRevision: updated.revision, deviceId: 'pc' });
  assert.equal((await client.list()).length, 0);
});
