/**
 * Host-agnostic Needle engine core (classic script: importScripts / <script> / CommonJS).
 *
 * One implementation for two hosts:
 *  - dedicated worker (harness needle.worker.js is the older proven standalone;
 *    this file is the extraction intended for new hosts), and
 *  - service worker (see sw-needle.js in this folder).
 *
 * Usage:
 *   const engine = NeedleEngine.createEngine({ validate });   // validate = NeedleValidate
 *   await engine.init({ manifestUrl, tools, onProgress, runtime: 'imported' | 'blob' });
 *   const r = await engine.complete('turn on the red light');
 *   // r.calls, r.confidence, r.latencyMs, r.raw, ... (parsed by validate.js)
 *
 * runtimes:
 *  - 'imported': `createCactus` is already global (the host importScripts-ed
 *    cactus.js at top level). Required in a service worker: new URLs cannot be
 *    importScripts-ed from a message handler, and a fresh blob URL is always new.
 *  - 'blob': fetch cactus.js from the manifest, blob-import it during init.
 *    Dedicated workers only.
 *
 * Rules carried over from needle.worker.js: model buffer never freed after
 * cactus_load; cactus_reset before each request by default; raw user text
 * only; one cactus_complete per request; requests serialized on one queue.
 */
(function (root) {
  'use strict';

  const CACHE_NAME = 'needle-assets-v1';
  const OUTPUT_CAPACITY = 1 << 18;
  const DEFAULT_MAX_TOKENS = 384;

  class NeedleEngineError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  /** What the engine is allowed to see: no local-only markers. Keep in sync with the harness worker. */
  function forEngine(tool) {
    const { noop, localAllowed, ...rest } = tool;
    const copy = JSON.parse(JSON.stringify(rest));
    const props = (copy.parameters && copy.parameters.properties) || {};
    for (const key of Object.keys(props)) delete props[key].localPattern;
    return copy;
  }

  function createEngine(deps = {}) {
    const fetchFn = deps.fetch || ((...a) => fetch(...a));
    const cachesObj = deps.caches || (typeof caches !== 'undefined' ? caches : null);
    const subtle = deps.subtle || (typeof crypto !== 'undefined' ? crypto.subtle : null);
    const importScriptsFn = deps.importScripts ||
      (typeof importScripts !== 'undefined' ? importScripts : null);
    const validate = deps.validate || null;

    let wasmEngine = null;
    let outputPtr = 0;
    let tools = null;
    let ready = false;
    let initPromise = null;
    let queue = Promise.resolve();

    function enqueue(fn) {
      const run = queue.then(fn);
      queue = run.catch(() => {});
      return run;
    }

    async function sha256Hex(bytes) {
      const digest = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function download(name, spec, onProgress, stage) {
      let response;
      try { response = await fetchFn(spec.url); }
      catch (e) { throw new NeedleEngineError('asset-fetch', name + ': ' + (e && e.message ? e.message : e)); }
      if (!response.ok) throw new NeedleEngineError('asset-fetch', name + ': HTTP ' + response.status);
      const bytes = new Uint8Array(spec.size);
      let received = 0;
      let lastReport = 0;
      const reader = response.body.getReader();
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if (received + part.value.length > spec.size) {
          throw new NeedleEngineError('hash-mismatch', name + ': larger than the pinned size ' + spec.size);
        }
        bytes.set(part.value, received);
        received += part.value.length;
        if (onProgress && (received - lastReport >= 1 << 20 || received === spec.size)) {
          lastReport = received;
          onProgress({ stage, loaded: received, total: spec.size });
        }
      }
      if (received !== spec.size) {
        throw new NeedleEngineError('hash-mismatch', name + ': got ' + received + ' bytes, expected ' + spec.size);
      }
      if (onProgress) onProgress({ stage: 'verify', loaded: 0, total: 1 });
      const actual = await sha256Hex(bytes);
      if (actual !== spec.sha256) {
        throw new NeedleEngineError('hash-mismatch', name + ': sha256 ' + actual + ' != ' + spec.sha256);
      }
      return bytes;
    }

    /** Cache hit (size must match) or verified download that is then cached. */
    async function getAsset(name, spec, onProgress, stage) {
      let cache = null;
      try { cache = cachesObj ? await cachesObj.open(CACHE_NAME) : null; } catch (e) { cache = null; }
      if (cache) {
        const hit = await cache.match(spec.url);
        if (hit) {
          const bytes = new Uint8Array(await hit.arrayBuffer());
          if (bytes.length === spec.size) {
            if (onProgress) onProgress({ stage, loaded: spec.size, total: spec.size });
            return bytes;
          }
          await cache.delete(spec.url);
        }
      }
      const bytes = await download(name, spec, onProgress, stage);
      if (cache) {
        try { await cache.put(spec.url, new Response(bytes)); } catch (e) { /* quota: keep going uncached */ }
      }
      return bytes;
    }

    async function loadRuntime(manifest, runtimeMode, onProgress) {
      const files = manifest.runtime.files;
      const wasmBytes = await getAsset('cactus.wasm', files['cactus.wasm'], onProgress, 'runtime');
      let createCactus = deps.createCactus || root.createCactus;
      if (runtimeMode === 'blob') {
        if (!importScriptsFn) throw new NeedleEngineError('model-load', 'blob runtime needs importScripts (dedicated worker only)');
        const jsBytes = await getAsset('cactus.js', files['cactus.js'], onProgress, 'runtime');
        const source = new TextDecoder().decode(jsBytes);
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        try { importScriptsFn(url); } finally { URL.revokeObjectURL(url); }
        createCactus = deps.createCactus || root.createCactus;
      }
      if (typeof createCactus !== 'function') {
        throw new NeedleEngineError('model-load', 'createCactus is not defined (runtime mode: ' + runtimeMode + ')');
      }
      return createCactus({ wasmBinary: wasmBytes });
    }

    function loadModel(modelBytes) {
      const pointer = wasmEngine._malloc(modelBytes.length);
      if (!pointer) throw new NeedleEngineError('out-of-memory', 'could not allocate ' + modelBytes.length + ' bytes for the model');
      wasmEngine.HEAPU8.set(modelBytes, pointer);
      // Intentionally never _free(pointer): the engine holds the wasm-side copy.
      const code = wasmEngine._cactus_load(pointer, BigInt(modelBytes.length));
      if (code < 0) throw new NeedleEngineError('model-load', 'cactus_load returned ' + code);
    }

    function registerTools(toolList) {
      const code = wasmEngine.ccall('cactus_init', 'number',
        ['string', 'string', 'number'], ['', JSON.stringify(toolList), 0]);
      if (Number(code) < 0) throw new NeedleEngineError('tools-init', 'cactus_init returned ' + code);
    }

    async function doInit(opts) {
      const started = Date.now();
      const onProgress = opts.onProgress || null;
      let response;
      try { response = await fetchFn(opts.manifestUrl); }
      catch (e) { throw new NeedleEngineError('asset-fetch', 'manifest: ' + (e && e.message ? e.message : e)); }
      if (!response.ok) throw new NeedleEngineError('asset-fetch', 'manifest: HTTP ' + response.status);
      const manifest = await response.json();

      if (onProgress) onProgress({ stage: 'runtime' });
      const runtimeMode = opts.runtime ||
        (typeof (deps.createCactus || root.createCactus) === 'function' ? 'imported' : 'blob');
      wasmEngine = await loadRuntime(manifest, runtimeMode, onProgress);
      if (!wasmEngine) throw new NeedleEngineError('model-load', 'createCactus returned nothing');

      const modelBytes = await getAsset('needle3.cact', manifest.model, onProgress, 'model-download');
      if (onProgress) onProgress({ stage: 'load' });
      loadModel(modelBytes);

      if (onProgress) onProgress({ stage: 'tools' });
      tools = opts.tools;
      registerTools(tools.map(forEngine));

      outputPtr = wasmEngine._malloc(OUTPUT_CAPACITY);
      if (!outputPtr) throw new NeedleEngineError('out-of-memory', 'could not allocate the output buffer');
      ready = true;
      return { loadMs: Date.now() - started };
    }

    function init(opts) {
      if (!initPromise) {
        initPromise = enqueue(() => doInit(opts)).catch((err) => { initPromise = null; throw err; });
      }
      return initPromise;
    }

    function complete(text, opts = {}) {
      return enqueue(async () => {
        if (initPromise) await initPromise;
        if (!ready) throw new NeedleEngineError('not-ready', 'init has not finished');
        const V = validate || root.NeedleValidate;
        if (!V) throw new NeedleEngineError('model-load', 'NeedleValidate not available (inject deps.validate or importScripts validate.js first)');
        if (opts.reset !== false) wasmEngine._cactus_reset();
        const started = performance.now();
        const code = wasmEngine.ccall('cactus_complete', 'number',
          ['string', 'number', 'number', 'number', 'number', 'number'],
          [String(text), 0, 0, opts.maxTokens || DEFAULT_MAX_TOKENS, outputPtr, OUTPUT_CAPACITY]);
        const latencyMs = Math.round(performance.now() - started);
        if (code < 0) throw new NeedleEngineError('inference', 'cactus_complete returned ' + code);
        const raw = wasmEngine.UTF8ToString(outputPtr);
        const parsed = V.parseResult(raw, tools);
        if (!parsed.ok) {
          const err = new NeedleEngineError(parsed.code, parsed.message);
          err.raw = raw;
          throw err;
        }
        return { ...parsed, raw, latencyMs };
      });
    }

    return { init, complete, isReady: () => ready };
  }

  const api = { createEngine, forEngine, NeedleEngineError };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.NeedleEngine = api;
})(typeof self !== 'undefined' ? self : globalThis);
