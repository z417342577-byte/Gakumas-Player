import { SyncStoreError } from './sync-store.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function json(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  response.end(body);
}

async function readJson(request) {
  const type = String(request.headers['content-type'] || '');
  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    throw new SyncStoreError(415, 'Expected application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new SyncStoreError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new SyncStoreError(400, 'Expected a valid JSON object.');
  }
}

function expectedRevision(request, body = {}) {
  const raw = request.headers['if-match'] ?? body.expectedRevision;
  if (raw === undefined || raw === null || raw === '') return 0;
  const value = Number(String(raw).replace(/^W\//i, '').replace(/^"|"$/g, ''));
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function requireRevision(request, body) {
  const value = expectedRevision(request, body);
  if (!value) throw new SyncStoreError(428, 'Expected a valid If-Match revision.');
  return value;
}

function method(response, allow) {
  response.setHeader('Allow', allow);
  throw new SyncStoreError(405, `Use ${allow}.`);
}

export async function handleSyncRequest(request, response, { store } = {}) {
  if (!store) return false;
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const { pathname } = url;
  if (!pathname.startsWith('/api/sync')) return false;

  try {
    if (pathname === '/api/sync/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') method(response, 'GET, HEAD');
      const payload = await store.health();
      return json(response, 200, payload), true;
    }

    if (pathname === '/api/sync/pull') {
      if (request.method !== 'GET') method(response, 'GET');
      const payload = await store.pull(url.searchParams.get('cursor') || 0);
      return json(response, 200, payload), true;
    }

    if (pathname === '/api/sync/push') {
      if (request.method !== 'POST') method(response, 'POST');
      const body = await readJson(request);
      const payload = await store.push({ deviceId: body.deviceId, changes: body.changes });
      return json(response, 200, payload), true;
    }

    if (pathname === '/api/sync/produce-saves') {
      if (request.method === 'GET') {
        const payload = await store.listProduceSaves();
        return json(response, 200, payload), true;
      }
      if (request.method === 'POST') {
        const body = await readJson(request);
        const record = await store.createProduceSave({
          deviceId: body.deviceId,
          payload: body.payload ?? body.bundle,
          meta: body.meta,
          title: body.title,
        });
        return json(response, 201, { ok: true, save: record }, { ETag: `"${record.revision}"`, Location: `/api/sync/produce-saves/${encodeURIComponent(record.saveId)}` }), true;
      }
      method(response, 'GET, POST');
    }

    const saveMatch = /^\/api\/sync\/produce-saves\/([^/]+)$/.exec(pathname);
    if (!saveMatch) return false;
    const saveId = decodeURIComponent(saveMatch[1]);

    if (request.method === 'GET' || request.method === 'HEAD') {
      const payload = await store.getProduceSave(saveId);
      return json(response, 200, payload, { ETag: `"${payload.save.revision}"` }), true;
    }

    if (request.method === 'PUT') {
      const body = await readJson(request);
      const revision = requireRevision(request, body);
      const record = await store.updateProduceSave(saveId, {
        deviceId: body.deviceId,
        payload: body.payload ?? body.bundle,
        meta: body.meta,
        expectedRevision: revision,
      });
      return json(response, 200, { ok: true, save: record }, { ETag: `"${record.revision}"` }), true;
    }

    if (request.method === 'DELETE') {
      const body = await readJson(request).catch(error => {
        if (error?.status === 415 || error?.status === 400) return {};
        throw error;
      });
      const revision = requireRevision(request, body);
      const payload = await store.deleteProduceSave(saveId, { deviceId: body.deviceId, expectedRevision: revision });
      return json(response, 200, payload), true;
    }

    method(response, 'GET, HEAD, PUT, DELETE');
  } catch (error) {
    if (error instanceof SyncStoreError) {
      return json(response, error.status, { ok: false, error: error.message, details: error.details || null }), true;
    }
    if (!response.headersSent) return json(response, 500, { ok: false, error: 'Sync service failed.' }), true;
    response.destroy();
    return true;
  }
}
