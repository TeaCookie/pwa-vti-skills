/**
 * EXAMPLE SKELETON — service-worker host for the Needle engine.
 * Copy into the app root next to sw.js (or merge into sw.js), adjust the
 * paths below, and keep your existing app-shell fetch logic elsewhere in
 * the file. Not runnable in place: paths are placeholders.
 *
 * Constraints this encodes (see the needle-in-service-worker skill):
 *  - cactus.js/validate/engine are imported at TOP LEVEL: new URLs cannot
 *    be importScripts-ed later from a message handler.
 *  - Inference runs through the engine's serialized queue inside
 *    event.waitUntil(), replies go back on the per-request MessagePort.
 *  - The model is NOT precached in install by default (a ~60 MB install
 *    failure must not block SW updates) and the app-shell fetch handler
 *    must return early for needle paths (add that to your real sw.js).
 */
'use strict';

// --- adjust to your deployment -------------------------------------------------
const RUNTIME_JS = './cactus.js';        // co-located with this SW; pin by hashed filename/deploy version
const VALIDATE_JS = './needle/validate.js';
const ENGINE_JS = './needle/needle-engine.js';
const ENGINE_CACHE = 'needle-assets-v1'; // must match needle-engine.js CACHE_NAME handling per deployment
const KEEP_CACHES = [ENGINE_CACHE, 'app-shell-v1']; // replace with your cache names

importScripts(RUNTIME_JS, VALIDATE_JS, ENGINE_JS);

const engine = self.NeedleEngine.createEngine({});
let initPromise = null;

function ensureInit(manifestUrl, tools, port) {
  if (!initPromise) {
    initPromise = engine.init({
      manifestUrl,
      tools,
      runtime: 'imported',
      onProgress: (p) => { try { port.postMessage({ type: 'progress', ...p }); } catch (e) { /* port closed */ } },
    }).catch((err) => { initPromise = null; throw err; });
  }
  return initPromise;
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type !== 'needle-init' && data.type !== 'needle-complete') return;
  const port = event.ports && event.ports[0];
  if (!port) return;
  const work = (async () => {
    try {
      if (data.type === 'needle-init') {
        const r = await ensureInit(data.manifestUrl, data.tools, port);
        port.postMessage({ type: 'ready', loadMs: r.loadMs });
      } else {
        await ensureInit(data.manifestUrl, data.tools, port);
        const r = await engine.complete(data.text, data.opts || {});
        port.postMessage({ type: 'result', id: data.id, ...r });
      }
    } catch (err) {
      port.postMessage({
        type: 'error', id: data.id,
        code: (err && err.code) || 'inference',
        message: String((err && err.message) || err),
        raw: err && err.raw,
      });
    }
  })();
  event.waitUntil(work);
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => KEEP_CACHES.indexOf(n) === -1).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// NOTE: no 'install' precache of the model here by design. If offline-first
// is required, add the runtime+model with per-file .catch tolerance, and
// bump KEEP_CACHES/caches deliberately. skipWaiting stays opt-in: swapping
// workers mid-request drops that request.
