(function attachNeedleAssistantController(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.NeedleAssistantController = api;
  if (root && root.document) {
    const initialize = () => {
      if (root.NeedleAssistantControllerInstance || !root.NeedleClient || !root.NeedleAssistantUIInstance) return;
      root.NeedleAssistantControllerInstance = api.createAssistantController({
        root, Client: root.NeedleClient, adapter: root.NeedleToolAdapterInstance
      });
    };
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', initialize, { once: true });
    else initialize();
  }
})(typeof window !== 'undefined' ? window : globalThis, function createNeedleAssistantControllerModule() {
  'use strict';
  const MODEL_MANIFEST = './needle/assets.exp1_20l.json';
  const TOOL_SCHEMA = './needle/tools.v5.json';

  function formatProgress(message) {
    const names = { runtime: 'Loading inference runtime', 'model-download': 'Downloading fine-tuned model',
      verify: 'Verifying model assets', load: 'Loading model into memory', tools: 'Registering tool schema' };
    const label = names[message.stage] || 'Preparing assistant';
    if (Number.isFinite(message.loaded) && Number.isFinite(message.total) && message.total > 0)
      return label + ' · ' + Math.round(message.loaded / message.total * 100) + '%';
    return label;
  }

  function createAssistantController(options = {}) {
    const root = options.root, Client = options.Client;
    const adapter = options.adapter || (root && root.NeedleToolAdapterInstance);
    const argumentNormalizer = options.argumentNormalizer || (root && root.NeedleArgumentNormalizer) ||
      (typeof module !== 'undefined' && module.exports ? require('./client/argument-normalizer.js') : null);
    if (!argumentNormalizer || typeof argumentNormalizer.normalizeToolCall !== 'function') {
      throw new TypeError('A tool argument normalizer is required.');
    }
    if (!root || !Client) throw new TypeError('A window-like root and NeedleClient constructor are required.');
    const manifestUrl = new URL(options.manifestUrl || MODEL_MANIFEST, root.location.href).href;
    const toolsUrl = new URL(options.toolsUrl || TOOL_SCHEMA, root.location.href).href;
    let client = null, initPromise = null, queue = Promise.resolve(), disposed = false, activeCall = null;

    function emit(name, detail) { root.dispatchEvent(new root.CustomEvent(name, { detail })); }
    function ensureClient() {
      if (!client) client = new Client({ manifestUrl, toolsUrl, onProgress: (progress) =>
        emit('needle:assistant-status', { message: formatProgress(progress), loading: true,
          stage: progress.stage, loaded: progress.loaded, total: progress.total }) });
      return client;
    }
    function initialize() {
      const active = ensureClient();
      if (initPromise && active.worker) return initPromise;
      if (!active.worker) initPromise = null;
      if (!initPromise) {
        emit('needle:assistant-status', { message: 'Starting on-device assistant…', loading: true });
        initPromise = active.init().catch((error) => { initPromise = null; throw error; });
      }
      return initPromise;
    }
    function handleConfirmation(event) {
      if (!activeCall || disposed) return;
      const request = event && event.detail && event.detail.request;
      if (request && request.tool === activeCall.tool) {
        emit('needle:assistant-tool-state', { ...activeCall, state: 'awaiting_confirmation',
          message: request.description || 'Waiting for confirmation' });
      } else if (!request) {
        emit('needle:assistant-tool-state', { ...activeCall, state: 'running' });
      }
    }
    async function dispatchCalls(calls, requestText) {
      if (!Array.isArray(calls)) {
        const result = { success: false, tool: null,
          error: { code: 'invalid_calls', message: 'Needle returned a malformed tool-call collection.' } };
        emit('needle:assistant-tool-result', { index: 0, total: 1, tool: null, state: 'failed', result, requestText });
        emit('needle:assistant-tool-summary', { total: 1, succeeded: 0, failed: 1 });
        return { succeeded: 0, failed: 1 };
      }
      if (calls.length && (!adapter || typeof adapter.executeCalls !== 'function')) {
        const result = { success: false, tool: null,
          error: { code: 'adapter_unavailable', message: 'The application tool adapter is not available.' } };
        emit('needle:assistant-tool-result', { index: 0, total: calls.length, tool: null, state: 'failed', result, requestText });
        emit('needle:assistant-tool-summary', { total: calls.length, succeeded: 0, failed: calls.length });
        return { succeeded: 0, failed: calls.length };
      }

      // Work items are expanded lazily as they are normalized, then executed in
      // a stable left-to-right sequence. No call is retried after dispatch.
      const pendingCalls = calls.map((call, originalIndex) => ({ call, originalIndex, expansion: null }));
      let succeeded = 0, failed = 0, needsClarification = 0, skipped = 0;
      let index = 0, interrupted = false;

      while (index < pendingCalls.length) {
        if (disposed) break;
        const item = pendingCalls[index];
        const call = item.call;
        const tool = call && typeof call.name === 'string' ? call.name : null;
        activeCall = { index, total: pendingCalls.length, tool };
        emit('needle:assistant-tool-state', { ...activeCall, state: 'running', requestText });
        let result, normalization = null;
        try {
          if (argumentNormalizer && typeof argumentNormalizer.normalizeToolCall === 'function') {
            normalization = argumentNormalizer.normalizeToolCall(call, {
              appApi: root.IndicatorLights, requestText, allowExpansion: calls.length === 1 && !item.expansion
            });
          }

          if (normalization && Array.isArray(normalization.expandedCalls)) {
            const expanded = normalization.expandedCalls.map((expandedCall) => ({
              call: expandedCall,
              originalIndex: item.originalIndex,
              expansion: normalization.expansion || { reason: 'normalized_expansion' }
            }));
            pendingCalls.splice(index, 1, ...expanded);
            continue;
          }

          const emitClarification = () => {
            needsClarification++;
            result = { success: false, tool, error: {
              code: 'clarification_required',
              message: normalization.clarification.message,
              details: normalization.clarification
            } };
            emit('needle:assistant-tool-result', {
              index, total: pendingCalls.length, tool, state: 'needs_clarification',
              result, normalization, requestText, originalCall: item.originalIndex,
              expansion: item.expansion
            });
          };

          if (normalization && normalization.status === 'needs_clarification') {
            emitClarification();
            interrupted = true;
            skipped = pendingCalls.length - index - 1;
            break;
          }

          let dispatchCall = normalization && normalization.call ? normalization.call : call;
          // Re-read context-dependent values at the last safe point before dispatch.
          if (normalization && normalization.toggleResolution) {
            const api = root.IndicatorLights;
            const light = normalization.toggleResolution.light;
            const status = api && typeof api.getLightStatus === 'function' ? api.getLightStatus() : null;
            const currentState = light === 'blue-left' ? status && status.blue && status.blue.left
              : light === 'blue-right' ? status && status.blue && status.blue.right
              : status && status[light];
            if (typeof currentState !== 'boolean') {
              normalization = { ...normalization, status: 'needs_clarification', call: null,
                clarification: { reason: 'toggle_state_unavailable',
                  message: 'I cannot verify the current light state immediately before toggling, so no change was made.', tool } };
            } else {
              const nextState = !currentState;
              dispatchCall = { ...dispatchCall, arguments: { ...dispatchCall.arguments, state: nextState } };
              normalization = { ...normalization,
                toggleResolution: { light, observedState: currentState },
                inferred: (normalization.inferred || []).map((entry) => entry.argument === 'state'
                  ? { ...entry, value: nextState, reason: 'Re-read the current application state immediately before dispatch.' }
                  : entry) };
            }
          }

          if (normalization && normalization.targetSnapshot) {
            const api = root.IndicatorLights;
            const column = dispatchCall.arguments.column;
            const entries = api && typeof api.readLogs === 'function' ? api.readLogs(column) : null;
            const matches = Array.isArray(entries)
              ? entries.filter((entry) => entry && entry.time === dispatchCall.arguments.time) : [];
            if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(normalization.targetSnapshot)) {
              normalization = { ...normalization, status: 'needs_clarification', call: null,
                clarification: { reason: 'latest_delete_target_stale',
                  message: 'The latest log entry changed before deletion could begin. Nothing was deleted; please ask again.', tool } };
            }
          }
          if (normalization && normalization.status === 'needs_clarification') {
            emitClarification();
            interrupted = true;
            skipped = pendingCalls.length - index - 1;
            break;
          }

          // One adapter call at a time preserves ordering and each tool's own
          // validation/confirmation boundary. Never blindly retry an uncertain side effect.
          const outcomes = await adapter.executeCalls([dispatchCall]);
          result = Array.isArray(outcomes) && outcomes.length === 1 ? outcomes[0] :
            { success: false, tool, error: { code: 'invalid_adapter_result', message: 'The tool adapter returned an invalid result.' } };
        } catch {
          result = { success: false, tool, error: { code: 'execution_failed', message: 'The tool could not be completed.' } };
        }

        const success = !!result && result.success === true;
        if (success) succeeded++; else failed++;
        if (success && normalization && Array.isArray(normalization.filterColumns) &&
            result.result && result.result.columns && typeof result.result.columns === 'object') {
          const columns = {};
          for (const column of normalization.filterColumns) {
            if (Object.prototype.hasOwnProperty.call(result.result.columns, column)) {
              columns[column] = result.result.columns[column];
            }
          }
          const returnedCount = Object.values(columns).reduce(
            (count, list) => count + (Array.isArray(list) ? list.length : 0), 0);
          result = { ...result, result: { ...result.result, columns,
            totalCount: returnedCount, returnedCount } };
        }

        const confirmationInterrupted = !success && result && result.error &&
          ['confirmation_required', 'confirmation_cancelled', 'confirmation_expired',
            'confirmation_mismatch', 'confirmation_unavailable'].includes(result.error.code);
        emit('needle:assistant-tool-result', {
          index, total: pendingCalls.length,
          tool: result && typeof result.tool === 'string' ? result.tool : tool,
          state: success ? 'succeeded' : 'failed', result, normalization,
          requestText, originalCall: item.originalIndex, expansion: item.expansion
        });
        index++;
        if (confirmationInterrupted) {
          interrupted = true;
          skipped = pendingCalls.length - index;
          break;
        }
      }

      activeCall = null;
      const summary = {
        total: pendingCalls.length, succeeded, failed, needsClarification
      };
      if (skipped > 0 || interrupted) {
        summary.skipped = skipped;
        summary.interrupted = interrupted;
      }
      emit('needle:assistant-tool-summary', summary);
      return summary;
    }
    async function processMessage(text) {
      if (disposed) return;
      emit('needle:assistant-status', { message: 'Preparing assistant…', loading: true });
      try {
        const active = ensureClient();
        await initialize();
        if (disposed) return;
        emit('needle:assistant-status', { message: 'Thinking…', loading: true });
        const result = await active.complete(text);
        if (disposed) return;
        const raw = typeof result.raw === 'string' ? result.raw : '';
        emit('needle:assistant-completion', { raw, result });
        emit('needle:assistant-response', { text: raw, raw, result });
        const summary = await dispatchCalls(result.calls, text);
        if (disposed) return;
        emit('needle:assistant-status', { message: summary.needsClarification ? 'Needs clarification' :
          summary.failed ? 'Completed with tool errors' : 'Ready', loading: false });
      } catch (error) {
        if (disposed) return;
        if (error && typeof error.raw === 'string') {
          emit('needle:assistant-completion', { raw: error.raw, error });
          emit('needle:assistant-response', { text: error.raw, raw: error.raw, error });
        }
        emit('needle:assistant-error', { message: error && error.message ? error.message :
          'The assistant could not complete that request.', code: error && error.code ? error.code : 'inference', recoverable: true });
      }
    }
    function handleSubmit(event) {
      const text = event && event.detail && event.detail.text;
      if (typeof text !== 'string' || !text.trim() || disposed) return;
      queue = queue.then(() => processMessage(text)).catch((error) => {
        if (!disposed) emit('needle:assistant-error', { message: error && error.message ? error.message :
          'Assistant request failed.', code: error && error.code ? error.code : 'inference', recoverable: true });
      });
    }
    root.addEventListener('needle:assistant-submit', handleSubmit);
    root.addEventListener('needle:assistant-confirmation', handleConfirmation);
    return Object.freeze({
      initialize, submit: (text) => handleSubmit({ detail: { text } }),
      dispose() {
        if (disposed) return;
        disposed = true;
        root.removeEventListener('needle:assistant-submit', handleSubmit);
        root.removeEventListener('needle:assistant-confirmation', handleConfirmation);
        if (client) client.terminate();
      },
      getClient: () => client, getQueue: () => queue
    });
  }
  return Object.freeze({ MODEL_MANIFEST, TOOL_SCHEMA, formatProgress, createAssistantController });
});
