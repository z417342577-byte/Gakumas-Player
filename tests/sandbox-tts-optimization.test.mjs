import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createIrodoriSpeech } from '../irodori-tts.js';
import { createPlayerServer } from '../server.mjs';

function methods(source, first, next) {
  return source.slice(source.indexOf(first), source.indexOf(next));
}

test('Irodori requests carry per-client session and beat request identifiers', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Response('audio', { headers: { 'content-type': 'audio/wav' } });
  });
  const speech = createIrodoriSpeech({ fktn: 'sample' }, null);
  const request = speech.createRequest({
    speaker: '藤田琴音', text: 'おはよう。', requestId: 'beat-3', session: 'beat-12345',
  });
  await request.synthesize();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requestId, 'beat-3');
  assert.match(calls[0].session, /^[^:]+:beat-12345$/);
});

test('player server forwards Irodori session cancellation headers to the local bridge', async t => {
  const calls = [];
  const server = createPlayerServer({
    irodori: { port: 8099, protocol: 'openai', model: 'test-model' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response('audio', { headers: { 'content-type': 'audio/wav' } });
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${origin}/api/irodori-tts`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: 'おはよう。', voice: 'sample', session: 'client:beat-1', requestId: 'beat-7',
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['X-Gakumas-Session'], 'client:beat-1');
  assert.equal(calls[0].options.headers['X-Gakumas-Request-Id'], 'beat-7');
});

test('fish-tts serializes local Irodori preparation instead of running two jobs', async () => {
  const source = await readFile(new URL('../fish-tts.js', import.meta.url), 'utf8');
  let active = 0;
  let peak = 0;
  const releases = [];
  const fish = vm.runInNewContext(`${source}\nHatsuFishTts;`, {
    URL, AbortController, setTimeout, clearTimeout, console,
    fetch: async () => { throw new Error('Fish fetch should not run'); },
  });
  fish.configure({
    enabled: true,
    irodori: {
      characters: [{ id: 'fktn', name: '藤田琴音' }],
      voiceForSpeaker: () => 'sample',
      createRequest: ({ text }) => ({
        key: text,
        synthesize: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise(resolve => releases.push(resolve));
          active -= 1;
          return new Blob(['audio'], { type: 'audio/wav' });
        },
      }),
    },
  });
  const session = fish.beginSession('test-session');
  const first = fish.prepare({ id: 'a', speaker: '藤田琴音', text: 'one', session });
  const second = fish.prepare({ id: 'b', speaker: '藤田琴音', text: 'two', session });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(active, 1);
  releases.shift()();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(active, 1);
  releases.shift()();
  await Promise.all([first, second]);
  assert.equal(peak, 1);
});

test('BeatPlayer window mode prepares only two upcoming voiced beats', async () => {
  const source = await readFile(new URL('../beat-player.js', import.meta.url), 'utf8');
  const VoicePlayer = vm.runInNewContext(`
    class VoicePlayer {
      ${methods(source, 'prepareBeatVoices(start = 0', 'async prewarmBeatVoices(')}
    }
    VoicePlayer;
  `, {
    NAME_MAP: { a: 'A' },
    isProducerSpeaker: () => false,
  });
  const calls = [];
  const player = Object.assign(new VoicePlayer(), {
    exportedVoiceCache: null,
    tts: { prepare: options => calls.push(options), usesIrodori: () => true },
    ttsSession: 'session-window',
    producerVoiceEnabled: true,
    compiled: {
      beats: [1, 2, 3, 4, 5].map(index => ({ id: `b${index}`, speaker: 'a', ttsText: `line ${index}` })),
    },
    state: { current: 0 },
  });
  player.prepareBeatVoices(0, { windowOnly: true });
  assert.deepEqual(calls.map(item => item.id), ['b1', 'b2']);
  player.prepareBeatVoices(0);
  assert.equal(calls.length, 7);
});

test('sandbox pages opt into window preparation while the generator keeps full preparation', async () => {
  const home = await readFile(new URL('../sandbox/sandbox-home.js', import.meta.url), 'utf8');
  const free = await readFile(new URL('../sandbox/sandbox-free.js', import.meta.url), 'utf8');
  const generator = await readFile(new URL('../gakumas-player/gakumas-player.js', import.meta.url), 'utf8');
  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  const bridge = await readFile(new URL('../irodori-lora/gakumas_lora_bridge.py', import.meta.url), 'utf8');
  assert.match(home, /voicePrepareWindow:\s*true/);
  assert.match(free, /voicePrepareWindow:\s*true/);
  assert.doesNotMatch(generator, /voicePrepareWindow:\s*true/);
  assert.match(server, /X-Gakumas-Session/);
  assert.match(server, /X-Gakumas-Request-Id/);
  assert.match(bridge, /BRIDGE_VERSION = 3/);
  assert.match(bridge, /def _client_disconnected/);
  assert.match(bridge, /def activate_session/);
});
