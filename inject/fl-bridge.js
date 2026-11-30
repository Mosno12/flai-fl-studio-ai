/* FLAI bridge: runs inside FL Studio's WebView2 page.
 * Contract: docs/CONTRACTS.md ("Injected bridge"). Classic IIFE, idempotent:
 * a second injection returns without touching live state.
 *
 * Host surface (FL provides): chrome.webview.hostObjects.script_handler (fallback
 * global script_handler) with settable runJson / MCPTools properties, and
 * flHelper.onRunJson / flHelper.onMCPTools callbacks pushed back by the host.
 * No network calls.
 */
(function () {
  'use strict';

  if (window.__flai && typeof window.__flai.call === 'function') return;

  var VERSION = 1;
  var CALL_TIMEOUT_MS = 35000;
  var CATALOG_TIMEOUT_MS = 10000;
  var CATALOG_MAX_AGE_MS = 60000;
  var nextId = 1;

  var inflight = null;
  var queue = [];

  var catalogCache = null;
  var catalogAt = 0;
  var catalogPending = false;
  var catalogTimer = null;
  var catalogWaiters = [];

  var subscribers = [];
  var lastState = null;
  var lastError = null;
  var ticker = null;

  // ─── Pure parsing helpers (exposed for unit tests) ───────────────────────

  function parseHostPayload(payload) {
    if (typeof payload === 'string') {
      var obj = null;
      try {
        obj = JSON.parse(payload);
      } catch (_e) {
        if (/"jsonrpc"\s*:\s*"2\.0"/.test(payload)) {
          var contentMatch = /"content"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"([\s\S]*?)"\s*\}\s*\]/.exec(payload);
          if (contentMatch) {
            var errMatch = /"isError"\s*:\s*(true|false)/.exec(payload);
            var idMatch = /"id"\s*:\s*"?([^",\s}]+)"?/.exec(payload);
            return {
              kind: 'result',
              result: {
                content: [{ type: 'text', text: contentMatch[1] }],
                isError: !!(errMatch && errMatch[1] === 'true')
              },
              id: idMatch ? idMatch[1] : undefined
            };
          }
        }
        return { kind: 'raw', text: payload };
      }
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if ('error' in obj) return { kind: 'error', error: obj.error, id: obj.id };
        if ('result' in obj) return { kind: 'result', result: obj.result, id: obj.id };
      }
      return { kind: 'raw', text: payload };
    }
    if (payload && typeof payload === 'object') {
      if ('error' in payload) return { kind: 'error', error: payload.error, id: payload.id };
      if ('result' in payload) return { kind: 'result', result: payload.result, id: payload.id };
    }
    return { kind: 'raw', text: payload === null || payload === undefined ? '' : String(payload) };
  }

  function errorText(err) {
    if (err === null || err === undefined) return '';
    if (typeof err === 'string') return err;
    if (typeof err.message === 'string') return err.message;
    try {
      return JSON.stringify(err);
    } catch (_e) {
      return String(err);
    }
  }

  function resultText(result) {
    if (result === null || result === undefined) return '';
    if (typeof result === 'string') return result;
    if (Array.isArray(result.content)) {
      var parts = [];
      for (var i = 0; i < result.content.length; i += 1) {
        var part = result.content[i];
        if (typeof part === 'string') parts.push(part);
        else if (part && typeof part.text === 'string') parts.push(part.text);
      }
      return parts.join('\n');
    }
    if (typeof result.text === 'string') return result.text;
    try {
      return JSON.stringify(result);
    } catch (_e) {
      return String(result);
    }
  }

  // Any host payload -> ToolResult. Never throws.
  function parseToolResult(payload) {
    var env = parseHostPayload(payload);
    if (env.kind === 'error') {
      return { ok: false, text: errorText(env.error), isError: true };
    }
    if (env.kind === 'raw') {
      return { ok: true, text: env.text, isError: false };
    }
    var isError = !!(env.result && typeof env.result === 'object' && env.result.isError === true);
    return { ok: !isError, text: resultText(env.result), isError: isError };
  }

  // Host catalog payload -> ToolDescriptor[]. Throws on malformed input.
  function parseCatalogPayload(payload) {
    var value = payload;
    if (typeof value === 'string') value = JSON.parse(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if ('result' in value) value = value.result;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.tools)) {
      value = value.tools;
    }
    if (value && typeof value === 'object' && Array.isArray(value.content)) {
      var text = '';
      for (var i = 0; i < value.content.length; i += 1) {
        var part = value.content[i];
        if (part && typeof part.text === 'string') text += part.text;
      }
      if (text) value = JSON.parse(text);
    }
    if (!Array.isArray(value)) throw new Error('catalog: expected an array');
    var out = [];
    for (var j = 0; j < value.length; j += 1) {
      var tool = value[j];
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      out.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {}
      });
    }
    return out;
  }

  // ─── Host access ─────────────────────────────────────────────────────────

  function getHost() {
    try {
      var chrome = window.chrome;
      var objects = chrome && chrome.webview && chrome.webview.hostObjects;
      if (objects && objects.script_handler) return objects.script_handler;
    } catch (_e) {
      /* async proxy can throw while the host is away */
    }
    try {
      if (typeof window.script_handler === 'object' && window.script_handler) return window.script_handler;
    } catch (_e) {
      /* ignore */
    }
    try {
      if (typeof script_handler === 'object' && script_handler) return script_handler;
    } catch (_e) {
      /* ignore */
    }
    return null;
  }

  function getConfig() {
    var cfg = window.__FLAI_CFG;
    return cfg && typeof cfg === 'object' ? cfg : {};
  }

  // ─── Status ──────────────────────────────────────────────────────────────

  function computeStatus() {
    var cfg = getConfig();
    var status = { state: 'down', catalogCount: catalogCache ? catalogCache.length : 0 };
    if (typeof cfg.flVersion === 'string') status.flVersion = cfg.flVersion;
    if (typeof cfg.tempo === 'number') status.tempo = cfg.tempo;
    if (typeof cfg.project === 'string') status.project = cfg.project;
    if (lastError) status.lastError = lastError;
    var host = getHost();
    if (!host) return status;
    if (inflight) status.state = 'busy';
    else if (catalogCache && Date.now() - catalogAt < CATALOG_MAX_AGE_MS) status.state = 'ready';
    else status.state = 'connecting';
    return status;
  }

  function status() {
    try {
      return computeStatus();
    } catch (e) {
      return { state: 'down', catalogCount: 0, lastError: errorText(e) };
    }
  }

  function emit() {
    var current;
    try {
      current = computeStatus();
    } catch (_e) {
      return;
    }
    if (current.state === lastState) return;
    lastState = current.state;
    var snapshot = subscribers.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](current);
      } catch (_e) {
        /* subscriber errors never reach the bridge */
      }
    }
  }

  function subscribe(callback) {
    if (typeof callback !== 'function') return function () {};
    subscribers.push(callback);
    try {
      callback(status());
    } catch (_e) {
      /* ignore */
    }
    return function unsubscribe() {
      var index = subscribers.indexOf(callback);
      if (index >= 0) subscribers.splice(index, 1);
    };
  }

  function tick() {
    try {
      emit();
    } finally {
      ticker = setTimeout(tick, 2000);
    }
  }

  // ─── Single-flight call queue ────────────────────────────────────────────

  function finishCurrent() {
    if (inflight) clearTimeout(inflight.timer);
    inflight = null;
  }

  function failCurrent(error) {
    var current = inflight;
    if (!current) return;
    finishCurrent();
    lastError = errorText(error);
    current.reject(error);
    emit();
    pump();
  }

  function pump() {
    if (inflight || queue.length === 0) return;
    var host = getHost();
    if (!host) {
      var pending = queue.shift();
      pending.reject(new Error('FL Studio script handler unavailable'));
      pump();
      return;
    }

    var request = queue.shift();
    var current = {
      id: request.id,
      name: request.name,
      resolve: request.resolve,
      reject: request.reject,
      timer: null
    };
    inflight = current;
    current.timer = setTimeout(function () {
      if (inflight !== current) return;
      failCurrent(new Error('FL Studio call timed out after ' + request.timeoutMs + 'ms'));
    }, request.timeoutMs);

    var envelope = {
      jsonrpc: '2.0',
      id: request.id,
      method: 'tools/call',
      params: { name: request.name, arguments: request.arguments }
    };
    try {
      host.runJson = JSON.stringify(envelope);
    } catch (e) {
      failCurrent(e);
    }
    emit();
  }

  function call(name, args, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (typeof name !== 'string' || !name) {
        reject(new Error('call: tool name required'));
        return;
      }
      var limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : CALL_TIMEOUT_MS;
      queue.push({
        id: nextId += 1,
        name: name,
        arguments: args && typeof args === 'object' ? args : {},
        timeoutMs: limit,
        resolve: resolve,
        reject: reject
      });
      pump();
    });
  }

  // Host reply. FL is serialized and does not echo an id, so the reply belongs
  // to the in-flight call; an explicit foreign id (late reply) is ignored.
  function onRunJson(payload) {
    var current = inflight;
    if (!current) return;
    var env = parseHostPayload(payload);
    if (env.id !== undefined && env.id !== null && String(env.id) !== String(current.id)) return;
    finishCurrent();
    var result = parseToolResult(payload);
    lastError = result.isError ? 'tool reported isError' : null;
    current.resolve(result);
    emit();
    pump();
  }

  // ─── Catalog ─────────────────────────────────────────────────────────────

  function settleCatalog(error, tools) {
    if (catalogTimer) clearTimeout(catalogTimer);
    catalogTimer = null;
    catalogPending = false;
    var waiters = catalogWaiters;
    catalogWaiters = [];
    for (var i = 0; i < waiters.length; i += 1) {
      if (error) waiters[i].reject(error);
      else waiters[i].resolve(tools.slice());
    }
    emit();
  }

  function onMCPTools(payload) {
    var tools;
    try {
      tools = parseCatalogPayload(payload);
    } catch (e) {
      lastError = 'catalog parse failed';
      settleCatalog(new Error('catalog: invalid payload'), null);
      return;
    }
    catalogCache = tools;
    catalogAt = Date.now();
    lastError = null;
    settleCatalog(null, tools);
  }

  function requestCatalog(timeoutMs) {
    var host = getHost();
    if (!host) {
      settleCatalog(new Error('FL Studio script handler unavailable'), null);
      return;
    }
    catalogPending = true;
    catalogTimer = setTimeout(function () {
      catalogPending = false;
      catalogTimer = null;
      lastError = 'catalog timed out';
      var waiters = catalogWaiters;
      catalogWaiters = [];
      for (var i = 0; i < waiters.length; i += 1) waiters[i].reject(new Error('catalog timed out'));
      emit();
    }, timeoutMs);
    try {
      host.MCPTools = '1';
    } catch (e) {
      settleCatalog(e, null);
    }
  }

  function catalog(timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (catalogCache && Date.now() - catalogAt < CATALOG_MAX_AGE_MS) {
        resolve(catalogCache.slice());
        return;
      }
      catalogWaiters.push({ resolve: resolve, reject: reject });
      if (catalogPending) return;
      var limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : CATALOG_TIMEOUT_MS;
      requestCatalog(limit);
    });
  }

  // ─── Wiring ──────────────────────────────────────────────────────────────

  window.flHelper = window.flHelper || {};
  window.flHelper.onRunJson = onRunJson;
  window.flHelper.onMCPTools = onMCPTools;

  window.__flai = {
    version: VERSION,
    call: call,
    catalog: catalog,
    status: status,
    subscribe: subscribe
  };
  window.__flaiInternals = Object.freeze({
    parseHostPayload: parseHostPayload,
    parseToolResult: parseToolResult,
    parseCatalogPayload: parseCatalogPayload
  });

  try {
    lastState = computeStatus().state;
  } catch (_e) {
    lastState = null;
  }
  ticker = setTimeout(tick, 2000);
})();
