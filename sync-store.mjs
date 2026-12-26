import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_FILE = 'default.json';
const CHAT_FILE = 'chat-memory.json';
const FREE_FILE = 'free-sandbox.json';
const REVISION_FILE = 'revision.json';
const SAVE_DIR = 'produce-saves';
const SAVE_INDEX = path.join(SAVE_DIR, 'index.json');
const SAVE_RECORDS = path.join(SAVE_DIR, 'saves');
const SAVE_TOMBSTONES = path.join(SAVE_DIR, 'deleted');

export class SyncStoreError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = 'SyncStoreError';
    this.status = status;
    this.details = details;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, max = 120) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function toTimestamp(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
}

function validSaveId(value) {
  return /^[A-Za-z0-9_-]{6,100}$/.test(String(value || ''));
}

function emptyDefault() {
  return {
    version: 1,
    revision: 0,
    updatedAt: '',
    settings: {},
    irodori: {},
    profile: { value: '', updatedAt: 0, revision: 0 },
    conflicts: [],
  };
}

function emptyChat() {
  return { version: 1, revision: 0, updatedAt: '', exchanges: {}, tombstones: {} };
}

function emptyFree() {
  return { version: 1, revision: 0, updatedAt: '', value: null, updatedAtClient: 0, deviceId: '' };
}

function emptyIndex() {
  return { version: 1, revision: 0, updatedAt: '', saves: [] };
}

function normalizeStoredEntry(entry) {
  if (!isObject(entry)) return null;
  return {
    value: entry.value ?? null,
    updatedAt: toTimestamp(entry.updatedAt),
    revision: toTimestamp(entry.revision),
  };
}

function normalizeDefault(value) {
  const base = emptyDefault();
  if (!isObject(value)) return base;
  base.revision = toTimestamp(value.revision);
  base.updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : '';
  for (const section of ['settings', 'irodori']) {
    if (!isObject(value[section])) continue;
    for (const [key, raw] of Object.entries(value[section])) {
      const entry = normalizeStoredEntry(raw);
      if (entry) base[section][key] = entry;
    }
  }
  if (isObject(value.profile)) {
    base.profile = {
      value: typeof value.profile.value === 'string' ? value.profile.value.slice(0, 20000) : '',
      updatedAt: toTimestamp(value.profile.updatedAt),
      revision: toTimestamp(value.profile.revision),
    };
  }
  if (Array.isArray(value.conflicts)) base.conflicts = value.conflicts.slice(-30);
  return base;
}

function normalizeChat(value) {
  const base = emptyChat();
  if (!isObject(value)) return base;
  base.revision = toTimestamp(value.revision);
  base.updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : '';
  if (isObject(value.exchanges)) {
    for (const [id, raw] of Object.entries(value.exchanges)) {
      if (!isObject(raw) || !isObject(raw.value)) continue;
      base.exchanges[id] = { value: raw.value, revision: toTimestamp(raw.revision) };
    }
  }
  if (isObject(value.tombstones)) {
    for (const [id, raw] of Object.entries(value.tombstones)) {
      if (!isObject(raw)) continue;
      base.tombstones[id] = { deletedAt: toTimestamp(raw.deletedAt), revision: toTimestamp(raw.revision) };
    }
  }
  return base;
}

function normalizeFree(value) {
  const base = emptyFree();
  if (!isObject(value)) return base;
  return {
    ...base,
    revision: toTimestamp(value.revision),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    value: typeof value.value === 'string' || isObject(value.value) ? value.value : null,
    updatedAtClient: toTimestamp(value.updatedAtClient),
    deviceId: cleanText(value.deviceId, 100),
  };
}

function normalizeIndex(value) {
  const base = emptyIndex();
  if (!isObject(value)) return base;
  base.revision = toTimestamp(value.revision);
  base.updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : '';
  if (Array.isArray(value.saves)) base.saves = value.saves.filter(isObject);
  return base;
}

function publicSaveMeta(record) {
  return {
    saveId: record.saveId,
    revision: record.revision,
    title: record.title,
    idolId: record.idolId,
    day: record.day,
    clockMinutes: record.clockMinutes,
    locationLabel: record.locationLabel,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deviceId: record.deviceId || '',
    sizeBytes: record.sizeBytes || 0,
    counts: record.counts || null,
  };
}

function normalizeExchange(exchange) {
  if (!isObject(exchange) || !exchange.id || !exchange.idolId || !isObject(exchange.user) || !isObject(exchange.assistant)) return null;
  const id = cleanText(exchange.id, 160);
  if (!id) return null;
  return {
    ...exchange,
    id,
    idolId: cleanText(exchange.idolId, 80),
    createdAt: toTimestamp(exchange.createdAt),
  };
}

export function createSyncStore({
  dataDir,
  maxSaves = 100,
  maxPayloadBytes = 12 * 1024 * 1024,
  backupCopies = 8,
  now = () => new Date(),
} = {}) {
  if (!dataDir) throw new Error('createSyncStore requires dataDir.');
  const root = path.resolve(dataDir);
  let initialized = null;
  let revision = 0;
  let backupSequence = 0;
  let lock = Promise.resolve();

  const nowDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };
  const nowIso = () => nowDate().toISOString();
  const fullPath = relative => path.join(root, relative);

  async function readJson(relative, fallback = null) {
    try {
      return JSON.parse(await fs.readFile(fullPath(relative), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      if (error instanceof SyntaxError) return fallback;
      throw error;
    }
  }

  async function backupExisting(relative) {
    if (backupCopies <= 0) return;
    const source = fullPath(relative);
    let exists = false;
    try {
      const stat = await fs.stat(source);
      exists = stat.isFile() && stat.size > 0;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (!exists) return;
    const backupRoot = fullPath('backups');
    await fs.mkdir(backupRoot, { recursive: true });
    const prefix = `${relative.replace(/[\\/]+/g, '__')}__`;
    const stamp = `${nowDate().getTime()}-${String(++backupSequence).padStart(4, '0')}`;
    await fs.copyFile(source, path.join(backupRoot, `${prefix}${stamp}.bak`));
    if (relative === DEFAULT_FILE) await fs.copyFile(source, fullPath('default.backup.json')).catch(() => {});
    const names = (await fs.readdir(backupRoot, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.startsWith(prefix))
      .map(entry => entry.name)
      .sort();
    for (const old of names.slice(0, Math.max(0, names.length - backupCopies))) {
      await fs.unlink(path.join(backupRoot, old)).catch(() => {});
    }
  }

  async function atomicWrite(relative, value) {
    const target = fullPath(relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await backupExisting(relative);
    const temporary = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await fs.writeFile(temporary, text, 'utf8');
    try {
      await fs.rename(temporary, target);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error?.code)) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
      }
      await fs.unlink(target).catch(() => {});
      await fs.rename(temporary, target);
    }
  }

  async function writeRevision(nextRevision) {
    revision = nextRevision;
    await atomicWrite(REVISION_FILE, { globalRevision: revision, updatedAt: nowIso() });
  }

  async function rebuildIndex() {
    const index = emptyIndex();
    const directory = fullPath(SAVE_RECORDS);
    let names = [];
    try { names = await fs.readdir(directory); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    let maxRevision = 0;
    for (const name of names.filter(name => name.endsWith('.json'))) {
      const record = await readJson(path.join(SAVE_RECORDS, name));
      if (!isObject(record) || !validSaveId(record.saveId)) continue;
      index.saves.push(publicSaveMeta(record));
      maxRevision = Math.max(maxRevision, toTimestamp(record.globalRevision), toTimestamp(record.revision));
    }
    index.revision = maxRevision;
    index.updatedAt = nowIso();
    return index;
  }

  async function ensureInitialized() {
    if (!initialized) {
      initialized = (async () => {
        await fs.mkdir(fullPath(SAVE_RECORDS), { recursive: true });
        await fs.mkdir(fullPath(SAVE_TOMBSTONES), { recursive: true });
        await fs.mkdir(fullPath('backups'), { recursive: true });
        await fs.mkdir(fullPath('objects'), { recursive: true });
        const revisionFile = await readJson(REVISION_FILE, {});
        const defaults = normalizeDefault(await readJson(DEFAULT_FILE, null));
        const chat = normalizeChat(await readJson(CHAT_FILE, null));
        const free = normalizeFree(await readJson(FREE_FILE, null));
        let index = normalizeIndex(await readJson(SAVE_INDEX, null));
        if (!index.saves.length) {
          const recovered = await rebuildIndex();
          if (recovered.saves.length || !index.revision) index = { ...recovered, writes: 0 };
        }
        revision = Math.max(
          toTimestamp(revisionFile.globalRevision),
          defaults.revision,
          chat.revision,
          free.revision,
          index.revision,
        );
      })();
    }
    return initialized;
  }

  function serialized(operation) {
    const run = lock.then(operation, operation);
    lock = run.catch(() => {});
    return run;
  }

  async function readDefault() { return normalizeDefault(await readJson(DEFAULT_FILE, null)); }
  async function readChat() { return normalizeChat(await readJson(CHAT_FILE, null)); }
  async function readFree() { return normalizeFree(await readJson(FREE_FILE, null)); }
  async function readIndex() {
    let index = normalizeIndex(await readJson(SAVE_INDEX, null));
    if (!index.revision && !index.saves.length) {
      const recovered = await rebuildIndex();
      if (recovered.saves.length) {
        index = recovered;
        await atomicWrite(SAVE_INDEX, index);
      }
    }
    return index;
  }

  function mergeEntrySection(target, incoming, domain, nextRevision, conflicts) {
    if (!isObject(incoming)) return false;
    const entries = isObject(incoming.entries) ? incoming.entries : incoming;
    let changed = false;
    for (const [rawKey, rawValue] of Object.entries(entries)) {
      const key = cleanText(rawKey, 160);
      if (!key || !isObject(rawValue)) continue;
      const value = rawValue.value === null || rawValue.value === undefined ? null : String(rawValue.value);
      const updatedAt = toTimestamp(rawValue.updatedAt);
      if (!updatedAt) continue;
      const existing = target[key];
      if (existing && updatedAt < existing.updatedAt) {
        if (existing.value !== value && conflicts.length < 30) conflicts.push({ domain, key, kept: existing, ignored: { value, updatedAt } });
        continue;
      }
      if (existing && updatedAt === existing.updatedAt) {
        if (existing.value !== value && conflicts.length < 30) conflicts.push({ domain, key, kept: existing, ignored: { value, updatedAt } });
        continue;
      }
      if (existing && existing.value === value && existing.updatedAt === updatedAt) continue;
      target[key] = { value, updatedAt, revision: nextRevision };
      changed = true;
    }
    return changed;
  }

  async function health() {
    await ensureInitialized();
    const index = await readIndex();
    return { ok: true, revision, saves: index.saves.length, updatedAt: nowIso() };
  }

  async function pull(cursorValue = 0) {
    await ensureInitialized();
    const cursor = Math.max(0, toTimestamp(cursorValue));
    const [defaults, chat, free] = await Promise.all([readDefault(), readChat(), readFree()]);
    const domains = {};

    if (defaults.revision > cursor) {
      const settings = Object.fromEntries(Object.entries(defaults.settings).filter(([, entry]) => entry.revision > cursor));
      const irodori = Object.fromEntries(Object.entries(defaults.irodori).filter(([, entry]) => entry.revision > cursor));
      if (Object.keys(settings).length) domains.settings = { entries: settings };
      if (Object.keys(irodori).length) domains.irodori = { entries: irodori };
      if (defaults.profile.revision > cursor) domains.profile = { ...defaults.profile };
    }
    if (chat.revision > cursor) {
      const exchanges = Object.values(chat.exchanges)
        .filter(entry => entry.revision > cursor)
        .map(entry => entry.value);
      const tombstones = Object.entries(chat.tombstones)
        .filter(([, entry]) => entry.revision > cursor)
        .map(([id, entry]) => ({ id, ...entry }));
      if (exchanges.length || tombstones.length) domains.chatMemory = { exchanges, tombstones };
    }
    if (free.revision > cursor && free.value !== null) {
      domains.freeSandbox = {
        value: free.value,
        updatedAt: free.updatedAtClient,
        revision: free.revision,
        deviceId: free.deviceId,
      };
    }
    return { ok: true, revision, cursor: revision, domains };
  }

  async function push({ deviceId = '', changes = {} } = {}) {
    await ensureInitialized();
    if (!isObject(changes)) throw new SyncStoreError(400, 'changes must be an object.');
    return serialized(async () => {
      const defaults = await readDefault();
      const chat = await readChat();
      const free = await readFree();
      const nextRevision = revision + 1;
      const conflicts = [];
      let defaultChanged = false;
      let chatChanged = false;
      let freeChanged = false;
      const applied = {};

      const settingsChanged = mergeEntrySection(defaults.settings, changes.settings, 'settings', nextRevision, conflicts);
      const irodoriChanged = mergeEntrySection(defaults.irodori, changes.irodori, 'irodori', nextRevision, conflicts);
      let profileChanged = false;
      if (isObject(changes.profile)) {
        const updatedAt = toTimestamp(changes.profile.updatedAt);
        const value = String(changes.profile.value ?? '').slice(0, 20000);
        if (updatedAt && updatedAt > defaults.profile.updatedAt) {
          defaults.profile = { value, updatedAt, revision: nextRevision };
          profileChanged = true;
        } else if (updatedAt && value !== defaults.profile.value) {
          conflicts.push({ domain: 'profile', kept: { ...defaults.profile }, ignored: { value, updatedAt } });
        }
      }
      if (settingsChanged) applied.settings = Object.fromEntries(Object.entries(defaults.settings).filter(([, entry]) => entry.revision === nextRevision));
      if (irodoriChanged) applied.irodori = Object.fromEntries(Object.entries(defaults.irodori).filter(([, entry]) => entry.revision === nextRevision));
      if (profileChanged) applied.profile = { ...defaults.profile };
      defaultChanged = settingsChanged || irodoriChanged || profileChanged;

      if (isObject(changes.chatMemory)) {
        const incomingExchanges = Array.isArray(changes.chatMemory.exchanges) ? changes.chatMemory.exchanges.slice(0, 10000) : [];
        const incomingTombstones = Array.isArray(changes.chatMemory.tombstones) ? changes.chatMemory.tombstones.slice(0, 10000) : [];
        const appliedExchanges = [];
        const appliedTombstones = [];
        for (const raw of incomingTombstones) {
          const id = cleanText(isObject(raw) ? raw.id : raw, 160);
          if (!id) continue;
          const deletedAt = toTimestamp(isObject(raw) ? raw.deletedAt : Date.now(), Date.now());
          if (!chat.tombstones[id]) {
            chat.tombstones[id] = { deletedAt, revision: nextRevision };
            delete chat.exchanges[id];
            appliedTombstones.push({ id, deletedAt, revision: nextRevision });
            chatChanged = true;
          }
        }
        for (const raw of incomingExchanges) {
          const exchange = normalizeExchange(raw);
          if (!exchange || chat.tombstones[exchange.id] || chat.exchanges[exchange.id]) continue;
          chat.exchanges[exchange.id] = { value: exchange, revision: nextRevision };
          appliedExchanges.push(exchange);
          chatChanged = true;
        }
        if (chatChanged) applied.chatMemory = { exchanges: appliedExchanges, tombstones: appliedTombstones };
      }

      if (isObject(changes.freeSandbox) && changes.freeSandbox.value !== undefined) {
        const updatedAt = toTimestamp(changes.freeSandbox.updatedAt);
        const value = changes.freeSandbox.value;
        if (updatedAt && updatedAt > free.updatedAtClient) {
          free.value = typeof value === 'string' || isObject(value) ? value : null;
          free.updatedAtClient = updatedAt;
          free.updatedAt = nowIso();
          free.revision = nextRevision;
          free.deviceId = cleanText(deviceId || changes.freeSandbox.deviceId, 100);
          freeChanged = true;
          applied.freeSandbox = { value: free.value, updatedAt: free.updatedAtClient, revision: free.revision, deviceId: free.deviceId };
        } else if (updatedAt && JSON.stringify(value) !== JSON.stringify(free.value)) {
          conflicts.push({ domain: 'freeSandbox', kept: { updatedAt: free.updatedAtClient, value: free.value }, ignored: { updatedAt, value } });
        }
      }

      if (!defaultChanged && !chatChanged && !freeChanged) {
        return { ok: true, revision, cursor: revision, applied: {}, conflicts };
      }

      if (defaultChanged) {
        defaults.revision = nextRevision;
        defaults.updatedAt = nowIso();
        if (conflicts.length) defaults.conflicts = [...(defaults.conflicts || []), ...conflicts].slice(-30);
        await atomicWrite(DEFAULT_FILE, defaults);
      }
      if (chatChanged) {
        chat.revision = nextRevision;
        chat.updatedAt = nowIso();
        await atomicWrite(CHAT_FILE, chat);
      }
      if (freeChanged) {
        await atomicWrite(FREE_FILE, free);
      }
      await writeRevision(nextRevision);
      return { ok: true, revision: nextRevision, cursor: nextRevision, applied, conflicts };
    });
  }

  function normalizeProducePayload(rawPayload, rawMeta = {}) {
    const bundle = isObject(rawPayload?.payload) ? rawPayload.payload : rawPayload;
    if (!isObject(bundle)) throw new SyncStoreError(400, 'payload must be an export bundle or state object.');
    const state = isObject(bundle.state) ? bundle.state : bundle;
    if (!isObject(state) || typeof state.idolId !== 'string' || !state.idolId.trim()) {
      throw new SyncStoreError(400, 'payload.state must contain a valid idolId.');
    }
    const payload = {
      format: 'hatsu-sandbox-save',
      version: 2,
      state,
      phone: isObject(bundle.phone) ? bundle.phone : (isObject(state.phone) ? state.phone : null),
      phoneMusicLiked: Array.isArray(bundle.phoneMusicLiked) ? bundle.phoneMusicLiked.map(String).slice(0, 1000) : [],
    };
    const meta = isObject(rawMeta) ? rawMeta : (isObject(bundle.meta) ? bundle.meta : {});
    const idolId = cleanText(meta.idolId || state.idolId, 80) || '未知偶像';
    const day = Math.max(1, Math.round(Number(meta.day || state.day) || 1));
    const clockMinutes = Math.max(0, Math.round(Number(meta.clockMinutes ?? state.time?.clockMinutes) || 0));
    const locationLabel = cleanText(meta.locationLabel || meta.locationId || state.currentLocationId || '', 80);
    const title = cleanText(meta.title || `${idolId} · 第${day}日${locationLabel ? ` · ${locationLabel}` : ''}`, 120);
    const serialized = JSON.stringify(payload);
    const sizeBytes = Buffer.byteLength(serialized, 'utf8');
    if (sizeBytes > maxPayloadBytes) throw new SyncStoreError(413, `Save payload exceeds ${maxPayloadBytes} bytes.`);
    const counts = isObject(meta.counts) ? {
      chatTurns: Math.max(0, Number(meta.counts.chatTurns) || 0),
      dayMemories: Math.max(0, Number(meta.counts.dayMemories) || 0),
      phoneMessages: Math.max(0, Number(meta.counts.phoneMessages) || 0),
      snsPosts: Math.max(0, Number(meta.counts.snsPosts) || 0),
      growthEntries: Math.max(0, Number(meta.counts.growthEntries) || 0),
    } : null;
    return { payload, title, idolId, day, clockMinutes, locationLabel, sizeBytes, counts };
  }

  async function readTombstone(saveId) {
    return readJson(path.join(SAVE_TOMBSTONES, `${saveId}.json`), null);
  }

  async function createProduceSave({ deviceId = '', payload, meta, title } = {}) {
    await ensureInitialized();
    const normalized = normalizeProducePayload(payload, { ...(isObject(meta) ? meta : {}), ...(title ? { title } : {}) });
    return serialized(async () => {
      const index = await readIndex();
      if (index.saves.length >= maxSaves) throw new SyncStoreError(409, `Save limit reached (${maxSaves}).`);
      const nextRevision = revision + 1;
      const saveId = `save-${nowDate().getTime().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const timestamp = nowIso();
      const record = {
        saveId,
        revision: nextRevision,
        globalRevision: nextRevision,
        ...normalized,
        createdAt: timestamp,
        updatedAt: timestamp,
        deviceId: cleanText(deviceId, 100),
      };
      await atomicWrite(path.join(SAVE_RECORDS, `${saveId}.json`), record);
      index.saves = [publicSaveMeta(record), ...index.saves.filter(item => item.saveId !== saveId)];
      index.revision = nextRevision;
      index.updatedAt = timestamp;
      await atomicWrite(SAVE_INDEX, index);
      await writeRevision(nextRevision);
      return publicSaveMeta(record);
    });
  }

  async function listProduceSaves() {
    await ensureInitialized();
    const index = await readIndex();
    const saves = [...index.saves].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || Number(b.revision) - Number(a.revision));
    return { ok: true, revision, saves };
  }

  async function getProduceSave(saveIdValue) {
    await ensureInitialized();
    const saveId = String(saveIdValue || '');
    if (!validSaveId(saveId)) throw new SyncStoreError(400, 'Invalid saveId.');
    const tombstone = await readTombstone(saveId);
    if (tombstone) throw new SyncStoreError(410, 'This cloud save has been deleted.', { tombstone });
    const record = await readJson(path.join(SAVE_RECORDS, `${saveId}.json`), null);
    if (!isObject(record)) throw new SyncStoreError(404, 'Cloud save not found.');
    return { ok: true, revision, save: record };
  }

  async function updateProduceSave(saveIdValue, { deviceId = '', payload, meta, expectedRevision } = {}) {
    await ensureInitialized();
    const saveId = String(saveIdValue || '');
    if (!validSaveId(saveId)) throw new SyncStoreError(400, 'Invalid saveId.');
    const normalized = normalizeProducePayload(payload, isObject(meta) ? meta : {});
    return serialized(async () => {
      const tombstone = await readTombstone(saveId);
      if (tombstone) throw new SyncStoreError(410, 'This cloud save has been deleted.', { tombstone });
      const existing = await readJson(path.join(SAVE_RECORDS, `${saveId}.json`), null);
      if (!isObject(existing)) throw new SyncStoreError(404, 'Cloud save not found.');
      const expected = toTimestamp(expectedRevision);
      if (expected && expected !== existing.revision) {
        throw new SyncStoreError(409, 'Cloud save revision conflict.', { current: publicSaveMeta(existing) });
      }
      const nextRevision = revision + 1;
      const record = {
        ...existing,
        ...normalized,
        revision: nextRevision,
        globalRevision: nextRevision,
        updatedAt: nowIso(),
        deviceId: cleanText(deviceId || existing.deviceId, 100),
      };
      await atomicWrite(path.join(SAVE_RECORDS, `${saveId}.json`), record);
      const index = await readIndex();
      index.saves = [publicSaveMeta(record), ...index.saves.filter(item => item.saveId !== saveId)];
      index.revision = nextRevision;
      index.updatedAt = record.updatedAt;
      await atomicWrite(SAVE_INDEX, index);
      await writeRevision(nextRevision);
      return publicSaveMeta(record);
    });
  }

  async function deleteProduceSave(saveIdValue, { deviceId = '', expectedRevision } = {}) {
    await ensureInitialized();
    const saveId = String(saveIdValue || '');
    if (!validSaveId(saveId)) throw new SyncStoreError(400, 'Invalid saveId.');
    return serialized(async () => {
      const existingTombstone = await readTombstone(saveId);
      if (existingTombstone) return { ok: true, alreadyDeleted: true, ...existingTombstone };
      const existing = await readJson(path.join(SAVE_RECORDS, `${saveId}.json`), null);
      if (!isObject(existing)) throw new SyncStoreError(404, 'Cloud save not found.');
      const expected = toTimestamp(expectedRevision);
      if (expected && expected !== existing.revision) {
        throw new SyncStoreError(409, 'Cloud save revision conflict.', { current: publicSaveMeta(existing) });
      }
      const nextRevision = revision + 1;
      const timestamp = nowIso();
      const tombstone = { saveId, deletedAt: timestamp, revision: nextRevision, deviceId: cleanText(deviceId, 100) };
      await atomicWrite(path.join(SAVE_TOMBSTONES, `${saveId}.json`), tombstone);
      await fs.unlink(fullPath(path.join(SAVE_RECORDS, `${saveId}.json`))).catch(error => { if (error?.code !== 'ENOENT') throw error; });
      const index = await readIndex();
      index.saves = index.saves.filter(item => item.saveId !== saveId);
      index.revision = nextRevision;
      index.updatedAt = timestamp;
      await atomicWrite(SAVE_INDEX, index);
      await writeRevision(nextRevision);
      return { ok: true, ...tombstone };
    });
  }

  return {
    dataDir: root,
    health,
    pull,
    push,
    listProduceSaves,
    getProduceSave,
    createProduceSave,
    updateProduceSave,
    deleteProduceSave,
  };
}
