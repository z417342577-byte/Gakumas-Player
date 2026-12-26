import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ObsWebSocketClient } from './obs-websocket-client.mjs';

const DEFAULT_PROFILE = 'Gakumas Export';
const DEFAULT_SCENE_COLLECTION = 'Gakumas Export';
const DEFAULT_SCENE = 'Gakumas Export';
const DEFAULT_INPUT = 'Gakumas Export Browser';
const MAX_JOB_BODY_BYTES = 24 * 1024 * 1024;
const TERMINAL_STATES = new Set(['done', 'error', 'cancelled']);

export class ObsExportInputError extends Error {}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function rejectAfter(ms, message) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

function obsWebsocketConfigPath(obsConfigDir) {
  return path.join(obsConfigDir, 'plugin_config', 'obs-websocket', 'config.json');
}

function defaultObsExecutableCandidates() {
  return [
    process.env.OBS_EXE,
    'D:\\1\\obs\\obs-studio\\bin\\64bit\\obs64.exe',
    'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe',
    'C:\\Program Files (x86)\\obs-studio\\bin\\64bit\\obs64.exe',
  ].filter(Boolean);
}

export function findObsExecutable(candidates = defaultObsExecutableCandidates()) {
  return candidates.find(candidate => fs.existsSync(candidate)) || '';
}

export function buildObsMp4Filename(scriptName, now = new Date()) {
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

function makeOutputProfile({ exportDirectory }) {
  const outputDirectory = exportDirectory.replace(/\\/g, '/');
  return [
    '[General]',
    `Name=${DEFAULT_PROFILE}`,
    '',
    '[Output]',
    'Mode=Simple',
    'FilenameFormatting=gakumas-export-%CCYY%MM%DD-%hh%mm%ss',
    'DelayEnable=false',
    'DelaySec=20',
    'DelayPreserve=false',
    'Reconnect=true',
    'RetryDelay=2',
    'MaxRetries=25',
    'BindIP=default',
    'IPFamily=IPv4+IPv6',
    'NewSocketLoopEnable=false',
    'LowLatencyEnable=false',
    '',
    '[SimpleOutput]',
    `FilePath=${outputDirectory}`,
    'RecFormat2=hybrid_mp4',
    'VBitrate=12000',
    'ABitrate=192',
    'UseAdvanced=false',
    'Preset=veryfast',
    'NVENCPreset2=p5',
    'RecQuality=HQ',
    'RecRB=false',
    'RecRBTime=20',
    'RecRBSize=512',
    'RecRBPrefix=Replay',
    'StreamAudioEncoder=aac',
    'RecAudioEncoder=aac',
    'RecTracks=1',
    'StreamEncoder=x264',
    'RecEncoder=x264',
    '',
    '[Video]',
    'BaseCX=1920',
    'BaseCY=1080',
    'OutputCX=1920',
    'OutputCY=1080',
    'FPSType=0',
    'FPSCommon=30',
    'FPSInt=30',
    'FPSNum=30',
    'FPSDen=1',
    'ScaleType=bicubic',
    'ColorFormat=NV12',
    'ColorSpace=709',
    'ColorRange=Partial',
    'SdrWhiteLevel=300',
    'HdrNominalPeakLevel=1000',
    '',
    '[Audio]',
    'SampleRate=48000',
    'ChannelSetup=Stereo',
    '',
  ].join('\r\n');
}

export function ensureObsBridgeFiles({
  obsConfigDir,
  exportDirectory,
  profileName = DEFAULT_PROFILE,
} = {}) {
  if (!obsConfigDir) throw new Error('缺少 OBS 配置目录。');
  const websocketPath = obsWebsocketConfigPath(obsConfigDir);
  fs.mkdirSync(path.dirname(websocketPath), { recursive: true });
  let websocketConfig = {
    alerts_enabled: false,
    auth_required: true,
    first_load: false,
    server_enabled: true,
    server_password: crypto.randomBytes(12).toString('base64url'),
    server_port: 4455,
  };
  try {
    const stored = JSON.parse(fs.readFileSync(websocketPath, 'utf8'));
    websocketConfig = {
      ...websocketConfig,
      ...stored,
      auth_required: stored.auth_required !== false,
      server_enabled: true,
      server_port: Number(stored.server_port) || 4455,
      server_password: String(stored.server_password || websocketConfig.server_password),
    };
  } catch {}
  fs.writeFileSync(websocketPath, JSON.stringify(websocketConfig, null, 2) + '\n');

  const exportDirectoryPosix = path.resolve(exportDirectory).replace(/\\/g, '/');
  fs.mkdirSync(exportDirectory, { recursive: true });
  const profileDirectory = path.join(obsConfigDir, 'basic', 'profiles', profileName);
  fs.mkdirSync(profileDirectory, { recursive: true });
  fs.writeFileSync(path.join(profileDirectory, 'basic.ini'), makeOutputProfile({ exportDirectory: exportDirectoryPosix }), 'ascii');
  fs.writeFileSync(path.join(profileDirectory, 'streamEncoder.json'), '[]\n', 'ascii');
  return websocketConfig;
}

export function readObsWebsocketConfig(obsConfigDir) {
  try {
    return JSON.parse(fs.readFileSync(obsWebsocketConfigPath(obsConfigDir), 'utf8'));
  } catch {
    return null;
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
  return true;
}

async function readJsonBody(request, limit = MAX_JOB_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.byteLength;
    if (total > limit) throw new ObsExportInputError('导出请求数据过大。');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new ObsExportInputError('导出请求不是有效的 JSON。');
  }
}

function normalizeSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(settings)) {
    if (typeof key !== 'string' || !key || key.length > 500 || typeof value !== 'string') continue;
    if (value.length > 2 * 1024 * 1024) continue;
    clean[key] = value;
  }
  return clean;
}

function normalizeCustomBackground(customBackground) {
  if (!customBackground || typeof customBackground !== 'object') return null;
  const dataUrl = typeof customBackground.dataUrl === 'string' ? customBackground.dataUrl : '';
  if (!/^data:image\//i.test(dataUrl) || dataUrl.length > 16 * 1024 * 1024) return null;
  return {
    dataUrl,
    name: String(customBackground.name || '').slice(0, 200),
    width: Number(customBackground.width) || 0,
    height: Number(customBackground.height) || 0,
    enabled: customBackground.enabled !== false,
  };
}

function publicJobState(job) {
  return {
    id: job.id,
    state: job.state,
    message: job.message,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

async function waitForStableFile(filePath, { timeoutMs = 12_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  let stableCount = 0;
  while (Date.now() < deadline) {
    try {
      const stat = await fsp.stat(filePath);
      if (stat.isFile() && stat.size > 0) {
        if (stat.size === lastSize) stableCount += 1;
        else stableCount = 0;
        lastSize = stat.size;
        if (stableCount >= 3) return stat;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('OBS 已停止录制，但没有找到生成完成的 MP4 文件。');
}

async function moveFinalRecording(source, destination) {
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await fsp.rename(source, destination);
      return;
    } catch (error) {
      lastError = error;
      if (error.code === 'EXDEV') {
        await fsp.copyFile(source, destination);
        await fsp.unlink(source).catch(() => {});
        return;
      }
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      // Switching away from the dedicated OBS profile releases the Windows
      // file handle. Keep retrying briefly for antivirus/indexer scans.
      await sleep(200);
    }
  }
  // A read copy also works when an external scanner keeps the source locked.
  try {
    await fsp.copyFile(source, destination);
    void fsp.unlink(source).catch(() => {});
    return;
  } catch {}
  throw lastError || new Error('无法整理 OBS 导出的 MP4 文件。');
}

export class ObsExportManager {
  constructor({
    root,
    appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    obsConfigDir = path.join(appData, 'obs-studio'),
    obsExecutable = findObsExecutable(),
    exportsDirectory = path.join(root, 'exports'),
    profileName = DEFAULT_PROFILE,
    sceneCollectionName = DEFAULT_SCENE_COLLECTION,
    sceneName = DEFAULT_SCENE,
    inputName = DEFAULT_INPUT,
    clientFactory = () => new ObsWebSocketClient(),
    spawnImpl = spawn,
    sleepImpl = sleep,
  } = {}) {
    if (!root) throw new Error('缺少项目根目录。');
    this.root = path.resolve(root);
    this.obsConfigDir = obsConfigDir;
    this.obsExecutable = obsExecutable;
    this.exportsDirectory = path.resolve(exportsDirectory);
    this.profileName = profileName;
    this.sceneCollectionName = sceneCollectionName;
    this.sceneName = sceneName;
    this.inputName = inputName;
    this.clientFactory = clientFactory;
    this.spawnImpl = spawnImpl;
    this.sleep = sleepImpl;
    this.client = null;
    this.jobs = new Map();
    this.activeJob = null;
    this.launchAttempt = null;
  }

  async ensureConnected({ timeoutMs = 35_000 } = {}) {
    this.ensureFiles();
    if (this.client?.identified && this.client.socket?.readyState === 1) return this.client;
    let websocket = readObsWebsocketConfig(this.obsConfigDir);
    const url = `ws://127.0.0.1:${Number(websocket?.server_port) || 4455}`;
    try {
      const direct = this.clientFactory();
      await direct.connect(url, websocket?.server_password || '');
      if (await this.waitUntilReady(direct, { timeoutMs: 8_000 })) {
        this.client = direct;
        return direct;
      }
      direct.close();
    } catch {}

    await this.launchObs();
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      websocket = readObsWebsocketConfig(this.obsConfigDir);
      try {
        const client = this.clientFactory();
        await client.connect(url, websocket?.server_password || '', { timeoutMs: 2_000 });
        if (await this.waitUntilReady(client, { timeoutMs: Math.min(5_000, Math.max(1_000, deadline - Date.now())) })) {
          this.client = client;
          return client;
        }
        client.close();
      } catch (error) { lastError = error; }
      await this.sleep(300);
    }
    throw new Error('无法连接 OBS WebSocket。请确认 OBS 已启用 WebSocket 服务器' + (lastError ? '：' + lastError.message : '。'));
  }

  ensureFiles() {
    return ensureObsBridgeFiles({
      obsConfigDir: this.obsConfigDir,
      exportDirectory: this.exportsDirectory,
      profileName: this.profileName,
    });
  }

  async waitUntilReady(client, { timeoutMs = 20_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await client.request('GetRecordStatus');
        return true;
      } catch { await this.sleep(350); }
    }
    return false;
  }

  async launchObs() {
    if (this.launchAttempt) return this.launchAttempt;
    if (!this.obsExecutable) throw new Error('没有找到 OBS Studio，请安装 OBS 或设置 OBS_EXE 环境变量。');
    this.launchAttempt = (async () => {
      try {
        const child = this.spawnImpl(this.obsExecutable, [
          '--multi', '--minimize-to-tray', '--disable-shutdown-check', '--disable-updater',
        ], {
          cwd: path.dirname(this.obsExecutable),
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child?.once?.('error', () => {});
        child?.unref?.();
      } catch (error) {
        throw new Error('无法启动 OBS：' + String(error?.message || error));
      }
    })();
    try { await this.launchAttempt; }
    finally { this.launchAttempt = null; }
  }

  async requireIdleObs(client) {
    const [record, stream] = await Promise.all([
      client.request('GetRecordStatus'),
      client.request('GetStreamStatus').catch(() => ({ outputActive: false })),
    ]);
    if (record.outputActive) throw new Error('OBS 正在录制，请先停止当前录制再导出。');
    if (stream.outputActive) throw new Error('OBS 正在直播，请先停止直播再切换到导出配置。');
  }

  createJob({ script, scriptName = '', settings = {}, customBackground = null }) {
    if (typeof script !== 'string' || !script.trim()) throw new ObsExportInputError('没有可导出的 Beat 脚本。');
    if (script.length > 4 * 1024 * 1024) throw new ObsExportInputError('Beat 脚本过大。');
    if (this.activeJob && !TERMINAL_STATES.has(this.activeJob.state)) {
      throw new ObsExportInputError('已有一个 OBS 导出任务正在进行，请等待它完成。');
    }
    const id = crypto.randomUUID().replace(/-/g, '');
    let finalFilename = buildObsMp4Filename(scriptName || 'beat-script');
    for (let index = 2; fs.existsSync(path.join(this.exportsDirectory, finalFilename)); index += 1) {
      finalFilename = finalFilename.replace(/(?:-\d+)?\.mp4$/i, `-${index}.mp4`);
    }
    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    readyPromise.catch(() => {});
    const job = {
      id,
      readyPromise,
      script,
      scriptName: String(scriptName || '').trim().slice(0, 200),
      settings: normalizeSettings(settings),
      customBackground: normalizeCustomBackground(customBackground),
      finalFilename,
      state: 'preparing',
      message: '正在准备 OBS 导出环境…',
      createdAt: new Date(),
      resolveReady,
      rejectReady,
      previousProfileName: '',
      previousSceneCollectionName: '',
      recording: false,
      finalized: false,
      result: null,
      error: '',
    };
    this.jobs.set(id, job);
    this.activeJob = job;
    return job;
  }

  sourcePayload(job) {
    return {
      script: job.script,
      scriptName: job.scriptName,
      settings: job.settings,
      customBackground: job.customBackground,
    };
  }

  markReady(job) {
    if (job.state === 'cancelled' || job.state === 'error') return false;
    job.message = '导出画面已就绪，正在启动 OBS 录制…';
    job.resolveReady(true);
    return true;
  }

  failJob(job, error) {
    if (job.finalized) return;
    job.finalized = true;
    job.error = String(error?.message || error || 'OBS 导出失败');
    job.state = 'error';
    job.message = 'OBS 导出失败。';
    job.rejectReady(error instanceof Error ? error : new Error(job.error));
  }

  async prepareJob(job) {
    let client = null;
    try {
      client = await this.ensureConnected();
      if (job.state === 'cancelled') return;
      await this.requireIdleObs(client);

      const profileList = await client.request('GetProfileList');
      job.previousProfileName = profileList.currentProfileName || '';
      if (!profileList.profiles?.includes(this.profileName)) {
        throw new Error(`OBS 中没有找到专用配置“${this.profileName}”，请重启 OBS 后重试。`);
      }
      if (profileList.currentProfileName !== this.profileName) {
        job.message = '正在切换到 OBS 专用导出配置…';
        await client.request('SetCurrentProfile', { profileName: this.profileName });
      }

      const video = await client.request('GetVideoSettings');
      if (video.baseWidth !== 1920 || video.baseHeight !== 1080
          || video.outputWidth !== 1920 || video.outputHeight !== 1080
          || video.fpsNumerator !== 30 || video.fpsDenominator !== 1) {
        throw new Error('OBS 专用导出配置的画面不是 1920×1080、30 fps，请检查 OBS 配置。');
      }
      await client.request('SetRecordDirectory', {
        recordDirectory: this.exportsDirectory.replace(/\\/g, '/'),
      });
      await client.request('SetProfileParameter', {
        parameterCategory: 'Output',
        parameterName: 'FilenameFormatting',
        parameterValue: job.finalFilename.replace(/\.mp4$/i, ''),
      });

      const collections = await client.request('GetSceneCollectionList');
      job.previousSceneCollectionName = collections.currentSceneCollectionName || '';
      if (!collections.sceneCollections?.includes(this.sceneCollectionName)) {
        await client.request('CreateSceneCollection', { sceneCollectionName: this.sceneCollectionName });
      }
      const afterCollections = await client.request('GetSceneCollectionList');
      if (afterCollections.currentSceneCollectionName !== this.sceneCollectionName) {
        await client.request('SetCurrentSceneCollection', { sceneCollectionName: this.sceneCollectionName });
      }

      const sceneList = await client.request('GetSceneList');
      if (!sceneList.scenes?.some(scene => scene.sceneName === this.sceneName)) {
        await client.request('CreateScene', { sceneName: this.sceneName });
      }

      const inputList = await client.request('GetInputList');
      if (!inputList.inputs?.some(input => input.inputName === this.inputName)) {
        await client.request('CreateInput', {
          sceneName: this.sceneName,
          inputName: this.inputName,
          inputKind: 'browser_source',
          sceneItemEnabled: true,
          inputSettings: { width: 1920, height: 1080, fps_custom: true, fps: 30 },
        });
      } else {
        try { await client.request('GetSceneItemId', { sceneName: this.sceneName, sourceName: this.inputName }); }
        catch { await client.request('CreateSceneItem', { sceneName: this.sceneName, sourceName: this.inputName, sceneItemEnabled: true }); }
      }

      const sourceUrl = `http://127.0.0.1:${this.port}/gakumas-player.html?obsExportJob=${encodeURIComponent(job.id)}`;
      await client.request('SetInputSettings', {
        inputName: this.inputName,
        overlay: true,
        inputSettings: {
          is_local_file: false,
          url: sourceUrl,
          width: 1920,
          height: 1080,
          fps_custom: true,
          fps: 30,
          reroute_audio: true,
          shutdown: false,
          restart_when_active: false,
          webpage_control_level: 1,
        },
      });

      const transitions = await client.request('GetSceneTransitionList').catch(() => ({ transitions: [] }));
      const cut = transitions.transitions?.find(item => item.transitionKind === 'cut_transition');
      if (cut?.transitionName) {
        await client.request('SetSceneSceneTransitionOverride', {
          sceneName: this.sceneName,
          transitionName: cut.transitionName,
        }).catch(() => {});
      }

      // Browser Source CEF pauses requestAnimationFrame while its scene is
      // hidden. Make the dedicated scene current before waiting for the first
      // rendered frame; recording still starts only after the page is ready.
      await client.request('SetCurrentProgramScene', { sceneName: this.sceneName });
      await this.sleep(150);

      job.message = '正在加载 1920×1080 导出画面…';
      const readyTimeout = rejectAfter(15 * 60_000, '等待 OBS 导出画面和语音预加载超时。');
      try { await Promise.race([job.readyPromise, readyTimeout.promise]); }
      finally { readyTimeout.cancel(); }
      if (job.state === 'cancelled') return;
      await this.sleep(500);
      await client.request('StartRecord');
      let recordActive = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const state = await client.request('GetRecordStatus');
        if (state.outputActive) { recordActive = true; break; }
        await this.sleep(150);
      }
      if (!recordActive) throw new Error('OBS 无法开始录制，请检查导出目录权限、磁盘空间和 H.264 编码器状态。');
      job.recording = true;
      await this.sleep(250);
      job.state = 'recording';
      job.message = 'OBS 正在录制，播放器自动播放脚本中…';
    } catch (error) {
      await this.failJob(job, error);
      await this.restoreObs(job, client).catch(() => {});
    }
  }

  async finishJob(job) {
    if (job.finalized) return;
    if (job.state !== 'recording') throw new Error('OBS 尚未开始录制，无法完成导出。');
    job.state = 'finalizing';
    job.message = '正在停止 OBS 录制并写入 MP4…';
    const client = this.client;
    let outputPath = '';
    let producedPath = '';
    try {
      const stoppedEvent = client.waitForEvent('RecordStateChanged', {
        predicate: data => data?.outputActive === false && /STOPPED/i.test(String(data?.outputState || '')),
        timeoutMs: 15_000,
      });
      stoppedEvent.catch(() => {});
      const stopped = await client.request('StopRecord');
      outputPath = String(stopped.outputPath || '');
      producedPath = outputPath;
      job.recording = false;
      if (!outputPath) throw new Error('OBS 没有返回录制文件路径。');
      await stoppedEvent.catch(() => {});
      const stable = await waitForStableFile(outputPath);
      await this.restoreObs(job, client);
      const destination = path.join(this.exportsDirectory, job.finalFilename);
      if (path.resolve(outputPath) !== path.resolve(destination)) {
        await moveFinalRecording(outputPath, destination);
        producedPath = destination;
      }
      const filename = path.basename(producedPath);
      job.result = {
        filename,
        path: path.resolve(producedPath),
        size: stable.size,
        downloadUrl: `/api/obs-export/file/${job.id}`,
      };
      job.state = 'done';
      job.message = 'OBS 已导出 MP4。';
      job.finalized = true;
    } catch (error) {
      if (producedPath) await fsp.unlink(producedPath).catch(() => {});
      else if (outputPath) await fsp.unlink(outputPath).catch(() => {});
      await this.failJob(job, error);
      await this.restoreObs(job, client).catch(() => {});
    }
  }

  async cancelJob(job) {
    if (!job || TERMINAL_STATES.has(job.state)) return;
    job.state = 'cancelled';
    job.message = '导出已取消。';
    job.finalized = true;
    job.rejectReady(new Error('导出已取消。'));
    const client = this.client;
    let outputPath = '';
    if (job.recording && client?.identified) {
      try {
        const stoppedEvent = client.waitForEvent('RecordStateChanged', {
          predicate: data => data?.outputActive === false && /STOPPED/i.test(String(data?.outputState || '')),
          timeoutMs: 15_000,
        });
        stoppedEvent.catch(() => {});
        const stopped = await client.request('StopRecord');
        outputPath = String(stopped.outputPath || '');
        await stoppedEvent.catch(() => {});
      } catch {}
      job.recording = false;
    }
    await this.restoreObs(job, client).catch(() => {});
    if (outputPath) {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try { await fsp.unlink(outputPath); break; }
        catch (error) {
          if (error.code === 'ENOENT') break;
          await sleep(200);
        }
      }
    }
  }

  async restoreObs(job, client) {
    if (!client?.identified) return;
    const record = await client.request('GetRecordStatus').catch(() => null);
    if (record?.outputActive) return;
    if (job.previousSceneCollectionName && job.previousSceneCollectionName !== this.sceneCollectionName) {
      const collections = await client.request('GetSceneCollectionList').catch(() => null);
      if (collections?.sceneCollections?.includes(job.previousSceneCollectionName)) {
        await client.request('SetCurrentSceneCollection', { sceneCollectionName: job.previousSceneCollectionName }).catch(() => {});
      }
    }
    if (job.previousProfileName && job.previousProfileName !== this.profileName) {
      const profiles = await client.request('GetProfileList').catch(() => null);
      if (profiles?.profiles?.includes(job.previousProfileName)) {
        await client.request('SetCurrentProfile', { profileName: job.previousProfileName }).catch(() => {});
      }
    }
  }

  getJob(id) {
    return this.jobs.get(String(id || '')) || null;
  }
}

export function createObsExportHandler({
  root,
  getPort,
  manager,
} = {}) {
  const exportManager = manager || new ObsExportManager({ root });
  return async function handleObsExport(request, response) {
    const url = new URL(request.url, `http://127.0.0.1:${getPort?.() || 4173}`);
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/obs-export/')) return false;
    exportManager.port = getPort?.() || exportManager.port || 4173;
    try {
      if (pathname === '/api/obs-export/start' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const job = exportManager.createJob({
          script: body.script,
          scriptName: body.scriptName,
          settings: body.settings,
          customBackground: body.customBackground,
        });
        void exportManager.prepareJob(job);
        return sendJson(response, 202, publicJobState(job));
      }

      const match = /^\/api\/obs-export\/(job|file)\/([a-f0-9]{32})(?:\/(source|state|progress|ready|finish|cancel|error))?$/.exec(pathname);
      if (!match) return sendJson(response, 404, { error: '找不到 OBS 导出接口。' });
      const [, kind, id, action] = match;
      const job = exportManager.getJob(id);
      if (!job) return sendJson(response, 404, { error: '找不到 OBS 导出任务。' });

      if (kind === 'job' && !action && request.method === 'GET') {
        return sendJson(response, 200, publicJobState(job));
      }
      if (kind === 'job' && action === 'state' && request.method === 'GET') {
        return sendJson(response, 200, publicJobState(job));
      }
      if (kind === 'job' && action === 'source' && request.method === 'GET') {
        return sendJson(response, 200, exportManager.sourcePayload(job));
      }
      if (kind === 'job' && action === 'progress' && request.method === 'POST') {
        const body = await readJsonBody(request, 65536).catch(() => ({}));
        const message = String(body.message || '').trim().slice(0, 240);
        if (message && job.state === 'preparing') job.message = message;
        return sendJson(response, 200, { ok: true });
      }
      if (kind === 'job' && action === 'ready' && request.method === 'POST') {
        await readJsonBody(request, 65536).catch(() => ({}));
        if (!exportManager.markReady(job)) return sendJson(response, 409, { error: job.message });
        return sendJson(response, 200, { ok: true });
      }
      if (kind === 'job' && action === 'finish' && request.method === 'POST') {
        await readJsonBody(request, 65536).catch(() => ({}));
        await exportManager.finishJob(job);
        return sendJson(response, job.state === 'done' ? 200 : 500, publicJobState(job));
      }
      if (kind === 'job' && action === 'cancel' && request.method === 'POST') {
        await readJsonBody(request, 65536).catch(() => ({}));
        await exportManager.cancelJob(job);
        return sendJson(response, 200, publicJobState(job));
      }
      if (kind === 'job' && action === 'error' && request.method === 'POST') {
        const body = await readJsonBody(request, 65536).catch(() => ({}));
        await exportManager.cancelJob(job);
        job.state = 'error';
        job.error = String(body.error || 'OBS 导出页面报告了错误。');
        job.message = 'OBS 导出失败。';
        return sendJson(response, 200, publicJobState(job));
      }
      if (kind === 'file' && request.method === 'GET') {
        if (!job.result?.path) return sendJson(response, 404, { error: '导出文件尚未生成。' });
        const stat = await fsp.stat(job.result.path);
        const filename = job.result.filename;
        const encoded = encodeURIComponent(filename);
        const headers = {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `attachment; filename="${filename.replace(/["\r\n]/g, '_')}"; filename*=UTF-8''${encoded}`,
          'Cache-Control': 'no-store',
        };
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range || ''));
        if (range) {
          const start = range[1] ? Number(range[1]) : 0;
          const end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
          if (!(start <= end) || start >= stat.size) {
            response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
            return true;
          }
          response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
          fs.createReadStream(job.result.path, { start, end }).pipe(response);
          return true;
        }
        response.writeHead(200, { ...headers, 'Content-Length': stat.size });
        fs.createReadStream(job.result.path).pipe(response);
        return true;
      }
      return sendJson(response, 405, { error: '不支持的 OBS 导出请求方式。' });
    } catch (error) {
      if (response.headersSent) { response.destroy(); return true; }
      const bad = error instanceof ObsExportInputError;
      return sendJson(response, bad ? 400 : 500, { error: String(error?.message || error || 'OBS 导出请求失败。') });
    }
  };
}
