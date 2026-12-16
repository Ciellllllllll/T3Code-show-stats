(() => {
  'use strict';

  // Never inject into embedded iframes or non-T3 external origins (L4).
  try {
    if (window.top && window.top !== window) return;
    const href = String((window.location && window.location.href) || '').trim();
    if (
      !window.__T3_STATS_ALLOW_DEV__ &&
      href &&
      href !== 'about:blank' &&
      !/^(?:t3code:\/\/app(?:\/|$|\?|#)|https?:\/\/(?:127\.0\.0\.1|localhost):3773(?:\/|$|\?|#))/i.test(
        href,
      )
    ) {
      return;
    }
  } catch {
    return;
  }

  const BAR_ATTR = 'data-t3-stats-bar';
  const BAR_HOST_ATTR = 'data-t3-stats-host-id';
  const STYLE_ATTR = 'data-t3-stats-style';
  const FORM_SELECTOR = '[data-chat-composer-form]';
  const COMPOSER_HOST_SELECTOR = '[data-slot="composer-host"]';
  const SHELL_SELECTOR = '[data-slot="composer-shell"]';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 7.5;
  const SLOT_CELL_PX = 16;

  if (window.__T3_STATS_INSTALLED__ === true) {
    try {
      if (typeof window.__T3_STATS_SYNC__ === 'function') window.__T3_STATS_SYNC__();
    } catch {
      // Ignore re-injection races.
    }
    return;
  }

  function createDefaultPayload() {
    return {
      visible: true,
      available: false,
      isRunning: false,
      text: {
        speed: '-- tok/s',
        total: '0 tok',
        cache: 'Cache hit --%',
        context: '--%',
      },
      contextRing: 0,
      cacheTtl: '',
      cost: '',
      details: {},
    };
  }

  let fallbackPayload = createDefaultPayload();
  const payloadByHost = new Map();
  const instancesByHost = new Map();
  const hostIdMap = new WeakMap();
  let nextHostSeq = 1;

  let styleElement = null;
  let globalListenersBound = false;
  let onDocClick = null;
  let onDocKeyDown = null;
  let onDomContentLoaded = null;
  let observer = null;
  let booted = false;
  let syncing = false;
  let syncTimer = null;
  let liveTickTimer = null;
  let liveTickIntervalMs = 0;
  let lastUpdateAt = 0;
  const STALE_RUNNING_MS = 8000;

  // Live stream telemetry (WebSocket delta tap + scoped DOM streaming text length)
  // used strictly for live tok/s estimation (totals & context always come from DB).
  const wsStreamState = {
    installed: false,
    originalWebSocket: null,
    tokensByThread: new Map(),
    threadByItemId: new Map(),
    maxEndByItemKey: new Map(),
    lastTurnItemAtByThread: new Map(),
    lastAt: 0,
  };

  function rememberLru(map, key, value, maxSize) {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function rememberItemThread(itemId, threadId) {
    if (typeof itemId !== 'string' || !itemId || typeof threadId !== 'string' || !threadId) return;
    rememberLru(wsStreamState.threadByItemId, itemId, threadId, 500);
  }

  function estimateTokensFromText(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) < 128) ascii += 1;
      else nonAscii += 1;
    }
    return ascii / 4 + nonAscii / 1.5;
  }

  /**
   * Extracts per-thread token counts from WebSocket frames.
   * Learns `itemId/messageId -> threadId` from frames carrying both so T3 Code's
   * `{ kind: "text-delta", target: "message"|"turn-item"|"plan", id, chunk }`
   * frames are attributed accurately even when multiple threads run concurrently.
   * Unattributed deltas are dropped rather than bleeding across threads.
   */
  function extractDeltaTokensFromWsText(raw) {
    if (typeof raw !== 'string' || raw.length < 12 || raw.length > 65536) return null;
    if (
      raw.indexOf('threadId') === -1 &&
      raw.indexOf('appThreadId') === -1 &&
      raw.indexOf('text-delta') === -1 &&
      raw.indexOf('delta') === -1 &&
      raw.indexOf('textDelta') === -1
    ) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const scoped = new Map();
    const pickThreadId = (obj) => {
      if (!obj || typeof obj !== 'object') return null;
      const rawId =
        typeof obj.threadId === 'string'
          ? obj.threadId
          : typeof obj.appThreadId === 'string'
            ? obj.appThreadId
            : null;
      return rawId && rawId.trim() !== '' ? rawId.trim() : null;
    };
    const addTokens = (tid, amount) => {
      if (!(amount > 0) || !tid) return;
      scoped.set(tid, (scoped.get(tid) || 0) + amount);
    };
    const visit = (node, depth, inheritedThreadId) => {
      if (!node || depth > 6 || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 20; i += 1) {
          visit(node[i], depth + 1, inheritedThreadId);
        }
        return;
      }
      const ownTid =
        pickThreadId(node) ||
        (node.target && typeof node.target === 'object' ? pickThreadId(node.target) : null);
      let tid = ownTid || inheritedThreadId;
      if (tid) {
        if (typeof node.itemId === 'string' && node.itemId) rememberItemThread(node.itemId, tid);
        if (typeof node.messageId === 'string' && node.messageId) rememberItemThread(node.messageId, tid);
        if (typeof node.turnItemId === 'string' && node.turnItemId) rememberItemThread(node.turnItemId, tid);
        if (typeof node.id === 'string' && node.id && node.id !== tid) {
          rememberItemThread(node.id, tid);
        }
      } else if (typeof node.id === 'string' && node.id) {
        tid = wsStreamState.threadByItemId.get(node.id) || null;
        if (tid) rememberItemThread(node.id, tid);
      }
      if (node.kind === 'text-delta' && typeof node.chunk === 'string' && node.chunk.length > 0) {
        if (tid) {
          const targetKind = typeof node.target === 'string' ? node.target : '';
          const itemId = typeof node.id === 'string' ? node.id : '';
          const nowTs = Date.now();
          // M1: Deduplicate split `message` + `turn-item` frames for the same
          // streaming output and deduplicate overlapping `offset` ranges per item.
          let skipMirroredMessage = false;
          if (targetKind === 'turn-item' || (targetKind === 'message' && node.mirrorItemId)) {
            wsStreamState.lastTurnItemAtByThread.set(tid, nowTs);
          } else if (targetKind === 'message') {
            const lastTurnItemAt = wsStreamState.lastTurnItemAtByThread.get(tid) || 0;
            if (nowTs - lastTurnItemAt <= 1000) {
              skipMirroredMessage = true;
            }
          }
          if (!skipMirroredMessage) {
            let chunkText = node.chunk;
            if (itemId && typeof node.offset === 'number' && Number.isFinite(node.offset)) {
              const key = `${targetKind}:${itemId}`;
              const prevEnd = wsStreamState.maxEndByItemKey.get(key) || 0;
              const nextEnd = node.offset + chunkText.length;
              if (nextEnd <= prevEnd) {
                chunkText = '';
              } else {
                const overlap = Math.max(0, prevEnd - node.offset);
                if (overlap > 0) chunkText = chunkText.slice(overlap);
                rememberLru(wsStreamState.maxEndByItemKey, key, nextEnd, 500);
              }
            }
            if (chunkText.length > 0) {
              addTokens(tid, estimateTokensFromText(chunkText));
            }
          }
        }
      } else if (typeof node.delta === 'string' && node.delta.length > 0) {
        addTokens(tid, estimateTokensFromText(node.delta));
      } else if (typeof node.textDelta === 'string' && node.textDelta.length > 0) {
        addTokens(tid, estimateTokensFromText(node.textDelta));
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && i < 20; i += 1) {
        const key = keys[i];
        if (key === 'chunk' || key === 'delta' || key === 'textDelta' || key === 'threadId') continue;
        visit(node[key], depth + 1, tid);
      }
    };
    visit(parsed, 0, null);
    return scoped.size > 0 ? { scoped } : null;
  }

  function installWebSocketTap() {
    if (wsStreamState.installed) return;
    if (typeof window.WebSocket !== 'function' || typeof Proxy !== 'function') return;
    const NativeWebSocket = window.WebSocket;
    try {
      const ProxiedWebSocket = new Proxy(NativeWebSocket, {
        construct(target, args, newTarget) {
          const ws = Reflect.construct(target, args, newTarget);
          try {
            if (ws && typeof ws.addEventListener === 'function') {
              ws.addEventListener('message', (event) => {
                if (!wsStreamState.installed) return;
                try {
                  const extracted = extractDeltaTokensFromWsText(event && event.data);
                  if (!extracted) return;
                  for (const [tid, tok] of extracted.scoped.entries()) {
                    if (
                      !wsStreamState.tokensByThread.has(tid) &&
                      wsStreamState.tokensByThread.size >= 50
                    ) {
                      const oldestKey = wsStreamState.tokensByThread.keys().next().value;
                      if (oldestKey !== undefined) wsStreamState.tokensByThread.delete(oldestKey);
                    }
                    wsStreamState.tokensByThread.set(
                      tid,
                      (wsStreamState.tokensByThread.get(tid) || 0) + tok,
                    );
                  }
                  wsStreamState.lastAt = Date.now();
                } catch {
                  // Never disrupt app WebSocket traffic.
                }
              });
            }
          } catch {
            // Ignore listener failures.
          }
          return ws;
        },
      });
      wsStreamState.originalWebSocket = NativeWebSocket;
      wsStreamState.installed = true;
      window.WebSocket = ProxiedWebSocket;
    } catch {
      // Ignore if WebSocket is non-writable.
    }
  }

  function getWsTokensForThread(threadId) {
    if (threadId && wsStreamState.tokensByThread.has(threadId)) {
      return wsStreamState.tokensByThread.get(threadId) || 0;
    }
    return 0;
  }

  function findScopeForHost(host) {
    if (!host) return null;
    if (typeof host.closest === 'function') {
      const scoped = host.closest(
        '[data-thread-id], [data-thread-key], [role="tabpanel"], section, main, [data-slot="sidebar-inset"]',
      );
      if (scoped && typeof scoped.querySelectorAll === 'function') return scoped;
    }
    return instancesByHost.size <= 1 ? document : null;
  }

  /**
   * Measures incremental token growth per DOM node for active assistant message
   * rows (excluding `work-live` tool rows and `working` elapsed-time labels).
   * Newly seen nodes are seeded at their current length so expanding collapsed
   * blocks does not spike tok/s.
   */
  function measureDomStreamingDelta(host, seenLengths) {
    const scope = findScopeForHost(host);
    if (!scope || typeof scope.querySelectorAll !== 'function') return 0;
    let messageNodes;
    try {
      messageNodes = scope.querySelectorAll('[data-timeline-row-kind="message"]');
    } catch {
      return 0;
    }
    if (!messageNodes || messageNodes.length === 0) return 0;
    // L4: Skip user messages so sending a follow-up while streaming does not
    // stop measuring the assistant's active response row above it.
    let node = null;
    for (let i = messageNodes.length - 1; i >= 0; i -= 1) {
      const candidate = messageNodes[i];
      if (!candidate || typeof candidate !== 'object') continue;
      const role =
        typeof candidate.getAttribute === 'function'
          ? candidate.getAttribute('data-message-role')
          : null;
      if (role && role.toLowerCase() === 'user') continue;
      node = candidate;
      break;
    }
    if (!node) return 0;
    const text = node.textContent;
    const current = typeof text === 'string' && text.length > 0 ? estimateTokensFromText(text) : 0;
    let delta = 0;
    if (seenLengths.has(node)) {
      const prev = seenLengths.get(node);
      if (current > prev) delta = current - prev;
    }
    seenLengths.set(node, current);
    return delta;
  }

  const STYLE_TEXT = `
[data-t3-stats-bar] {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 10px;
  width: 100%;
  min-width: 0;
  margin: 0 auto;
  padding: 5px 14px;
  box-sizing: border-box;
  overflow: visible;
  color: color-mix(in oklab, var(--muted-foreground, #8b8f98) 84%, transparent);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 450;
  line-height: 20px;
  letter-spacing: -0.008em;
  white-space: nowrap;
  user-select: none;
  -webkit-user-select: none;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
[data-t3-stats-bar][hidden] {
  display: none !important;
}
[data-t3-stats-bar][data-docked="true"] {
  margin: -12px auto 6px;
  padding: 17px 14px 6px;
  border-radius: 0 0 16px 16px;
  background: color-mix(in oklab, var(--card, #111114) 86%, transparent);
  border: 1px solid color-mix(in oklab, var(--border, #ffffff) 14%, transparent);
  border-top: 0;
}
[data-t3-stats-bar] .t3s-group {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
[data-t3-stats-bar] .t3s-group-left {
  flex: 1 1 auto;
  overflow: hidden;
  padding: 4px 0 4px 5px;
  margin: -4px 0 -4px -5px;
}
[data-t3-stats-bar] .t3s-group-right {
  flex: 0 0 auto;
  gap: 10px;
}
[data-t3-stats-bar] .t3s-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  min-width: 0;
  height: 20px;
  padding: 0 3px;
  border-radius: 5px;
  transition: color 140ms ease, background-color 140ms ease;
}
[data-t3-stats-bar] .t3s-item:hover {
  color: var(--foreground, currentColor);
  background-color: color-mix(in oklab, currentColor 7%, transparent);
}
[data-t3-stats-bar] .t3s-divider {
  flex: 0 0 auto;
  width: 1px;
  height: 10px;
  background: color-mix(in oklab, currentColor 18%, transparent);
}
[data-t3-stats-bar] .t3s-db-icon {
  display: block;
  flex: 0 0 auto;
  width: 12px;
  height: 12px;
  opacity: 0.65;
}
[data-t3-stats-bar] .t3s-ring {
  display: block;
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  overflow: visible;
}
[data-t3-stats-bar] .t3s-ring-track {
  opacity: 0.2;
}
[data-t3-stats-bar] .t3s-ring-value {
  transition: stroke-dashoffset 280ms cubic-bezier(0.22, 1, 0.36, 1), stroke 220ms ease;
}
[data-t3-stats-bar] .t3s-context-item[data-level="warn"] .t3s-ring-value,
[data-t3-stats-bar] .t3s-context-item[data-level="warn"] .t3s-context {
  color: #e5a93c;
}
[data-t3-stats-bar] .t3s-context-item[data-level="high"] .t3s-ring-value,
[data-t3-stats-bar] .t3s-context-item[data-level="high"] .t3s-context {
  color: #e5534b;
}
[data-t3-stats-bar] .t3s-live {
  display: none;
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--primary, #60a5fa);
  box-shadow: 0 0 0 2.5px color-mix(in oklab, var(--primary, #60a5fa) 24%, transparent);
}
@keyframes t3s-pulse {
  0%, 100% {
    transform: scale(1);
    box-shadow: 0 0 0 2px color-mix(in oklab, currentColor 24%, transparent);
  }
  50% {
    transform: scale(1.18);
    box-shadow: 0 0 0 4.5px color-mix(in oklab, currentColor 8%, transparent);
  }
}
[data-t3-stats-bar].t3s-running .t3s-live {
  display: inline-block;
  color: var(--primary, #60a5fa);
  animation: t3s-pulse 1.2s ease-in-out infinite;
}
[data-t3-stats-bar] .t3s-speed,
[data-t3-stats-bar] .t3s-context {
  color: color-mix(in oklab, var(--foreground, currentColor) 84%, transparent);
  font-weight: 500;
}
[data-t3-stats-bar].t3s-running .t3s-speed {
  color: var(--foreground, currentColor);
  font-weight: 600;
}
[data-t3-stats-bar].t3s-running .t3s-speed-item[data-speed-tier="idle"] .t3s-speed {
  color: color-mix(in oklab, var(--muted-foreground, #8b8f98) 90%, transparent);
  font-weight: 450;
}
[data-t3-stats-bar].t3s-running .t3s-speed-item[data-speed-tier="fast"] .t3s-live {
  background: #38bdf8;
  color: #38bdf8;
}
[data-t3-stats-bar].t3s-running .t3s-speed-item[data-speed-tier="fast"] .t3s-speed {
  color: #7dd3fc;
}
[data-t3-stats-bar].t3s-running .t3s-speed-item[data-speed-tier="turbo"] .t3s-live {
  background: #34d399;
  color: #34d399;
}
[data-t3-stats-bar].t3s-running .t3s-speed-item[data-speed-tier="turbo"] .t3s-speed {
  color: #6ee7b7;
}
[data-t3-stats-bar][data-t3-stats-available="false"] {
  opacity: 0.65;
}
[data-t3-stats-bar] .t3s-divider[hidden],
[data-t3-stats-bar] .t3s-cost-item[hidden] {
  display: none !important;
}
[data-t3-stats-bar] .t3s-ttl {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 16px;
  padding: 0 5px;
  border: 1px solid color-mix(in oklab, currentColor 14%, transparent);
  border-radius: 4px;
  background: color-mix(in oklab, currentColor 7%, transparent);
  font-size: 10px;
  line-height: 1;
  opacity: 0.85;
}
[data-t3-stats-bar] .t3s-ttl[hidden] {
  display: none !important;
}
[data-t3-stats-bar] .t3s-cost-item {
  color: color-mix(in oklab, var(--foreground, currentColor) 76%, transparent);
}
[data-t3-stats-bar] .t3s-slot-text {
  display: inline-flex;
  align-items: center;
  height: ${SLOT_CELL_PX}px;
  line-height: ${SLOT_CELL_PX}px;
}
[data-t3-stats-bar] .t3s-slot {
  display: inline-block;
  position: relative;
  height: ${SLOT_CELL_PX}px;
  line-height: ${SLOT_CELL_PX}px;
  overflow: hidden;
}
[data-t3-stats-bar] .t3s-slot-reel {
  display: flex;
  flex-direction: column;
  line-height: ${SLOT_CELL_PX}px;
  transform: translateY(0px);
  transition: transform 210ms cubic-bezier(0.2, 0.9, 0.25, 1.06);
  will-change: transform;
}
[data-t3-stats-bar] .t3s-slot-digit {
  display: flex;
  align-items: center;
  justify-content: center;
  height: ${SLOT_CELL_PX}px;
  line-height: ${SLOT_CELL_PX}px;
  flex: 0 0 ${SLOT_CELL_PX}px;
}
[data-t3-stats-bar] .t3s-slot-static {
  display: inline-flex;
  align-items: center;
  height: ${SLOT_CELL_PX}px;
  line-height: ${SLOT_CELL_PX}px;
  white-space: pre;
}
[data-t3-stats-bar] .t3s-details-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  padding: 0 3px;
  opacity: 0.65;
}
[data-t3-stats-bar] .t3s-details-toggle:hover,
[data-t3-stats-bar].t3s-details-open .t3s-details-toggle {
  opacity: 1;
  color: var(--foreground, currentColor);
}
[data-t3-stats-bar] .t3s-details-toggle:focus-visible {
  outline: 1px solid var(--primary, currentColor);
  outline-offset: -1px;
}
[data-t3-stats-bar] .t3s-chevron {
  display: block;
  width: 12px;
  height: 12px;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
[data-t3-stats-bar].t3s-details-open .t3s-chevron {
  transform: rotate(180deg);
}
[data-t3-stats-bar] .t3s-popover {
  position: absolute;
  right: 10px;
  bottom: calc(100% + 10px);
  z-index: 60;
  box-sizing: border-box;
  width: max-content;
  min-width: 268px;
  max-width: min(420px, calc(100vw - 24px));
  max-height: min(70vh, 380px);
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--border, color-mix(in oklab, currentColor 18%, transparent));
  border-radius: 10px;
  background: var(--popover, #141416);
  color: var(--popover-foreground, var(--foreground, CanvasText));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36), 0 1px 0 color-mix(in oklab, white 6%, transparent) inset;
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.45;
  letter-spacing: 0;
  white-space: normal;
  text-align: left;
  cursor: default;
  user-select: text;
  -webkit-user-select: text;
}
[data-t3-stats-bar] .t3s-popover[hidden] {
  display: none !important;
}
[data-t3-stats-bar] .t3s-popover-title {
  margin-bottom: 6px;
  padding-bottom: 5px;
  border-bottom: 1px solid color-mix(in oklab, var(--border, currentColor) 55%, transparent);
  color: var(--foreground, CanvasText);
  font-size: 11.5px;
  font-weight: 600;
}
[data-t3-stats-bar] .t3s-detail-row {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 8px;
  padding: 2.5px 0;
}
[data-t3-stats-bar] .t3s-detail-label {
  color: var(--muted-foreground, currentColor);
  opacity: 0.85;
}
[data-t3-stats-bar] .t3s-detail-value {
  min-width: 0;
  color: var(--foreground, CanvasText);
  overflow-wrap: anywhere;
}
[data-t3-stats-bar] .t3s-detail-sub {
  color: var(--muted-foreground, currentColor);
  font-size: 10.5px;
  opacity: 0.8;
}
@media (prefers-reduced-motion: reduce) {
  [data-t3-stats-bar] .t3s-slot-reel,
  [data-t3-stats-bar] .t3s-ring-value,
  [data-t3-stats-bar] .t3s-chevron {
    transition: none !important;
  }
  [data-t3-stats-bar].t3s-running .t3s-live {
    animation: none !important;
  }
}
`;

  function isDigitChar(ch) {
    return ch >= '0' && ch <= '9';
  }

  function createDigitReel(digit) {
    const slot = document.createElement('span');
    slot.className = 't3s-slot';
    slot.setAttribute('aria-hidden', 'true');
    const reel = document.createElement('span');
    reel.className = 't3s-slot-reel';
    for (let d = 0; d <= 9; d += 1) {
      const cell = document.createElement('span');
      cell.className = 't3s-slot-digit';
      cell.textContent = String(d);
      reel.appendChild(cell);
    }
    reel.style.transform = `translateY(-${digit * SLOT_CELL_PX}px)`;
    slot.appendChild(reel);
    slot._t3sReel = reel;
    slot._t3sDigit = digit;
    return slot;
  }

  function createStaticToken(text) {
    const span = document.createElement('span');
    span.className = 't3s-slot-static';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = text;
    return span;
  }

  function tokenizeSlotText(text) {
    const tokens = [];
    let buffer = '';
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (isDigitChar(ch)) {
        if (buffer) {
          tokens.push({ kind: 'static', value: buffer });
          buffer = '';
        }
        tokens.push({ kind: 'digit', value: Number(ch) });
      } else {
        buffer += ch;
      }
    }
    if (buffer) tokens.push({ kind: 'static', value: buffer });
    return tokens;
  }

  /**
   * Renders text with rolling slot-machine digit reels for 0-9 while preserving
   * `data-value` and `aria-label` for accessibility and testing.
   */
  function renderSlotText(container, value) {
    if (!container) return;
    const next = value === null || value === undefined ? '' : String(value);
    if (container._t3sLastValue === next) return;
    const hadPrevious = container._t3sLastValue !== undefined;
    container._t3sLastValue = next;
    container.setAttribute('data-value', next);
    if (next) container.setAttribute('aria-label', next);
    else container.removeAttribute('aria-label');

    const tokens = tokenizeSlotText(next);
    const prevTokens = container._t3sTokens || null;
    const prevNodes = container._t3sNodes || null;

    const sameShape =
      Array.isArray(prevTokens) &&
      Array.isArray(prevNodes) &&
      prevTokens.length === tokens.length &&
      prevTokens.every(
        (tok, idx) =>
          tok.kind === tokens[idx].kind &&
          (tok.kind === 'digit' || tok.value === tokens[idx].value),
      );

    if (container._t3sRafId !== undefined && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(container._t3sRafId);
      container._t3sRafId = undefined;
    }

    if (sameShape) {
      for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx];
        if (tok.kind !== 'digit') continue;
        const slotNode = prevNodes[idx];
        if (slotNode && slotNode._t3sReel && slotNode._t3sDigit !== tok.value) {
          slotNode._t3sDigit = tok.value;
          slotNode._t3sReel.style.transform = `translateY(-${tok.value * SLOT_CELL_PX}px)`;
        }
      }
      container._t3sTokens = tokens;
      return;
    }

    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }

    const nextNodes = [];
    let needsRollIn = false;
    for (const tok of tokens) {
      if (tok.kind === 'digit') {
        const startDigit = hadPrevious ? 0 : tok.value;
        const slotNode = createDigitReel(startDigit);
        container.appendChild(slotNode);
        nextNodes.push(slotNode);
        if (hadPrevious && startDigit !== tok.value) {
          needsRollIn = true;
        }
      } else {
        const staticNode = createStaticToken(tok.value);
        container.appendChild(staticNode);
        nextNodes.push(staticNode);
      }
    }
    container._t3sTokens = tokens;
    container._t3sNodes = nextNodes;

    if (needsRollIn) {
      // Read the latest tokens/nodes at paint time so rapid updates before rAF
      // never get overwritten by stale target digits.
      const applyLatestTargets = () => {
        container._t3sRafId = undefined;
        const currentTokens = container._t3sTokens;
        const currentNodes = container._t3sNodes;
        if (!Array.isArray(currentTokens) || !Array.isArray(currentNodes)) return;
        for (let idx = 0; idx < currentTokens.length; idx += 1) {
          const tok = currentTokens[idx];
          const slotNode = currentNodes[idx];
          if (tok && tok.kind === 'digit' && slotNode && slotNode._t3sReel) {
            slotNode._t3sDigit = tok.value;
            slotNode._t3sReel.style.transform = `translateY(-${tok.value * SLOT_CELL_PX}px)`;
          }
        }
      };
      if (typeof window.requestAnimationFrame === 'function') {
        container._t3sRafId = window.requestAnimationFrame(applyLatestTargets);
      } else {
        applyLatestTargets();
      }
    }
  }

  function ensureStyle() {
    if (styleElement && styleElement.isConnected) return;
    const root = document.head || document.documentElement;
    if (!root) return;
    const existing = document.querySelector(`style[${STYLE_ATTR}]`);
    if (existing) {
      styleElement = existing;
      return;
    }
    const style = document.createElement('style');
    style.setAttribute(STYLE_ATTR, '');
    style.textContent = STYLE_TEXT;
    root.appendChild(style);
    styleElement = style;
  }

  function createSvgElement(name, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) {
      node.setAttribute(key, String(value));
    }
    return node;
  }

  function getHostId(host) {
    let id = hostIdMap.get(host);
    if (!id) {
      id = `h${nextHostSeq++}`;
      hostIdMap.set(host, id);
    }
    return id;
  }

  function extractThreadIdFromProps(props) {
    if (!props || typeof props !== 'object') return null;
    const candidates = [
      props.threadId,
      props.activeThreadId,
      props.composerDraftTarget && props.composerDraftTarget.threadId,
      props.threadRef && props.threadRef.threadId,
      props.thread && props.thread.id,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        return candidate.trim();
      }
    }
    return null;
  }

  function findFiberOnElement(element) {
    if (!element || typeof element !== 'object') return null;
    let keys;
    try {
      keys = Object.keys(element);
    } catch {
      return null;
    }
    for (const key of keys) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        return element[key] || null;
      }
    }
    return null;
  }

  /**
   * Resolves the threadId bound to a specific composer host (including subagent
   * side panels and split views) via React Fiber props or nearby DOM attributes.
   */
  function extractHostThreadId(host) {
    if (!host) return null;

    // 1. Check DOM attributes directly on or enclosing the host.
    if (typeof host.closest === 'function') {
      const attrNode = host.closest('[data-thread-id], [data-thread-key]');
      if (attrNode && typeof attrNode.getAttribute === 'function') {
        const raw =
          attrNode.getAttribute('data-thread-id') || attrNode.getAttribute('data-thread-key');
        if (raw && raw.trim() !== '') return raw.trim();
      }
    } else if (typeof host.getAttribute === 'function') {
      const raw = host.getAttribute('data-thread-id') || host.getAttribute('data-thread-key');
      if (raw && raw.trim() !== '') return raw.trim();
    }

    // 2. Walk React Fiber upwards from the composer host (or nearby ancestors).
    let cursorEl = host;
    for (let depth = 0; depth < 6 && cursorEl; depth += 1) {
      let fiber = findFiberOnElement(cursorEl);
      for (let step = 0; step < 45 && fiber; step += 1) {
        const fromMemo = extractThreadIdFromProps(fiber.memoizedProps);
        if (fromMemo) return fromMemo;
        const fromPending = extractThreadIdFromProps(fiber.pendingProps);
        if (fromPending) return fromPending;
        fiber = fiber.return;
      }
      cursorEl = cursorEl.parentNode;
    }

    return null;
  }

  function isRendered(node) {
    if (!node || !node.isConnected) return false;
    if (typeof node.getClientRects !== 'function') return true;
    return node.getClientRects().length > 0;
  }

  function findHosts() {
    const forms = Array.from(document.querySelectorAll(FORM_SELECTOR));
    const shells = Array.from(document.querySelectorAll(SHELL_SELECTOR));
    const hosts = [];
    const seen = new Set();

    const addIfNew = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      hosts.push(node);
    };

    for (const form of forms) {
      addIfNew(form);
    }
    for (const shell of shells) {
      const overlapsForm = forms.some(
        (form) =>
          (typeof shell.contains === 'function' && shell.contains(form)) ||
          (typeof form.contains === 'function' && form.contains(shell)),
      );
      if (!overlapsForm) addIfNew(shell);
    }

    const rendered = hosts.filter(isRendered);
    return rendered.length > 0 ? rendered : hosts;
  }

  function formatCountdownMs(remainingMs) {
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '';
    const totalSeconds = Math.ceil(remainingMs / 1000);
    if (totalSeconds < 60) return `TTL ${totalSeconds}s`;
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return minutes > 0 ? `TTL ${hours}h${minutes}m` : `TTL ${hours}h`;
    }
    return `TTL ${minutes}m${String(seconds).padStart(2, '0')}s`;
  }

  function normalizePayload(payload) {
    const display = payload.display && typeof payload.display === 'object' ? payload.display : {};
    const speed = display.speed;
    const total = display.totalTokens;
    const cache = display.cacheHit;
    const context = display.contextPercent;
    const details =
      payload.details && typeof payload.details === 'object' ? payload.details : {};
    let cacheTtl = typeof display.cacheTtl === 'string' ? display.cacheTtl : '';
    if (!cacheTtl && typeof details.cacheTtl === 'string' && details.cacheTtl !== 'expired') {
      cacheTtl = `TTL ${details.cacheTtl}`;
    }
    let cost = typeof display.cost === 'string' ? display.cost : '';
    if (!cost && typeof details.cost === 'string') cost = details.cost;
    return {
      visible: payload.visible !== false,
      available: payload.available !== false,
      threadId: typeof payload.threadId === 'string' && payload.threadId ? payload.threadId : null,
      isRunning: Boolean(payload.isRunning || payload.status === 'running'),
      text: {
        speed: typeof speed === 'string' ? speed : '-- tok/s',
        total: typeof total === 'string' ? total : '0 tok',
        cache: typeof cache === 'string' ? cache : 'Cache hit --%',
        context: typeof context === 'string' ? context : '--%',
      },
      contextRing:
        typeof display.contextRing === 'number' && Number.isFinite(display.contextRing)
          ? display.contextRing
          : 0,
      cacheTtl,
      cost,
      details,
      raw: payload.raw && typeof payload.raw === 'object' ? payload.raw : null,
    };
  }

  function createBarInstance(hostId) {
    const root = document.createElement('div');
    root.setAttribute(BAR_ATTR, '');
    root.setAttribute(BAR_HOST_ATTR, hostId);
    root.className = 't3s-bar';
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Thread statistics');
    root.setAttribute('data-t3-stats-available', 'false');

    const makeItem = (className) => {
      const item = document.createElement('span');
      item.className = `t3s-item ${className}`;
      return item;
    };
    const makeDivider = () => {
      const div = document.createElement('span');
      div.className = 't3s-divider';
      div.setAttribute('aria-hidden', 'true');
      return div;
    };

    const speedItem = makeItem('t3s-speed-item');
    const liveDot = document.createElement('span');
    liveDot.className = 't3s-live';
    liveDot.setAttribute('aria-hidden', 'true');
    const speedText = document.createElement('span');
    speedText.className = 't3s-value t3s-speed t3s-slot-text';
    speedItem.append(liveDot, speedText);

    const totalItem = makeItem('t3s-total-item');
    const dbIcon = createSvgElement('svg', {
      class: 't3s-db-icon',
      viewBox: '0 0 16 16',
      width: 13,
      height: 13,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.35,
      'aria-hidden': 'true',
      focusable: 'false',
    });
    dbIcon.append(
      createSvgElement('ellipse', { cx: 8, cy: 3.5, rx: 5, ry: 2 }),
      createSvgElement('path', { d: 'M3 3.5v9c0 1.1 2.24 2 5 2s5-.9 5-2v-9' }),
      createSvgElement('path', { d: 'M3 8c0 1.1 2.24 2 5 2s5-.9 5-2' }),
    );
    const totalText = document.createElement('span');
    totalText.className = 't3s-value t3s-total t3s-slot-text';
    totalItem.append(dbIcon, totalText);

    const cacheItem = makeItem('t3s-cache-item');
    const cacheText = document.createElement('span');
    cacheText.className = 't3s-value t3s-cache t3s-slot-text';
    const ttlBadge = document.createElement('span');
    ttlBadge.className = 't3s-ttl t3s-slot-text';
    ttlBadge.hidden = true;
    cacheItem.append(cacheText, ttlBadge);

    const contextItem = makeItem('t3s-context-item');
    const svg = createSvgElement('svg', {
      class: 't3s-ring',
      viewBox: '0 0 20 20',
      width: 14,
      height: 14,
      'aria-hidden': 'true',
      focusable: 'false',
    });
    const track = createSvgElement('circle', {
      class: 't3s-ring-track',
      cx: 10,
      cy: 10,
      r: 7.5,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.6,
    });
    const ringValue = createSvgElement('circle', {
      class: 't3s-ring-value',
      cx: 10,
      cy: 10,
      r: 7.5,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.6,
      'stroke-linecap': 'round',
      'stroke-dasharray': RING_CIRCUMFERENCE.toFixed(3),
      'stroke-dashoffset': RING_CIRCUMFERENCE.toFixed(3),
      transform: 'rotate(-90 10 10)',
    });
    svg.append(track, ringValue);
    const contextText = document.createElement('span');
    contextText.className = 't3s-value t3s-context t3s-slot-text';
    contextItem.append(svg, contextText);

    const costSeparator = makeDivider();
    costSeparator.hidden = true;
    const costItem = makeItem('t3s-cost-item');
    costItem.hidden = true;
    const costText = document.createElement('span');
    costText.className = 't3s-value t3s-cost t3s-slot-text';
    costItem.appendChild(costText);

    const detailsToggle = document.createElement('button');
    detailsToggle.setAttribute('type', 'button');
    detailsToggle.className = 't3s-item t3s-details-toggle';
    detailsToggle.setAttribute('aria-label', 'Toggle thread stats details');
    detailsToggle.setAttribute('aria-haspopup', 'dialog');
    detailsToggle.setAttribute('aria-expanded', 'false');
    const chevronSvg = createSvgElement('svg', {
      class: 't3s-chevron',
      viewBox: '0 0 12 12',
      width: 12,
      height: 12,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    });
    chevronSvg.appendChild(createSvgElement('path', { d: 'M3 7.5L6 4.5L9 7.5' }));
    detailsToggle.appendChild(chevronSvg);

    const popover = document.createElement('div');
    popover.className = 't3s-popover';
    popover.hidden = true;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Thread statistics details');
    const popoverTitle = document.createElement('div');
    popoverTitle.className = 't3s-popover-title';
    popoverTitle.textContent = 'Thread details';
    const popoverBody = document.createElement('div');
    popoverBody.className = 't3s-popover-body';
    popover.append(popoverTitle, popoverBody);

    const leftGroup = document.createElement('div');
    leftGroup.className = 't3s-group t3s-group-left';
    leftGroup.append(
      speedItem,
      makeDivider(),
      totalItem,
      cacheItem,
    );

    const rightGroup = document.createElement('div');
    rightGroup.className = 't3s-group t3s-group-right';
    rightGroup.append(
      costItem,
      costSeparator,
      contextItem,
      detailsToggle,
    );

    root.append(leftGroup, rightGroup, popover);

    const instance = {
      hostId,
      host: null,
      bar: root,
      speedItem,
      contextItem,
      ringValue,
      speedText,
      totalText,
      cacheText,
      ttlBadge,
      contextText,
      costItem,
      costText,
      costSeparator,
      detailsToggle,
      popover,
      popoverBody,
      detailsOpen: false,
      detailsSignature: null,
      liveMeter: {
        active: false,
        threadId: null,
        hasWsStream: false,
        lastWsAt: 0,
        lastWsTokens: 0,
        domNodeTokens: new WeakMap(),
        accumulatedTokens: 0,
        history: [],
        emaSpeed: null,
        lastActiveAt: 0,
      },
    };

    if (typeof root.addEventListener === 'function') {
      root.addEventListener('click', (event) => {
        const target = event && event.target;
        if (
          popover &&
          target &&
          typeof popover.contains === 'function' &&
          popover.contains(target)
        ) {
          return;
        }
        setInstanceDetailsOpen(instance, !instance.detailsOpen);
      });
    }

    return instance;
  }

  function applyDetailsOpenState(instance) {
    if (!instance || !instance.bar || !instance.popover || !instance.detailsToggle) return;
    instance.popover.hidden = !instance.detailsOpen;
    instance.detailsToggle.setAttribute('aria-expanded', instance.detailsOpen ? 'true' : 'false');
    instance.bar.classList.toggle('t3s-details-open', instance.detailsOpen);
  }

  function setInstanceDetailsOpen(instance, open) {
    if (!instance) return;
    if (open) {
      for (const other of instancesByHost.values()) {
        if (other !== instance && other.detailsOpen) {
          other.detailsOpen = false;
          applyDetailsOpenState(other);
        }
      }
    }
    instance.detailsOpen = Boolean(open);
    applyDetailsOpenState(instance);
  }

  function buildDetailRows(details, liveTtlLabel, speedInfo) {
    const d = details && typeof details === 'object' ? details : {};
    const rows = [];
    if (speedInfo && typeof speedInfo.value === 'string') {
      rows.push({
        label: 'Speed',
        value: speedInfo.value,
        subs: speedInfo.sub ? [speedInfo.sub] : [],
      });
    }
    const models = Array.isArray(d.models)
      ? d.models.filter((model) => typeof model === 'string' && model.trim() !== '')
      : [];
    const model =
      typeof d.model === 'string' && d.model.trim() !== '' ? d.model : (models[0] ?? null);
    const modelSubs = [];
    if (models.length > 0 && !(models.length === 1 && models[0] === model)) {
      modelSubs.push(`Used: ${models.join(', ')}`);
    }
    rows.push({ label: 'Model', value: model ?? '--', subs: modelSubs });

    const turnDuration =
      typeof d.turnDuration === 'string' && d.turnDuration ? d.turnDuration : null;
    const totalTurnDuration =
      typeof d.totalTurnDuration === 'string' && d.totalTurnDuration
        ? d.totalTurnDuration
        : null;
    rows.push({
      label: 'Turn time',
      value: turnDuration ?? '--',
      subs: [`Total: ${totalTurnDuration ?? '--'}`],
    });

    const reasoning =
      typeof d.reasoningTokens === 'string' && d.reasoningTokens ? d.reasoningTokens : null;
    const latestReasoning =
      typeof d.latestReasoningTokens === 'string' && d.latestReasoningTokens
        ? d.latestReasoningTokens
        : null;
    rows.push({
      label: 'Reasoning',
      value: reasoning ?? '0',
      subs: latestReasoning ? [`Latest turn: ${latestReasoning}`] : [],
    });

    const cacheWrite =
      typeof d.cacheCreationTokens === 'string' && d.cacheCreationTokens
        ? d.cacheCreationTokens
        : '0';
    rows.push({ label: 'Cache write', value: cacheWrite, subs: [] });

    const rawTtl = liveTtlLabel
      ? liveTtlLabel.replace(/^TTL\s+/i, '')
      : typeof d.cacheTtl === 'string' && d.cacheTtl
        ? d.cacheTtl
        : null;
    const ttlValue =
      rawTtl === 'expired' ? 'Expired' : rawTtl ? `${rawTtl} left` : 'Unavailable';
    const ttlSubs = [];
    if (typeof d.cacheTtlDuration === 'string' && d.cacheTtlDuration) {
      ttlSubs.push(`TTL: ${d.cacheTtlDuration}`);
    }
    rows.push({ label: 'Prompt cache', value: ttlValue, subs: ttlSubs });

    const cost = typeof d.cost === 'string' && d.cost ? d.cost : 'Unavailable';
    rows.push({ label: 'Est. cost', value: cost, subs: [] });

    const toolCalls =
      typeof d.toolCalls === 'number' && Number.isFinite(d.toolCalls) && d.toolCalls >= 0
        ? Math.round(d.toolCalls)
        : 0;
    const breakdown = Array.isArray(d.toolBreakdown) ? d.toolBreakdown : [];
    const topBreakdown = breakdown
      .filter((entry) => entry && typeof entry.type === 'string' && Number(entry.count) > 0)
      .slice(0, 4)
      .map((entry) => `${entry.type} ${Math.round(Number(entry.count))}`);
    rows.push({
      label: 'Tool calls',
      value: String(toolCalls),
      subs: topBreakdown.length > 0 ? [topBreakdown.join(', ')] : [],
    });

    const hasSubagents = Boolean(d.hasSubagents);
    const subagentCount =
      typeof d.subagentCount === 'number' && Number.isFinite(d.subagentCount) && d.subagentCount > 0
        ? Math.round(d.subagentCount)
        : 0;
    rows.push({
      label: 'Subagents',
      value: hasSubagents
        ? subagentCount > 0
          ? `Yes (${subagentCount})`
          : 'Yes'
        : 'No',
      subs: [],
    });

    const compactsValue =
      d.compactsAutomatically === true
        ? 'On'
        : d.compactsAutomatically === false
          ? 'Off'
          : 'Unknown';
    rows.push({ label: 'Auto-compact', value: compactsValue, subs: [] });

    return rows;
  }

  function renderDetails(instance, payload, liveTtlLabel, speedInfo) {
    if (!instance || !instance.popoverBody) return;
    const rows = buildDetailRows(payload.details, liveTtlLabel, speedInfo);
    const signature = JSON.stringify(rows);
    if (signature === instance.detailsSignature) return;
    instance.detailsSignature = signature;

    while (instance.popoverBody.firstChild) {
      instance.popoverBody.removeChild(instance.popoverBody.firstChild);
    }

    for (const row of rows) {
      const rowEl = document.createElement('div');
      rowEl.className = 't3s-detail-row';

      const labelEl = document.createElement('span');
      labelEl.className = 't3s-detail-label';
      labelEl.textContent = row.label;

      const valueEl = document.createElement('div');
      valueEl.className = 't3s-detail-value';
      const primaryEl = document.createElement('div');
      primaryEl.textContent = row.value;
      valueEl.appendChild(primaryEl);

      for (const sub of row.subs) {
        const subEl = document.createElement('div');
        subEl.className = 't3s-detail-sub';
        subEl.textContent = sub;
        valueEl.appendChild(subEl);
      }

      rowEl.append(labelEl, valueEl);
      instance.popoverBody.appendChild(rowEl);
    }
  }

  function resolveLiveCacheTtl(payload) {
    const expiresAt = payload.details && payload.details.cacheExpiresAt;
    if (typeof expiresAt === 'string' && expiresAt) {
      const ts = Date.parse(expiresAt);
      if (Number.isFinite(ts)) {
        return ts > Date.now() ? formatCountdownMs(ts - Date.now()) : '';
      }
    }
    return typeof payload.cacheTtl === 'string' ? payload.cacheTtl.trim() : '';
  }

  function renderInstance(instance, payload) {
    if (!instance || !instance.bar) return;
    const visible = payload.visible !== false;
    instance.bar.hidden = !visible;
    if (!visible) {
      if (instance.detailsOpen) setInstanceDetailsOpen(instance, false);
      return;
    }

    const text = payload.text || {};
    const nowMs = Date.now();
    const staleRunning =
      Boolean(payload.isRunning) && lastUpdateAt > 0 && nowMs - lastUpdateAt > STALE_RUNNING_MS;
    const running = Boolean(payload.isRunning) && !staleRunning;
    const meter = instance.liveMeter;
    let speedVal = text.speed || '-- tok/s';
    const totalVal = text.total || '0 tok';
    const contextVal = text.context || '--%';
    const ringPercent = Number(payload.contextRing);
    let numericSpeed =
      payload.raw && typeof payload.raw.tokPerSec === 'number' && Number.isFinite(payload.raw.tokPerSec)
        ? payload.raw.tokPerSec
        : null;

    // Live meter drives real-time tok/s only; totalTokens and context% always come
    // directly from DB snapshots to prevent double-counting.
    const rawSpeedSource = payload.raw && typeof payload.raw.speedSource === 'string'
      ? payload.raw.speedSource
      : null;
    let isLiveSpeed = Boolean(running && rawSpeedSource === 'running' && numericSpeed !== null);

    if (running && meter) {
      const payloadThreadId = payload.threadId || null;
      const wsTokens = getWsTokensForThread(payloadThreadId);
      if (!meter.active || meter.threadId !== payloadThreadId) {
        meter.active = true;
        meter.threadId = payloadThreadId;
        meter.hasWsStream = false;
        meter.lastWsAt = 0;
        meter.lastWsTokens = wsTokens;
        meter.domNodeTokens = new WeakMap();
        measureDomStreamingDelta(instance.host, meter.domNodeTokens);
        meter.accumulatedTokens = 0;
        meter.history = [{ tokens: 0, at: nowMs }];
        const seededSpeed =
          rawSpeedSource === 'running' && numericSpeed !== null
            ? Math.min(350, numericSpeed)
            : null;
        meter.emaSpeed = seededSpeed;
        meter.lastActiveAt = seededSpeed !== null ? nowMs : 0;
      } else {
        // H1/M1/L2: Once WebSocket deltas arrive for this turn, use WS exclusively while
        // active so delayed DOM paints of the same text are never double-counted.
        // Always refresh the DOM baseline on every tick so if WS goes silent for >1.5s,
        // falling back to DOM never re-counts already-rendered text.
        const tickWsDelta = Math.max(0, wsTokens - meter.lastWsTokens);
        meter.lastWsTokens = wsTokens;
        if (tickWsDelta > 0) {
          meter.hasWsStream = true;
          meter.lastWsAt = nowMs;
        }
        const domDelta = measureDomStreamingDelta(instance.host, meter.domNodeTokens);
        const wsActive = meter.hasWsStream && nowMs - meter.lastWsAt <= 1500;
        const tickDelta = wsActive ? tickWsDelta : domDelta;
        const lastSample = meter.history[meter.history.length - 1];
        const stepDt = lastSample ? Math.max(0.1, (nowMs - lastSample.at) / 1000) : 0.1;
        const isBulkRender = tickDelta >= 150 && tickDelta / stepDt > 350;
        if (isBulkRender) {
          meter.history = [{ tokens: meter.accumulatedTokens, at: nowMs }];
        } else {
          meter.accumulatedTokens += tickDelta;
          if (
            !lastSample ||
            meter.accumulatedTokens > lastSample.tokens ||
            nowMs - lastSample.at >= 140
          ) {
            meter.history.push({ tokens: meter.accumulatedTokens, at: nowMs });
          }
        }
        while (meter.history.length > 2 && nowMs - meter.history[0].at > 1400) {
          meter.history.shift();
        }
        if (meter.history.length >= 2) {
          const oldest = meter.history[0];
          const newest = meter.history[meter.history.length - 1];
          const dt = (newest.at - oldest.at) / 1000;
          const dTok = newest.tokens - oldest.tokens;
          if (dt >= 0.12 && dTok > 0) {
            const instant = Math.min(350, dTok / dt);
            meter.emaSpeed =
              meter.emaSpeed === null ? instant : meter.emaSpeed * 0.62 + instant * 0.38;
            if (tickDelta > 0) meter.lastActiveAt = nowMs;
          }
        }
        if (meter.emaSpeed !== null && nowMs - meter.lastActiveAt <= 1200) {
          numericSpeed = meter.emaSpeed;
          speedVal = `${meter.emaSpeed.toFixed(1)} tok/s`;
          isLiveSpeed = true;
        }
      }
    } else if (meter && meter.active) {
      meter.active = false;
      meter.threadId = null;
      meter.domNodeTokens = new WeakMap();
      meter.history = [];
      meter.emaSpeed = null;
      meter.accumulatedTokens = 0;
    }

    const cacheVal = text.cache || 'Cache hit --%';

    renderSlotText(instance.speedText, speedVal);
    renderSlotText(instance.totalText, totalVal);
    renderSlotText(instance.cacheText, cacheVal);
    renderSlotText(instance.contextText, contextVal);

    if (instance.speedItem) {
      const tier = !running || !isLiveSpeed
        ? 'idle'
        : numericSpeed !== null && numericSpeed >= 100
          ? 'turbo'
          : numericSpeed !== null && numericSpeed >= 50
            ? 'fast'
            : 'active';
      instance.speedItem.setAttribute('data-speed-tier', tier);
    }

    const cacheTtlText = resolveLiveCacheTtl(payload);
    if (instance.ttlBadge) {
      instance.ttlBadge.hidden = cacheTtlText === '';
      renderSlotText(instance.ttlBadge, cacheTtlText);
    }

    const costValue = typeof payload.cost === 'string' ? payload.cost.trim() : '';
    if (instance.costItem) instance.costItem.hidden = costValue === '';
    if (instance.costSeparator) instance.costSeparator.hidden = costValue === '';
    renderSlotText(instance.costText, costValue);

    const speedSourceSub =
      speedVal === '-- tok/s'
        ? ''
        : running && isLiveSpeed
          ? 'Live streaming'
          : running && !isLiveSpeed
            ? 'Prev turn avg (incl. tools, idle)'
            : 'Last turn avg (incl. tools)';
    renderDetails(instance, payload, cacheTtlText, {
      value: speedVal,
      sub: speedSourceSub,
    });
    applyDetailsOpenState(instance);

    const clamped = Number.isFinite(ringPercent)
      ? Math.min(100, Math.max(0, ringPercent))
      : 0;
    instance.ringValue.setAttribute(
      'stroke-dashoffset',
      (RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(3),
    );
    if (instance.contextItem) {
      const level = clamped >= 90 ? 'high' : clamped >= 75 ? 'warn' : 'normal';
      instance.contextItem.setAttribute('data-level', level);
    }

    instance.bar.classList.toggle('t3s-running', running);
    instance.bar.setAttribute(
      'data-t3-stats-available',
      payload.available === false ? 'false' : 'true',
    );

    if (instance.bar.title) instance.bar.title = '';
    if (typeof instance.bar.removeAttribute === 'function') {
      instance.bar.removeAttribute('title');
    }
    const ariaLabel = [
      speedVal,
      totalVal,
      cacheVal,
      cacheTtlText,
      `Context ${contextVal}`,
      costValue,
      running ? 'running' : '',
    ]
      .filter(Boolean)
      .join(', ');
    if (instance.bar.getAttribute('aria-label') !== ariaLabel) {
      instance.bar.setAttribute('aria-label', ariaLabel);
    }
  }

  function updateLiveTickTimer() {
    let anyRunning = false;
    let anyTtl = false;
    const nowMs = Date.now();
    const isStale = lastUpdateAt > 0 && nowMs - lastUpdateAt > STALE_RUNNING_MS;
    for (const [hostId, instance] of instancesByHost.entries()) {
      if (!instance.bar || instance.bar.hidden) continue;
      const payload = payloadByHost.get(hostId) || fallbackPayload;
      if (payload.isRunning && !isStale) {
        anyRunning = true;
        break;
      }
      const expiresAt = payload.details && payload.details.cacheExpiresAt;
      if (typeof expiresAt === 'string' && expiresAt) {
        const ts = Date.parse(expiresAt);
        if (Number.isFinite(ts) && ts > nowMs) {
          anyTtl = true;
        }
      }
    }

    const desiredInterval = anyRunning ? 160 : anyTtl ? 1000 : 0;
    if (desiredInterval === liveTickIntervalMs) return;

    if (liveTickTimer !== null) {
      if (typeof window.clearInterval === 'function') window.clearInterval(liveTickTimer);
      liveTickTimer = null;
      liveTickIntervalMs = 0;
    }
    if (desiredInterval > 0 && typeof window.setInterval === 'function') {
      liveTickIntervalMs = desiredInterval;
      liveTickTimer = window.setInterval(() => {
        if (syncing) return;
        for (const [hostId, instance] of instancesByHost.entries()) {
          if (!instance.bar || instance.bar.hidden) continue;
          const payload = payloadByHost.get(hostId) || fallbackPayload;
          renderInstance(instance, payload);
        }
        updateLiveTickTimer();
      }, desiredInterval);
    }
  }

  function bindGlobalListeners() {
    if (globalListenersBound) return;
    globalListenersBound = true;
    if (typeof document.addEventListener === 'function') {
      onDocClick = (event) => {
        const target = event && event.target;
        for (const instance of instancesByHost.values()) {
          if (!instance.detailsOpen || !instance.bar) continue;
          if (target && typeof instance.bar.contains === 'function' && instance.bar.contains(target)) {
            continue;
          }
          setInstanceDetailsOpen(instance, false);
        }
      };
      onDocKeyDown = (event) => {
        if (event && event.key === 'Escape') {
          let closedAny = false;
          for (const instance of instancesByHost.values()) {
            if (instance.detailsOpen) {
              setInstanceDetailsOpen(instance, false);
              closedAny = true;
            }
          }
          if (closedAny && typeof event.stopPropagation === 'function') {
            event.stopPropagation();
          }
        }
      };
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onDocKeyDown, true);
    }
  }

  function mountBarForHost(host, instance) {
    const bar = instance.bar;
    const composerShell =
      typeof host.closest === 'function' ? host.closest(SHELL_SELECTOR) : null;
    const composerCard =
      typeof host.closest === 'function' ? host.closest(COMPOSER_HOST_SELECTOR) : null;
    const hasContextRow = Boolean(
      composerShell &&
        typeof composerShell.querySelector === 'function' &&
        composerShell.querySelector('[data-composer-context-control]'),
    );

    if (hasContextRow && composerCard && composerCard.parentNode) {
      // On new/draft screens with a context strip below, dock the stats bar
      // directly under the rounded composer card as an integrated bottom tray.
      bar.setAttribute('data-docked', 'true');
      if (bar.parentNode !== composerCard.parentNode || composerCard.nextElementSibling !== bar) {
        composerCard.parentNode.insertBefore(bar, composerCard.nextSibling);
      }
      return;
    }

    if (typeof bar.removeAttribute === 'function') bar.removeAttribute('data-docked');

    if (composerShell) {
      // M5: If a single composer-shell contains multiple forms, mount each bar
      // directly after its own form so two bars never fight over lastElementChild.
      const shellForms =
        typeof composerShell.querySelectorAll === 'function'
          ? composerShell.querySelectorAll(FORM_SELECTOR)
          : [];
      if (shellForms.length <= 1) {
        if (bar.parentNode !== composerShell || composerShell.lastElementChild !== bar) {
          composerShell.appendChild(bar);
        }
        return;
      }
    }
    if (composerCard && composerCard.parentNode) {
      if (bar.parentNode !== composerCard.parentNode || composerCard.nextElementSibling !== bar) {
        composerCard.parentNode.insertBefore(bar, composerCard.nextSibling);
      }
      return;
    }
    const isFormHost =
      typeof host.matches === 'function' && host.matches(FORM_SELECTOR);
    if (isFormHost && host.parentNode) {
      if (bar.parentNode !== host.parentNode || host.nextElementSibling !== bar) {
        host.parentNode.insertBefore(bar, host.nextSibling);
      }
    } else if (bar.parentNode !== host || host.lastElementChild !== bar) {
      host.appendChild(bar);
    }
  }

  function sync(forceRender = false) {
    if (syncing) return;
    syncing = true;
    try {
      ensureStyle();
      const hosts = findHosts();
      const activeIds = new Set();

      for (const host of hosts) {
        const hostId = getHostId(host);
        activeIds.add(hostId);
        let instance = instancesByHost.get(hostId);
        let isNew = false;
        if (!instance) {
          instance = createBarInstance(hostId);
          instancesByHost.set(hostId, instance);
          isNew = true;
        }
        instance.host = host;
        mountBarForHost(host, instance);
        if (forceRender || isNew) {
          // L2: In multi-host mode, newly mounted hosts start with a clean default
          // payload instead of flashing another thread's stale fallbackPayload.
          const payload =
            payloadByHost.get(hostId) ||
            (payloadByHost.size > 0 ? createDefaultPayload() : fallbackPayload);
          renderInstance(instance, payload);
        }
      }

      // Clean up instances whose host disappeared.
      for (const [hostId, instance] of Array.from(instancesByHost.entries())) {
        if (activeIds.has(hostId)) continue;
        if (instance.bar && instance.bar.parentNode) {
          instance.bar.parentNode.removeChild(instance.bar);
        }
        instancesByHost.delete(hostId);
        payloadByHost.delete(hostId);
      }

      // Remove any stray/duplicate bars not owned by an active instance.
      const activeBars = new Set(Array.from(instancesByHost.values()).map((inst) => inst.bar));
      const existing = document.querySelectorAll(`[${BAR_ATTR}]`);
      for (const node of existing) {
        if (!activeBars.has(node)) node.remove();
      }

      updateLiveTickTimer();
    } finally {
      syncing = false;
    }
  }

  function scheduleSync() {
    if (syncTimer !== null || syncing) return;
    syncTimer = window.setTimeout(() => {
      syncTimer = null;
      sync(false);
    }, 30);
  }

  function isOwnNode(target) {
    if (styleElement && target === styleElement) return true;
    for (const instance of instancesByHost.values()) {
      const bar = instance.bar;
      if (bar && (target === bar || (target instanceof Node && bar.contains(target)))) {
        return true;
      }
    }
    return false;
  }

  function observeDocument() {
    if (observer || !document.documentElement) return;
    observer = new MutationObserver((mutations) => {
      if (syncing) return;
      const relevant = mutations.some((mutation) => !isOwnNode(mutation.target));
      if (relevant) scheduleSync();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function boot() {
    installWebSocketTap();
    if (booted) {
      sync();
      return;
    }
    booted = true;
    bindGlobalListeners();
    observeDocument();
    sync();
  }

  window.__T3_STATS_PROBE__ = function probeT3Stats() {
    const hosts = findHosts().map((host) => ({
      hostId: getHostId(host),
      threadId: extractHostThreadId(host),
    }));
    return {
      pathname: String((window.location && window.location.pathname) || ''),
      href: String((window.location && window.location.href) || ''),
      hash: String((window.location && window.location.hash) || ''),
      hasInject: true,
      hosts,
    };
  };

  window.__T3_STATS_UPDATE__ = function updateT3Stats(payload) {
    if (!payload || typeof payload !== 'object') return;
    lastUpdateAt = Date.now();
    if (payload.multi === true && payload.byHost && typeof payload.byHost === 'object') {
      const incomingIds = new Set();
      for (const [hostId, hostPayload] of Object.entries(payload.byHost)) {
        if (hostPayload && typeof hostPayload === 'object') {
          incomingIds.add(hostId);
          payloadByHost.set(hostId, normalizePayload(hostPayload));
        }
      }
      // L3: Prune stale host IDs no longer present in the update or mounted DOM.
      for (const key of Array.from(payloadByHost.keys())) {
        if (!incomingIds.has(key) && !instancesByHost.has(key)) {
          payloadByHost.delete(key);
        }
      }
      sync(true);
      return;
    }
    const normalized = normalizePayload(payload);
    fallbackPayload = normalized;
    for (const hostId of instancesByHost.keys()) {
      payloadByHost.set(hostId, normalized);
    }
    sync(true);
  };

  window.__T3_STATS_CLEANUP__ = function cleanupT3Stats() {
    if (observer) {
      try {
        observer.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      observer = null;
    }
    if (syncTimer !== null) {
      window.clearTimeout(syncTimer);
      syncTimer = null;
    }
    if (liveTickTimer !== null) {
      if (typeof window.clearInterval === 'function') window.clearInterval(liveTickTimer);
      liveTickTimer = null;
      liveTickIntervalMs = 0;
    }
    if (typeof document.removeEventListener === 'function') {
      if (onDomContentLoaded) {
        document.removeEventListener('DOMContentLoaded', onDomContentLoaded);
        onDomContentLoaded = null;
      }
      if (globalListenersBound) {
        if (onDocClick) document.removeEventListener('click', onDocClick);
        if (onDocKeyDown) document.removeEventListener('keydown', onDocKeyDown, true);
        onDocClick = null;
        onDocKeyDown = null;
        globalListenersBound = false;
      }
    }
    if (wsStreamState.installed && wsStreamState.originalWebSocket) {
      try {
        window.WebSocket = wsStreamState.originalWebSocket;
      } catch {
        // Ignore if non-writable.
      }
      wsStreamState.originalWebSocket = null;
      wsStreamState.installed = false;
    }
    wsStreamState.tokensByThread.clear();
    wsStreamState.threadByItemId.clear();
    wsStreamState.maxEndByItemKey.clear();
    wsStreamState.lastTurnItemAtByThread.clear();
    lastUpdateAt = 0;
    for (const instance of instancesByHost.values()) {
      if (instance.bar && instance.bar.parentNode) {
        instance.bar.parentNode.removeChild(instance.bar);
      }
    }
    instancesByHost.clear();
    payloadByHost.clear();
    if (styleElement && styleElement.parentNode) {
      styleElement.parentNode.removeChild(styleElement);
      styleElement = null;
    }
    window.__T3_STATS_INSTALLED__ = false;
  };

  window.__T3_STATS_SYNC__ = () => sync(true);
  window.__T3_STATS_INSTALLED__ = true;

  if (document.documentElement) {
    boot();
  } else {
    const bootObserver = new MutationObserver(() => {
      if (!document.documentElement) return;
      bootObserver.disconnect();
      boot();
    });
    bootObserver.observe(document, { childList: true, subtree: true });
  }
  onDomContentLoaded = () => boot();
  document.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true });
})();
