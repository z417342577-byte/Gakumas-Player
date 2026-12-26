const MP4_MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1',
  'video/mp4',
];

export function selectMp4MimeType(Recorder = globalThis.MediaRecorder) {
  if (typeof Recorder?.isTypeSupported !== 'function') return '';
  return MP4_MIME_TYPES.find(type => {
    try { return Recorder.isTypeSupported(type); }
    catch { return false; }
  }) || '';
}

export function buildBeatMp4Filename(scriptName, now = new Date()) {
  const raw = String(scriptName || '').trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s_]+|[.\s_]+$/g, '')
    .slice(0, 64) || 'beat-script';
  const pad = value => String(value).padStart(2, '0');
  const stamp = [
    now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate()),
    '-', pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds()),
  ].join('');
  return raw + '-' + stamp + '.mp4';
}

function abortError(message = '导出已取消') {
  return new DOMException(message, 'AbortError');
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() || []) {
    try { track.stop(); } catch {}
  }
}

export async function acquireCurrentTabStream({ signal } = {}) {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('当前浏览器不支持标签页捕获，请用最新的 Chrome 或 Edge 打开本机播放器。');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30, max: 60 },
      cursor: 'never',
    },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      sampleRate: { ideal: 48000 },
      channelCount: { ideal: 2 },
    },
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
    surfaceSwitching: 'exclude',
    systemAudio: 'exclude',
    suppressLocalAudioPlayback: false,
  });
  try {
    if (signal?.aborted) throw abortError();
    const video = stream.getVideoTracks()[0];
    if (!video) throw new Error('没有捕获到画面轨道，请重新选择当前 Chrome 标签页。');
    const surface = video.getSettings?.().displaySurface;
    if (surface && surface !== 'browser') {
      throw new Error('请选择“此标签页 / This Tab”，不要选择整个屏幕或其它窗口。');
    }
    if (!stream.getAudioTracks().length) {
      throw new Error('没有捕获到声音。请重新导出，并在共享窗口中勾选“同时分享标签页音频 / Share tab audio”。');
    }
    return stream;
  } catch (error) {
    stopStream(stream);
    throw error;
  }
}

export async function startMp4Recording(stream) {
  if (typeof globalThis.MediaRecorder !== 'function') {
    throw new Error('当前浏览器不支持 MediaRecorder，请使用最新的 Chrome 或 Edge。');
  }
  const mimeType = selectMp4MimeType();
  if (!mimeType) {
    throw new Error('当前浏览器不支持直接录制 MP4（H.264/AAC）。请更新 Chrome 或 Edge 后重试。');
  }
  const chunks = [];
  let settled = false;
  let resolveStopped;
  let rejectStopped;
  const stopped = new Promise((resolve, reject) => {
    resolveStopped = resolve;
    rejectStopped = reject;
  });
  stopped.catch(() => {});
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 12_000_000,
    audioBitsPerSecond: 192_000,
  });
  let resolveStarted;
  let rejectStarted;
  const started = new Promise((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  recorder.onstart = () => resolveStarted();
  recorder.ondataavailable = event => {
    if (event.data?.size) chunks.push(event.data);
  };
  recorder.onerror = event => {
    const error = event?.error || new Error('MP4 录制失败。');
    rejectStarted(error);
    if (settled) return;
    settled = true;
    rejectStopped(error);
  };
  recorder.onstop = () => {
    if (settled) return;
    settled = true;
    resolveStopped(new Blob(chunks, { type: 'video/mp4' }));
  };
  try {
    recorder.start(1000);
    await started;
  } catch (error) {
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch {}
    }
    throw error;
  }
  return {
    mimeType,
    recorder,
    stopped,
    async stop() {
      if (recorder.state !== 'inactive') recorder.stop();
      return stopped;
    },
    abort() {
      if (recorder.state !== 'inactive') {
        try { recorder.stop(); } catch {}
      }
    },
  };
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
