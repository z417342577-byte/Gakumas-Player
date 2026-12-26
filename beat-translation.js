export const BEAT_TRANSLATION_RULES = Object.freeze([
  '译文是日文的1:1镜像白描翻译，严禁任何润色、扩写、缩写、成语堆砌或文学修饰。',
  '绝不添加日文没有的名词、动词、形容词、副词、四字成语、比喻、情绪或猜测（例如绝不可脑补“撕开表象”“绝对威严”“波澜不惊”等词汇）。',
  '绝不添加日文没有的代词：日文原文若省略了主语或第一/第二人称（如“私”“俺”“あなた”），译文必须保持省略。严禁根据语境擅自脑补并添加“奴婢、属下、在下、老朽、陛下、主子”等任何带有身份色彩的代词；只有日文明确写出且中文表达必须保留时，才译出对应代词。',
  '只翻译日文明确出现的信息，不解释、不总结、不补充舞台提示，不把上下文人物的身份、关系、情绪或未写出的动作加入译文。',
  '保持原句的停顿、重复、口癖、语气、标点层级、分句顺序和肯定/否定/时态/请求/命令语气；一句日文只对应一句中文，不合句、不拆句。',
  '原文中的 [soft]、[pause]、[long pause]、[emphasis]、[excited]、[sighing] 等 TTS 控制标签不要写进中文译文；<ruby> 标签只保留其被标注的原词，不保留读音或标签本身。',
]);

export const BEAT_TRANSLATION_SYSTEM_PROMPT = [
  '你是日译中字幕翻译器。只做严格、克制、逐句对应的白描翻译，不做文学改写。',
  ...BEAT_TRANSLATION_RULES,
  '输入是 JSON 数组，每项包含唯一键 id 和日文原文 ja。',
  '只输出一个合法 JSON 数组，不要 Markdown 代码围栏，不要解释，不要遗漏任何 id。',
  '每个元素格式必须为：{"id":"原样返回的id","translation":"简体中文译文"}。',
].join('\n');

const TTS_CONTROL_TAG = /\[(?:soft|pause|long pause|emphasis|excited|sighing)\]/gi;

function text(value) {
  return String(value ?? '');
}

export function containsJapaneseKana(value) {
  return /[\u3040-\u30ff\u31f0-\u31ff]/u.test(text(value));
}

function stripRuby(markup) {
  return text(markup)
    .replace(/<ruby\b[^>]*>([\s\S]*?)<rt\b[^>]*>[\s\S]*?<\/rt>[\s\S]*?<\/ruby>/giu, '$1')
    .replace(/<[^>]*>/g, '');
}

export function translationSourceForBeat(beat = {}) {
  const ttsText = stripRuby(beat.ttsText).trim();
  const originalText = stripRuby(beat.originalText).trim();
  const display = stripRuby(beat.text).trim();
  if (ttsText) {
    return {
      source: ttsText.replace(TTS_CONTROL_TAG, '').replace(/\s+/g, ' ').trim(),
      rawSource: text(beat.ttsText).trim(),
      sourceField: 'ttsText',
    };
  }
  if (originalText) {
    return {
      source: originalText.replace(TTS_CONTROL_TAG, '').replace(/\s+/g, ' ').trim(),
      rawSource: text(beat.originalText).trim(),
      sourceField: 'originalText',
    };
  }
  if (containsJapaneseKana(display)) {
    return {
      source: display.replace(TTS_CONTROL_TAG, '').replace(/\s+/g, ' ').trim(),
      rawSource: text(beat.text).trim(),
      sourceField: 'text',
    };
  }
  return null;
}

export function beatNeedsChineseTranslation(beat = {}) {
  const info = translationSourceForBeat(beat);
  if (!info?.source) return false;
  const display = stripRuby(beat.text).trim();
  if (!display) return true;
  if (display === info.source || display === info.rawSource) return true;
  return containsJapaneseKana(display);
}

export function collectTranslationItems(beats = [], { indices = null, force = false } = {}) {
  const selected = indices == null ? null : new Set(indices.map(Number));
  const items = [];
  beats.forEach((beat, index) => {
    if (selected && !selected.has(index)) return;
    if (!force && !beatNeedsChineseTranslation(beat)) return;
    const info = translationSourceForBeat(beat);
    if (!info?.source) return;
    items.push({
      key: 't' + (index + 1),
      index,
      id: text(beat.id).trim() || 'beat-' + (index + 1),
      ja: info.source,
      sourceField: info.sourceField,
    });
  });
  return items;
}

export function buildBeatTranslationPrompt(items = []) {
  const payload = items.map(item => ({ id: item.key || item.id, ja: item.ja }));
  return [
    '请逐项翻译下面每一条日文台词。必须逐项输出，id 原样返回，不得漏项、合并或拆分。',
    '再次强调：译文是日文的1:1镜像白描翻译；不加戏、不润色、不补主语、不补人称、不补身份代词、不加成语。',
    JSON.stringify(payload),
  ].join('\n');
}

function extractJson(textValue) {
  const raw = text(textValue).trim();
  if (!raw) throw new Error('AI 没有返回译文内容。');
  const unfenced = raw
    .replace(/^\x60{3}(?:json)?\s*/i, '')
    .replace(/\s*\x60{3}$/i, '')
    .trim();
  try { return JSON.parse(unfenced); }
  catch {}
  const firstArray = unfenced.indexOf('[');
  const lastArray = unfenced.lastIndexOf(']');
  if (firstArray >= 0 && lastArray > firstArray) {
    try { return JSON.parse(unfenced.slice(firstArray, lastArray + 1)); }
    catch {}
  }
  const firstObject = unfenced.indexOf('{');
  const lastObject = unfenced.lastIndexOf('}');
  if (firstObject >= 0 && lastObject > firstObject) {
    try { return JSON.parse(unfenced.slice(firstObject, lastObject + 1)); }
    catch {}
  }
  throw new Error('AI 返回的译文不是合法 JSON。');
}

function normalizeTranslation(value) {
  return stripRuby(value)
    .replace(TTS_CONTROL_TAG, '')
    .replace(/<\/?(?:display|tts|original|source)\b[^>]*>/giu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function parseBeatTranslationResponse(rawText, expectedKeys = []) {
  const parsed = extractJson(rawText);
  const sourceEntries = Array.isArray(parsed)
    ? parsed.map(item => [item?.id, item?.translation ?? item?.zh ?? item?.chinese ?? item?.text])
    : Array.isArray(parsed?.translations)
      ? parsed.translations.map(item => [item?.id, item?.translation ?? item?.zh ?? item?.chinese ?? item?.text])
      : parsed && typeof parsed === 'object'
        ? Object.entries(parsed).map(([key, value]) => [
          key,
          value && typeof value === 'object'
            ? (value.translation ?? value.zh ?? value.chinese ?? value.text)
            : value,
        ])
        : [];
  const map = new Map();
  for (const [keyValue, translationValue] of sourceEntries) {
    const key = text(keyValue).trim();
    const translation = normalizeTranslation(translationValue);
    if (key && translation) map.set(key, translation);
  }
  const expected = expectedKeys.map(key => text(key).trim()).filter(Boolean);
  const missing = expected.filter(key => !map.has(key));
  if (missing.length) {
    throw new Error('AI 返回的中文译文缺失：' + missing.join('、'));
  }
  return map;
}

export function applyBeatTranslations(beats = [], translations = new Map(), items = []) {
  let changed = 0;
  for (const item of items) {
    const beat = beats[item.index];
    const translation = normalizeTranslation(translations.get(item.key) ?? translations.get(item.id) ?? '');
    if (!beat || !translation) continue;
    const info = translationSourceForBeat(beat);
    if (!beat.ttsText && !beat.originalText && info?.sourceField === 'text') {
      beat.originalText = text(beat.text).trim();
    }
    beat.text = translation;
    beat.rawBodyExtras = text(beat.rawBodyExtras).replace(/<original\b[^>]*>[\s\S]*?<\/original>/giu, '').trim();
    changed += 1;
  }
  return changed;
}

async function resolveTranslationTransport() {
  const [{ chatTransport }, chatSettings] = await Promise.all([
    import('./chat-transport.js?v=20261217-beat-translation-v1'),
    import('./sandbox/sandbox-chat.js?v=20261209-producer-profile-v1'),
  ]);
  const settings = chatSettings.buildSandboxChatSettings(chatSettings.readStoredFreeChatSettings());
  const transport = chatTransport(settings);
  if (!transport.ready) {
    throw new Error(transport.missing || '请先在播放器「设置」里填写 AI 接口地址和模型。');
  }
  return transport;
}

function responseErrorDetail(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    const error = parsed?.error;
    if (typeof error === 'string') return error;
    if (typeof error?.message === 'string') return error.message;
    if (typeof parsed?.message === 'string') return parsed.message;
  } catch {}
  return text(rawText).replace(/\s+/g, ' ').trim().slice(0, 300);
}

async function requestTranslationBatch(items, { signal, transport } = {}) {
  const activeTransport = transport || await resolveTranslationTransport();
  const response = await activeTransport.fetch(activeTransport.url, {
    method: 'POST',
    headers: activeTransport.headers,
    body: JSON.stringify({
      model: activeTransport.model,
      messages: [
        { role: 'system', content: BEAT_TRANSLATION_SYSTEM_PROMPT },
        { role: 'user', content: buildBeatTranslationPrompt(items) },
      ],
      temperature: 0,
      stream: false,
    }),
    signal,
  });
  const raw = await response.text();
  if (!response.ok) {
    const detail = responseErrorDetail(raw);
    throw new Error('AI 译文请求失败（HTTP ' + response.status + '）' + (detail ? '：' + detail : ''));
  }
  let payload;
  try { payload = JSON.parse(raw); }
  catch { throw new Error('AI 译文接口返回了非 JSON 响应。'); }
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('AI 没有返回译文内容。');
  return parseBeatTranslationResponse(content, items.map(item => item.key));
}

export async function fetchBeatTranslations(items = [], { signal, onProgress, batchSize = 16, requestBatch } = {}) {
  const translations = new Map();
  if (!items.length) return translations;
  const total = items.length;
  let completed = 0;
  let transport = null;
  if (!requestBatch) transport = await resolveTranslationTransport();
  while (completed < total) {
    if (signal?.aborted) throw new DOMException('翻译已取消。', 'AbortError');
    const batch = items.slice(completed, completed + Math.max(1, batchSize));
    onProgress?.({
      completed,
      total,
      batchStart: completed + 1,
      batchEnd: completed + batch.length,
    });
    const parsed = requestBatch
      ? parseBeatTranslationResponse(await requestBatch(batch, { signal, transport }), batch.map(item => item.key))
      : await requestTranslationBatch(batch, { signal, transport });
    for (const [key, value] of parsed) translations.set(key, value);
    completed += batch.length;
  }
  onProgress?.({ completed: total, total, batchStart: total, batchEnd: total });
  return translations;
}
