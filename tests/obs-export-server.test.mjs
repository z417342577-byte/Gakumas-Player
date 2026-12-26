import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildObsAuthentication, ObsWebSocketClient } from '../obs-websocket-client.mjs';
import { buildObsMp4Filename, ensureObsBridgeFiles, findObsExecutable } from '../obs-export-server.mjs';

class FakeSocket extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    this.sent = [];
    this.responses = new Map();
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit({ op: 0, d: { rpcVersion: 1, authentication: { challenge: 'challenge', salt: 'salt' } } });
    });
  }

  emit(message) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }

  send(raw) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    if (message.op === 1) {
      queueMicrotask(() => this.emit({ op: 2, d: { negotiatedRpcVersion: 1 } }));
      return;
    }
    if (message.op === 6) {
      const response = this.responses.get(message.d.requestType) || {};
      queueMicrotask(() => this.emit({
        op: 7,
        d: {
          requestType: message.d.requestType,
          requestId: message.d.requestId,
          requestStatus: { result: true, code: 100 },
          responseData: response,
        },
      }));
    }
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

test('OBS WebSocket authentication uses the v5 double SHA-256 challenge', () => {
  const auth = buildObsAuthentication('secret', 'salt', 'challenge');
  assert.match(auth, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(auth, buildObsAuthentication('secret', 'salt', 'challenge'));
  assert.notEqual(auth, buildObsAuthentication('wrong', 'salt', 'challenge'));
  assert.equal(buildObsAuthentication('', undefined, undefined), undefined);
});

test('OBS WebSocket client identifies, sends requests, and resolves events', async () => {
  const socket = new FakeSocket();
  const client = new ObsWebSocketClient({ WebSocketImpl: class { constructor() { return socket; } } });
  socket.responses.set('GetVersion', { obsVersion: '32.2.2' });
  await client.connect('ws://127.0.0.1:4455', 'secret');
  const identify = socket.sent.find(message => message.op === 1);
  assert.equal(identify.d.rpcVersion, 1);
  assert.equal(identify.d.authentication, buildObsAuthentication('secret', 'salt', 'challenge'));
  assert.deepEqual(await client.request('GetVersion'), { obsVersion: '32.2.2' });
  const eventPromise = client.waitForEvent('RecordStateChanged', {
    predicate: data => data.outputActive === false,
  });
  socket.emit({
    op: 5,
    d: {
      eventType: 'RecordStateChanged',
      eventData: { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' },
    },
  });
  socket.emit({
    op: 5,
    d: {
      eventType: 'RecordStateChanged',
      eventData: { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: 'recording.mp4' },
    },
  });
  assert.equal((await eventPromise).outputPath, 'recording.mp4');
  client.close();
});

test('OBS bridge files enable WebSocket and create a dedicated 1080p30 export profile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gakumas-obs-test-'));
  try {
    const obsConfigDir = path.join(root, 'obs-studio');
    const exportDirectory = path.join(root, 'exports');
    const websocketPath = path.join(obsConfigDir, 'plugin_config', 'obs-websocket', 'config.json');
    fs.mkdirSync(path.dirname(websocketPath), { recursive: true });
    fs.writeFileSync(websocketPath, JSON.stringify({ server_enabled: false, server_password: 'keep-me', server_port: 4455 }));
    const config = ensureObsBridgeFiles({ obsConfigDir, exportDirectory });
    assert.equal(config.server_enabled, true);
    assert.equal(config.server_password, 'keep-me');
    const profile = fs.readFileSync(path.join(obsConfigDir, 'basic', 'profiles', 'Gakumas Export', 'basic.ini'), 'utf8');
    assert.match(profile, /RecFormat2=hybrid_mp4/);
    assert.match(profile, /RecEncoder=x264/);
    assert.match(profile, /BaseCX=1920/);
    assert.match(profile, /BaseCY=1080/);
    assert.match(profile, /FPSCommon=30/);
    assert.match(profile, new RegExp(`FilePath=${exportDirectory.replace(/\\/g, '/')}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OBS export filenames are safe and retain the script name', () => {
  const filename = buildObsMp4Filename('舞台剧: 第一幕/脚本', new Date(2026, 11, 17, 16, 24, 36));
  assert.equal(filename, '舞台剧_ 第一幕_脚本-20261217-162436.mp4');
  assert.equal(buildObsMp4Filename('   ', new Date(2026, 0, 2, 3, 4, 5)), 'beat-script-20260102-030405.mp4');
  assert.ok(findObsExecutable([path.join(rootPath(), 'definitely-missing-obs.exe')]) === '');
});

function rootPath() {
  return path.parse(process.cwd()).root;
}
