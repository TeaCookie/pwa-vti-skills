import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { createEngine, forEngine } = require('../needle-engine.js');
const validate = require('../../../ondevice-tool-surface/scripts/harness/needle/validate.js');

const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash('sha256').update(b).digest('hex');

const tools = [
  {
    name: 'toggle_light', noop: false,
    parameters: {
      type: 'object',
      properties: {
        light: { type: 'string', enum: ['red'], localPattern: '^r.*$' },
        state: { type: 'boolean' },
      },
      required: ['light', 'state'],
    },
  },
  { name: 'no_action', noop: true, parameters: { type: 'object', properties: {}, required: [] } },
];

function makeWorld(outputs) {
  const jsBytes = enc('/* fake cactus.js */');
  const wasmBytes = enc('FAKE-WASM');
  const modelBytes = enc('FAKE-MODEL-BYTES');
  const spec = (url, bytes) => ({ url, sha256: sha(bytes), size: bytes.length });
  const manifest = {
    runtime: { files: { 'cactus.js': spec('https://x/cactus.js', jsBytes), 'cactus.wasm': spec('https://x/cactus.wasm', wasmBytes) } },
    model: spec('https://x/model.cact?v=abc', modelBytes),
  };
  const bodies = new Map([
    ['https://x/cactus.js', jsBytes],
    ['https://x/cactus.wasm', wasmBytes],
    ['https://x/model.cact?v=abc', modelBytes],
  ]);
  const calls = [];
  const store = new Map();
  let outIndex = 0;
  const fakeEngine = {
    _malloc: () => 4242,
    HEAPU8: { set: () => {} },
    _free: () => { calls.push(['_free']); },
    _cactus_load: (ptr, len) => { calls.push(['_cactus_load', ptr, String(len)]); return 0; },
    _cactus_reset: () => { calls.push(['_cactus_reset']); },
    ccall: (name, _ret, _types, args) => {
      calls.push([name, ...args]);
      return 0;
    },
    UTF8ToString: () => outputs[Math.min(outIndex++, outputs.length - 1)],
  };
  const world = {
    calls, manifest, store,
    createCactus: async () => fakeEngine,
    fetch: async (url) => {
      if (url === 'https://x/manifest.json') return { ok: true, json: async () => manifest };
      const bytes = bodies.get(url);
      if (!bytes) return { ok: false, status: 404 };
      let sent = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: bytes };
            },
          }),
        },
      };
    },
    caches: {
      open: async () => ({
        match: async (url) => (store.has(url) ? new Response(store.get(url)) : undefined),
        put: async (url, res) => { store.set(url, new Uint8Array(await res.arrayBuffer())); },
        delete: async (url) => { store.delete(url); },
      }),
    },
  };
  return world;
}

const okOutput = (calls) => JSON.stringify({ success: true, function_calls: calls });

test('forEngine strips local markers', () => {
  const stripped = forEngine(tools[0]);
  assert.equal(stripped.noop, undefined);
  assert.equal(stripped.parameters.properties.light.localPattern, undefined);
});

test('init (imported runtime) registers stripped tools, loads model once, never frees', async () => {
  const world = makeWorld([okOutput([{ name: 'toggle_light', arguments: { light: 'red', state: true } }])]);
  const engine = createEngine({ fetch: world.fetch, caches: world.caches, createCactus: world.createCactus, validate });
  const r = await engine.init({ manifestUrl: 'https://x/manifest.json', tools, runtime: 'imported' });
  assert.ok(r.loadMs >= 0);
  const initCall = world.calls.find((c) => c[0] === 'cactus_init');
  const registered = JSON.parse(initCall[2]);
  assert.equal(registered[0].parameters.properties.light.localPattern, undefined);
  assert.equal(registered[0].noop, undefined);
  assert.equal(registered[1].noop, undefined);
  assert.equal(world.calls.filter((c) => c[0] === '_cactus_load').length, 1);
  assert.equal(world.calls.filter((c) => c[0] === '_free').length, 0);
});

test('concurrent completes are serialized in call order with reset each time', async () => {
  const world = makeWorld([
    okOutput([{ name: 'toggle_light', arguments: { light: 'red', state: true } }]),
    okOutput([]),
  ]);
  const engine = createEngine({ fetch: world.fetch, caches: world.caches, createCactus: world.createCactus, validate });
  await engine.init({ manifestUrl: 'https://x/manifest.json', tools, runtime: 'imported' });
  const [a, b] = await Promise.all([engine.complete('turn on red'), engine.complete('hello')]);
  assert.deepEqual(a.calls, [{ name: 'toggle_light', arguments: { light: 'red', state: true } }]);
  assert.deepEqual(b.calls, []);
  const seq = world.calls.filter((c) => c[0] === '_cactus_reset' || c[0] === 'cactus_complete').map((c) => c[0]);
  assert.deepEqual(seq, ['_cactus_reset', 'cactus_complete', '_cactus_reset', 'cactus_complete']);
});

test('invalid engine output rejects with code and raw kept', async () => {
  const world = makeWorld(['not json']);
  const engine = createEngine({ fetch: world.fetch, caches: world.caches, createCactus: world.createCactus, validate });
  await engine.init({ manifestUrl: 'https://x/manifest.json', tools, runtime: 'imported' });
  await assert.rejects(engine.complete('x'), (e) => e.code === 'invalid-output' && e.raw === 'not json');
});

test('complete before init rejects not-ready', async () => {
  const world = makeWorld([okOutput([])]);
  const engine = createEngine({ fetch: world.fetch, caches: world.caches, createCactus: world.createCactus, validate });
  await assert.rejects(engine.complete('x'), (e) => e.code === 'not-ready');
});
