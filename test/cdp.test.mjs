import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  buildAddScriptParams,
  buildInjectEvaluation,
  buildLocationEvaluation,
  buildStatsEvaluation,
  buildStatsExpression,
  CdpBridge,
  debugBaseUrl,
  DEFAULT_INJECT_SOURCE_PATH,
  loadInjectSource,
  LOCATION_EXPRESSION,
  resolveThreadIdFromLocation,
  selectPageTargets,
} from '../src/cdp.mjs';

class FakeWebSocket {
  static instances = [];
  static states = new Map();

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closedByClient = false;
    const state = FakeWebSocket.states.get(url);
    if (!state) throw new Error(`No fake WebSocket state for ${url}`);
    this.state = state;
    state.sockets.push(this);
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.closedByClient || this.readyState === 3) return;
      this.readyState = 1;
      this._emit('open', {});
    });
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  _emit(type, event) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }

  send(raw) {
    this.sent.push(raw);
    const message = JSON.parse(raw);
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      try {
        const result = this._handle(message);
        this._emit('message', { data: JSON.stringify({ id: message.id, result }) });
      } catch (error) {
        this._emit('message', {
          data: JSON.stringify({
            id: message.id,
            error: { code: -32000, message: error.message },
          }),
        });
      }
    });
  }

  _handle(message) {
    const state = this.state;
    if (message.method === 'Page.enable') {
      state.methods.push('Page.enable');
      return {};
    }
    if (message.method === 'Page.addScriptToEvaluateOnNewDocument') {
      state.addScriptCalls.push(message.params);
      state.injected = true;
      return { identifier: String(state.addScriptCalls.length) };
    }
    if (message.method === 'Runtime.evaluate') {
      const expression = message.params.expression;
      if (expression === state.injectSource) {
        state.injected = true;
        state.injectEvalCount += 1;
        return { result: { type: 'undefined' } };
      }
      if (expression === LOCATION_EXPRESSION) {
        return {
          result: {
            type: 'object',
            value: {
              pathname: state.pathname,
              href: state.href,
              hash: state.hash,
              hasInject: state.injected,
              hosts: state.hosts ?? [],
            },
          },
        };
      }
      const prefix = 'window.__T3_STATS_UPDATE__(';
      if (expression.startsWith(prefix) && expression.endsWith(');')) {
        const payload = JSON.parse(expression.slice(prefix.length, -2));
        state.pushes.push(payload);
        return { result: { type: 'undefined' } };
      }
      throw new Error(`Unexpected Runtime.evaluate expression: ${expression.slice(0, 80)}`);
    }
    return {};
  }

  close() {
    if (this.readyState === 3) return;
    this.closedByClient = true;
    this.readyState = 3;
    queueMicrotask(() => this._emit('close', {}));
  }

  simulateServerClose() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this._emit('close', {}));
  }
}

function makeState(injectSource, pathname, href) {
  return {
    injectSource,
    pathname,
    href,
    hash: '',
    injected: false,
    methods: [],
    addScriptCalls: [],
    injectEvalCount: 0,
    pushes: [],
    sockets: [],
  };
}

function makeStats(threadId, totalTokens) {
  return {
    available: true,
    resolvedThreadId: threadId,
    threadId,
    requestedThreadId: threadId,
    fallback: false,
    driver: 'opencode',
    provider: 'opencode',
    status: 'idle',
    isRunning: false,
    turnCount: 1,
    completedTurnCount: 1,
    runningTurnCount: 0,
    totals: {
      inputTokens: totalTokens,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens,
    },
    context: {
      usedTokens: totalTokens,
      maxTokens: 100000,
      percent: (totalTokens / 100000) * 100,
      source: 'turn',
      updatedAt: null,
    },
    cacheHitPercent: null,
    recentCacheHitPercent: null,
    tokPerSec: 1,
    speedSource: 'completed',
    speedDetails: null,
    lastUpdatedAt: null,
  };
}

test('inject source exists, parses as a classic script and has no external loading', () => {
  const source = loadInjectSource(DEFAULT_INJECT_SOURCE_PATH);
  assert.ok(source.length > 1000);
  assert.doesNotThrow(() => new vm.Script(source, { filename: 'ui-inject.js' }));
  assert.match(source, /window\.__T3_STATS_UPDATE__\s*=/);
  assert.ok(source.includes('data-t3-stats-bar'));
  assert.ok(source.includes('[data-chat-composer-form]'));
  assert.ok(source.includes('[data-slot="composer-shell"]'));
  assert.ok(source.includes('MutationObserver'));
  assert.ok(source.includes('createElementNS'));
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
});

test('CDP script builders generate valid evaluation payloads', () => {
  const source = 'window.__T3_STATS_UPDATE__ = () => {};';
  assert.deepEqual(buildAddScriptParams(source), { source });

  const injectEval = buildInjectEvaluation(source);
  assert.equal(injectEval.expression, source);
  assert.equal(injectEval.returnByValue, true);

  const locationEval = buildLocationEvaluation();
  assert.equal(locationEval.expression, LOCATION_EXPRESSION);
  assert.match(locationEval.expression, /location\.pathname/);
  assert.match(locationEval.expression, /location\.href/);
  assert.match(locationEval.expression, /__T3_STATS_UPDATE__/);

  const payload = {
    visible: true,
    title: 'Speed "42.5" \\ tok/s\nContext: (58%)\u2028line\u2029end',
    display: { speed: '42.5 tok/s', totalTokens: '142.3k tok' },
  };
  const expression = buildStatsExpression(payload);
  assert.ok(expression.startsWith('window.__T3_STATS_UPDATE__('));
  assert.ok(!expression.includes('\u2028'));
  assert.ok(!expression.includes('\u2029'));

  const received = [];
  const fakeWindow = { __T3_STATS_UPDATE__: (value) => received.push(value) };
  new Function('window', expression)(fakeWindow);
  assert.deepEqual(received, [payload]);

  const statsEval = buildStatsEvaluation(payload);
  assert.equal(statsEval.expression, expression);
  assert.equal(statsEval.returnByValue, true);
});

test('selectPageTargets filters non-page targets and devtools pages', () => {
  const targets = [
    { id: 'w1', type: 'page', url: 't3code://app/local/a', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/w1' },
    { id: 'w2', type: 'page', url: 't3code://app/local/b', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/w2' },
    { id: 'dup', type: 'page', url: 't3code://app/local/a', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/w1' },
    { id: 'sw', type: 'service_worker', url: 't3code://app/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/sw' },
    { id: 'devtools', type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/devtools' },
    { id: 'nows', type: 'page', url: 'about:blank' },
    { id: 'badws', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'not-a-ws-url' },
    null,
    'garbage',
  ];
  const selected = selectPageTargets(targets);
  assert.deepEqual(selected.map((target) => target.id), ['w1', 'w2']);
  assert.deepEqual(selectPageTargets(null), []);
});

test('debugBaseUrl validates ports', () => {
  assert.equal(debugBaseUrl(9222), 'http://127.0.0.1:9222');
  assert.equal(debugBaseUrl('3773'), 'http://127.0.0.1:3773');
  assert.throws(() => debugBaseUrl(0), /Invalid DevTools port/);
  assert.throws(() => debugBaseUrl(70000), /Invalid DevTools port/);
  assert.throws(() => debugBaseUrl('abc'), /Invalid DevTools port/);
});

test('CdpBridge injects, pushes per-window stats, hides on non-thread routes, and reconnects after reload', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsA = 'ws://127.0.0.1:9222/devtools/page/w1';
  const wsB = 'ws://127.0.0.1:9222/devtools/page/w2';
  const stateA = makeState(injectSource, '/local/thread-a', 't3code://app/local/thread-a');
  const stateB = makeState(injectSource, '/local/thread-b', 't3code://app/local/thread-b');
  FakeWebSocket.states.set(wsA, stateA);
  FakeWebSocket.states.set(wsB, stateB);

  const targetList = [
    { id: 'w1', type: 'page', url: 't3code://app/local/thread-a', webSocketDebuggerUrl: wsA },
    { id: 'w2', type: 'page', url: 't3code://app/local/thread-b', webSocketDebuggerUrl: wsB },
    { id: 'sw', type: 'service_worker', url: 't3code://app/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sw' },
  ];

  const fetchCalls = [];
  let fetchMode = 'fail';
  const fakeFetch = async (url, options) => {
    fetchCalls.push({ url, options });
    if (fetchMode === 'fail') throw new Error('connect ECONNREFUSED');
    return {
      ok: true,
      status: 200,
      json: async () => targetList.map((target) => ({ ...target })),
    };
  };

  const statsById = {
    'thread-a': makeStats('thread-a', 12300),
    'thread-b': makeStats('thread-b', 45600),
  };
  const fakeStore = {
    getThreadStats(threadId) {
      return statsById[threadId] ?? makeStats('thread-a', 0);
    },
    close() {},
  };

  const logs = [];
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const bridge = new CdpBridge({
    port: 9222,
    dbPath: 'unused.sqlite',
    injectSource,
    store: fakeStore,
    fetchImpl: fakeFetch,
    WebSocketImpl: FakeWebSocket,
    intervalMs: 100,
    statsIntervalMs: 60_000,
    now: () => nowMs,
    log: (line) => logs.push(line),
    openTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  // Startup: DevTools endpoint is not up yet; poll resolves quietly and logs once.
  await bridge.pollOnce();
  await bridge.pollOnce();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(logs.filter((line) => line.includes('waiting for DevTools endpoint')).length, 1);
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:9222/json');

  // Endpoint appears with two page windows.
  fetchMode = 'ok';
  await bridge.pollOnce();
  assert.equal(logs.filter((line) => line.includes('connected to DevTools endpoint')).length, 1);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(bridge.sessions.size, 2);

  for (const state of [stateA, stateB]) {
    assert.deepEqual(state.methods, ['Page.enable']);
    assert.equal(state.addScriptCalls.length, 1);
    assert.equal(state.addScriptCalls[0].source, injectSource);
    assert.equal(state.injectEvalCount, 1);
    assert.equal(state.pushes.length, 1);
  }
  assert.equal(stateA.pushes[0].threadId, 'thread-a');
  assert.equal(stateA.pushes[0].display.totalTokens, '12.3k tok');
  assert.equal(stateB.pushes[0].threadId, 'thread-b');
  assert.equal(stateB.pushes[0].display.totalTokens, '45.6k tok');

  // Next poll within statsIntervalMs: unchanged windows receive no duplicate push.
  nowMs += 1000;
  await bridge.pollOnce();
  assert.equal(stateA.pushes.length, 1);
  assert.equal(stateB.pushes.length, 1);

  // Window A navigates to settings (no thread route) -> one hidden push.
  stateA.pathname = '/settings/providers';
  stateA.href = 't3code://app/settings/providers';
  await bridge.pollOnce();
  assert.equal(stateA.pushes.length, 2);
  assert.deepEqual(stateA.pushes[1], { visible: false, threadId: null });
  assert.equal(stateB.pushes.length, 1);
  await bridge.pollOnce();
  assert.equal(stateA.pushes.length, 2);

  // Window A switches to thread-b -> immediate push even within the interval.
  stateA.pathname = '/local/thread-b';
  stateA.href = 't3code://app/local/thread-b';
  await bridge.pollOnce();
  assert.equal(stateA.pushes.length, 3);
  assert.equal(stateA.pushes[2].threadId, 'thread-b');
  assert.equal(stateA.pushes[2].display.totalTokens, '45.6k tok');

  // Reload/reconnect: old socket closes; if injection marker vanished it is re-injected.
  const oldSocketA = stateA.sockets[stateA.sockets.length - 1];
  oldSocketA.simulateServerClose();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(bridge.sessions.size, 1);

  await bridge.pollOnce();
  assert.equal(FakeWebSocket.instances.length, 3);
  assert.equal(stateA.sockets.length, 2);
  assert.equal(stateA.addScriptCalls.length, 2);
  assert.equal(stateA.injectEvalCount, 2);
  assert.equal(stateA.pushes.length, 4);
  assert.equal(stateA.pushes[3].threadId, 'thread-b');
  assert.equal(stateB.pushes.length, 1);

  // If the renderer context lost the helper (e.g. partial reload), probe re-injects it.
  stateA.injected = false;
  await bridge.pollOnce();
  assert.equal(stateA.injected, true);
  assert.equal(stateA.injectEvalCount, 3);

  await bridge.stop();
  assert.equal(bridge.sessions.size, 0);
  assert.equal(stateA.sockets[stateA.sockets.length - 1].readyState, 3);
  assert.equal(stateB.sockets[stateB.sockets.length - 1].readyState, 3);
});

test('CdpBridge uses measured streaming increments during running turns and falls back to the previous turn', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9444/devtools/page/w1';
  const state = makeState(injectSource, '/local/thread-run', 't3code://app/local/thread-run');
  FakeWebSocket.states.set(wsUrl, state);

  const runningState = { tokens: 100, lastCompleted: 42.5 };
  const fakeStore = {
    getThreadStats(threadId) {
      return {
        available: true,
        resolvedThreadId: threadId,
        threadId,
        requestedThreadId: threadId,
        fallback: false,
        driver: 'opencode',
        provider: 'opencode',
        status: 'running',
        isRunning: true,
        turnCount: 2,
        completedTurnCount: 1,
        runningTurnCount: 1,
        totals: {
          inputTokens: 1000,
          cachedInputTokens: 500,
          cacheCreationTokens: 0,
          outputTokens: runningState.tokens,
          reasoningTokens: 0,
          totalTokens: 1000 + runningState.tokens,
        },
        context: {
          usedTokens: 500,
          maxTokens: 1000,
          percent: 50,
          source: 'turn',
          updatedAt: null,
        },
        cacheHitPercent: 50,
        recentCacheHitPercent: 50,
        tokPerSec: 2.5,
        speedSource: 'running',
        speedDetails: {
          tokPerSec: 2.5,
          source: 'running',
          outputTokens: runningState.tokens,
          reasoningTokens: 0,
          elapsedSeconds: 40,
          turnStatus: 'running',
        },
        lastCompletedTokPerSec: runningState.lastCompleted,
        lastUpdatedAt: null,
      };
    },
    close() {},
  };

  let nowMs = 1_000_000;
  const bridge = new CdpBridge({
    port: 9444,
    injectSource,
    store: fakeStore,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/thread-run', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    statsIntervalMs: 0,
    now: () => nowMs,
    log: () => {},
    openTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  // First sample: fall back to the previous completed turn, not the decayed running average.
  await bridge.pollOnce();
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].display.speed, '42.5 tok/s');
  assert.match(state.pushes[0].title, /Speed: 42\.5 tok\/s \(previous completed turn\)/);

  // 20 new output tokens over 1s -> measured streaming increment.
  nowMs += 1000;
  runningState.tokens = 120;
  await bridge.pollOnce();
  assert.equal(state.pushes.length, 2);
  assert.equal(state.pushes[1].display.speed, '20.0 tok/s');
  assert.match(state.pushes[1].title, /Speed: 20\.0 tok\/s \(streaming increment\)/);
  assert.ok(state.pushes[1].title.includes('· running'));

  // Short pause (1s, inside 3s window) with no new tokens keeps the sliding
  // window average (20 tok / 2s = 10.0 tok/s) instead of oscillating back.
  nowMs += 1000;
  await bridge.pollOnce();
  assert.equal(state.pushes[2].display.speed, '10.0 tok/s');
  assert.match(state.pushes[2].title, /\(streaming increment\)/);

  // Resume streaming: 10 new tokens in 1s -> (130 - 100) / 3s = 10.0 tok/s.
  nowMs += 1000;
  runningState.tokens = 130;
  await bridge.pollOnce();
  assert.equal(state.pushes[3].display.speed, '10.0 tok/s');

  // Long pause (>3s window) with no new tokens -> falls back to previous completed turn.
  nowMs += 3100;
  await bridge.pollOnce();
  nowMs += 500;
  await bridge.pollOnce();
  assert.equal(state.pushes[5].display.speed, '42.5 tok/s');
  assert.match(state.pushes[5].title, /\(previous completed turn\)/);

  // With no previous completed turn and no new tokens, fall back to "-- tok/s".
  nowMs += 500;
  runningState.lastCompleted = null;
  await bridge.pollOnce();
  assert.equal(state.pushes[6].display.speed, '-- tok/s');
  assert.match(state.pushes[6].title, /Speed: -- tok\/s \(unavailable\)/);

  await bridge.stop();
});

test('isAllowedTargetUrl restricts arbitrary localhost/file URLs unless allowLocalDevUrls is enabled', async () => {
  const { isAllowedTargetUrl } = await import('../src/cdp.mjs');
  assert.equal(isAllowedTargetUrl('t3code://app/local/abc'), true);
  assert.equal(isAllowedTargetUrl('http://127.0.0.1:3773/local/abc'), true);
  assert.equal(isAllowedTargetUrl('http://localhost:3773/local/abc'), true);
  assert.equal(isAllowedTargetUrl('http://localhost:5173/local/abc'), false);
  assert.equal(isAllowedTargetUrl('file:///C:/Users/test/index.html'), false);
  assert.equal(isAllowedTargetUrl('devtools://devtools/bundled/inspector.html'), false);
  assert.equal(isAllowedTargetUrl('http://localhost:5173/local/abc', { allowLocalDevUrls: true }), true);
  assert.equal(isAllowedTargetUrl('file:///C:/Users/test/index.html', { allowLocalDevUrls: true }), true);
});

test('CdpBridge.stop invokes __T3_STATS_CLEANUP__ before closing open sessions', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9445/devtools/page/w1';
  const state = makeState(injectSource, '/local/thread-clean', 't3code://app/local/thread-clean');
  FakeWebSocket.states.set(wsUrl, state);

  const bridge = new CdpBridge({
    port: 9445,
    injectSource,
    store: { getThreadStats: () => ({ available: false }), close() {} },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/thread-clean', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    openTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  await bridge.pollOnce();
  await bridge.stop();
  const sentMessages = state.sockets.flatMap((sock) => sock.sent);
  const cleanupCalled = sentMessages.some(
    (raw) => typeof raw === 'string' && raw.includes('__T3_STATS_CLEANUP__'),
  );
  assert.equal(cleanupCalled, true);
});

test('L6: isAllowedWsUrl restricts host to localhost and checks expected port', async () => {
  const { isAllowedWsUrl } = await import('../src/cdp.mjs');
  assert.equal(isAllowedWsUrl('ws://127.0.0.1:9222/devtools/page/1', 9222), true);
  assert.equal(isAllowedWsUrl('ws://localhost:9222/devtools/page/1', 9222), true);
  assert.equal(isAllowedWsUrl('ws://127.0.0.1:9999/devtools/page/1', 9222), false);
  assert.equal(isAllowedWsUrl('ws://evil.example:9222/devtools/page/1', 9222), false);
});

test('M3: one hung window does not block healthy windows or pile up concurrent requests', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const okUrl = 'ws://127.0.0.1:9446/devtools/page/ok';
  const hungUrl = 'ws://127.0.0.1:9446/devtools/page/hung';
  const okState = makeState(injectSource, '/local/ok-thread', 't3code://app/local/ok-thread');
  const hungState = makeState(injectSource, '/local/hung-thread', 't3code://app/local/hung-thread');
  FakeWebSocket.states.set(okUrl, okState);
  FakeWebSocket.states.set(hungUrl, hungState);

  let blockHungLocation = false;
  let hungLocationCalls = 0;
  class HangingWebSocket extends FakeWebSocket {
    send(raw) {
      const msg = JSON.parse(raw);
      if (
        this.url === hungUrl &&
        blockHungLocation &&
        msg.method === 'Runtime.evaluate' &&
        msg.params?.expression === LOCATION_EXPRESSION
      ) {
        hungLocationCalls += 1;
        this.sent.push(raw);
        return; // Simulate hung renderer that never replies
      }
      super.send(raw);
    }
  }

  let nowMs = 1_000_000;
  const bridge = new CdpBridge({
    port: 9446,
    injectSource,
    store: {
      getThreadStats(threadId) {
        return { available: true, threadId, resolvedThreadId: threadId, totals: { inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }, context: {} };
      },
      close() {},
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'ok', type: 'page', url: 't3code://app/local/ok-thread', webSocketDebuggerUrl: okUrl },
        { id: 'hung', type: 'page', url: 't3code://app/local/hung-thread', webSocketDebuggerUrl: hungUrl },
      ],
    }),
    WebSocketImpl: HangingWebSocket,
    intervalMs: 250,
    statsIntervalMs: 0,
    commandTimeoutMs: 3000,
    now: () => nowMs,
  });

  // Initial poll connects both windows cleanly.
  await bridge.pollOnce();
  assert.equal(okState.pushes.length, 1);

  // Now freeze the hung window and run two ticks; each tick must return within tickBudgetMs (~250ms),
  // keep updating the healthy window, and never pile up a second request on the hung window.
  blockHungLocation = true;
  nowMs += 300;
  const t0 = Date.now();
  await bridge.pollOnce();
  const elapsed1 = Date.now() - t0;
  assert.ok(elapsed1 < 1500, `expected tick budget to prevent 3s stall, took ${elapsed1}ms`);
  assert.equal(okState.pushes.length, 2, 'healthy window must still update');

  nowMs += 300;
  await bridge.pollOnce();
  assert.equal(okState.pushes.length, 3, 'healthy window must continue updating');
  assert.equal(hungLocationCalls, 1, 'hung session must not pile up duplicate probes while in flight');

  await bridge.stop();
});

test('H1: bulk DB flush (e.g. 92 -> 2146 in 300ms) does not spike live tok/s', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9447/devtools/page/w1';
  const state = makeState(injectSource, '/local/bulk-thread', 't3code://app/local/bulk-thread');
  FakeWebSocket.states.set(wsUrl, state);

  const runningState = { tokens: 92, lastCompleted: 55.0 };
  const fakeStore = {
    getThreadStats(threadId) {
      return {
        available: true,
        resolvedThreadId: threadId,
        threadId,
        requestedThreadId: threadId,
        fallback: false,
        driver: 'claudeAgent',
        status: 'running',
        isRunning: true,
        totals: { inputTokens: 1000, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: runningState.tokens, reasoningTokens: 0, totalTokens: 1000 + runningState.tokens },
        context: { usedTokens: 500, maxTokens: 1000, percent: 50, source: 'turn', updatedAt: null },
        tokPerSec: 10,
        speedSource: 'running',
        speedDetails: { tokPerSec: 10, source: 'running', effectiveOutputTokens: runningState.tokens, outputTokens: runningState.tokens, reasoningTokens: 0 },
        lastCompletedTokPerSec: runningState.lastCompleted,
      };
    },
    close() {},
  };

  let nowMs = 2_000_000;
  const bridge = new CdpBridge({
    port: 9447,
    injectSource,
    store: fakeStore,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/bulk-thread', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    statsIntervalMs: 0,
    now: () => nowMs,
  });

  await bridge.pollOnce();
  // Simulate a bulk DB snapshot jump (92 -> 2146 tokens in 300ms) AND a <400-token jump (50 -> 440 in 300ms).
  nowMs += 300;
  runningState.tokens = 2146;
  await bridge.pollOnce();
  assert.equal(state.pushes[1].display.speed, '55.0 tok/s', 'bulk flush must fall back instead of spiking to ~738 tok/s');
  assert.equal(state.pushes[1].raw.speedSource, 'fallback');

  // M3: <400-token bulk jump (50 -> 440 in 300ms = 1300 tok/s) must also be rejected.
  nowMs += 300;
  runningState.tokens = 50;
  await bridge.pollOnce();
  nowMs += 300;
  runningState.tokens = 440;
  await bridge.pollOnce();
  assert.equal(state.pushes[3].display.speed, '55.0 tok/s', '390-token bulk jump in 300ms must not emit 1300 tok/s');
  assert.equal(state.pushes[3].raw.speedSource, 'fallback');

  // M1: Step snapshot boundary (tokenUsage.updatedAt change) resets live speed history.
  runningState.tokens = 100;
  runningState.snapshotAt = '2026-01-01T10:00:01.000Z';
  const origGet = fakeStore.getThreadStats.bind(fakeStore);
  fakeStore.getThreadStats = (tid) => {
    const res = origGet(tid);
    res.speedDetails.snapshotAt = runningState.snapshotAt;
    return res;
  };
  nowMs += 600;
  await bridge.pollOnce();
  nowMs += 600;
  runningState.tokens = 200;
  runningState.snapshotAt = '2026-01-01T10:00:11.000Z';
  await bridge.pollOnce();
  assert.equal(
    state.pushes[state.pushes.length - 1].display.speed,
    '55.0 tok/s',
    'M1: step snapshotAt change must reset history instead of computing 166.7 tok/s',
  );
  await bridge.stop();
});

test('M5/L4: single-host prefers URL threadId over stale Fiber and closes session on disallowed navigation', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9448/devtools/page/w1';
  const state = makeState(injectSource, '/local/new-thread', 't3code://app/local/new-thread');
  state.hosts = [{ hostId: 'h1', threadId: 'stale-old-thread' }];
  FakeWebSocket.states.set(wsUrl, state);

  const requestedIds = [];
  const bridge = new CdpBridge({
    port: 9448,
    injectSource,
    store: {
      getThreadStats(threadId) {
        requestedIds.push(threadId);
        return {
          available: true,
          threadId,
          resolvedThreadId: threadId,
          totals: { inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
          context: {},
        };
      },
      close() {},
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/new-thread', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    statsIntervalMs: 0,
  });

  // First poll on old-thread, then navigate to new-thread while Fiber still holds old-thread.
  state.pathname = '/local/old-thread';
  state.href = 't3code://app/local/old-thread';
  state.hosts = [{ hostId: 'h1', threadId: 'old-thread' }];
  await bridge.pollOnce();
  assert.equal(requestedIds[0], 'old-thread');

  state.pathname = '/local/new-thread';
  state.href = 't3code://app/local/new-thread';
  // Fiber still lags on old-thread across MULTIPLE ticks -> must stay on new-thread, never flip back!
  await bridge.pollOnce();
  await bridge.pollOnce();
  await bridge.pollOnce();
  assert.equal(requestedIds[1], 'new-thread', 'M5: stale Fiber matching previous URL must yield to new URL threadId');
  assert.equal(requestedIds[2], 'new-thread', 'M1: tick 2 must not revert to old-thread');
  assert.equal(requestedIds[3], 'new-thread', 'M1: tick 3 must not revert to old-thread');
  assert.equal(state.pushes[1].multi, true, 'M4: FakeWebSocket must exercise multi-host push path');
  assert.equal(state.pushes[1].byHost.h1.threadId, 'new-thread');

  // M6: A solo subagent panel with its own threadId (different from previous URL) keeps its own threadId.
  state.hosts = [{ hostId: 'h1', threadId: 'subagent-panel-1' }];
  await bridge.pollOnce();
  assert.equal(requestedIds[4], 'subagent-panel-1', 'M6: solo subagent panel must keep its own threadId');

  // L4: Navigating to a disallowed origin closes the session without pushing.
  state.href = 'https://evil.example/phish';
  state.pathname = '/phish';
  const pushesBefore = state.pushes.length;
  await bridge.pollOnce();
  assert.equal(state.pushes.length, pushesBefore);
  assert.equal(bridge.sessions.size, 0);

  await bridge.stop();
});

test('M4: multi-host (2 composers) pushes independent per-host stats cleanly', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9449/devtools/page/w1';
  const state = makeState(injectSource, '/local/main-t', 't3code://app/local/main-t');
  state.hosts = [
    { hostId: 'h1', threadId: 'main-t' },
    { hostId: 'h2', threadId: 'sub-t' },
  ];
  FakeWebSocket.states.set(wsUrl, state);

  const bridge = new CdpBridge({
    port: 9449,
    injectSource,
    store: {
      getThreadStats(threadId) {
        const total = threadId === 'main-t' ? 5000 : 12000;
        return {
          available: true,
          threadId,
          resolvedThreadId: threadId,
          totals: { inputTokens: total, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: total },
          context: {},
        };
      },
      close() {},
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/main-t', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    statsIntervalMs: 0,
  });

  await bridge.pollOnce();
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].multi, true);
  assert.equal(state.pushes[0].byHost.h1.display.totalTokens, '5.0k tok');
  assert.equal(state.pushes[0].byHost.h2.display.totalTokens, '12.0k tok');

  // M4: Multi-host unknown secondary host stays hidden (not duplicating main-t) AND
  // stale Fiber on main host after URL navigation is overridden to the new URL thread.
  state.pathname = '/local/next-t';
  state.href = 't3code://app/local/next-t';
  state.hosts = [
    { hostId: 'h1', threadId: 'main-t' }, // stale after navigation to next-t
    { hostId: 'h2', threadId: null }, // unknown secondary host
  ];
  await bridge.pollOnce();
  assert.equal(state.pushes[1].byHost.h1.threadId, 'next-t');
  assert.equal(state.pushes[1].byHost.h2.visible, false);
  await bridge.stop();
});

test('stopping the bridge while target discovery is in flight never leaves sockets open', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const wsUrl = 'ws://127.0.0.1:9555/devtools/page/w1';
  FakeWebSocket.states.set(wsUrl, makeState('x', '/local/a', 't3code://app/local/a'));
  let resolveFetch;
  const pendingFetch = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  const bridge = new CdpBridge({
    port: 9555,
    injectSource: 'window.__T3_STATS_UPDATE__ = function () {};',
    store: { getThreadStats: () => makeStats('a', 1), close() {} },
    fetchImpl: () => pendingFetch,
    WebSocketImpl: FakeWebSocket,
    log: () => {},
    openTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  const poll = bridge.pollOnce();
  await Promise.resolve();
  await bridge.stop();
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => [
      { id: 'w1', type: 'page', url: 't3code://app/local/a', webSocketDebuggerUrl: wsUrl },
    ],
  });
  await poll;

  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(bridge.sessions.size, 0);
  await bridge.pollOnce();
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('CdpBridge handle failures in stats store without throwing', async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.states = new Map();
  const injectSource = 'window.__T3_STATS_UPDATE__ = function () {};';
  const wsUrl = 'ws://127.0.0.1:9333/devtools/page/w1';
  const state = makeState(injectSource, '/local/thread-z', 't3code://app/local/thread-z');
  FakeWebSocket.states.set(wsUrl, state);
  const bridge = new CdpBridge({
    port: 9333,
    injectSource,
    store: {
      getThreadStats() {
        throw new Error('no such table: orchestration_v2_projection_provider_threads');
      },
      close() {},
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'w1', type: 'page', url: 't3code://app/local/thread-z', webSocketDebuggerUrl: wsUrl },
      ],
    }),
    WebSocketImpl: FakeWebSocket,
    statsIntervalMs: 60_000,
    log: () => {},
    openTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  await bridge.pollOnce();
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].available, false);
  assert.equal(state.pushes[0].display.speed, '-- tok/s');
  assert.match(state.pushes[0].title, /no such table/);
  await bridge.stop();

  // resolveThreadIdFromLocation is also exercised via the fake bridge above.
  assert.equal(
    resolveThreadIdFromLocation({ pathname: '/local/x', href: 't3code://app/local/x', hash: '' }),
    'x',
  );
});
