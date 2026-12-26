import { createChatMemoryStore } from './sandbox/chat-memory.js?v=20261226-private-cloud-v1';

export const PRIVATE_CLOUD_STATE_KEY = 'hatsuPrivateCloudSyncStateV1';
export const PRIVATE_CLOUD_ENABLED_KEY = 'hatsuPrivateCloudSyncEnabledV1';

const SETTING_KEYS = Object.freeze([
  'hatsuFreeChatSettings',
  'hatsuProduceTtsPreferences',
  'hatsuSandboxPictureV1',
  'hatsuSandboxStartModeV1',
  'hatsuProducerVoiceEnabledV1',
  'hatsuWeirdOutputLanguageV1',
  'hatsuWeirdExperimental3dV1',
  'hatsuBeatAudioVolumes',
  'gpLastIdol',
  'mmd-resource-cache-budget',
]);
const SETTING_KEY_SET = new Set(SETTING_KEYS);
const IRODORI_VOICES_KEY = 'hatsuIrodoriTtsVoices';
const IRODORI_CONNECTION_KEY = 'hatsuIrodoriTtsConnection';
const PROFILE_KEY = 'hatsuProducerProfileV1';
const FREE_SANDBOX_KEY = 'hatsuTrueFreeSandboxStateV1';
const SECRET_FIELDS = Object.freeze(['apiKey', 'ttsKey', 'password', 'tavernPassword', 'accessToken', 'token']);
const STORAGE_PATCH_MARK = '__hatsuPrivateCloudStoragePatched';
const MAX_CHAT_CHANGES = 10000;

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function makeDeviceId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {}
  return `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function emptyState() {
  return {
    version: 1,
    deviceId: makeDeviceId(),
    cursor: 0,
    initialized: false,
    items: { settings: {}, irodori: {}, profile: 0, freeSandbox: 0 },
    dirty: { settings: false, irodori: false, profile: false, chatMemory: false, freeSandbox: false },
    seq: { settings: 0, irodori: 0, profile: 0, chatMemory: 0, freeSandbox: 0 },
    tombstones: [],
    lastSyncAt: '',
    lastError: '',
    conflicts: [],
  };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.deviceId = String(raw.deviceId || base.deviceId);
  base.cursor = Math.max(0, Number(raw.cursor) || 0);
  base.initialized = raw.initialized === true;
  for (const section of ['settings', 'irodori']) {
    if (raw.items?.[section] && typeof raw.items[section] === 'object') {
      for (const [key, value] of Object.entries(raw.items[section])) {
        const updatedAt = Number(value?.updatedAt ?? value) || 0;
        if (updatedAt > 0) base.items[section][key] = { updatedAt };
      }
    }
  }
  for (const key of ['profile', 'freeSandbox']) base.items[key] = Math.max(0, Number(raw.items?.[key]) || 0);
  for (const key of Object.keys(base.dirty)) {
    base.dirty[key] = raw.dirty?.[key] === true;
    base.seq[key] = Math.max(0, Number(raw.seq?.[key]) || 0);
  }
  base.tombstones = Array.isArray(raw.tombstones)
    ? [...new Set(raw.tombstones.map(id => String(id || '').trim()).filter(Boolean))].slice(-MAX_CHAT_CHANGES)
    : [];
  base.lastSyncAt = typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : '';
  base.lastError = typeof raw.lastError === 'string' ? raw.lastError : '';
  base.conflicts = Array.isArray(raw.conflicts) ? raw.conflicts.slice(-10) : [];
  return base;
}

export function sanitizeSettingValue(key, value) {
  if (value === null || value === undefined) return null;
  if (!['hatsuFreeChatSettings', 'hatsuProduceTtsPreferences'].includes(key)) return String(value);
  const parsed = parseJson(value, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return String(value);
  const clean = { ...parsed };
  for (const field of SECRET_FIELDS) delete clean[field];
  return JSON.stringify(clean);
}

function mergeSettingValue(key, currentRaw, remoteRaw) {
  if (remoteRaw === null) return null;
  if (!['hatsuFreeChatSettings', 'hatsuProduceTtsPreferences'].includes(key)) return String(remoteRaw);
  const local = parseJson(currentRaw, {});
  const remote = parseJson(remoteRaw, {});
  if (!local || typeof local !== 'object' || Array.isArray(local)) return String(remoteRaw);
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return String(remoteRaw);
  const next = { ...local, ...remote };
  for (const field of SECRET_FIELDS) {
    if (Object.hasOwn(local, field)) next[field] = local[field];
    else delete next[field];
  }
  return JSON.stringify(next);
}

function valueText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function readVoices(storage) {
  const parsed = parseJson(storage.getItem(IRODORI_VOICES_KEY) || '{}', {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function createPrivateCloudSync({
  fetchImpl = (...args) => globalThis.fetch(...args),
  storage = globalThis.localStorage,
  chatStore = null,
  baseUrl = '/api/sync',
  retryMs = 30000,
  page = '',
} = {}) {
  if (!storage) throw new Error('Private cloud sync requires localStorage.');
  const memory = chatStore || createChatMemoryStore();
  let state = normalizeState(parseJson(storage.getItem(PRIVATE_CLOUD_STATE_KEY) || 'null', null));
  let suppressed = 0;
  let running = null;
  let queued = false;
  let timer = 0;
  let retryTimer = 0;
  let started = false;

  const enabled = () => {
    try { return storage.getItem(PRIVATE_CLOUD_ENABLED_KEY) !== '0'; } catch { return true; }
  };

  function persist() {
    suppressed += 1;
    try { storage.setItem(PRIVATE_CLOUD_STATE_KEY, JSON.stringify(state)); }
    catch {}
    finally { suppressed -= 1; }
  }

  function emit(status, error = '') {
    try {
      if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent('hatsu-private-cloud-sync', {
          detail: { status, page, cursor: state.cursor, lastSyncAt: state.lastSyncAt, error, conflicts: state.conflicts.slice(-3) },
        }));
      }
    } catch {}
  }

  function bump(domain) {
    state.seq[domain] = (state.seq[domain] || 0) + 1;
    state.dirty[domain] = true;
    persist();
    schedule(800);
  }

  function setLocal(key, value) {
    suppressed += 1;
    try {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    } finally { suppressed -= 1; }
  }

  function onStorageChange(key, oldValue, newValue) {
    if (suppressed || !enabled()) return;
    if (key === PRIVATE_CLOUD_STATE_KEY || key === PRIVATE_CLOUD_ENABLED_KEY) return;
    const now = Date.now();
    if (SETTING_KEY_SET.has(key)) {
      state.items.settings[key] = { updatedAt: now };
      bump('settings');
      return;
    }
    if (key === IRODORI_VOICES_KEY) {
      const before = parseJson(oldValue || '{}', {});
      const after = parseJson(newValue || '{}', {});
      const ids = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
      let changed = false;
      for (const id of ids) {
        if (before?.[id] !== after?.[id]) {
          state.items.irodori[`voice:${id}`] = { updatedAt: now };
          changed = true;
        }
      }
      if (changed) bump('irodori');
      return;
    }
    if (key === IRODORI_CONNECTION_KEY) {
      if (oldValue !== newValue) {
        state.items.irodori.connection = { updatedAt: now };
        bump('irodori');
      }
      return;
    }
    if (key === PROFILE_KEY) {
      state.items.profile = now;
      bump('profile');
      return;
    }
    if (key === FREE_SANDBOX_KEY) {
      state.items.freeSandbox = now;
      bump('freeSandbox');
    }
  }

  function itemTime(section, key) {
    return Number(state.items[section]?.[key]?.updatedAt) || 0;
  }

  function collectInitialLocalChanges() {
    const now = Date.now();
    let changed = false;
    for (const key of SETTING_KEYS) {
      let value = null;
      try { value = storage.getItem(key); } catch {}
      if (value === null || state.items.settings[key]) continue;
      state.items.settings[key] = { updatedAt: now };
      state.seq.settings += 1;
      state.dirty.settings = true;
      changed = true;
    }
    if (!state.items.irodori.connection) {
      try {
        if (storage.getItem(IRODORI_CONNECTION_KEY) !== null) {
          state.items.irodori.connection = { updatedAt: now };
          state.dirty.irodori = true;
          state.seq.irodori += 1;
          changed = true;
        }
      } catch {}
    }
    const voices = readVoices(storage);
    for (const id of Object.keys(voices)) {
      const itemKey = `voice:${id}`;
      if (state.items.irodori[itemKey]) continue;
      state.items.irodori[itemKey] = { updatedAt: now };
      state.dirty.irodori = true;
      state.seq.irodori += 1;
      changed = true;
    }
    if (!state.items.profile && storage.getItem(PROFILE_KEY)) {
      state.items.profile = now;
      state.dirty.profile = true;
      state.seq.profile += 1;
      changed = true;
    }
    if (!state.items.freeSandbox && storage.getItem(FREE_SANDBOX_KEY)) {
      state.items.freeSandbox = now;
      state.dirty.freeSandbox = true;
      state.seq.freeSandbox += 1;
      changed = true;
    }
    return changed;
  }

  async function applyRemote(domains, { initial = false } = {}) {
    if (!domains || typeof domains !== 'object') return { chatIds: new Set(), tombstoneIds: new Set() };
    const chatIds = new Set();
    const tombstoneIds = new Set();

    if (domains.settings?.entries) {
      for (const [key, entry] of Object.entries(domains.settings.entries)) {
        if (!SETTING_KEY_SET.has(key) || !entry) continue;
        const updatedAt = Number(entry.updatedAt) || 0;
        const localTime = itemTime('settings', key);
        if (updatedAt && (initial || updatedAt > localTime || !state.items.settings[key])) {
          const current = storage.getItem(key);
          const value = mergeSettingValue(key, current, entry.value ?? null);
          setLocal(key, value);
          state.items.settings[key] = { updatedAt };
        }
      }
    }

    if (domains.irodori?.entries) {
      const voices = readVoices(storage);
      let voicesChanged = false;
      for (const [key, entry] of Object.entries(domains.irodori.entries)) {
        if (!entry) continue;
        const updatedAt = Number(entry.updatedAt) || 0;
        const localTime = itemTime('irodori', key);
        if (!updatedAt || !(initial || updatedAt > localTime || !state.items.irodori[key])) continue;
        if (key.startsWith('voice:')) {
          const id = key.slice(6);
          if (entry.value === null || entry.value === undefined || entry.value === '') delete voices[id];
          else voices[id] = String(entry.value);
          voicesChanged = true;
        } else if (key === 'connection') {
          setLocal(IRODORI_CONNECTION_KEY, entry.value ?? null);
        }
        state.items.irodori[key] = { updatedAt };
      }
      if (voicesChanged) setLocal(IRODORI_VOICES_KEY, JSON.stringify(voices));
    }

    if (domains.profile) {
      const updatedAt = Number(domains.profile.updatedAt) || 0;
      if (updatedAt && (initial || updatedAt > state.items.profile)) {
        setLocal(PROFILE_KEY, String(domains.profile.value ?? ''));
        state.items.profile = updatedAt;
      }
    }

    if (domains.freeSandbox) {
      const updatedAt = Number(domains.freeSandbox.updatedAt) || 0;
      if (updatedAt && (initial || updatedAt > state.items.freeSandbox)) {
        setLocal(FREE_SANDBOX_KEY, domains.freeSandbox.value === null ? null : valueText(domains.freeSandbox.value));
        state.items.freeSandbox = updatedAt;
      }
    }

    if (domains.chatMemory) {
      const incoming = Array.isArray(domains.chatMemory.exchanges) ? domains.chatMemory.exchanges : [];
      const tombstones = Array.isArray(domains.chatMemory.tombstones) ? domains.chatMemory.tombstones : [];
      for (const exchange of incoming) if (exchange?.id) chatIds.add(String(exchange.id));
      const removedIds = tombstones.map(item => String(item?.id || item || '')).filter(Boolean);
      removedIds.forEach(id => tombstoneIds.add(id));
      suppressed += 1;
      try {
        if (removedIds.length) await memory.removeMany(removedIds);
        if (incoming.length) await memory.importMany(incoming);
      } finally { suppressed -= 1; }
      if (removedIds.length) {
        const remoteSet = new Set(removedIds);
        state.tombstones = state.tombstones.filter(id => !remoteSet.has(id));
      }
    }
    persist();
    return { chatIds, tombstoneIds };
  }

  async function buildChanges() {
    const changes = {};
    if (state.dirty.settings) {
      const entries = {};
      for (const [key, meta] of Object.entries(state.items.settings)) {
        if (!SETTING_KEY_SET.has(key)) continue;
        const raw = storage.getItem(key);
        entries[key] = { value: sanitizeSettingValue(key, raw), updatedAt: Number(meta?.updatedAt) || Date.now() };
      }
      if (Object.keys(entries).length) changes.settings = { entries };
    }
    if (state.dirty.irodori) {
      const entries = {};
      const voices = readVoices(storage);
      for (const [key, meta] of Object.entries(state.items.irodori)) {
        const updatedAt = Number(meta?.updatedAt) || Date.now();
        if (key.startsWith('voice:')) {
          const id = key.slice(6);
          entries[key] = { value: Object.hasOwn(voices, id) ? voices[id] : null, updatedAt };
        } else if (key === 'connection') {
          entries.connection = { value: storage.getItem(IRODORI_CONNECTION_KEY), updatedAt };
        }
      }
      if (Object.keys(entries).length) changes.irodori = { entries };
    }
    if (state.dirty.profile) {
      changes.profile = { value: storage.getItem(PROFILE_KEY) || '', updatedAt: state.items.profile || Date.now() };
    }
    if (state.dirty.freeSandbox) {
      changes.freeSandbox = { value: storage.getItem(FREE_SANDBOX_KEY), updatedAt: state.items.freeSandbox || Date.now() };
    }
    if (state.dirty.chatMemory) {
      let exchanges = [];
      try { exchanges = await memory.allExchangeRecords(); } catch {}
      const tombstones = state.tombstones.slice(-MAX_CHAT_CHANGES);
      if (exchanges.length || tombstones.length) {
        changes.chatMemory = {
          exchanges: exchanges.slice(-MAX_CHAT_CHANGES),
          tombstones: tombstones.map(id => ({ id, deletedAt: Date.now() })),
        };
      }
    }
    return changes;
  }

  async function api(pathname, options = {}) {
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
      const error = new Error(payload?.error || `Private cloud HTTP ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload || {};
  }

  async function syncNow({ forcePull = false } = {}) {
    if (!enabled()) return false;
    if (running) {
      queued = true;
      return running;
    }
    running = (async () => {
      emit('syncing');
      try {
        let pulled = await api(`/pull?cursor=${state.initialized && !forcePull ? state.cursor : 0}`);
        const first = !state.initialized;
        const remoteInfo = await applyRemote(pulled.domains, { initial: first });
        state.cursor = Number(pulled.revision) || state.cursor;
        if (first) {
          state.initialized = true;
          // Seed local-only data after applying whatever the server already has.
          const seeded = collectInitialLocalChanges();
          let localExchanges = [];
          try { localExchanges = await memory.allExchangeRecords(); } catch {}
          if (localExchanges.some(item => !remoteInfo.chatIds.has(String(item.id)))) {
            state.dirty.chatMemory = true;
            state.seq.chatMemory += 1;
            seeded;
          }
          persist();
        }

        const sentDirty = { ...state.dirty };
        const sentSeq = { ...state.seq };
        const changes = await buildChanges();
        if (Object.keys(changes).length) {
          const pushed = await api('/push', {
            method: 'POST',
            body: JSON.stringify({ deviceId: state.deviceId, changes }),
          });
          for (const domain of Object.keys(changes)) {
            if (state.seq[domain] === sentSeq[domain]) state.dirty[domain] = false;
          }
          if (Array.isArray(pushed.conflicts) && pushed.conflicts.length) {
            state.conflicts = [...state.conflicts, ...pushed.conflicts].slice(-10);
            for (const conflict of pushed.conflicts) {
              if ((conflict.domain === 'settings' || conflict.domain === 'irodori') && conflict.key && conflict.kept) {
                await applyRemote({ [conflict.domain]: { entries: { [conflict.key]: conflict.kept } } }, { initial: true });
              } else if (conflict.domain === 'profile' && conflict.kept) {
                await applyRemote({ profile: conflict.kept }, { initial: true });
              } else if (conflict.domain === 'freeSandbox' && conflict.kept) {
                await applyRemote({ freeSandbox: conflict.kept }, { initial: true });
              }
            }
            emit('conflict', '部分字段存在其他设备的更新，已保留服务端版本和冲突记录。');
          }
          state.cursor = Math.max(state.cursor, Number(pushed.revision) || 0);
          if (Array.isArray(changes.chatMemory?.tombstones)) {
            const sentIds = new Set(changes.chatMemory.tombstones.map(item => item.id));
            state.tombstones = state.tombstones.filter(id => !sentIds.has(id));
          }
        }
        state.lastSyncAt = new Date().toISOString();
        state.lastError = '';
        persist();
        emit('idle');
        return true;
      } catch (error) {
        state.lastError = String(error?.message || error);
        persist();
        emit('error', state.lastError);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => { void syncNow(); }, Math.max(5000, retryMs));
        return false;
      } finally {
        running = null;
        if (queued) {
          queued = false;
          setTimeout(() => { void syncNow(); }, 100);
        }
      }
    })();
    return running;
  }

  function schedule(delay = 1500) {
    clearTimeout(timer);
    timer = setTimeout(() => { void syncNow(); }, delay);
  }

  function onSyncEvent(event) {
    if (suppressed) return;
    const detail = event?.detail || {};
    if (detail.domain !== 'chatMemory') return;
    if (Array.isArray(detail.deleted) && detail.deleted.length) {
      state.tombstones = [...new Set([...state.tombstones, ...detail.deleted.map(String)])].slice(-MAX_CHAT_CHANGES);
    }
    state.seq.chatMemory = (state.seq.chatMemory || 0) + 1;
    state.dirty.chatMemory = true;
    persist();
    schedule(1000);
  }

  function start() {
    if (started) return controller;
    started = true;
    globalThis.__hatsuPrivateCloudController = controller;
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('hatsu-sync-local-change', onSyncEvent);
      globalThis.addEventListener('online', () => { void syncNow(); });
      globalThis.addEventListener('offline', () => emit('offline'));
      globalThis.addEventListener('focus', () => { void syncNow(); });
    }
    if (typeof globalThis.document !== 'undefined') {
      globalThis.document.addEventListener('visibilitychange', () => {
        if (globalThis.document.visibilityState === 'visible') void syncNow();
        else if (Object.values(state.dirty).some(Boolean)) void syncNow();
      });
    }
    void syncNow();
    const periodic = setInterval(() => {
      if (enabled() && !running) void syncNow();
    }, Math.max(5000, retryMs));
    if (periodic?.unref) periodic.unref();
    return controller;
  }

  const controller = {
    start,
    syncNow,
    handleStorageChange: onStorageChange,
    get state() { return normalizeState(state); },
    getStatus() {
      return {
        initialized: state.initialized,
        cursor: state.cursor,
        lastSyncAt: state.lastSyncAt,
        lastError: state.lastError,
        conflicts: state.conflicts.slice(-3),
        pending: Object.entries(state.dirty).filter(([, value]) => value).map(([key]) => key),
      };
    },
  };
  persist();
  return controller;
}

function installStoragePatch() {
  const proto = globalThis.Storage?.prototype;
  if (!proto || proto[STORAGE_PATCH_MARK]) return;
  const originalSet = proto.setItem;
  const originalRemove = proto.removeItem;
  const originalGet = proto.getItem;
  proto.setItem = function patchedSetItem(key, value) {
    let oldValue = null;
    try { oldValue = originalGet.call(this, key); } catch {}
    const result = originalSet.call(this, key, value);
    try {
      if (this === globalThis.localStorage) globalThis.__hatsuPrivateCloudController?.handleStorageChange(String(key), oldValue, String(value));
    } catch {}
    return result;
  };
  proto.removeItem = function patchedRemoveItem(key) {
    let oldValue = null;
    try { oldValue = originalGet.call(this, key); } catch {}
    const result = originalRemove.call(this, key);
    try {
      if (this === globalThis.localStorage) globalThis.__hatsuPrivateCloudController?.handleStorageChange(String(key), oldValue, null);
    } catch {}
    return result;
  };
  Object.defineProperty(proto, STORAGE_PATCH_MARK, { value: true, configurable: false });
}

let singleton = null;

export function startPrivateCloudSync(options = {}) {
  if (singleton) return singleton;
  installStoragePatch();
  singleton = createPrivateCloudSync(options);
  return singleton.start();
}

export function __resetPrivateCloudSyncForTest() {
  singleton = null;
  if (globalThis.__hatsuPrivateCloudController) delete globalThis.__hatsuPrivateCloudController;
}
