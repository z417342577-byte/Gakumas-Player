import {
  createIrodoriSpeech,
  IRODORI_CHARACTERS,
  readIrodoriConnection,
  readIrodoriVoices,
  saveIrodoriConnection,
  saveIrodoriVoices,
} from '../irodori-tts.js?v=20261226-tts-cancel-v1';
import { createIrodoriVoiceMatrix } from '../irodori-voice-matrix.js?v=20261216-multi-voice-v1';

const DEFAULT_SUGGESTIONS = [
  { value: 'misuzu', label: 'misuzu · 秦谷美铃 LoRA（small）' },
  { value: 'hmsz', label: 'hmsz · misuzu 别名' },
  { value: 'misuzu_lora', label: 'misuzu_lora · misuzu 别名' },
  { value: 'hataya_misuzu', label: 'hataya_misuzu · misuzu 别名' },
];

/**
 * Shared controller for the local Irodori-TTS settings exposed in sandbox-home
 * and sandbox-free. All characters are edited together through the shared
 * multi-voice matrix and persisted under the same localStorage keys as before.
 */
export function createSandboxIrodoriController({ getField = id => document.getElementById(id) } = {}) {
  let draft = readIrodoriVoices();
  let checkController = null;

  const portField = () => getField('sandboxIrodoriPort');
  const protocolField = () => getField('sandboxIrodoriProtocol');
  const checkButton = () => getField('sandboxIrodoriCheckBtn');
  const checkStatus = () => getField('sandboxIrodoriCheckStatus');
  const legacyDatalist = () => getField('sandboxIrodoriVoiceList');

  function ensureMatrixContainer() {
    let container = getField('sandboxIrodoriVoiceMatrix');
    if (!container) {
      container = document.createElement('div');
      container.id = 'sandboxIrodoriVoiceMatrix';
      container.className = 'irodori-voice-matrix';
      const status = checkStatus();
      if (status) status.insertAdjacentElement('afterend', container);
    }
    // The v1 single-character controls stay in the DOM only as compatibility
    // anchors; the multi-character matrix replaces their visible behavior.
    for (const id of ['sandboxIrodoriCharacter', 'sandboxIrodoriVoice']) {
      const legacyControl = getField(id);
      if (!legacyControl) continue;
      const legacyLabel = document.querySelector('label[for="' + id + '"]') || legacyControl.closest('label');
      if (legacyLabel) legacyLabel.style.display = 'none';
      legacyControl.style.display = 'none';
    }
    return container;
  }

  const discoveredSuggestions = (() => {
    const list = legacyDatalist();
    const items = list
      ? [...list.options].map(option => ({
        value: option.value,
        label: option.textContent || option.value,
      })).filter(item => item.value)
      : [];
    return items.length ? items : DEFAULT_SUGGESTIONS;
  })();

  const matrix = createIrodoriVoiceMatrix({
    container: ensureMatrixContainer(),
    characters: IRODORI_CHARACTERS,
    suggestions: discoveredSuggestions,
    onChange: values => {
      draft = { ...values };
    },
  });

  function setCheckStatus(message = '', tone = '') {
    const el = checkStatus();
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.style.color = tone === 'ok' ? '#346342'
      : tone === 'error' ? '#b3402f'
        : tone === 'busy' ? '#8a5a00'
          : '';
  }

  function resetCheck() {
    checkController?.abort();
    checkController = null;
    const button = checkButton();
    if (button) button.disabled = false;
    setCheckStatus();
  }

  function fill() {
    draft = readIrodoriVoices();
    matrix.setValues(draft);
    matrix.setFilter('');
    const connection = readIrodoriConnection();
    const port = portField();
    const protocol = protocolField();
    if (port) port.value = connection.port ?? '';
    if (protocol) protocol.value = connection.protocol || '';
    resetCheck();
  }

  function save() {
    const port = portField();
    const protocol = protocolField()?.value || '';
    const portNumber = port?.value ? Number(port.value) : undefined;
    draft = saveIrodoriVoices(matrix.getValues());
    matrix.setValues(draft);
    const connection = saveIrodoriConnection({
      ...(Number.isInteger(portNumber) && portNumber > 0 ? { port: portNumber } : {}),
      ...(protocol ? { protocol } : {}),
    });
    return createIrodoriSpeech(draft, undefined, connection);
  }

  function speechFromStored() {
    return createIrodoriSpeech(readIrodoriVoices(), undefined, readIrodoriConnection());
  }

  async function checkConnection() {
    const port = portField();
    if (checkController || (port && !port.reportValidity())) return;
    const protocol = protocolField()?.value || '';
    const portNumber = port?.value ? port.valueAsNumber : undefined;
    const connection = {
      ...(Number.isInteger(portNumber) && portNumber > 0 ? { port: portNumber } : {}),
      ...(protocol ? { protocol } : {}),
    };
    const controller = new AbortController();
    checkController = controller;
    const button = checkButton();
    if (button) button.disabled = true;
    setCheckStatus('正在检测本地 Irodori-TTS 连接…', 'busy');
    try {
      const response = await fetch('/api/irodori-tts/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(connection),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        redirect: 'error',
      });
      const result = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!response.ok || !result?.protocol) {
        setCheckStatus(result?.error || '无法连接本地 Irodori-TTS，请确认启动器正在运行。', 'error');
        return;
      }
      const label = result.protocol === 'gradio' ? 'Gradio' : 'OpenAI 兼容 API';
      setCheckStatus('接口连接正常（端口 ' + result.port + '，' + label + '）。', 'ok');
    } catch (error) {
      if (!controller.signal.aborted) {
        setCheckStatus(
          error?.name === 'TimeoutError'
            ? '检测连接超时，请确认 Irodori-TTS 服务已启动后重试。'
            : '无法连接 Gakumas 本地服务，请确认播放器服务正在运行。',
          'error',
        );
      }
    } finally {
      if (checkController === controller) {
        checkController = null;
        if (button) button.disabled = false;
      }
    }
  }

  portField()?.addEventListener('input', resetCheck);
  protocolField()?.addEventListener('change', resetCheck);
  checkButton()?.addEventListener('click', checkConnection);

  return { fill, save, speechFromStored, resetCheck, checkConnection, matrix };
}
