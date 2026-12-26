const STYLE_ID = 'irodori-voice-matrix-style-v1';
let nextMatrixId = 1;

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.irodori-voice-matrix { display: grid; gap: 10px; margin-top: 4px; }',
    '.irodori-voice-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
    '.irodori-voice-toolbar input[type="search"] { flex: 1 1 180px; width: auto; min-height: 34px; padding: 6px 10px; border: 1px solid rgba(165,108,44,.28); border-radius: 10px; background: #fffdf7; color: inherit; font: inherit; font-size: 12px; }',
    '.irodori-voice-toolbar button { min-height: 34px; padding: 6px 10px; border: 1px solid rgba(165,108,44,.28); border-radius: 10px; background: #fff; color: inherit; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }',
    '.irodori-voice-count { color: #8a5a2c; font-size: 12px; font-weight: 800; white-space: nowrap; }',
    '.irodori-voice-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 8px; max-height: 310px; overflow: auto; padding: 2px; }',
    '.irodori-voice-row { display: grid; grid-template-columns: minmax(92px, .9fr) minmax(110px, 1.1fr) 28px; align-items: center; gap: 6px; padding: 6px; border: 1px solid rgba(165,108,44,.18); border-radius: 10px; background: rgba(255,255,255,.55); }',
    '.irodori-voice-row[data-configured="true"] { border-color: rgba(65,150,105,.55); background: rgba(235,255,244,.72); }',
    '.irodori-voice-row[hidden] { display: none; }',
    '.irodori-voice-name { display: grid; gap: 1px; min-width: 0; color: inherit; font-size: 12px; font-weight: 800; line-height: 1.25; }',
    '.irodori-voice-name small { font-size: 10px; font-weight: 700; opacity: .68; }',
    '.irodori-voice-row input { width: 100%; min-width: 0; min-height: 32px; padding: 5px 8px; border: 1px solid rgba(165,108,44,.25); border-radius: 9px; background: #fffdf7; color: inherit; font: inherit; font-size: 12px; }',
    '.irodori-voice-row input:focus { outline: 2px solid rgba(255,165,90,.45); outline-offset: 1px; }',
    '.irodori-voice-clear { width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px; background: rgba(165,108,44,.1); color: #8a5a2c; cursor: pointer; font-size: 16px; line-height: 1; }',
    '.irodori-voice-clear:hover { background: rgba(165,108,44,.22); }',
  ].join('\n');
  document.head.appendChild(style);
}

function normalizeSuggestions(items = []) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const value = String(typeof raw === 'string' ? raw : raw?.value ?? raw?.id ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label = typeof raw === 'object' && raw ? String(raw.label ?? raw.name ?? value) : value;
    out.push({ value, label });
  }
  return out;
}

export function createIrodoriVoiceMatrix({
  container,
  characters = [],
  suggestions = [],
  datalist = null,
  onChange = () => {},
} = {}) {
  const root = typeof container === 'string' ? document.getElementById(container) : container;
  if (!root) {
    return {
      setValues() {}, getValues() { return {}; }, refreshSuggestions() {},
      setFilter() {}, focusCharacter() {}, getConfiguredCount() { return 0; },
    };
  }
  ensureStyles();
  const matrixKey = 'irodori-matrix-' + nextMatrixId++;
  const dataListId = datalist?.id || (matrixKey + '-voices');
  const externalList = datalist || document.getElementById(dataListId);
  const sourceSuggestions = normalizeSuggestions(
    suggestions.length
      ? suggestions
      : externalList
        ? [...externalList.options].map(option => ({ value: option.value, label: option.textContent || option.value }))
        : [],
  );
  let values = {};
  const rows = new Map();
  const inputs = new Map();

  root.classList.add('irodori-voice-matrix');
  root.replaceChildren();

  const toolbar = document.createElement('div');
  toolbar.className = 'irodori-voice-toolbar';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '搜索角色名或角色 ID';
  search.setAttribute('aria-label', '搜索 Irodori-TTS 角色');
  const count = document.createElement('span');
  count.className = 'irodori-voice-count';
  const clearAll = document.createElement('button');
  clearAll.type = 'button';
  clearAll.textContent = '清空全部角色';
  toolbar.append(search, count, clearAll);

  const grid = document.createElement('div');
  grid.className = 'irodori-voice-grid';
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', '各角色 Irodori Voice ID');

  const localList = document.createElement('datalist');
  localList.id = dataListId;
  const targetList = externalList || localList;
  if (!externalList) root.appendChild(localList);

  for (const character of characters) {
    const id = String(character?.id || '').trim();
    if (!id) continue;
    const name = String(character?.name || id);
    const row = document.createElement('div');
    row.className = 'irodori-voice-row';
    row.dataset.characterId = id;
    row.dataset.search = (name + ' ' + id).toLowerCase();
    row.dataset.configured = 'false';

    const label = document.createElement('span');
    label.className = 'irodori-voice-name';
    label.append(document.createTextNode(name));
    const idTag = document.createElement('small');
    idTag.textContent = id;
    label.appendChild(idTag);

    const input = document.createElement('input');
    input.type = 'text';
    input.id = matrixKey + '-' + id;
    input.maxLength = 256;
    input.placeholder = '留空不用';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('list', dataListId);
    input.setAttribute('aria-label', name + ' Irodori Voice ID');
    input.dataset.irodoriVoiceId = id;

    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'irodori-voice-clear';
    clear.textContent = '×';
    clear.title = '清空' + name;
    clear.setAttribute('aria-label', '清空' + name + '的 Irodori Voice ID');
    clear.dataset.irodoriClear = id;

    row.append(label, input, clear);
    grid.appendChild(row);
    rows.set(id, row);
    inputs.set(id, input);
  }
  root.append(toolbar, grid);

  function refreshSuggestions(items = sourceSuggestions) {
    const normalized = normalizeSuggestions(items);
    targetList.replaceChildren(...normalized.map(item => {
      const option = document.createElement('option');
      option.value = item.value;
      option.label = item.label;
      return option;
    }));
  }

  function normalizedValues(source = values) {
    const next = {};
    for (const { id } of characters) {
      const value = String(source?.[id] ?? '').trim();
      if (value) next[id] = value;
    }
    return next;
  }

  function updateCount() {
    let configured = 0;
    for (const [id, input] of inputs) {
      const active = Boolean(input.value.trim());
      if (active) configured += 1;
      rows.get(id)?.setAttribute('data-configured', active ? 'true' : 'false');
    }
    count.textContent = '已配置 ' + configured + ' 名角色';
    return configured;
  }

  function emit() {
    const normalized = normalizedValues();
    onChange(normalized);
    updateCount();
  }

  function setValues(next = {}, { silent = true } = {}) {
    values = normalizedValues(next);
    for (const [id, input] of inputs) input.value = values[id] || '';
    updateCount();
    if (!silent) emit();
  }

  function getValues() {
    values = normalizedValues();
    return { ...values };
  }

  function setFilter(raw = '') {
    const query = String(raw).trim().toLowerCase();
    for (const row of rows.values()) {
      row.hidden = Boolean(query) && !row.dataset.search.includes(query);
    }
  }

  function focusCharacter(raw = '') {
    const query = String(raw).trim().toLowerCase();
    const hit = characters.find(character =>
      String(character.id).toLowerCase() === query || String(character.name).toLowerCase() === query);
    if (!hit) return;
    setFilter('');
    search.value = '';
    const input = inputs.get(String(hit.id));
    input?.scrollIntoView({ block: 'nearest' });
    input?.focus({ preventScroll: true });
  }

  grid.addEventListener('input', event => {
    const input = event.target.closest?.('[data-irodori-voice-id]');
    if (!input) return;
    values[input.dataset.irodoriVoiceId] = input.value;
    emit();
  });
  grid.addEventListener('click', event => {
    const button = event.target.closest?.('[data-irodori-clear]');
    if (!button) return;
    const id = button.dataset.irodoriClear;
    const input = inputs.get(id);
    if (input) {
      input.value = '';
      values[id] = '';
      emit();
      input.focus();
    }
  });
  clearAll.addEventListener('click', () => {
    setValues({});
    emit();
    search.focus();
  });
  search.addEventListener('input', () => setFilter(search.value));

  refreshSuggestions(sourceSuggestions);
  setValues({});
  return {
    root,
    setValues,
    getValues,
    refreshSuggestions,
    setFilter,
    focusCharacter,
    getConfiguredCount: updateCount,
  };
}
