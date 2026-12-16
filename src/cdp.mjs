import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  applySpeedOverride,
  extractThreadId,
  getDefaultDbPath,
  readUiPayload,
  StatsStore,
} from './stats.mjs';

export const DEFAULT_INJECT_SOURCE_PATH = fileURLToPath(new URL('./ui-inject.js', import.meta.url));

export const LOCATION_EXPRESSION =
  '(() => typeof window.__T3_STATS_PROBE__ === "function" ? window.__T3_STATS_PROBE__() : ({ pathname: String(location.pathname || ""), href: String(location.href || ""), hash: String(location.hash || ""), hasInject: typeof window.__T3_STATS_UPDATE__ === "function", hosts: [] }))()';

export function loadInjectSource(filePath = DEFAULT_INJECT_SOURCE_PATH) {
  const source = readFileSync(filePath, 'utf8');
  if (!source.trim()) throw new Error(`Inject source is empty: ${filePath}`);
  return source;
}

export function buildAddScriptParams(source) {
  return { source: String(source ?? '') };
}

export function buildInjectEvaluation(source) {
  return {
    expression: String(source ?? ''),
    returnByValue: true,
    awaitPromise: false,
  };
}

export function buildLocationEvaluation() {
  return {
    expression: LOCATION_EXPRESSION,
    returnByValue: true,
    awaitPromise: false,
  };
}

function safeJsonForScript(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildStatsExpression(payload) {
  return `window.__T3_STATS_UPDATE__(${safeJsonForScript(payload)});`;
}

export function buildStatsEvaluation(payload) {
  return {
    expression: buildStatsExpression(payload),
    returnByValue: true,
    awaitPromise: false,
  };
}

/**
 * Resolve a thread id from the object returned by LOCATION_EXPRESSION (or any
 * `{ pathname, href, hash }` object).
 */
export function resolveThreadIdFromLocation(info) {
  if (!info || typeof info !== 'object') return null;
  const pathname = typeof info.pathname === 'string' ? info.pathname : '';
  const href = typeof info.href === 'string' ? info.href : '';
  const hash = typeof info.hash === 'string' ? info.hash : '';
  return (
    extractThreadId(pathname) ??
    extractThreadId(href) ??
    extractThreadId(hash) ??
    null
  );
}

export function debugBaseUrl(port) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new Error(`Invalid DevTools port: ${String(port)}`);
  }
  return `http://127.0.0.1:${numericPort}`;
}

export function isAllowedTargetUrl(url, { allowLocalDevUrls = false } = {}) {
  if (typeof url !== 'string' || !url.trim()) return false;
  const trimmed = url.trim();
  if (/^devtools:\/\//i.test(trimmed)) return false;
  if (/^t3code:\/\/app(?:\/|$|\?|#)/i.test(trimmed)) return true;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost):3773(?:\/|$|\?|#)/i.test(trimmed)) return true;
  if (allowLocalDevUrls) {
    return /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$|\?|#)|file:\/\/\/)/i.test(
      trimmed,
    );
  }
  return false;
}

export function isAllowedWsUrl(wsUrl, expectedPort = null) {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(wsUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
  if (expectedPort !== null && expectedPort !== undefined) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port !== Number(expectedPort)) return false;
  }
  return true;
}

export function selectPageTargets(targets, options = {}) {
  if (!Array.isArray(targets)) return [];
  const seenIds = new Set();
  const seenWsUrls = new Set();
  const selected = [];
  for (const target of targets) {
    if (!target || typeof target !== 'object') continue;
    if (target.type !== 'page') continue;
    if (typeof target.webSocketDebuggerUrl !== 'string') continue;
    if (!isAllowedWsUrl(target.webSocketDebuggerUrl, options.port ?? null)) continue;
    const url = typeof target.url === 'string' ? target.url : '';
    if (!isAllowedTargetUrl(url, options)) continue;
    const wsKey = target.webSocketDebuggerUrl.toLowerCase();
    const idKey = target.id ? String(target.id) : null;
    if (seenWsUrls.has(wsKey)) continue;
    if (idKey && seenIds.has(idKey)) continue;
    seenWsUrls.add(wsKey);
    if (idKey) seenIds.add(idKey);
    selected.push(target);
  }
  return selected;
}

function cdpExceptionMessage(result) {
  const details = result?.exceptionDetails;
  if (!details) return null;
  return (
    details.exception?.description ||
    details.exception?.value ||
    details.text ||
    'Unknown Runtime.evaluate exception'
  );
}

function normalizeMessageData(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return null;
}

class CdpSession {
  constructor(target, options) {
    this.target = target;
    this.key = target.id ? String(target.id) : String(target.webSocketDebuggerUrl);
    this.wsUrl = target.webSocketDebuggerUrl;
    this.WebSocketImpl = options.WebSocketImpl;
    this.injectSource = options.injectSource;
    this.openTimeoutMs = options.openTimeoutMs;
    this.commandTimeoutMs = options.commandTimeoutMs;
    this.onClose = options.onClose;
    this.log = options.log;

    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.opened = false;
    this.lastThreadId = undefined;
    this.lastUrlThreadId = undefined;
    this.staleFiberThreadId = null;
    this.lastHostSignature = undefined;
    this.lastPushAt = 0;
    this.liveSpeedSample = null;
    this.liveSpeedSamples = new Map();
    this._updating = false;
  }

  async connect() {
    const WS = this.WebSocketImpl;
    if (typeof WS !== 'function') throw new Error('WebSocket implementation is unavailable');
    const ws = new WS(this.wsUrl);
    this.ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          // Ignore close errors while timing out.
        }
        reject(new Error('Timed out opening CDP WebSocket'));
      }, this.openTimeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onCloseBeforeOpen);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('CDP WebSocket connection failed'));
      };
      const onCloseBeforeOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('CDP WebSocket closed before opening'));
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onCloseBeforeOpen);
    });

    if (this.closed) throw new Error('CDP session closed while connecting');
    this.opened = true;
    ws.addEventListener('message', (event) => this._handleMessage(event?.data));
    ws.addEventListener('close', () => this._handleSocketClose());
    ws.addEventListener('error', () => {
      // A close event follows socket errors; nothing else to do here.
    });

    await this.send('Page.enable');
    await this.send('Page.addScriptToEvaluateOnNewDocument', buildAddScriptParams(this.injectSource));
    await this.injectNow();
  }

  _handleMessage(rawData) {
    const text = normalizeMessageData(rawData);
    if (text === null) {
      if (rawData && typeof rawData.text === 'function') {
        rawData
          .text()
          .then((value) => this._handleMessage(value))
          .catch(() => {});
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.id === undefined || message.id === null) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const code = message.error.code !== undefined ? ` (${message.error.code})` : '';
      const error = new Error(`${pending.method} failed${code}: ${message.error.message || 'CDP error'}`);
      error.cdpCode = message.error.code;
      pending.reject(error);
    } else {
      pending.resolve(message.result ?? {});
    }
  }

  _rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  _handleSocketClose() {
    if (this.closed) return;
    this.closed = true;
    this.opened = false;
    this._rejectPending(new Error('CDP WebSocket closed'));
    try {
      this.onClose?.(this);
    } catch {
      // Ignore callback errors.
    }
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || !this.opened) {
      return Promise.reject(new Error('CDP session is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async injectNow() {
    const result = await this.send('Runtime.evaluate', buildInjectEvaluation(this.injectSource));
    const exception = cdpExceptionMessage(result);
    if (exception) throw new Error(`Inject script failed: ${exception}`);
  }

  async getLocation(isAllowedUrl = null) {
    const result = await this.send('Runtime.evaluate', buildLocationEvaluation());
    const exception = cdpExceptionMessage(result);
    if (exception) throw new Error(`Location probe failed: ${exception}`);
    const value = result?.result?.value;
    if (!value || typeof value !== 'object') {
      throw new Error('Unexpected location probe result');
    }
    // L7: Verify the current URL is still allowed BEFORE re-injecting.
    if (
      typeof isAllowedUrl === 'function' &&
      typeof value.href === 'string' &&
      value.href.trim() !== '' &&
      !isAllowedUrl(value.href)
    ) {
      return value;
    }
    if (!value.hasInject) {
      await this.injectNow();
    }
    return value;
  }

  async push(payload) {
    const result = await this.send('Runtime.evaluate', buildStatsEvaluation(payload));
    const exception = cdpExceptionMessage(result);
    if (exception) throw new Error(`Stats update failed: ${exception}`);
  }

  close(reason = 'CDP session closed') {
    if (this.closed) return;
    this.closed = true;
    this.opened = false;
    this._rejectPending(new Error(reason));
    try {
      this.ws?.close();
    } catch {
      // Ignore socket close errors.
    }
    try {
      this.onClose?.(this);
    } catch {
      // Ignore callback errors.
    }
  }
}

/**
 * Watches T3 Code's Chromium DevTools endpoint, injects `ui-inject.js` into
 * every page target (main window, popouts, reloaded windows), extracts the
 * active thread id from the renderer and pushes aggregated stats.
 */
export class CdpBridge {
  constructor({
    port,
    dbPath = getDefaultDbPath(),
    injectSource = loadInjectSource(),
    store = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    intervalMs = 300,
    statsIntervalMs = 300,
    fetchTimeoutMs = 1500,
    openTimeoutMs = 4000,
    commandTimeoutMs = 3000,
    allowLocalDevUrls = false,
    now = () => Date.now(),
    log = () => {},
    onStatus = null,
  } = {}) {
    this.baseUrl = debugBaseUrl(port);
    this.port = Number(port);
    this.dbPath = dbPath;
    this.allowLocalDevUrls = Boolean(allowLocalDevUrls);
    this.injectSource = this.allowLocalDevUrls
      ? `window.__T3_STATS_ALLOW_DEV__ = true;\n${injectSource}`
      : injectSource;
    this._ownsStore = !store;
    this.store = store ?? new StatsStore({ dbPath });
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.intervalMs = Math.max(50, Number(intervalMs) || 300);
    this.statsIntervalMs = Math.max(0, Number(statsIntervalMs) || 0);
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.openTimeoutMs = openTimeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.now = now;
    this.log = typeof log === 'function' ? log : () => {};
    this.onStatus = onStatus;

    this.sessions = new Map();
    this._connecting = new Set();
    this.tickBudgetMs = Math.min(this.commandTimeoutMs, Math.max(250, this.intervalMs));
    this._timer = null;
    this._stopped = false;
    this._running = false;
    this._tickInFlight = false;
    this._pollPromise = null;
    this._status = 'idle';
    this._warnTimes = new Map();
  }

  start() {
    if (this._running) return;
    this._stopped = false;
    this._running = true;
    this._loop();
  }

  async _loop() {
    if (this._stopped) return;
    try {
      await this.pollOnce();
    } catch (error) {
      this._warnThrottled('loop', `CDP bridge loop error: ${error?.message ?? error}`);
    }
    if (this._stopped) return;
    const delayMs = this._status === 'connected' ? this.intervalMs : Math.min(this.intervalMs, 120);
    this._timer = setTimeout(() => {
      this._timer = null;
      this._loop();
    }, delayMs);
  }

  async stop() {
    this._stopped = true;
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const sessions = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.allSettled(
      sessions.map(async (session) => {
        if (!session.closed && session.opened) {
          try {
            let cleanupTimer = null;
            await Promise.race([
              session
                .send('Runtime.evaluate', {
                  expression:
                    'if (typeof window.__T3_STATS_CLEANUP__ === "function") window.__T3_STATS_CLEANUP__();',
                  returnByValue: true,
                  awaitPromise: false,
                })
                .catch(() => {}),
              new Promise((resolve) => {
                cleanupTimer = setTimeout(resolve, 400);
              }),
            ]);
            if (cleanupTimer) clearTimeout(cleanupTimer);
          } catch {
            // Best-effort cleanup; ignore errors while stopping.
          }
        }
        try {
          session.close('CDP bridge stopped');
        } catch {
          // Ignore close errors.
        }
      }),
    );
    if (this._ownsStore) this.store.close();
  }

  _setStatus(status, message) {
    if (this._status === status) return;
    this._status = status;
    try {
      if (message) this.log(message);
      this.onStatus?.(status, message);
    } catch {
      // Logging callbacks must never break the bridge.
    }
  }

  _warnThrottled(key, message, intervalMs = 15000) {
    const current = this.now();
    const last = this._warnTimes.get(key);
    if (last !== undefined && current - last < intervalMs) return;
    this._warnTimes.set(key, current);
    try {
      this.log(message);
    } catch {
      // Ignore logging failures.
    }
  }

  async _fetchTargets() {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is unavailable in this Node.js runtime');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/json`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        throw new Error(`HTTP ${response?.status ?? 'error'}`);
      }
      const body = await response.json();
      if (!Array.isArray(body)) throw new Error('DevTools /json did not return an array');
      return body;
    } finally {
      clearTimeout(timeout);
    }
  }

  async _syncTargets(targets) {
    const wanted = new Map();
    for (const target of selectPageTargets(targets, {
      allowLocalDevUrls: this.allowLocalDevUrls,
      port: this.port,
    })) {
      const key = target.id ? String(target.id) : String(target.webSocketDebuggerUrl);
      wanted.set(key, target);
    }

    for (const [key, session] of Array.from(this.sessions.entries())) {
      const target = wanted.get(key);
      if (!target || target.webSocketDebuggerUrl !== session.wsUrl) {
        this.sessions.delete(key);
        session.close('Target closed or navigated to a new debugging target');
      }
    }

    const connectJobs = [];
    for (const [key, target] of wanted) {
      if (this.sessions.has(key) || this._connecting.has(key)) continue;
      connectJobs.push(this._connectTarget(key, target));
    }
    if (connectJobs.length > 0) {
      let budgetTimer = null;
      await Promise.race([
        Promise.allSettled(connectJobs),
        new Promise((resolve) => {
          budgetTimer = setTimeout(resolve, this.tickBudgetMs);
        }),
      ]);
      if (budgetTimer) clearTimeout(budgetTimer);
    }
  }

  async _connectTarget(key, target) {
    this._connecting.add(key);
    const session = new CdpSession(target, {
      WebSocketImpl: this.WebSocketImpl,
      injectSource: this.injectSource,
      openTimeoutMs: this.openTimeoutMs,
      commandTimeoutMs: this.commandTimeoutMs,
      log: this.log,
      onClose: (closedSession) => {
        if (this.sessions.get(key) === closedSession) this.sessions.delete(key);
      },
    });
    this.sessions.set(key, session);
    try {
      await session.connect();
      this.log(
        `[cdp] attached to page target ${session.key} (${target.url || 'about:blank'})`,
      );
    } catch (error) {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      session.close('CDP connect failed');
      this._warnThrottled(
        `connect:${key}`,
        `[cdp] failed to attach to target ${key}: ${error?.message ?? error}`,
      );
    } finally {
      this._connecting.delete(key);
    }
  }

  async _updateSession(session) {
    if (session._updating || session.closed || !session.opened || this._stopped) return;
    session._updating = true;
    try {
      await this._updateSessionBody(session);
    } finally {
      session._updating = false;
    }
  }

  async _updateSessionBody(session) {
    if (session.closed || this._stopped) return;
    let info;
    try {
      info = await session.getLocation((href) =>
        isAllowedTargetUrl(href, { allowLocalDevUrls: this.allowLocalDevUrls }),
      );
    } catch (error) {
      this._warnThrottled(
        `location:${session.key}`,
        `[cdp] location probe failed on ${session.key}: ${error?.message ?? error}`,
      );
      return;
    }
    if (session.closed || this._stopped) return;

    // L4: Re-verify current page URL after navigation so disallowed origins never receive pushes.
    if (
      typeof info.href === 'string' &&
      info.href.trim() !== '' &&
      !isAllowedTargetUrl(info.href, { allowLocalDevUrls: this.allowLocalDevUrls })
    ) {
      this.sessions.delete(session.key);
      session.close('Navigated to a disallowed URL');
      return;
    }

    const urlThreadId = resolveThreadIdFromLocation(info);
    const nowMs = this.now();
    const rawHosts = Array.isArray(info.hosts) ? info.hosts : [];
    const validHosts = rawHosts.filter(
      (item) => item && typeof item === 'object' && typeof item.hostId === 'string' && item.hostId,
    );

    if (validHosts.length > 0) {
      if (
        urlThreadId &&
        session.lastUrlThreadId !== undefined &&
        session.lastUrlThreadId !== urlThreadId
      ) {
        // Remember the previous URL's threadId so a stale Fiber on a reused
        // composer host is ignored across multiple ticks until Fiber updates.
        session.staleFiberThreadId = session.lastUrlThreadId;
      }
      let anyHostMatchedStale = false;
      let urlClaimed = false;
      const resolvedEntries = validHosts.map((item, idx) => {
        const hostThreadId =
          typeof item.threadId === 'string' && item.threadId.trim() !== ''
            ? item.threadId.trim()
            : null;
        // M4: Apply staleFiberThreadId guard in BOTH single-host and multi-host layouts.
        if (
          urlThreadId &&
          session.staleFiberThreadId &&
          hostThreadId === session.staleFiberThreadId &&
          !urlClaimed
        ) {
          anyHostMatchedStale = true;
          urlClaimed = true;
          return { hostId: item.hostId, threadId: urlThreadId };
        }
        if (hostThreadId) {
          if (hostThreadId === urlThreadId) urlClaimed = true;
          return { hostId: item.hostId, threadId: hostThreadId };
        }
        // M4: Only fall back to urlThreadId for the primary (first) host when
        // threadId is unknown; leave secondary unknown hosts null instead of
        // duplicating the main thread's stats onto a subagent composer.
        if (idx === 0 && urlThreadId && !urlClaimed) {
          urlClaimed = true;
          return { hostId: item.hostId, threadId: urlThreadId };
        }
        return { hostId: item.hostId, threadId: null };
      });
      if (!anyHostMatchedStale) {
        session.staleFiberThreadId = null;
      }
      const hostSignature = resolvedEntries
        .map((entry) => `${entry.hostId}:${entry.threadId ?? ''}`)
        .join('|');
      const changed = session.lastHostSignature !== hostSignature;
      if (!changed && nowMs - session.lastPushAt < this.statsIntervalMs) return;

      const byHost = {};
      const activeHostIds = new Set();
      let anyUnavailable = null;
      for (const entry of resolvedEntries) {
        activeHostIds.add(entry.hostId);
        if (!entry.threadId) {
          byHost[entry.hostId] = { visible: false, threadId: null };
          session.liveSpeedSamples.delete(entry.hostId);
          continue;
        }
        const basePayload = readUiPayload({
          store: this.store,
          threadId: entry.threadId,
          now: nowMs,
        });
        const payload = this._applyLiveSpeed(
          session,
          entry.threadId,
          basePayload,
          nowMs,
          entry.hostId,
        );
        byHost[entry.hostId] = payload;
        if (payload.available === false && !anyUnavailable) {
          anyUnavailable = String(payload.title || '').split('\n').pop();
        }
      }
      for (const key of Array.from(session.liveSpeedSamples.keys())) {
        if (!activeHostIds.has(key)) session.liveSpeedSamples.delete(key);
      }

      try {
        await session.push({ multi: true, byHost });
        session.lastHostSignature = hostSignature;
        session.lastThreadId = urlThreadId;
        session.lastUrlThreadId = urlThreadId;
        session.lastPushAt = nowMs;
        if (anyUnavailable) {
          this._warnThrottled('stats', `[cdp] stats unavailable: ${anyUnavailable}`);
        }
      } catch (error) {
        this._warnThrottled(
          `push:${session.key}`,
          `[cdp] failed to push stats to ${session.key}: ${error?.message ?? error}`,
        );
      }
      return;
    }

    const threadId = urlThreadId;
    if (!threadId) {
      if (session.lastThreadId !== null) {
        try {
          await session.push({ visible: false, threadId: null });
          session.lastThreadId = null;
          session.lastHostSignature = '';
          session.lastPushAt = nowMs;
        } catch (error) {
          this._warnThrottled(
            `push-hidden:${session.key}`,
            `[cdp] failed to hide stats bar on ${session.key}: ${error?.message ?? error}`,
          );
        }
      }
      return;
    }

    const threadChanged = session.lastThreadId !== threadId;
    if (!threadChanged && nowMs - session.lastPushAt < this.statsIntervalMs) return;

    const basePayload = readUiPayload({ store: this.store, threadId, now: nowMs });
    const payload = this._applyLiveSpeed(session, threadId, basePayload, nowMs);
    try {
      await session.push(payload);
      session.lastThreadId = threadId;
      session.lastHostSignature = '';
      session.lastPushAt = nowMs;
      if (payload.available === false) {
        const lastLine = String(payload.title || '').split('\n').pop();
        this._warnThrottled('stats', `[cdp] stats unavailable: ${lastLine}`);
      }
    } catch (error) {
      this._warnThrottled(
        `push:${session.key}`,
        `[cdp] failed to push stats to ${session.key}: ${error?.message ?? error}`,
      );
    }
  }

  /**
   * For a running turn, prefer a measured streaming increment (delta output
   * tokens / delta time between pushes). If nothing new was produced since the
   * previous sample, fall back to the previous completed turn's speed. The
   * aggregated running average is only used by stats.mjs directly; here it is
   * replaced so long tool-call pauses do not decay the displayed speed to ~0.
   */
  _applyLiveSpeed(session, threadId, payload, nowMs, sampleKey = null) {
    const getPrev = () =>
      sampleKey ? session.liveSpeedSamples.get(sampleKey) ?? null : session.liveSpeedSample;
    const setPrev = (sample) => {
      if (sampleKey) {
        if (sample) session.liveSpeedSamples.set(sampleKey, sample);
        else session.liveSpeedSamples.delete(sampleKey);
      } else {
        session.liveSpeedSample = sample;
      }
    };

    const running =
      payload &&
      payload.available !== false &&
      payload.isRunning &&
      payload.raw?.speedSource === 'running';
    if (!running) {
      setPrev(null);
      return payload;
    }

    const tokens = Number(payload.raw?.speedTokens);
    if (payload.raw?.speedTokens === null || !Number.isFinite(tokens)) {
      setPrev(null);
      return payload;
    }

    const rawPrev = getPrev();
    const snapshotAt =
      typeof payload.raw?.speedSnapshotAt === 'string' ? payload.raw.speedSnapshotAt : null;
    const state =
      rawPrev && rawPrev.threadId === threadId
        ? rawPrev
        : { threadId, snapshotAt, history: [] };
    const fallbackRaw = payload.raw?.lastCompletedTokPerSec;
    const fallback =
      fallbackRaw !== null &&
      fallbackRaw !== undefined &&
      Number.isFinite(Number(fallbackRaw))
        ? Number(fallbackRaw)
        : null;

    // Keep a 3-second sliding window of (at, tokens) samples so live tok/s
    // stays responsive during reasoning/streaming without oscillating when
    // polling runs faster than DB snapshots. Reset on step snapshot boundary
    // (tokenUsage.updatedAt change) or single-poll bulk DB flushes.
    const WINDOW_MS = 3000;
    const BULK_FLUSH_TOKENS = 150;
    const MAX_LIVE_SPEED = 350;
    const history = Array.isArray(state.history) ? state.history.slice() : [];
    const lastSample = history.length > 0 ? history[history.length - 1] : null;
    const snapshotChanged =
      snapshotAt !== null && state.snapshotAt !== null && snapshotAt !== state.snapshotAt;
    const stepDelta = lastSample ? tokens - lastSample.tokens : 0;
    const stepDt = lastSample ? Math.max(0.1, (nowMs - lastSample.at) / 1000) : 0;
    const isBulkFlush =
      Boolean(lastSample) &&
      stepDelta >= BULK_FLUSH_TOKENS &&
      stepDelta / stepDt > MAX_LIVE_SPEED;
    if (!lastSample || tokens < lastSample.tokens || snapshotChanged || isBulkFlush) {
      history.length = 0;
      history.push({ tokens, at: nowMs });
    } else if (nowMs > lastSample.at || tokens !== lastSample.tokens) {
      history.push({ tokens, at: nowMs });
    }
    while (history.length > 2 && nowMs - history[0].at > WINDOW_MS) {
      history.shift();
    }

    let speed = null;
    let label = 'unavailable';

    // Compute rate across the sliding window whenever tokens grew over >=0.5s.
    if (history.length >= 2) {
      const oldest = history[0];
      const latest = history[history.length - 1];
      const deltaSeconds = (latest.at - oldest.at) / 1000;
      const deltaTokens = latest.tokens - oldest.tokens;
      if (deltaSeconds >= 0.5 && deltaTokens > 0) {
        speed = Math.min(MAX_LIVE_SPEED, deltaTokens / deltaSeconds);
        label = 'streaming increment';
      }
    }

    if (speed === null && fallback !== null) {
      speed = fallback;
      label = 'previous completed turn';
    }

    setPrev({ threadId, snapshotAt: snapshotAt ?? state.snapshotAt, history });
    return applySpeedOverride(payload, speed, label);
  }

  async pollOnce() {
    if (this._stopped) return;
    if (this._tickInFlight) return this._pollPromise;
    this._tickInFlight = true;
    this._pollPromise = (async () => {
      try {
        let targets;
        try {
          targets = await this._fetchTargets();
        } catch (error) {
          if (this._stopped) return;
          this._setStatus(
            'waiting',
            `[cdp] waiting for DevTools endpoint at ${this.baseUrl}/json (${error?.message ?? error})`,
          );
          return;
        }
        if (this._stopped) return;
        this._setStatus('connected', `[cdp] connected to DevTools endpoint at ${this.baseUrl}`);
        await this._syncTargets(targets);
        if (this._stopped) return;
        const updateJobs = Array.from(this.sessions.values()).map((session) =>
          this._updateSession(session),
        );
        if (updateJobs.length > 0) {
          let updateTimer = null;
          await Promise.race([
            Promise.allSettled(updateJobs),
            new Promise((resolve) => {
              updateTimer = setTimeout(resolve, this.tickBudgetMs);
            }),
          ]);
          if (updateTimer) clearTimeout(updateTimer);
        }
      } finally {
        this._tickInFlight = false;
        this._pollPromise = null;
      }
    })();
    return this._pollPromise;
  }
}
