export const PRODUCE_CLOUD_ACTIVE_KEY = 'hatsuProduceCloudActiveV1';
export const PRODUCE_CLOUD_API = '/api/sync/produce-saves';

export class ProduceCloudError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = 'ProduceCloudError';
    this.status = status;
    this.details = details;
  }
}

export function readActiveCloudSave(storage = globalThis.localStorage) {
  try {
    const parsed = JSON.parse(storage?.getItem(PRODUCE_CLOUD_ACTIVE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      saveId: String(parsed.saveId || ''),
      revision: Math.max(0, Number(parsed.revision) || 0),
      title: String(parsed.title || ''),
      idolId: String(parsed.idolId || ''),
      day: Math.max(1, Number(parsed.day) || 1),
      dirty: parsed.dirty === true,
      createPending: parsed.createPending === true,
      lastSyncedAt: String(parsed.lastSyncedAt || ''),
    };
  } catch {
    return null;
  }
}

export function writeActiveCloudSave(value, storage = globalThis.localStorage) {
  if (!value || (!value.saveId && !value.createPending)) {
    try { storage?.removeItem(PRODUCE_CLOUD_ACTIVE_KEY); } catch {}
    return null;
  }
  const normalized = {
    saveId: String(value.saveId || ''),
    revision: Math.max(0, Number(value.revision) || 0),
    title: String(value.title || ''),
    idolId: String(value.idolId || ''),
    day: Math.max(1, Number(value.day) || 1),
    dirty: value.dirty === true,
    createPending: value.createPending === true,
    lastSyncedAt: String(value.lastSyncedAt || ''),
  };
  try { storage?.setItem(PRODUCE_CLOUD_ACTIVE_KEY, JSON.stringify(normalized)); } catch {}
  return normalized;
}

export function clearActiveCloudSave(storage = globalThis.localStorage) {
  try { storage?.removeItem(PRODUCE_CLOUD_ACTIVE_KEY); } catch {}
}

export function cloudPayloadFromBundle(bundle) {
  const state = bundle?.state && typeof bundle.state === 'object' ? bundle.state : null;
  if (!state) throw new Error('当前育成没有可上传的完整存档内容。');
  return {
    format: 'hatsu-sandbox-save',
    version: 2,
    state,
    phone: bundle.phone && typeof bundle.phone === 'object' ? bundle.phone : (state.phone || null),
    phoneMusicLiked: Array.isArray(bundle.phoneMusicLiked) ? bundle.phoneMusicLiked.map(String) : [],
  };
}

export function cloudMetaFromBundle(bundle) {
  const meta = bundle?.meta && typeof bundle.meta === 'object' ? bundle.meta : {};
  const state = bundle?.state && typeof bundle.state === 'object' ? bundle.state : {};
  const idolId = String(meta.idolId || state.idolId || '未知偶像');
  const day = Math.max(1, Math.round(Number(meta.day || state.day) || 1));
  const locationLabel = String(meta.locationLabel || state.currentLocationId || '');
  const title = String(meta.title || `${idolId} · 第${day}日${locationLabel ? ` · ${locationLabel}` : ''}`);
  return {
    title,
    idolId,
    day,
    clockMinutes: Math.max(0, Math.round(Number(meta.clockMinutes ?? state.time?.clockMinutes) || 0)),
    locationLabel,
    counts: meta.counts && typeof meta.counts === 'object' ? meta.counts : null,
  };
}

export function readPrivateCloudDeviceId(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage?.getItem('hatsuPrivateCloudSyncStateV1') || 'null');
    return String(raw?.deviceId || '');
  } catch {
    return '';
  }
}

export function formatCloudSaveTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function describeCloudSave(record) {
  const day = Math.max(1, Number(record?.day) || 1);
  const idol = String(record?.idolId || '未知偶像');
  const location = String(record?.locationLabel || '');
  return {
    title: String(record?.title || `${idol} · 第${day}日${location ? ` · ${location}` : ''}`),
    subtitle: `${idol} · 第${day}日${location ? ` · ${location}` : ''}`,
    updatedText: formatCloudSaveTime(record?.updatedAt),
  };
}

export function createProduceSavesClient({
  fetchImpl = (...args) => globalThis.fetch(...args),
  baseUrl = PRODUCE_CLOUD_API,
} = {}) {
  async function request(pathname = '', options = {}) {
    const response = await fetchImpl(`${baseUrl}${pathname}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new ProduceCloudError(
        response.status,
        payload?.error || `私有云存档服务返回 HTTP ${response.status}`,
        payload?.details || null,
      );
    }
    return payload || {};
  }

  function payloadBody({ payload, meta, deviceId, title } = {}) {
    return JSON.stringify({
      deviceId: String(deviceId || ''),
      payload,
      meta: meta || null,
      ...(title ? { title } : {}),
    });
  }

  return {
    async health() {
      const healthUrl = baseUrl.endsWith('/produce-saves')
        ? `${baseUrl.slice(0, -'/produce-saves'.length)}/health`
        : '/api/sync/health';
      const response = await fetchImpl(healthUrl, { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new ProduceCloudError(response.status, payload?.error || `Private cloud HTTP ${response.status}`);
      return payload || {};
    },
    async list() {
      const result = await request('');
      return Array.isArray(result.saves) ? result.saves : [];
    },
    async get(saveId) {
      const result = await request(`/${encodeURIComponent(saveId)}`);
      if (!result.save) throw new ProduceCloudError(404, '云端存档内容不完整。');
      return result.save;
    },
    async create({ payload, meta, deviceId, title } = {}) {
      const result = await request('', {
        method: 'POST',
        body: payloadBody({ payload, meta, deviceId, title }),
      });
      if (!result.save) throw new ProduceCloudError(500, '云端没有返回新建存档信息。');
      return result.save;
    },
    async update(saveId, { payload, meta, deviceId, expectedRevision } = {}) {
      const result = await request(`/${encodeURIComponent(saveId)}`, {
        method: 'PUT',
        headers: { 'If-Match': String(Math.max(1, Number(expectedRevision) || 0)) },
        body: payloadBody({ payload, meta, deviceId }),
      });
      if (!result.save) throw new ProduceCloudError(500, '云端没有返回更新后的存档信息。');
      return result.save;
    },
    async remove(saveId, { expectedRevision, deviceId } = {}) {
      return request(`/${encodeURIComponent(saveId)}`, {
        method: 'DELETE',
        headers: { 'If-Match': String(Math.max(1, Number(expectedRevision) || 0)) },
        body: JSON.stringify({ deviceId: String(deviceId || '') }),
      });
    },
  };
}
