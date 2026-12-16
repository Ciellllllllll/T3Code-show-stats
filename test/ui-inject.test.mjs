import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const INJECT_PATH = fileURLToPath(new URL('../src/ui-inject.js', import.meta.url));
const INJECT_SOURCE = fs.readFileSync(INJECT_PATH, 'utf8');
const RING_CIRCUMFERENCE = 2 * Math.PI * 7.5;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Very small DOM shim that implements only the APIs used by ui-inject.js:
 * element creation, tree insertion/removal, the four selectors, and async
 * childList MutationObserver notifications.
 */
function createFakeDom() {
  const observers = [];
  const pendingTargets = [];
  let notifyScheduled = false;

  function scheduleMutation(target) {
    pendingTargets.push(target);
    if (notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(() => {
      notifyScheduled = false;
      const targets = pendingTargets.splice(0);
      const records = targets.map((node) => ({ target: node }));
      for (const observer of [...observers]) {
        if (observer.active) observer.callback(records, observer);
      }
    });
  }

  class FakeNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get isConnected() {
      let node = this;
      while (node) {
        if (node === this.ownerDocument.documentElement) return true;
        node = node.parentNode;
      }
      return false;
    }
    contains(candidate) {
      let node = candidate;
      while (node) {
        if (node === this) return true;
        node = node.parentNode;
      }
      return false;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class FakeText extends FakeNode {
    constructor(text, ownerDocument) {
      super(3, ownerDocument);
      this._text = String(text);
    }
    get textContent() {
      return this._text;
    }
    set textContent(value) {
      this._text = String(value);
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument, namespace = null) {
      super(1, ownerDocument);
      this.tagName = String(tagName).toUpperCase();
      this.namespaceURI = namespace;
      this.attributes = new Map();
      this._classes = new Set();
      this._listeners = new Map();
      this.hidden = false;
      this.title = '';
      this.style = {};
      const element = this;
      this.classList = {
        toggle(name, force) {
          const next = force === undefined ? !element._classes.has(name) : Boolean(force);
          if (next) element._classes.add(name);
          else element._classes.delete(name);
          return next;
        },
        contains(name) {
          return element._classes.has(name);
        },
      };
    }
    addEventListener(type, listener) {
      if (typeof listener !== 'function') return;
      const key = String(type);
      if (!this._listeners.has(key)) this._listeners.set(key, new Set());
      this._listeners.get(key).add(listener);
    }
    removeEventListener(type, listener) {
      const set = this._listeners.get(String(type));
      if (set) set.delete(listener);
    }
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : { ...event };
      if (!evt.type) evt.type = 'click';
      if (!evt.target) evt.target = this;
      let stopped = false;
      evt.stopPropagation = evt.stopPropagation || (() => { stopped = true; });
      evt.preventDefault = evt.preventDefault || (() => { evt.defaultPrevented = true; });
      let current = this;
      while (current) {
        const listeners = current._listeners && current._listeners.get(evt.type);
        if (listeners) {
          for (const listener of [...listeners]) listener(evt);
        }
        if (stopped) return !evt.defaultPrevented;
        current = current.parentNode;
      }
      const doc = this.ownerDocument;
      if (doc && typeof doc.dispatchEvent === 'function') doc.dispatchEvent(evt);
      return !evt.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    get className() {
      return Array.from(this._classes).join(' ');
    }
    set className(value) {
      this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
    }
    get children() {
      return this.childNodes.filter((node) => node.nodeType === 1);
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastElementChild() {
      const children = this.children;
      return children[children.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx < 0) return null;
      for (let i = idx + 1; i < this.parentNode.childNodes.length; i += 1) {
        if (this.parentNode.childNodes[i].nodeType === 1) {
          return this.parentNode.childNodes[i];
        }
      }
      return null;
    }
    matches(selector) {
      return matches(this, selector);
    }
    closest(selector) {
      let node = this;
      while (node && node.nodeType === 1) {
        if (matches(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    insertBefore(node, referenceNode) {
      if (!referenceNode) return this.appendChild(node);
      if (node.parentNode) node.parentNode.removeChild(node);
      const idx = this.childNodes.indexOf(referenceNode);
      if (idx < 0) return this.appendChild(node);
      node.parentNode = this;
      this.childNodes.splice(idx, 0, node);
      scheduleMutation(this);
      return node;
    }
    get textContent() {
      return this.childNodes.map((node) => node.textContent).join('');
    }
    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      const text = new FakeText(value, this.ownerDocument);
      text.parentNode = this;
      this.childNodes.push(text);
      scheduleMutation(this);
    }
    setAttribute(name, value) {
      if (String(name) === 'class') {
        this.className = value;
        return;
      }
      this.attributes.set(String(name), String(value));
    }
    getAttribute(name) {
      if (String(name) === 'class') return this.className;
      return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(String(name));
    }
    hasAttribute(name) {
      return this.attributes.has(String(name));
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      scheduleMutation(this);
      return node;
    }
    append(...nodes) {
      for (const node of nodes) this.appendChild(node);
    }
    removeChild(node) {
      const index = this.childNodes.indexOf(node);
      if (index < 0) throw new Error('Node is not a child');
      this.childNodes.splice(index, 1);
      node.parentNode = null;
      scheduleMutation(this);
      return node;
    }
    getClientRects() {
      return this.isConnected ? [{}] : [];
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        if (node.nodeType === 1) {
          if (matches(node, selector)) results.push(node);
          for (const child of node.childNodes) walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.active = false;
      observers.push(this);
    }
    observe() {
      this.active = true;
    }
    disconnect() {
      this.active = false;
    }
  }

  function matchesSingle(element, selector) {
    const sel = selector.trim();
    if (sel === '[data-t3-stats-bar]') return element.hasAttribute('data-t3-stats-bar');
    if (sel === '[data-chat-composer-form]') return element.hasAttribute('data-chat-composer-form');
    if (sel === '[data-composer-context-control]') {
      return element.hasAttribute('data-composer-context-control');
    }
    if (sel === '[data-thread-id]') return element.hasAttribute('data-thread-id');
    if (sel === '[data-thread-key]') return element.hasAttribute('data-thread-key');
    if (sel === '[data-slot="composer-shell"]') {
      return element.getAttribute('data-slot') === 'composer-shell';
    }
    if (sel === '[data-slot="composer-host"]') {
      return element.getAttribute('data-slot') === 'composer-host';
    }
    if (sel === '[data-slot="sidebar-inset"]') {
      return element.getAttribute('data-slot') === 'sidebar-inset';
    }
    if (sel === '[role="tabpanel"]') return element.getAttribute('role') === 'tabpanel';
    if (sel === '[data-timeline-row-kind="working"]') {
      return element.getAttribute('data-timeline-row-kind') === 'working';
    }
    if (sel === '[data-timeline-row-kind="work-live"]') {
      return element.getAttribute('data-timeline-row-kind') === 'work-live';
    }
    if (sel === '[data-timeline-row-kind="message"]') {
      return element.getAttribute('data-timeline-row-kind') === 'message';
    }
    if (sel === 'style[data-t3-stats-style]') {
      return element.tagName === 'STYLE' && element.hasAttribute('data-t3-stats-style');
    }
    if (sel.startsWith('.')) return element.classList.contains(sel.slice(1));
    if (/^[a-zA-Z]+$/.test(sel)) return element.tagName === sel.toUpperCase();
    throw new Error(`Unsupported selector in fake DOM: ${sel}`);
  }

  function matches(element, selector) {
    return String(selector)
      .split(',')
      .some((part) => matchesSingle(element, part));
  }

  class FakeDocument {
    constructor() {
      this.documentElement = null;
      this.head = null;
      this.body = null;
      this.listeners = new Map();
    }
    createElement(tagName) {
      return new FakeElement(tagName, this);
    }
    createElementNS(namespace, tagName) {
      return new FakeElement(tagName, this, namespace);
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 1) {
          if (matches(node, selector)) results.push(node);
          for (const child of node.childNodes) walk(child);
        }
      };
      walk(this.documentElement);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) {
      const set = this.listeners.get(type);
      if (set) set.delete(listener);
    }
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : { ...event };
      if (!evt.type) evt.type = 'click';
      const listeners = this.listeners.get(evt.type);
      if (listeners) {
        for (const listener of [...listeners]) listener(evt);
      }
      return !evt.defaultPrevented;
    }
  }

  const document = new FakeDocument();
  document.documentElement = document.createElement('html');
  document.head = document.createElement('head');
  document.documentElement.appendChild(document.head);
  document.body = document.createElement('body');
  document.documentElement.appendChild(document.body);

  function makeComposer() {
    const form = document.createElement('form');
    form.setAttribute('data-chat-composer-form', 'true');
    const shell = document.createElement('div');
    shell.setAttribute('data-slot', 'composer-shell');
    const host = document.createElement('div');
    host.setAttribute('data-slot', 'composer-host');
    const editor = document.createElement('div');
    editor.setAttribute('data-testid', 'composer-editor');
    host.appendChild(editor);
    shell.appendChild(host);
    form.appendChild(shell);
    return { form, shell, host };
  }

  function makeRealComposer({ withContextRow = false } = {}) {
    const shell = document.createElement('div');
    shell.setAttribute('data-slot', 'composer-shell');
    const host = document.createElement('div');
    host.setAttribute('data-slot', 'composer-host');
    const form = document.createElement('form');
    form.setAttribute('data-chat-composer-form', 'true');
    const editor = document.createElement('div');
    editor.setAttribute('data-testid', 'composer-editor');
    form.appendChild(editor);
    host.appendChild(form);
    shell.appendChild(host);
    let contextRow = null;
    if (withContextRow) {
      contextRow = document.createElement('div');
      contextRow.setAttribute('data-composer-context-control', 'true');
      shell.appendChild(contextRow);
    }
    return { form, shell, host, contextRow };
  }

  const sandbox = {
    document,
    MutationObserver: FakeMutationObserver,
    Node: FakeNode,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) {
      const id = setInterval(fn, ms);
      if (id && typeof id.unref === 'function') id.unref();
      return id;
    },
    clearInterval,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { document, sandbox, makeComposer, makeRealComposer };
}

function runInject(sandbox) {
  new vm.Script(INJECT_SOURCE, { filename: 'ui-inject.js' }).runInContext(sandbox);
}

test('ui-inject.js mounts a single bar under the composer form and updates all values', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const composer = makeComposer();
  document.body.appendChild(composer.form);

  runInject(sandbox);
  await delay(80);

  assert.equal(sandbox.__T3_STATS_INSTALLED__, true);
  assert.equal(typeof sandbox.__T3_STATS_UPDATE__, 'function');
  assert.equal(document.querySelectorAll('style[data-t3-stats-style]').length, 1);

  const bars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(bars.length, 1);
  const bar = bars[0];
  assert.equal(bar.parentNode === document.body, true);
  assert.equal(composer.form.nextElementSibling === bar, true);
  assert.equal(bar.hidden, false);
  assert.equal(bar.tagName, 'DIV');
  assert.equal(bar.querySelectorAll('svg').length, 3);
  assert.equal(bar.querySelectorAll('circle').length, 2);
  assert.equal(bar.querySelector('.t3s-ring-value').getAttribute('stroke-dasharray'), RING_CIRCUMFERENCE.toFixed(3));
  assert.equal(bar.querySelector('.t3s-speed').getAttribute('data-value'), '-- tok/s');
  assert.equal(bar.querySelector('.t3s-total').getAttribute('data-value'), '0 tok');
  assert.equal(bar.querySelector('.t3s-cache').getAttribute('data-value'), 'Cache hit --%');
  assert.equal(bar.querySelector('.t3s-context').getAttribute('data-value'), '--%');

  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    available: true,
    isRunning: false,
    display: {
      speed: '42.5 tok/s',
      totalTokens: '142.3k tok',
      cacheHit: 'Cache hit 99%',
      contextPercent: '58%',
      contextRing: 58,
    },
    title: 'T3 Code stats (antigravity)\nSpeed: 42.5 tok/s (last completed turn)',
  });
  assert.equal(bar.querySelector('.t3s-speed').getAttribute('data-value'), '42.5 tok/s');
  assert.equal(bar.querySelector('.t3s-total').getAttribute('data-value'), '142.3k tok');
  assert.equal(bar.querySelector('.t3s-cache').getAttribute('data-value'), 'Cache hit 99%');
  assert.equal(bar.querySelector('.t3s-context').getAttribute('data-value'), '58%');
  const speedReels = bar.querySelector('.t3s-speed').querySelectorAll('.t3s-slot-reel');
  assert.equal(speedReels.length, 3);
  assert.equal(speedReels[0].style.transform, 'translateY(-64px)');
  assert.equal(speedReels[1].style.transform, 'translateY(-32px)');
  assert.equal(speedReels[2].style.transform, 'translateY(-80px)');
  assert.equal(bar.title, '');
  assert.equal(bar.getAttribute('data-t3-stats-available'), 'true');
  assert.equal(bar.classList.contains('t3s-running'), false);
  assert.equal(
    bar.querySelector('.t3s-ring-value').getAttribute('stroke-dashoffset'),
    (RING_CIRCUMFERENCE * (1 - 0.58)).toFixed(3),
  );
  assert.equal(
    bar.getAttribute('aria-label'),
    '42.5 tok/s, 142.3k tok, Cache hit 99%, Context 58%',
  );

  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    available: false,
    isRunning: true,
    display: {
      speed: '-- tok/s',
      totalTokens: '0 tok',
      cacheHit: 'Cache hit --%',
      contextPercent: '--%',
      contextRing: 0,
    },
    title: 'unavailable',
  });
  assert.equal(bar.classList.contains('t3s-running'), true);
  assert.equal(bar.getAttribute('data-t3-stats-available'), 'false');
  assert.equal(
    bar.querySelector('.t3s-ring-value').getAttribute('stroke-dashoffset'),
    RING_CIRCUMFERENCE.toFixed(3),
  );

  sandbox.__T3_STATS_UPDATE__({ visible: false });
  assert.equal(bar.hidden, true);
  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    isRunning: false,
    display: {
      speed: '10.0 tok/s',
      totalTokens: '1.0k tok',
      cacheHit: 'Cache hit 50%',
      contextPercent: '150%',
      contextRing: 150,
    },
    title: 'clamped ring',
  });
  assert.equal(bar.hidden, false);
  assert.equal(bar.querySelector('.t3s-context').getAttribute('data-value'), '150%');
  assert.equal(
    bar.querySelector('.t3s-ring-value').getAttribute('stroke-dashoffset'),
    '0.000',
    'ring offset must clamp at 100%',
  );
});

test('ui-inject.js re-inserts after removal and React-like rerenders without duplicating', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const composer = makeComposer();
  document.body.appendChild(composer.form);

  runInject(sandbox);
  await delay(80);
  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    display: {
      speed: '12.0 tok/s',
      totalTokens: '5.0k tok',
      cacheHit: 'Cache hit 80%',
      contextPercent: '20%',
      contextRing: 20,
    },
    title: 'persisted',
  });

  const firstBar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  assert.ok(firstBar);

  // Manual removal -> observer re-inserts the same node with its latest content.
  firstBar.remove();
  assert.equal(document.querySelectorAll('[data-t3-stats-bar]').length, 0);
  await delay(80);
  const reinserted = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(reinserted.length, 1);
  assert.equal(reinserted[0] === firstBar, true);
  assert.equal(reinserted[0].parentNode === document.body, true);
  assert.equal(composer.form.nextElementSibling === firstBar, true);
  assert.equal(reinserted[0].querySelector('.t3s-speed').getAttribute('data-value'), '12.0 tok/s');

  // Stray duplicate bar is removed, only the managed bar remains.
  const stray = document.createElement('div');
  stray.setAttribute('data-t3-stats-bar', '');
  document.body.appendChild(stray);
  await delay(80);
  assert.deepEqual(document.querySelectorAll('[data-t3-stats-bar]'), [firstBar]);
  assert.equal(stray.parentNode, null);

  // React-like rerender replaces form children with a fresh shell subtree.
  while (composer.form.firstChild) composer.form.removeChild(composer.form.firstChild);
  const freshShell = document.createElement('div');
  freshShell.setAttribute('data-slot', 'composer-shell');
  const freshHost = document.createElement('div');
  freshHost.setAttribute('data-slot', 'composer-host');
  freshShell.appendChild(freshHost);
  composer.form.appendChild(freshShell);
  await delay(80);
  const afterRerender = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(afterRerender.length, 1);
  assert.equal(afterRerender[0] === firstBar, true);
  assert.equal(afterRerender[0].parentNode === document.body, true);
  assert.equal(composer.form.nextElementSibling === firstBar, true);
  assert.equal(afterRerender[0].querySelector('.t3s-total').getAttribute('data-value'), '5.0k tok');

  // Remove the form entirely -> no stray bar; add it back -> bar is re-mounted.
  composer.form.remove();
  await delay(80);
  assert.equal(document.querySelectorAll('[data-t3-stats-bar]').length, 0);
  document.body.appendChild(composer.form);
  await delay(80);
  const remounted = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(remounted.length, 1);
  assert.equal(composer.form.nextElementSibling === remounted[0], true);

  // If only the composer shell exists, the bar mounts directly under it.
  composer.form.remove();
  await delay(80);
  const standaloneShell = document.createElement('div');
  standaloneShell.setAttribute('data-slot', 'composer-shell');
  document.body.appendChild(standaloneShell);
  await delay(80);
  const fallbackBars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(fallbackBars.length, 1);
  assert.equal(fallbackBars[0].parentNode, standaloneShell);
  assert.equal(standaloneShell.lastElementChild, fallbackBars[0]);
});

test('re-injecting the script is idempotent and preserves the latest payload', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const composer = makeComposer();
  document.body.appendChild(composer.form);
  runInject(sandbox);
  await delay(80);
  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    display: {
      speed: '33.3 tok/s',
      totalTokens: '9.9k tok',
      cacheHit: 'Cache hit 77%',
      contextPercent: '44%',
      contextRing: 44,
    },
    title: 'kept',
  });
  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  const updater = sandbox.__T3_STATS_UPDATE__;

  runInject(sandbox);
  await delay(80);

  assert.equal(sandbox.__T3_STATS_UPDATE__, updater);
  assert.equal(document.querySelectorAll('[data-t3-stats-bar]').length, 1);
  assert.equal(document.querySelectorAll('[data-t3-stats-bar]')[0], bar);
  assert.equal(bar.querySelector('.t3s-speed').getAttribute('data-value'), '33.3 tok/s');
  assert.equal(document.querySelectorAll('style[data-t3-stats-style]').length, 1);
});

test('ui-inject.js shows TTL/cost badges and toggles the details popover', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const composer = makeComposer();
  document.body.appendChild(composer.form);

  runInject(sandbox);
  await delay(80);

  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  const ttl = bar.querySelector('.t3s-ttl');
  const costItem = bar.querySelector('.t3s-cost-item');
  const toggle = bar.querySelector('.t3s-details-toggle');
  const popover = bar.querySelector('.t3s-popover');

  assert.equal(ttl.hidden, true);
  assert.equal(costItem.hidden, true);
  assert.equal(popover.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(bar.querySelectorAll('svg').length, 3, 'popover must not add extra SVG rings');

  const title = [
    'T3 Code stats (opencode)',
    'Speed: 42.5 tok/s (last completed turn)',
    'Estimated cost: $0.42',
    'Models: opencode-go/deepseek-v4.1-flash-fast',
    'Prompt cache: expires in 4m12s (TTL 1h)',
  ].join('\n');
  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    available: true,
    isRunning: false,
    display: {
      speed: '42.5 tok/s',
      totalTokens: '1.0M tok',
      cacheHit: 'Cache hit 91%',
      contextPercent: '8%',
      contextRing: 8,
      cacheTtl: 'TTL 4m12s',
      cost: '$0.42',
    },
    details: {
      model: 'opencode-go/deepseek-v4.1-flash-fast',
      models: ['gemini-4-neon-medium', 'opencode-go/deepseek-v4.1-flash-fast'],
      turnDuration: '12.4s',
      totalTurnDuration: '2m 15s',
      reasoningTokens: '12.0k',
      latestReasoningTokens: '1.5k',
      cacheCreationTokens: '1.2k',
      cacheTtl: '4m12s',
      cacheTtlDuration: '1h',
      cacheExpiresAt: new Date(Date.now() + 251_800).toISOString(),
      cost: '$0.42',
      toolCalls: 7,
      toolBreakdown: [
        { type: 'command_execution', count: 3 },
        { type: 'dynamic_tool', count: 2 },
        { type: 'file_search', count: 1 },
        { type: 'web_search', count: 1 },
      ],
      hasSubagents: true,
      subagentCount: 2,
      compactsAutomatically: true,
    },
    title,
  });

  assert.equal(ttl.hidden, false);
  assert.match(ttl.getAttribute('data-value'), /^TTL 4m1[12]s$/);
  assert.equal(costItem.hidden, false);
  assert.equal(bar.querySelector('.t3s-cost').getAttribute('data-value'), '$0.42');
  assert.equal(bar.title, '');
  assert.match(
    bar.getAttribute('aria-label'),
    /^42\.5 tok\/s, 1\.0M tok, Cache hit 91%, TTL 4m1[12]s, Context 8%, \$0\.42$/,
  );
  assert.equal(popover.hidden, true);

  // Toggle button opens the popover upward and populates every detail row.
  toggle.click();
  assert.equal(popover.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(bar.classList.contains('t3s-details-open'), true);
  const openText = popover.textContent;
  assert.match(openText, /opencode-go\/deepseek-v4\.1-flash-fast/);
  assert.match(openText, /Used: gemini-4-neon-medium, opencode-go\/deepseek-v4\.1-flash-fast/);
  assert.match(openText, /Turn time/);
  assert.match(openText, /12\.4s/);
  assert.match(openText, /Total: 2m 15s/);
  assert.match(openText, /12\.0k/);
  assert.match(openText, /Latest turn: 1\.5k/);
  assert.match(openText, /Cache write/);
  assert.match(openText, /1\.2k/);
  assert.match(openText, /4m12s left/);
  assert.match(openText, /TTL: 1h/);
  assert.match(openText, /Est\. cost/);
  assert.match(openText, /\$0\.42/);
  assert.match(openText, /Tool calls/);
  assert.match(openText, /command_execution 3/);
  assert.match(openText, /dynamic_tool 2/);
  assert.match(openText, /Subagents/);
  assert.match(openText, /Yes \(2\)/);
  assert.match(openText, /Auto-compact/);
  assert.match(openText, /On/);

  // Clicking inside the popover keeps it open.
  popover.querySelector('.t3s-popover-title').click();
  assert.equal(popover.hidden, false);

  // Outside click closes it.
  document.dispatchEvent({ type: 'click', target: document.body });
  assert.equal(popover.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  // Clicking the bar itself reopens it; Escape closes it.
  bar.click();
  assert.equal(popover.hidden, false);
  document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(popover.hidden, true);

  // Expired cache and unknown/costless data hide the compact badges and show
  // readable fallbacks in the popover.
  sandbox.__T3_STATS_UPDATE__({
    visible: true,
    available: true,
    isRunning: false,
    display: {
      speed: '10.0 tok/s',
      totalTokens: '2.0k tok',
      cacheHit: 'Cache hit 50%',
      contextPercent: '4%',
      contextRing: 4,
      cacheTtl: '',
      cost: '',
    },
    details: {
      model: null,
      models: [],
      turnDuration: null,
      totalTurnDuration: null,
      reasoningTokens: '0',
      latestReasoningTokens: null,
      cacheCreationTokens: '0',
      cacheTtl: 'expired',
      cacheTtlDuration: null,
      cacheExpiresAt: null,
      cost: null,
      toolCalls: 0,
      toolBreakdown: [],
      hasSubagents: false,
      subagentCount: null,
      compactsAutomatically: null,
    },
    title: 'T3 Code stats',
  });
  assert.equal(ttl.hidden, true);
  assert.equal(costItem.hidden, true);
  assert.equal(bar.querySelector('.t3s-divider').hidden, false);
  bar.click();
  assert.equal(popover.hidden, false);
  const expiredText = popover.textContent;
  assert.match(expiredText, /Expired/);
  assert.match(expiredText, /Unavailable/);
  assert.match(expiredText, /Tool calls0/);
  assert.match(expiredText, /SubagentsNo/);
  assert.match(expiredText, /Auto-compactUnknown/);
});

test('ui-inject.js mounts independent bars on all composer boxes (main + subagent) and rolls slot digits in place', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const mainComposer = makeComposer();
  mainComposer.form.__reactFiber$test = {
    memoizedProps: {},
    return: { memoizedProps: { activeThreadId: 'main-thread-1' }, return: null },
  };
  const subagentComposer = makeComposer();
  subagentComposer.form.__reactFiber$test = {
    memoizedProps: { composerDraftTarget: { threadId: 'subagent-thread-2' } },
    return: null,
  };
  document.body.appendChild(mainComposer.form);
  document.body.appendChild(subagentComposer.form);

  runInject(sandbox);
  await delay(80);

  const probe = sandbox.__T3_STATS_PROBE__();
  assert.equal(probe.hosts.length, 2);
  assert.equal(probe.hosts[0].threadId, 'main-thread-1');
  assert.equal(probe.hosts[1].threadId, 'subagent-thread-2');

  const bars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(bars.length, 2);

  const h1 = probe.hosts[0].hostId;
  const h2 = probe.hosts[1].hostId;
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        isRunning: true,
        display: {
          speed: '42.5 tok/s',
          totalTokens: '1.0M tok',
          cacheHit: 'Cache hit 95%',
          contextPercent: '20%',
          contextRing: 20,
        },
        title: 'main',
      },
      [h2]: {
        visible: true,
        available: true,
        isRunning: false,
        display: {
          speed: '18.2 tok/s',
          totalTokens: '50.0k tok',
          cacheHit: 'Cache hit 80%',
          contextPercent: '12%',
          contextRing: 12,
        },
        title: 'subagent',
      },
    },
  });

  const mainSpeed = bars[0].querySelector('.t3s-speed');
  const subSpeed = bars[1].querySelector('.t3s-speed');
  assert.equal(mainSpeed.getAttribute('data-value'), '42.5 tok/s');
  assert.equal(subSpeed.getAttribute('data-value'), '18.2 tok/s');

  // Same digit shape reuses the existing reel nodes and updates transform for rolling animation.
  const firstReelBefore = mainSpeed.querySelectorAll('.t3s-slot-reel')[0];
  const secondReelBefore = mainSpeed.querySelectorAll('.t3s-slot-reel')[1];
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        isRunning: true,
        display: {
          speed: '49.1 tok/s',
          totalTokens: '1.1M tok',
          cacheHit: 'Cache hit 95%',
          contextPercent: '21%',
          contextRing: 21,
        },
        title: 'main updated',
      },
    },
  });

  const reelsAfter = mainSpeed.querySelectorAll('.t3s-slot-reel');
  assert.equal(reelsAfter[0], firstReelBefore, 'reuses reel node for unchanged digit');
  assert.equal(reelsAfter[1], secondReelBefore, 'reuses reel node for rolling digit');
  assert.equal(reelsAfter[0].style.transform, 'translateY(-64px)');
  assert.equal(reelsAfter[1].style.transform, 'translateY(-144px)');
  assert.equal(reelsAfter[2].style.transform, 'translateY(-16px)');
  assert.equal(subSpeed.getAttribute('data-value'), '18.2 tok/s', 'subagent bar stays independent');
  sandbox.__T3_STATS_CLEANUP__?.();
});

test('ui-inject.js regression: no double counting, per-thread WS isolation, WebSocket subclassing, and rAF slot stability', async () => {
  const { document, sandbox, makeComposer } = createFakeDom();
  const rafQueue = [];
  let rafId = 1;
  sandbox.requestAnimationFrame = (cb) => {
    const id = rafId++;
    rafQueue.push({ id, cb, cancelled: false });
    return id;
  };
  sandbox.cancelAnimationFrame = (id) => {
    const item = rafQueue.find((r) => r.id === id);
    if (item) item.cancelled = true;
  };
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    emitMessage(data) {
      for (const fn of this._listeners.get('message') || []) fn({ data });
    }
  }
  sandbox.WebSocket = FakeWebSocket;
  sandbox.window = sandbox;

  const composerA = makeComposer();
  const composerB = makeComposer();
  document.body.appendChild(composerA.form);
  document.body.appendChild(composerB.form);
  runInject(sandbox);
  await delay(60);

  // M10: Subclassing WebSocket preserves derived methods.
  class CustomWS extends sandbox.WebSocket {
    customTag() {
      return 'ok';
    }
  }
  const ws = new CustomWS('ws://127.0.0.1:3773');
  assert.equal(ws.customTag(), 'ok');

  const probe = sandbox.__T3_STATS_PROBE__();
  const [h1, h2] = probe.hosts.map((h) => h.hostId);

  // H1 + H2: WS delta for thread-A must not inflate totalTokens on A or leak into B.
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-A',
        isRunning: true,
        display: { speed: '10.0 tok/s', totalTokens: '10.0k tok', cacheHit: 'Cache hit 90%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 10, totalTokens: 10000, contextUsedTokens: 1000, contextMaxTokens: 10000 },
      },
      [h2]: {
        visible: true,
        available: true,
        threadId: 'thread-B',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '20.0k tok', cacheHit: 'Cache hit 80%', contextPercent: '20%', contextRing: 20 },
        raw: { tokPerSec: 20, totalTokens: 20000, contextUsedTokens: 2000, contextMaxTokens: 10000 },
      },
    },
  });
  ws.emitMessage(JSON.stringify({ threadId: 'thread-A', delta: 'a'.repeat(4000) }));
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-A',
        isRunning: true,
        display: { speed: '10.0 tok/s', totalTokens: '11.0k tok', cacheHit: 'Cache hit 90%', contextPercent: '11%', contextRing: 11 },
        raw: { tokPerSec: 10, totalTokens: 11000, contextUsedTokens: 1100, contextMaxTokens: 10000 },
      },
      [h2]: {
        visible: true,
        available: true,
        threadId: 'thread-B',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '20.0k tok', cacheHit: 'Cache hit 80%', contextPercent: '20%', contextRing: 20 },
        raw: { tokPerSec: 20, totalTokens: 20000, contextUsedTokens: 2000, contextMaxTokens: 10000 },
      },
    },
  });

  const bars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(bars[0].querySelector('.t3s-total').getAttribute('data-value'), '11.0k tok', 'H1: no double counting');
  assert.equal(bars[1].querySelector('.t3s-total').getAttribute('data-value'), '20.0k tok', 'H2: no cross-thread leak');

  // M3: Rapid shape change before rAF fires must land on the latest value, not stale.
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-A',
        isRunning: false,
        display: { speed: '1.2 tok/s', totalTokens: '1.2k tok', cacheHit: 'Cache hit 90%', contextPercent: '11%', contextRing: 11 },
      },
    },
  });
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-A',
        isRunning: false,
        display: { speed: '3.4 tok/s', totalTokens: '3.4k tok', cacheHit: 'Cache hit 90%', contextPercent: '11%', contextRing: 11 },
      },
    },
  });
  for (const item of rafQueue) {
    if (!item.cancelled) item.cb();
  }
  const reels = bars[0].querySelector('.t3s-total').querySelectorAll('.t3s-slot-reel');
  assert.equal(reels[0].style.transform, 'translateY(-48px)', 'digit 3');
  assert.equal(reels[1].style.transform, 'translateY(-64px)', 'digit 4');

  // L5: Cleanup restores WebSocket cleanly.
  sandbox.__T3_STATS_CLEANUP__();
  assert.equal(sandbox.WebSocket, FakeWebSocket);
});

test('ui-inject.js mounts in real T3 nesting (normal + docked draft) and handles Escape/work-live safely', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();

  // Normal thread panel with real nesting: composer-shell > composer-host > form.
  const threadPanel = document.createElement('section');
  threadPanel.setAttribute('data-thread-id', 'thread-real');
  const normalComposer = makeRealComposer({ withContextRow: false });
  const workLiveRow = document.createElement('div');
  workLiveRow.setAttribute('data-timeline-row-kind', 'work-live');
  workLiveRow.textContent = 'Running tool...';
  threadPanel.appendChild(workLiveRow);
  threadPanel.appendChild(normalComposer.shell);
  document.body.appendChild(threadPanel);

  // Draft/new screen with context row below composer-host.
  const draftPanel = document.createElement('section');
  const draftComposer = makeRealComposer({ withContextRow: true });
  draftPanel.appendChild(draftComposer.shell);
  document.body.appendChild(draftPanel);

  runInject(sandbox);
  await delay(60);

  const bars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(bars.length, 2);

  // Normal composer bar sits at the end of composer-shell without data-docked.
  assert.equal(bars[0].parentNode === normalComposer.shell, true);
  assert.equal(normalComposer.shell.lastElementChild === bars[0], true);
  assert.equal(bars[0].getAttribute('data-docked'), null);

  // Draft composer bar is docked right after composer-host, before contextRow.
  assert.equal(bars[1].parentNode === draftComposer.shell, true);
  assert.equal(draftComposer.host.nextElementSibling === bars[1], true);
  assert.equal(bars[1].nextElementSibling === draftComposer.contextRow, true);
  assert.equal(bars[1].getAttribute('data-docked'), 'true');

  // L6: Escape calls stopPropagation ONLY when a popover was actually open.
  let escapeStoppedClosed = false;
  document.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    stopPropagation() {
      escapeStoppedClosed = true;
    },
  });
  assert.equal(escapeStoppedClosed, false, 'Escape should not stopPropagation when no popover is open');

  bars[0].click();
  assert.equal(bars[0].classList.contains('t3s-details-open'), true);
  let escapeStoppedOpen = false;
  document.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    stopPropagation() {
      escapeStoppedOpen = true;
    },
  });
  assert.equal(escapeStoppedOpen, true, 'Escape should stopPropagation when closing an open popover');
  assert.equal(bars[0].classList.contains('t3s-details-open'), false);

  // M4: work-live tool row growth does not inflate live tok/s.
  const probe = sandbox.__T3_STATS_PROBE__();
  const h1 = probe.hosts[0].hostId;
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-real',
        isRunning: true,
        display: { speed: '15.0 tok/s', totalTokens: '1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 15 },
      },
    },
  });
  workLiveRow.textContent = 'x'.repeat(20000);
  await delay(150);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-real',
        isRunning: true,
        display: { speed: '15.0 tok/s', totalTokens: '1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 15 },
      },
    },
  });
  assert.equal(bars[0].querySelector('.t3s-speed').getAttribute('data-value'), '15.0 tok/s');

  sandbox.__T3_STATS_CLEANUP__();
});

test('M2/L9: fallback speed stays idle tier while real WS streaming deltas drive live speed and tier', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();
  class FakeWebSocket {
    constructor() {
      this._listeners = new Map();
      FakeWebSocket.last = this;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    emitMessage(data) {
      for (const fn of this._listeners.get('message') || []) fn({ data });
    }
  }
  sandbox.WebSocket = FakeWebSocket;
  const composer = makeRealComposer();
  document.body.appendChild(composer.shell);
  runInject(sandbox);
  await delay(50);

  const ws = new sandbox.WebSocket('ws://localhost:1234');
  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;

  // Fallback speed (previous completed turn = 120 tok/s) must NOT glow turbo/fast during idle pause.
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-live',
        isRunning: true,
        display: { speed: '120.0 tok/s', totalTokens: '≥1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 120, speedSource: 'fallback' },
      },
    },
  });
  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  assert.equal(bar.querySelector('.t3s-speed-item').getAttribute('data-speed-tier'), 'idle');

  // Now emit real WS deltas for thread-live over ~160ms -> live EMA speed should rise above 50 tok/s and light up!
  ws.emitMessage(JSON.stringify({ threadId: 'thread-live', delta: 'a'.repeat(400) }));
  await delay(160);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-live',
        isRunning: true,
        display: { speed: '120.0 tok/s', totalTokens: '≥1.1k tok', cacheHit: 'Cache hit 50%', contextPercent: '11%', contextRing: 11 },
        raw: { tokPerSec: 120, speedSource: 'fallback' },
      },
    },
  });
  const liveTier = bar.querySelector('.t3s-speed-item').getAttribute('data-speed-tier');
  assert.ok(liveTier === 'fast' || liveTier === 'turbo', `expected fast/turbo tier, got ${liveTier}`);

  sandbox.__T3_STATS_CLEANUP__();
});

test('M1/M2/L1: working elapsed-time row does not affect speed, popover shows speed source, and expired TTL hides', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();
  const panel = document.createElement('section');
  panel.setAttribute('data-thread-id', 'thread-m1');
  const workingRow = document.createElement('div');
  workingRow.setAttribute('data-timeline-row-kind', 'working');
  workingRow.textContent = 'Working for 9s';
  const composer = makeRealComposer();
  panel.appendChild(workingRow);
  panel.appendChild(composer.shell);
  document.body.appendChild(panel);

  runInject(sandbox);
  await delay(50);

  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-m1',
        isRunning: true,
        display: {
          speed: '85.0 tok/s',
          totalTokens: '≥5.0k tok',
          cacheHit: 'Cache hit 90%',
          contextPercent: '20%',
          contextRing: 20,
          cacheTtl: 'TTL 1s',
        },
        details: {
          cacheExpiresAt: new Date(Date.now() - 5000).toISOString(),
        },
        raw: { tokPerSec: 85, speedSource: 'fallback' },
      },
    },
  });

  // M1: Changing "Working for 9s" -> "Working for 10s" must NOT produce ~0.4 tok/s.
  workingRow.textContent = 'Working for 10s';
  await delay(160);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-m1',
        isRunning: true,
        display: {
          speed: '85.0 tok/s',
          totalTokens: '≥5.0k tok',
          cacheHit: 'Cache hit 90%',
          contextPercent: '20%',
          contextRing: 20,
          cacheTtl: 'TTL 1s',
        },
        details: {
          cacheExpiresAt: new Date(Date.now() - 5000).toISOString(),
        },
        raw: { tokPerSec: 85, speedSource: 'fallback' },
      },
    },
  });

  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  assert.equal(bar.querySelector('.t3s-speed').getAttribute('data-value'), '85.0 tok/s');
  // L1: Expired cacheExpiresAt hides the TTL badge instead of sticking on "TTL 1s".
  assert.equal(bar.querySelector('.t3s-ttl').hidden, true);
  // M2: Details popover shows Speed row with source label.
  bar.click();
  const popText = bar.querySelector('.t3s-popover').textContent;
  assert.match(popText, /Speed/);
  assert.match(popText, /Prev turn avg \(incl\. tools, idle\)/);

  sandbox.__T3_STATS_CLEANUP__();
});

test('M1/M2: real T3 text-delta chunk WS frames drive live speed while 8000-char bulk renders do not spike', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();
  class FakeWebSocket {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    emitMessage(data) {
      for (const fn of this._listeners.get('message') || []) fn({ data });
    }
  }
  sandbox.WebSocket = FakeWebSocket;

  const panel = document.createElement('section');
  const messageRow = document.createElement('div');
  messageRow.setAttribute('data-timeline-row-kind', 'message');
  messageRow.textContent = 'Initial';
  const composer = makeRealComposer();
  panel.appendChild(messageRow);
  panel.appendChild(composer.shell);
  document.body.appendChild(panel);

  runInject(sandbox);
  await delay(50);

  const ws = new sandbox.WebSocket('ws://localhost:3773');
  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-wire',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });

  // H1/M1: Real T3 Code server.asar text-delta wire shape: item-to-thread mapping learned from earlier frame,
  // then text-delta with string target and id (no threadId) is attributed accurately!
  ws.emitMessage(
    JSON.stringify({
      kind: 'turn-item-started',
      threadId: 'thread-wire',
      id: 'item-1',
    }),
  );
  ws.emitMessage(
    JSON.stringify({
      kind: 'text-delta',
      sequence: 1,
      target: 'turn-item',
      id: 'item-1',
      offset: 0,
      chunk: 'a'.repeat(120), // ~30 tokens over 200ms -> ~150 tok/s (smooth, not bulk)
    }),
  );
  // Unmapped text-delta from another unknown item must be ignored (no cross-thread bleed).
  ws.emitMessage(
    JSON.stringify({
      kind: 'text-delta',
      sequence: 99,
      target: 'turn-item',
      id: 'other-thread-item',
      offset: 0,
      chunk: 'x'.repeat(200),
    }),
  );
  await delay(200);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-wire',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥1.1k tok', cacheHit: 'Cache hit 50%', contextPercent: '11%', contextRing: 11 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });
  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  const speedAfterWire = Number.parseFloat(bar.querySelector('.t3s-speed').getAttribute('data-value'));
  assert.ok(speedAfterWire > 30 && speedAfterWire <= 350, `expected realistic live speed from mapped text-delta chunk, got ${speedAfterWire}`);

  // M2/M4: Sudden 8,000-char bulk DOM render in a single tick must be discarded and NOT spike!
  // Wait for EMA to expire, or check on a fresh bar/reset: here bulk render must not push speed above speedAfterWire.
  messageRow.textContent = 'z'.repeat(8000);
  await delay(160);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-wire',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥3.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '15%', contextRing: 15 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });
  const speedAfterBulk = Number.parseFloat(bar.querySelector('.t3s-speed').getAttribute('data-value'));
  assert.ok(speedAfterBulk <= speedAfterWire + 1, `bulk render must be discarded, got ${speedAfterBulk} vs ${speedAfterWire}`);

  // H1 counter synthesis: after a discarded bulk DOM render, subsequent smooth WS deltas must STILL drive live speed!
  ws.emitMessage(
    JSON.stringify({
      kind: 'text-delta',
      sequence: 2,
      target: 'turn-item',
      id: 'item-1',
      offset: 120,
      chunk: 'b'.repeat(80), // ~20 tokens over 200ms -> ~100 tok/s
    }),
  );
  await delay(200);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-wire',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥3.1k tok', cacheHit: 'Cache hit 50%', contextPercent: '15%', contextRing: 15 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });
  const tierAfterRecovery = bar.querySelector('.t3s-speed-item').getAttribute('data-speed-tier');
  assert.ok(tierAfterRecovery === 'fast' || tierAfterRecovery === 'turbo', `expected live recovery after bulk render, got ${tierAfterRecovery}`);

  // H1: Once WS deltas are active, delayed DOM paint of the exact same text must NOT double-count speed!
  const beforeDup = Number.parseFloat(bar.querySelector('.t3s-speed').getAttribute('data-value'));
  messageRow.textContent += 'b'.repeat(80);
  await delay(160);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-wire',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥3.1k tok', cacheHit: 'Cache hit 50%', contextPercent: '15%', contextRing: 15 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });
  const afterDomEcho = Number.parseFloat(bar.querySelector('.t3s-speed').getAttribute('data-value'));
  assert.ok(afterDomEcho <= beforeDup + 5, `H1: delayed DOM echo must not double-count WS speed (${afterDomEcho} vs ${beforeDup})`);

  sandbox.__T3_STATS_CLEANUP__();
});

test('L10: DOM-only 8000-char bulk render (no prior WS) is discarded by isBulkRender and keeps fallback speed', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();
  const panel = document.createElement('section');
  const messageRow = document.createElement('div');
  messageRow.setAttribute('data-timeline-row-kind', 'message');
  messageRow.textContent = 'Initial';
  const composer = makeRealComposer();
  panel.appendChild(messageRow);
  panel.appendChild(composer.shell);
  document.body.appendChild(panel);

  runInject(sandbox);
  await delay(50);

  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-dom-bulk',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });

  // Paint 8,000 chars in one DOM tick with ZERO WebSocket traffic -> must be discarded!
  messageRow.textContent = 'z'.repeat(8000);
  await delay(160);
  sandbox.__T3_STATS_UPDATE__({
    multi: true,
    byHost: {
      [h1]: {
        visible: true,
        available: true,
        threadId: 'thread-dom-bulk',
        isRunning: true,
        display: { speed: '20.0 tok/s', totalTokens: '≥3.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '15%', contextRing: 15 },
        raw: { tokPerSec: 20, speedSource: 'fallback' },
      },
    },
  });
  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  assert.equal(bar.querySelector('.t3s-speed').getAttribute('data-value'), '20.0 tok/s');

  sandbox.__T3_STATS_CLEANUP__();
});

test('M1: after WS stops for >1.5s, DOM fallback does not re-count text already rendered during WS', async () => {
  const { document, sandbox, makeRealComposer } = createFakeDom();
  class FakeWebSocket {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    emitMessage(data) {
      for (const fn of this._listeners.get('message') || []) fn({ data });
    }
  }
  sandbox.WebSocket = FakeWebSocket;

  const panel = document.createElement('section');
  const messageRow = document.createElement('div');
  messageRow.setAttribute('data-timeline-row-kind', 'message');
  messageRow.textContent = 'Start';
  const composer = makeRealComposer();
  panel.appendChild(messageRow);
  panel.appendChild(composer.shell);
  document.body.appendChild(panel);

  runInject(sandbox);
  await delay(50);

  const ws = new sandbox.WebSocket('ws://localhost:3773');
  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;
  const push = () =>
    sandbox.__T3_STATS_UPDATE__({
      multi: true,
      byHost: {
        [h1]: {
          visible: true,
          available: true,
          threadId: 'thread-m1-ws',
          isRunning: true,
          display: { speed: '10.0 tok/s', totalTokens: '≥1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
          raw: { tokPerSec: 10, speedSource: 'fallback' },
        },
      },
    });
  push();

  ws.emitMessage(JSON.stringify({ threadId: 'thread-m1-ws', id: 'm1-item' }));
  ws.emitMessage(
    JSON.stringify({
      kind: 'text-delta',
      target: 'turn-item',
      id: 'm1-item',
      chunk: 'a'.repeat(200),
    }),
  );
  // Same text renders to DOM while WS is active.
  messageRow.textContent += 'a'.repeat(200);
  await delay(180);
  push();

  // Now stop WS for >1.6s so DOM fallback becomes active again; DOM has NO new text!
  await delay(1650);
  push();
  await delay(180);
  push();
  const bar = document.querySelectorAll('[data-t3-stats-bar]')[0];
  const speedAfterSilence = Number.parseFloat(bar.querySelector('.t3s-speed').getAttribute('data-value'));
  assert.ok(speedAfterSilence < 30, `M1: silent DOM fallback must not spike from stale baseline, got ${speedAfterSilence}`);

  sandbox.__T3_STATS_CLEANUP__();
});

test('R11 M1/M5: split turn-item+message text-delta is deduplicated, and 2 forms in 1 composer-shell do not loop', async () => {
  const { document, sandbox } = createFakeDom();
  class FakeWebSocket {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    emitMessage(data) {
      for (const fn of this._listeners.get('message') || []) fn({ data });
    }
  }
  sandbox.WebSocket = FakeWebSocket;

  // M5: Two forms inside one composer-shell.
  const sharedShell = document.createElement('div');
  sharedShell.setAttribute('data-slot', 'composer-shell');
  const form1 = document.createElement('form');
  form1.setAttribute('data-chat-composer-form', 'true');
  const form2 = document.createElement('form');
  form2.setAttribute('data-chat-composer-form', 'true');
  sharedShell.append(form1, form2);
  document.body.appendChild(sharedShell);

  runInject(sandbox);
  await delay(80);
  const bars = document.querySelectorAll('[data-t3-stats-bar]');
  assert.equal(bars.length, 2);
  assert.equal(form1.nextElementSibling === bars[0], true, 'M5: each bar mounts after its own form');
  assert.equal(form2.nextElementSibling === bars[1], true, 'M5: second bar mounts after form2 without fighting');

  // M1: Split turn-item + mirrored message deltas + overlapping offset are counted once, not doubled.
  const ws = new sandbox.WebSocket('ws://localhost:3773');
  const h1 = sandbox.__T3_STATS_PROBE__().hosts[0].hostId;
  const push = () =>
    sandbox.__T3_STATS_UPDATE__({
      multi: true,
      byHost: {
        [h1]: {
          visible: true,
          available: true,
          threadId: 'thread-dedup',
          isRunning: true,
          display: { speed: '10.0 tok/s', totalTokens: '≥1.0k tok', cacheHit: 'Cache hit 50%', contextPercent: '10%', contextRing: 10 },
          raw: { tokPerSec: 10, speedSource: 'fallback' },
        },
      },
    });
  push();
  ws.emitMessage(JSON.stringify({ threadId: 'thread-dedup', id: 'ti-1' }));
  ws.emitMessage(JSON.stringify({ threadId: 'thread-dedup', id: 'msg-1' }));
  ws.emitMessage(JSON.stringify({ kind: 'text-delta', target: 'turn-item', id: 'ti-1', offset: 0, chunk: 'a'.repeat(80) }));
  // Duplicate mirrored message frame + overlapping offset retransmit must be ignored:
  ws.emitMessage(JSON.stringify({ kind: 'text-delta', target: 'message', id: 'msg-1', offset: 0, chunk: 'a'.repeat(80) }));
  ws.emitMessage(JSON.stringify({ kind: 'text-delta', target: 'turn-item', id: 'ti-1', offset: 0, chunk: 'a'.repeat(80) }));
  await delay(250);
  push();
  const speed = Number.parseFloat(bars[0].querySelector('.t3s-speed').getAttribute('data-value'));
  // 80 chars = 20 tokens over ~0.25s -> ~80 tok/s (if doubled/tripled it would be 160-240 tok/s).
  assert.ok(speed > 30 && speed < 130, `M1: expected ~80 tok/s without doubling, got ${speed}`);

  sandbox.__T3_STATS_CLEANUP__();
});
