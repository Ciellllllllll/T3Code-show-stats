import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  aggregateThreadStats,
  applySpeedOverride,
  buildStatsTitle,
  estimateTurnCost,
  formatCacheTtl,
  formatCost,
  formatDuration,
  formatPercent,
  formatSpeed,
  formatTokenCount,
  getDefaultDbPath,
  getDefaultRatesPath,
  matchModelRate,
  ModelRatesCache,
  parseJson,
  pickTurnUsage,
  readThreadStats,
  readUiPayload,
  StatsStore,
  toUiPayload,
  unavailableUiPayload,
} from '../src/stats.mjs';

function threadRow({ threadId = 'thread-1', driver = 'opencode', updatedAt, payload }) {
  return {
    thread_id: threadId,
    driver,
    updated_at: updatedAt,
    payload_json: typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
}

function turnRow({
  threadId = 'thread-1',
  status = 'completed',
  startedAt = null,
  completedAt = null,
  payload = {},
}) {
  return {
    thread_id: threadId,
    status,
    started_at: startedAt,
    completed_at: completedAt,
    payload_json: typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
}

function assertNoInvalidNumbers(value, trail = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${trail} must be finite, got ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoInvalidNumbers(item, `${trail}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assertNoInvalidNumbers(child, `${trail}.${key}`);
    }
  }
}

test('formatTokenCount, formatPercent and formatSpeed match required examples and edges', () => {
  assert.equal(formatTokenCount(76_600_000), '76.6M');
  assert.equal(formatTokenCount(142_300), '142.3k');
  assert.equal(formatTokenCount(76_600_000), '76.6M');
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(999), '999');
  assert.equal(formatTokenCount(1000), '1.0k');
  assert.equal(formatTokenCount(999_949), '999.9k');
  assert.equal(formatTokenCount(999_950), '1.0M');
  assert.equal(formatTokenCount(1_000_000), '1.0M');
  assert.equal(formatTokenCount(1_234_567_890), '1.2B');
  assert.equal(formatTokenCount(null), '0');
  assert.equal(formatTokenCount(undefined), '0');
  assert.equal(formatTokenCount(-10), '0');
  assert.equal(formatTokenCount(Number.NaN), '0');

  assert.equal(formatPercent(99.4), '99%');
  assert.equal(formatPercent(58.2), '58%');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(null), '--%');
  assert.equal(formatPercent(undefined), '--%');
  assert.equal(formatPercent(Number.NaN), '--%');
  assert.equal(formatPercent(Infinity), '--%');
  assert.equal(formatPercent(120), '120%');

  assert.equal(formatSpeed(42.5), '42.5 tok/s');
  assert.equal(formatSpeed(0), '0.0 tok/s');
  assert.equal(formatSpeed(140.19), '140.2 tok/s');
  assert.equal(formatSpeed(null), '-- tok/s');
  assert.equal(formatSpeed(undefined), '-- tok/s');
  assert.equal(formatSpeed(-1), '-- tok/s');
  assert.equal(formatSpeed(Infinity), '-- tok/s');
});

test('antigravity: turnTokenUsage + thread contextUsage aggregate into expected bar', () => {
  const now = Date.parse('2026-12-16T05:00:00.000Z');
  const threads = [
    threadRow({
      threadId: 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499',
      driver: 'antigravity',
      updatedAt: '2026-12-16T04:32:53.812Z',
      payload: {
        status: 'idle',
        contextUsage: { usedTokens: 88394, maxTokens: 1048576 },
      },
    }),
  ];
  const turns = [
    turnRow({
      threadId: 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499',
      startedAt: '2026-12-16T04:22:38.642Z',
      completedAt: '2026-12-16T04:24:50.998Z',
      payload: {
        ordinal: 1,
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 473354,
          cachedInputTokens: 408712,
          cacheCreationTokens: 0,
          outputTokens: 9307,
          reasoningTokens: 5829,
          models: ['gemini-4-neon-medium'],
        },
      },
    }),
    turnRow({
      threadId: 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499',
      startedAt: '2026-12-16T04:27:35.759Z',
      completedAt: '2026-12-16T04:28:42.483Z',
      payload: {
        ordinal: 2,
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 283187,
          cachedInputTokens: 269862,
          cacheCreationTokens: 0,
          outputTokens: 5516,
          reasoningTokens: 3579,
        },
      },
    }),
    turnRow({
      threadId: 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499',
      startedAt: '2026-12-16T04:31:59.034Z',
      completedAt: '2026-12-16T04:32:53.795Z',
      payload: {
        ordinal: 3,
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 249338,
          cachedInputTokens: 234405,
          cacheCreationTokens: 0,
          outputTokens: 5065,
          reasoningTokens: 2612,
        },
      },
    }),
  ];

  const stats = aggregateThreadStats(threads, turns, { now });
  assertNoInvalidNumbers(stats);
  assert.equal(stats.driver, 'antigravity');
  assert.equal(stats.isRunning, false);
  assert.equal(stats.turnCount, 3);
  assert.equal(stats.completedTurnCount, 3);
  assert.deepEqual(stats.totals, {
    inputTokens: 1_005_879,
    cachedInputTokens: 912_979,
    cacheCreationTokens: 0,
    outputTokens: 19_888,
    reasoningTokens: 12_020,
    totalTokens: 1_025_767,
  });
  assert.equal(stats.context.usedTokens, 88394);
  assert.equal(stats.context.maxTokens, 1048576);
  assert.equal(stats.context.source, 'thread');
  assert.ok(Math.abs(stats.context.percent - (88394 / 1048576) * 100) < 1e-9);
  assert.equal(stats.speedSource, 'completed');
  assert.ok(Math.abs(stats.tokPerSec - 5065 / 54.761) < 1e-9);
  assert.equal(stats.lastUpdatedAt, '2026-12-16T04:32:53.812Z');

  const ui = toUiPayload(stats);
  assert.equal(ui.visible, true);
  assert.equal(ui.available, true);
  assert.equal(ui.threadId, 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499');
  assert.equal(ui.display.speed, '92.5 tok/s');
  assert.equal(ui.display.totalTokens, '1.0M tok');
  assert.equal(ui.display.cacheHit, 'Cache hit 91%');
  assert.equal(ui.display.contextPercent, '8%');
  assert.ok(Math.abs(ui.display.contextRing - (88394 / 1048576) * 100) < 1e-9);
  assert.match(ui.title, /T3 Code stats \(antigravity\)/);
  assert.match(ui.title, /Speed: 92\.5 tok\/s \(last turn avg \(incl\. tools\)\)/);
  assert.ok(ui.title.includes('Context: 88,394 / 1,048,576 tokens (8%)'));
  assert.ok(ui.title.includes('Cache: 912,979 cached / 1,005,879 input (91%)'));
  assert.ok(ui.title.includes('Reasoning: 12.0k tokens'));
  assert.ok(ui.title.includes('Last updated: '));
});

test('opencode running turn: streaming speed, partial totals and live context', () => {
  const startedAt = '2026-12-16T04:32:50.588Z';
  const now = Date.parse(startedAt) + 120_000;
  const threads = [
    threadRow({
      driver: 'opencode',
      updatedAt: '2026-12-16T04:00:22.343Z',
      payload: { driver: 'opencode', status: 'active', contextUsage: null },
    }),
  ];
  const turns = [
    turnRow({
      startedAt: '2026-12-16T03:54:27.410Z',
      completedAt: '2026-12-16T03:54:31.909Z',
      payload: {
        ordinal: 1,
        status: 'completed',
        tokenUsage: {
          usedTokens: 22151,
          maxTokens: 1000000,
          inputTokens: 22131,
          cachedInputTokens: 768,
          outputTokens: 20,
          reasoningOutputTokens: 95,
          updatedAt: '2026-12-16T03:54:31.909Z',
        },
        turnTokenUsage: {
          cachedInputTokens: 768,
          cacheCreationTokens: 0,
          reasoningTokens: 95,
          inputTokens: 22131,
          outputTokens: 115,
        },
      },
    }),
    turnRow({
      status: 'running',
      startedAt,
      completedAt: null,
      payload: {
        ordinal: 2,
        status: 'running',
        startedAt,
        completedAt: null,
        tokenUsage: {
          usedTokens: 25928,
          maxTokens: 1000000,
          inputTokens: 25442,
          cachedInputTokens: 768,
          outputTokens: 486,
          reasoningOutputTokens: 63,
          updatedAt: '2026-12-16T04:34:40.000Z',
        },
      },
    }),
  ];

  const stats = aggregateThreadStats(threads, turns, { now, threadId: 't-open' });
  assert.equal(stats.isRunning, true);
  assert.equal(stats.status, 'running');
  assert.equal(stats.runningTurnCount, 1);
  assert.equal(stats.completedTurnCount, 1);
  assert.deepEqual(stats.totals, {
    inputTokens: 47573,
    cachedInputTokens: 1536,
    cacheCreationTokens: 0,
    outputTokens: 601,
    reasoningTokens: 158,
    totalTokens: 48237,
  });
  assert.equal(stats.speedSource, 'running');
  assert.ok(Math.abs(stats.tokPerSec - (486 + 63) / 120) < 1e-9);
  assert.ok(Math.abs(stats.lastCompletedTokPerSec - 115 / 4.499) < 1e-9);
  assert.equal(stats.context.source, 'turn');
  assert.equal(stats.context.usedTokens, 25928);
  assert.equal(stats.context.maxTokens, 1000000);

  const ui = toUiPayload(stats);
  assert.equal(ui.isRunning, true);
  assert.equal(ui.display.speed, '4.6 tok/s');
  assert.equal(stats.partialTokens, true);
  assert.equal(ui.display.totalTokens, '≥48.2k tok');
  assert.equal(ui.display.cacheHit, 'Cache hit 3%');
  assert.equal(ui.display.contextPercent, '3%');
  assert.match(ui.title, /Speed: 4\.6 tok\/s \(streaming turn\)/);
  assert.match(ui.title, /· running/);
  assert.ok(ui.title.includes('Context: 25,928 / 1,000,000 tokens (3%)'));

  // Before streaming produced anything, the previous completed turn is shown.
  const fallback = aggregateThreadStats(threads, turns, {
    now: Date.parse(startedAt) - 1000,
  });
  assert.equal(fallback.speedSource, 'completed');
  assert.ok(Math.abs(fallback.tokPerSec - 115 / 4.499) < 1e-9);
  assert.equal(toUiPayload(fallback).display.speed, '25.6 tok/s');
});

test('opencode completed turn prefers turnTokenUsage and uses tokenUsage for context', () => {
  const startedAt = '2026-12-16T03:59:34.663Z';
  const completedAt = '2026-12-16T04:00:22.320Z';
  const threads = [
    threadRow({
      driver: 'opencode',
      updatedAt: '2026-12-16T04:00:22.343Z',
      payload: { status: 'idle', contextUsage: null },
    }),
  ];
  const turns = [
    turnRow({
      startedAt,
      completedAt,
      payload: {
        ordinal: 3,
        status: 'completed',
        tokenUsage: {
          usedTokens: 93671,
          maxTokens: 1000000,
          inputTokens: 93554,
          cachedInputTokens: 93312,
          outputTokens: 117,
          reasoningOutputTokens: 0,
          updatedAt: completedAt,
        },
        turnTokenUsage: {
          cachedInputTokens: 509568,
          cacheCreationTokens: 0,
          reasoningTokens: 2192,
          inputTokens: 642729,
          outputTokens: 4248,
          models: ['opencode-go/deepseek-v4.1-flash-fast'],
        },
      },
    }),
  ];

  const stats = aggregateThreadStats(threads, turns, {
    now: Date.parse('2026-12-16T05:00:00.000Z'),
  });
  assert.deepEqual(stats.totals, {
    inputTokens: 642729,
    cachedInputTokens: 509568,
    cacheCreationTokens: 0,
    outputTokens: 4248,
    reasoningTokens: 2192,
    totalTokens: 646977,
  });
  assert.ok(Math.abs(stats.tokPerSec - 4248 / 47.657) < 1e-9);
  assert.equal(stats.context.source, 'turn');
  assert.equal(stats.context.usedTokens, 93671);
  assert.ok(Math.abs(stats.context.percent - 9.3671) < 1e-9);

  const ui = toUiPayload(stats);
  assert.equal(ui.display.speed, '89.1 tok/s');
  assert.equal(ui.display.totalTokens, '647.0k tok');
  assert.equal(ui.display.cacheHit, 'Cache hit 79%');
  assert.equal(ui.display.contextPercent, '9%');
});

test('zero-filled turnTokenUsage falls back to tokenUsage; empty latest turn keeps last productive speed', () => {
  const payloadOnlyStepUsage = {
    tokenUsage: {
      usedTokens: 25,
      maxTokens: 100,
      inputTokens: 20,
      cachedInputTokens: 15,
      outputTokens: 10,
      reasoningOutputTokens: 5,
      updatedAt: '2026-01-01T10:00:01.000Z',
    },
    turnTokenUsage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      usageStatus: 'complete',
    },
  };
  assert.equal(pickTurnUsage(payloadOnlyStepUsage).source, 'tokenUsage');
  assert.equal(pickTurnUsage({}), null);

  const turns = [
    turnRow({
      startedAt: '2026-01-01T10:00:00.000Z',
      completedAt: '2026-01-01T10:00:01.000Z',
      payload: payloadOnlyStepUsage,
    }),
    // Typical claudeAgent empty/no-op turn after the real one.
    turnRow({
      startedAt: '2026-01-01T10:01:00.000Z',
      completedAt: '2026-01-01T10:01:00.001Z',
      payload: {
        turnTokenUsage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          usageStatus: 'complete',
        },
      },
    }),
  ];

  const stats = aggregateThreadStats([], turns, { now: Date.parse('2026-01-01T11:00:00Z') });
  assert.equal(stats.totals.inputTokens, 20);
  assert.equal(stats.totals.cachedInputTokens, 15);
  assert.equal(stats.totals.outputTokens, 10);
  assert.equal(stats.totals.reasoningTokens, 5);
  assert.equal(stats.totals.totalTokens, 30);
  assert.equal(stats.cacheHitPercent, 75);
  assert.equal(stats.context.source, 'turn');
  assert.equal(stats.context.usedTokens, 25);
  assert.equal(stats.context.percent, 25);
  assert.equal(stats.tokPerSec, 10);
  assert.equal(stats.speedSource, 'completed');
  assert.equal(stats.lastUpdatedAt, '2026-01-01T10:01:00.001Z');
});

test('chooses the freshest context snapshot between thread contextUsage and turn tokenUsage', () => {
  const baseThread = {
    threadId: 'ctx-thread',
    driver: 'claudeAgent',
    payload: { contextUsage: { usedTokens: 40, maxTokens: 100 }, status: 'idle' },
  };
  const baseTurn = turnRow({
    startedAt: '2026-01-01T10:00:00.000Z',
    completedAt: '2026-01-01T10:00:05.000Z',
    payload: {
      status: 'completed',
      tokenUsage: {
        usedTokens: 30,
        maxTokens: 100,
        inputTokens: 50,
        cachedInputTokens: 10,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        updatedAt: '2026-01-01T10:00:05.000Z',
      },
      turnTokenUsage: {
        inputTokens: 50,
        cachedInputTokens: 10,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
    },
  });

  // H1: provider_threads.contextUsage has no own timestamp and often lags by 1 turn
  // while provider_threads.updated_at is bumped at turn end. Prefer turn tokenUsage
  // whenever present, and fall back to thread contextUsage only when no turn has tokenUsage.
  const turnPreferred = aggregateThreadStats(
    [{ ...baseThread, updatedAt: '2026-01-01T10:00:06.000Z' }],
    [baseTurn],
    { now: Date.parse('2026-01-01T11:00:00Z') },
  );
  assert.equal(turnPreferred.context.source, 'turn');
  assert.equal(turnPreferred.context.usedTokens, 30);
  assert.equal(turnPreferred.context.percent, 30);
  assert.equal(turnPreferred.cacheHitPercent, 20);

  const threadFallback = aggregateThreadStats(
    [{ ...baseThread, updatedAt: '2026-01-01T10:00:06.000Z' }],
    [],
    { now: Date.parse('2026-01-01T11:00:00Z') },
  );
  assert.equal(threadFallback.context.source, 'thread');
  assert.equal(threadFallback.context.usedTokens, 40);
  assert.equal(threadFallback.context.percent, 40);
});

test('zero division, missing values, malformed JSON and >100% context are handled safely', () => {
  const empty = aggregateThreadStats([], [], { now: Date.parse('2026-01-01T00:00:00Z') });
  assertNoInvalidNumbers(empty);
  assert.equal(empty.empty, true);
  assert.equal(empty.cacheHitPercent, null);
  assert.equal(empty.tokPerSec, null);
  assert.equal(empty.context.percent, null);
  const emptyUi = toUiPayload(empty);
  assert.equal(emptyUi.display.speed, '-- tok/s');
  assert.equal(emptyUi.display.totalTokens, '0 tok');
  assert.equal(emptyUi.display.cacheHit, 'Cache hit --%');
  assert.equal(emptyUi.display.contextPercent, '--%');
  assert.equal(emptyUi.display.contextRing, 0);
  assert.match(emptyUi.title, /Speed: -- tok\/s \(unavailable\)/);
  assert.match(emptyUi.title, /Context: unavailable/);
  assert.match(emptyUi.title, /Last updated: --/);

  const threads = [
    threadRow({
      threadId: null,
      driver: 'claudeAgent',
      updatedAt: 'not-a-date',
      payload: '{broken json',
    }),
  ];
  const turns = [
    turnRow({
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:00.000Z', // zero elapsed
      payload: JSON.stringify({
        tokenUsage: {
          usedTokens: 50,
          maxTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          updatedAt: 'not-a-date',
        },
      }),
    }),
    turnRow({
      status: 'completed',
      startedAt: null,
      completedAt: null,
      payload: { turnTokenUsage: { inputTokens: -5, outputTokens: 'oops' } },
    }),
  ];
  const degenerate = aggregateThreadStats(threads, turns, {
    now: Number.NaN,
    threadId: 'fallback-id',
  });
  assertNoInvalidNumbers(degenerate);
  assert.equal(degenerate.driver, 'claudeAgent');
  assert.equal(degenerate.tokPerSec, null);
  assert.equal(degenerate.totals.totalTokens, 0);
  assert.equal(degenerate.context.maxTokens, null);
  assert.equal(degenerate.context.percent, null);
  assert.equal(degenerate.threadId, 'fallback-id');
  assert.equal(parseJson('null'), null);
  assert.equal(parseJson('[1,2]'), null);
  assert.equal(parseJson('{"a":1}').a, 1);

  const overThread = [
    threadRow({
      driver: 'codex',
      updatedAt: '2026-01-01T10:00:10.000Z',
      payload: { contextUsage: { usedTokens: 1500, maxTokens: 1000 }, status: 'idle' },
    }),
  ];
  const over = aggregateThreadStats(overThread, [], {
    now: Date.parse('2026-01-01T11:00:00Z'),
  });
  const overUi = toUiPayload(over);
  assert.equal(over.context.percent, 150);
  assert.equal(overUi.display.contextPercent, '150%');
  assert.equal(overUi.display.contextRing, 100);
  assert.equal(formatPercent(over.context.percent), '150%');
});

test('applySpeedOverride replaces only the speed display and title line', () => {
  const base = toUiPayload(
    aggregateThreadStats([], [], { now: Date.parse('2026-01-01T00:00:00Z') }),
  );
  const measured = applySpeedOverride(base, 12.34, 'streaming increment');
  assert.equal(measured.display.speed, '12.3 tok/s');
  assert.equal(measured.display.totalTokens, base.display.totalTokens);
  assert.equal(measured.display.cacheHit, base.display.cacheHit);
  assert.equal(measured.display.contextPercent, base.display.contextPercent);
  assert.equal(measured.raw.tokPerSec, 12.34);
  assert.match(measured.title, /Speed: 12\.3 tok\/s \(streaming increment\)/);
  assert.match(measured.title, /Context: unavailable/);

  const fallback = applySpeedOverride(base, 42.5, 'previous completed turn');
  assert.equal(fallback.display.speed, '42.5 tok/s');
  assert.match(fallback.title, /Speed: 42\.5 tok\/s \(previous completed turn\)/);

  const unavailable = applySpeedOverride(base, null, 'unavailable');
  assert.equal(unavailable.display.speed, '-- tok/s');
  assert.match(unavailable.title, /Speed: -- tok\/s \(unavailable\)/);
  assert.equal(unavailable.raw.tokPerSec, null);
  assert.equal(applySpeedOverride(null, 1, 'x'), null);
});

test('unavailable payload and title helpers are safe', () => {
  const payload = unavailableUiPayload({
    threadId: 'abc',
    requestedThreadId: 'abc',
    error: 'database is locked',
  });
  assert.equal(payload.available, false);
  assert.equal(payload.visible, true);
  assert.equal(payload.display.speed, '-- tok/s');
  assert.match(payload.title, /unavailable for abc/);
  assert.match(payload.title, /database is locked/);
  assert.equal(buildStatsTitle(null), 'T3 Code stats unavailable');
  assert.equal(buildStatsTitle({ available: false }), 'T3 Code stats unavailable');
});

test('StatsStore reads statev2.sqlite read-only, resolves threads and falls back to latest', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-db-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT,
        driver TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT,
        status TEXT,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
    `);
    const insertThread = db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_threads (thread_id, driver, updated_at, payload_json) VALUES (?, ?, ?, ?)',
    );
    const insertTurn = db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns (thread_id, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?)',
    );

    insertThread.run(
      'old-thread',
      'codex',
      '2026-01-01T00:00:00.000Z',
      JSON.stringify({ status: 'idle', contextUsage: { usedTokens: 100, maxTokens: 1000 } }),
    );
    insertTurn.run(
      'old-thread',
      'completed',
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:10.000Z',
      JSON.stringify({
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 100,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 40,
          reasoningTokens: 10,
        },
      }),
    );

    insertThread.run(
      'new-thread',
      'opencode',
      '2026-01-02T00:00:00.000Z',
      JSON.stringify({ status: 'idle', contextUsage: { usedTokens: 0, maxTokens: 1000 } }),
    );
    insertThread.run(
      'new-thread',
      'opencode',
      '2026-01-02T00:00:10.000Z',
      JSON.stringify({ status: 'idle', contextUsage: { usedTokens: 250, maxTokens: 1000 } }),
    );
    insertTurn.run(
      'new-thread',
      'completed',
      '2026-01-02T10:00:00.000Z',
      '2026-01-02T10:00:02.000Z',
      JSON.stringify({
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 500,
          cachedInputTokens: 495,
          cacheCreationTokens: 0,
          outputTokens: 5,
          reasoningTokens: 0,
        },
      }),
    );

    // Thread that exists only in turns (no provider_threads row).
    insertTurn.run(
      'turn-only-thread',
      'running',
      '2026-01-03T00:00:00.000Z',
      null,
      JSON.stringify({
        status: 'running',
        nativeTurnRef: { driver: 'claudeAgent' },
        tokenUsage: {
          usedTokens: 10,
          maxTokens: 100,
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 3,
          reasoningOutputTokens: 1,
          updatedAt: '2026-01-03T00:00:01.500Z',
        },
      }),
    );
    db.close();

    const originalBytes = fs.readFileSync(dbPath);
    const store = new StatsStore({ dbPath });
    try {
      const oldStats = store.getThreadStats('old-thread', {
        now: Date.parse('2026-01-04T00:00:00Z'),
      });
      assert.equal(oldStats.resolvedThreadId, 'old-thread');
      assert.equal(oldStats.fallback, false);
      assert.equal(oldStats.tokPerSec, 4);
      assert.equal(oldStats.cacheHitPercent, 50);
      assert.equal(oldStats.context.usedTokens, 100);
      assert.equal(oldStats.totals.totalTokens, 140);

    const newStats = store.getThreadStats('new-thread', {
      now: Date.parse('2026-01-04T00:00:00Z'),
    });
    assert.equal(newStats.context.usedTokens, 250);
    assert.equal(newStats.context.maxTokens, 1000);
    assert.equal(newStats.context.percent, 25);
    assert.equal(newStats.totals.totalTokens, 505);
    assert.equal(newStats.tokPerSec, 2.5);
    assert.equal(newStats.cacheHitPercent, 99);

    const latest = store.getThreadStats(null, { now: Date.parse('2026-01-04T00:00:00Z') });
    assert.equal(latest.resolvedThreadId, 'new-thread');
    assert.equal(latest.requestedThreadId, null);
    assert.equal(latest.fallback, false);

    // Explicit unknown/new threadId returns empty stats by default (no cross-thread leak).
    const emptyNew = store.getThreadStats('does-not-exist', {
      now: Date.parse('2026-01-04T00:00:00Z'),
    });
    assert.equal(emptyNew.resolvedThreadId, 'does-not-exist');
    assert.equal(emptyNew.empty, true);
    assert.equal(emptyNew.fallback, false);
    assert.equal(emptyNew.totals.totalTokens, 0);

    // Explicit fallbackToLatest still resolves to the latest thread when requested.
    const missing = store.getThreadStats('does-not-exist', {
      now: Date.parse('2026-01-04T00:00:00Z'),
      fallbackToLatest: true,
    });
    assert.equal(missing.resolvedThreadId, 'new-thread');
    assert.equal(missing.requestedThreadId, 'does-not-exist');
    assert.equal(missing.fallback, true);
    const missingUi = toUiPayload(missing);
    assert.match(missingUi.title, /Requested thread was not found/);

    const turnOnly = store.getThreadStats('turn-only-thread', {
      now: Date.parse('2026-01-03T00:00:02.000Z'),
    });
    assert.equal(turnOnly.resolvedThreadId, 'turn-only-thread');
    assert.equal(turnOnly.driver, 'claudeAgent');
    assert.equal(turnOnly.isRunning, true);
    assert.equal(turnOnly.context.usedTokens, 10);
    assert.equal(turnOnly.context.percent, 10);
      assert.equal(turnOnly.totals.totalTokens, 8);
      assert.ok(Math.abs(turnOnly.tokPerSec - 1.5) < 1e-9);
    } finally {
      store.close();
    }
    assert.ok(originalBytes.equals(fs.readFileSync(dbPath)), 'database file must remain untouched');

    const oneShot = readThreadStats({
      dbPath,
      threadId: 'old-thread',
      now: Date.parse('2026-01-04T00:00:00Z'),
    });
    assert.equal(oneShot.totals.totalTokens, 140);

    assert.equal(getDefaultDbPath('C:\\Users\\test'), path.join('C:\\Users\\test', '.t3', 'userdata', 'statev2.sqlite'));

    const missingDbPath = path.join(tempDir, 'missing.sqlite');
    const unavailable = readUiPayload({ dbPath: missingDbPath, threadId: 'abc' });
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.display.speed, '-- tok/s');
    assert.equal(unavailable.requestedThreadId, 'abc');
    assert.equal(fs.existsSync(missingDbPath), false, 'read-only reader must not create a missing DB');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('model rate matching, mtime-cached rates file and estimated API cost', () => {
  const ratesDocument = {
    'opencode-go/deepseek-v4.1-flash-fast': {
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.000004,
      cache_read_input_token_cost: 0.0000002,
      cache_creation_input_token_cost: 0.000003,
    },
    'deepseek-v4.1-flash': {
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000002,
      cache_read_input_token_cost: 0.0000001,
      cache_creation_input_token_cost: 0.0000015,
    },
    'gemini/gemini-4-neon': {
      input_cost_per_token: 0.00000125,
      output_cost_per_token: 0.00001,
      cache_read_input_token_cost: 0.000000125,
    },
    'anthropic/claude-sonnet-4-5': {
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 0.0000003,
      cache_creation_input_token_cost: 0.00000375,
    },
    'broken-entry': { input_cost_per_token: 0.001 },
  };

  const exact = matchModelRate(ratesDocument, 'opencode-go/deepseek-v4.1-flash-fast');
  assert.equal(exact.key, 'opencode-go/deepseek-v4.1-flash-fast');
  assert.equal(exact.inputCostPerToken, 0.000002);
  assert.equal(exact.cacheCreationInputTokenCost, 0.000003);

  const suffix = matchModelRate(ratesDocument, 'deepseek-v4.1-flash-high');
  assert.equal(suffix.key, 'deepseek-v4.1-flash');
  assert.equal(suffix.outputCostPerToken, 0.000002);

  const providerless = matchModelRate(ratesDocument, 'gemini-4-neon-medium');
  assert.equal(providerless.key, 'gemini/gemini-4-neon');
  assert.equal(providerless.cacheReadInputTokenCost, 0.000000125);
  assert.equal(
    providerless.cacheCreationInputTokenCost,
    0.00000125,
    'missing cache write cost falls back to input cost',
  );

  const prefixRemoved = matchModelRate(ratesDocument, 'claude-sonnet-4-5-low');
  assert.equal(prefixRemoved.key, 'anthropic/claude-sonnet-4-5');
  assert.equal(matchModelRate(ratesDocument, 'unknown-model'), null);
  assert.equal(matchModelRate(ratesDocument, 'broken-entry'), null);
  assert.equal(matchModelRate(null, 'gemini-4-neon'), null);
  assert.equal(matchModelRate(ratesDocument, ''), null);
  assert.equal(
    matchModelRate(
      { foo: { input_cost_per_token: 0.001, output_cost_per_token: 0.002 } },
      'provider/foo',
    ).key,
    'foo',
  );

  const turnUsage = {
    source: 'turnTokenUsage',
    inputTokens: 1000,
    cachedInputTokens: 200,
    cacheCreationTokens: 100,
    outputTokens: 500,
    reasoningTokens: 200,
  };
  const turnCost = estimateTurnCost(
    turnUsage,
    'opencode-go/deepseek-v4.1-flash-fast',
    ratesDocument,
  );
  // 700*2e-6 + 200*2e-7 + 100*3e-6 + effectiveOutput(500,200)=500*4e-6
  assert.ok(Math.abs(turnCost - 0.00374) < 1e-12, `unexpected turn cost ${turnCost}`);

  const stepCost = estimateTurnCost(
    {
      source: 'tokenUsage',
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 10,
      reasoningTokens: 5,
    },
    'deepseek-v4.1-flash-high',
    ratesDocument,
  );
  // outputTokens already includes reasoningTokens: 100*1e-6 + 10*2e-6
  assert.ok(Math.abs(stepCost - 0.00012) < 1e-12, `unexpected step cost ${stepCost}`);

  // 1-hour cache creation rate is selected when promptCacheTtlMs > 5 minutes.
  const ratesWith1hr = {
    'claude-opus-5-5': {
      input_cost_per_token: 5e-6,
      output_cost_per_token: 25e-6,
      cache_read_input_token_cost: 5e-7,
      cache_creation_input_token_cost: 6.25e-6,
      cache_creation_input_token_cost_above_1hr: 10e-6,
    },
  };
  const cost1hr = estimateTurnCost(
    {
      source: 'turnTokenUsage',
      inputTokens: 1000,
      cachedInputTokens: 0,
      cacheCreationTokens: 1000,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    'claude-opus-5-5',
    ratesWith1hr,
    { promptCacheTtlMs: 3600000 },
  );
  assert.ok(Math.abs(cost1hr - 0.01) < 1e-12, `expected 1hr cache write rate, got ${cost1hr}`);

  // Partial cost (mix of priced and unpriced turns) prefixes with >= and shows turn ratio.
  const mixedStats = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00Z',
        completedAt: '2026-01-01T10:00:05Z',
        payload: {
          status: 'completed',
          model: 'claude-opus-5-5',
          turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, reasoningTokens: 0 },
        },
      }),
      turnRow({
        startedAt: '2026-01-01T10:01:00Z',
        completedAt: '2026-01-01T10:01:05Z',
        payload: {
          status: 'completed',
          turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, reasoningTokens: 0 },
        },
      }),
    ],
    { ratesDocument: ratesWith1hr, now: Date.parse('2026-01-01T10:02:00Z') },
  );
  const mixedUi = toUiPayload(mixedStats);
  assert.equal(mixedStats.partialCost, true);
  assert.ok(mixedUi.display.cost.startsWith('≥$'));
  assert.match(mixedUi.details.cost, /\(1\/2 turns\)/);
  assert.equal(estimateTurnCost(turnUsage, 'unknown-model', ratesDocument), null);
  assert.equal(estimateTurnCost(turnUsage, 'opencode-go/deepseek-v4.1-flash-fast', null), null);

  assert.equal(formatCost(0.0042), '$0.0042');
  assert.equal(formatCost(0.42), '$0.42');
  assert.equal(formatCost(12.34), '$12.34');
  assert.equal(formatCost(null), '--');
  assert.equal(formatCost(-1), '--');

  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const pricedTurns = [
    turnRow({
      startedAt: '2026-01-01T10:00:00.000Z',
      completedAt: '2026-01-01T10:00:10.000Z',
      payload: {
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 1000,
          cachedInputTokens: 200,
          cacheCreationTokens: 100,
          outputTokens: 500,
          reasoningTokens: 200,
          models: ['opencode-go/deepseek-v4.1-flash-fast'],
        },
      },
    }),
    turnRow({
      startedAt: '2026-01-01T10:01:00.000Z',
      completedAt: '2026-01-01T10:01:10.000Z',
      payload: {
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 10000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10000,
          reasoningTokens: 5000,
          models: ['gemini-4-neon-medium'],
        },
      },
    }),
    turnRow({
      startedAt: '2026-01-01T10:02:00.000Z',
      completedAt: '2026-01-01T10:02:10.000Z',
      payload: {
        status: 'completed',
        model: 'unknown/unpriced-model',
        turnTokenUsage: {
          inputTokens: 9999,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 9999,
          reasoningTokens: 0,
        },
      },
    }),
  ];
  const stats = aggregateThreadStats([], pricedTurns, { now, ratesDocument });
  assertNoInvalidNumbers(stats);
  assert.ok(
    Math.abs(stats.estimatedCostUsd - (0.00374 + 0.0125 + 0.1)) < 1e-9,
    `unexpected total cost ${stats.estimatedCostUsd}`,
  );
  const ui = toUiPayload(stats);
  assert.equal(ui.display.cost, '≥$0.12');
  assert.equal(ui.details.cost, '≥$0.12 (2/3 turns)');
  assert.equal(ui.raw.estimatedCostUsd, stats.estimatedCostUsd);
  assert.match(ui.title, /Estimated cost: ≥\$0\.12/);

  const unpriced = aggregateThreadStats([], [pricedTurns[2]], { now, ratesDocument });
  assert.equal(unpriced.estimatedCostUsd, null);
  const unpricedUi = toUiPayload(unpriced);
  assert.equal(unpricedUi.display.cost, '');
  assert.equal(unpricedUi.details.cost, null);
  assert.match(unpricedUi.title, /Estimated cost: unavailable/);

  // ModelRatesCache reads only when mtime changes, and falls back to null when
  // the file is missing or corrupt.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-rates-'));
  const ratesPath = path.join(tempDir, 'usage-model-rates.json');
  try {
    assert.equal(
      getDefaultRatesPath('C:\\Users\\test'),
      path.join('C:\\Users\\test', '.t3', 'userdata', 'usage-model-rates.json'),
    );
    const cache = new ModelRatesCache({ ratesPath });
    assert.equal(cache.getDocument(), null);

    fs.writeFileSync(ratesPath, JSON.stringify({ fetchedAtMs: 1, document: ratesDocument }));
    const first = cache.getDocument();
    assert.equal(first['gemini/gemini-4-neon'].input_cost_per_token, 0.00000125);
    assert.equal(cache.getDocument(), first, 'unchanged mtime reuses cached document');

    fs.writeFileSync(
      ratesPath,
      JSON.stringify({
        fetchedAtMs: 2,
        document: { 'only-model': { input_cost_per_token: 1, output_cost_per_token: 2 } },
      }),
    );
    const bumped = new Date(Date.now() + 5000);
    fs.utimesSync(ratesPath, bumped, bumped);
    const second = cache.getDocument();
    assert.ok(second['only-model']);
    assert.equal(second['gemini/gemini-4-neon'], undefined);

    fs.writeFileSync(ratesPath, '{broken json');
    const bumpedAgain = new Date(Date.now() + 10000);
    fs.utimesSync(ratesPath, bumpedAgain, bumpedAgain);
    assert.equal(cache.getDocument(), null);
    assert.equal(cache.getDocument(), null);

    // StatsStore derives the rates path from the DB directory, reloads on
    // mtime change, and tolerates missing/corrupt files.
    const dbPath = path.join(tempDir, 'statev2.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT,
        driver TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT,
        status TEXT,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
    `);
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_threads (thread_id, driver, updated_at, payload_json) VALUES (?, ?, ?, ?)',
    ).run(
      'cost-thread',
      'antigravity',
      '2026-01-01T10:00:10.000Z',
      JSON.stringify({ status: 'idle' }),
    );
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns (thread_id, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'cost-thread',
      'completed',
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:10.000Z',
      JSON.stringify({
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 1000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 1000,
          reasoningTokens: 0,
          models: ['gemini-4-neon-medium'],
        },
      }),
    );
    db.close();

    const store = new StatsStore({ dbPath });
    try {
      fs.rmSync(ratesPath, { force: true });
      const missingRates = store.getThreadStats('cost-thread', { now });
      assert.equal(missingRates.estimatedCostUsd, null);

      fs.writeFileSync(
        ratesPath,
        JSON.stringify({
          fetchedAtMs: 3,
          document: {
            'gemini/gemini-4-neon': {
              input_cost_per_token: 0.00000125,
              output_cost_per_token: 0.00001,
            },
          },
        }),
      );
      const priced = store.getThreadStats('cost-thread', { now });
      assert.ok(Math.abs(priced.estimatedCostUsd - 0.01125) < 1e-12);
      assert.equal(toUiPayload(priced).display.cost, '$0.01');

      fs.writeFileSync(ratesPath, 'not json');
      const bumpedThird = new Date(Date.now() + 20000);
      fs.utimesSync(ratesPath, bumpedThird, bumpedThird);
      const corruptRates = store.getThreadStats('cost-thread', { now });
      assert.equal(corruptRates.estimatedCostUsd, null);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('prompt cache TTL countdown uses the newest expiry and formats durations', () => {
  const now = Date.parse('2026-01-01T10:00:48.000Z');
  const turns = [
    turnRow({
      startedAt: '2026-01-01T10:00:00.000Z',
      completedAt: '2026-01-01T10:00:10.000Z',
      payload: {
        status: 'completed',
        tokenUsage: {
          usedTokens: 10,
          maxTokens: 100,
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          promptCacheExpiresAt: '2026-01-01T10:04:00.000Z',
          promptCacheTtlMs: 300000,
          updatedAt: '2026-01-01T10:00:10.000Z',
        },
      },
    }),
    turnRow({
      startedAt: '2026-01-01T10:00:20.000Z',
      completedAt: '2026-01-01T10:00:30.000Z',
      payload: {
        status: 'completed',
        tokenUsage: {
          usedTokens: 20,
          maxTokens: 100,
          inputTokens: 10,
          cachedInputTokens: 10,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          promptCacheExpiresAt: '2026-01-01T10:05:00.000Z',
          promptCacheTtlMs: 3600000,
          updatedAt: '2026-01-01T10:00:30.000Z',
        },
      },
    }),
  ];

  const stats = aggregateThreadStats([], turns, { now });
  assertNoInvalidNumbers(stats);
  assert.deepEqual(stats.promptCache, {
    expiresAt: '2026-01-01T10:05:00.000Z',
    ttlMs: 3600000,
    remainingMs: 252000,
    expired: false,
  });
  const ui = toUiPayload(stats);
  assert.equal(ui.display.cacheTtl, 'TTL 4m12s');
  assert.equal(ui.raw.promptCacheRemainingMs, 252000);
  assert.equal(ui.details.cacheTtl, '4m12s');
  assert.equal(ui.details.cacheTtlDuration, '1h');
  assert.equal(ui.details.cacheExpiresAt, '2026-01-01T10:05:00.000Z');
  assert.ok(ui.title.includes('Prompt cache: expires in 4m12s (TTL 1h)'));

  const expired = aggregateThreadStats([], turns, {
    now: Date.parse('2026-01-01T10:05:00.001Z'),
  });
  assert.equal(expired.promptCache.remainingMs, -1);
  assert.equal(expired.promptCache.expired, true);
  const expiredUi = toUiPayload(expired);
  assert.equal(expiredUi.display.cacheTtl, '');
  assert.equal(expiredUi.details.cacheTtl, 'expired');
  assert.ok(expiredUi.title.includes('Prompt cache: expired (TTL 1h)'));

  // When promptCacheExpiresAt is absent, fall back to updatedAt + promptCacheTtlMs.
  const derived = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:05.000Z',
        payload: {
          status: 'completed',
          tokenUsage: {
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 1,
            promptCacheTtlMs: 300000,
            updatedAt: '2026-01-01T10:00:00.000Z',
          },
        },
      }),
    ],
    { now: Date.parse('2026-01-01T10:00:30.000Z') },
  );
  assert.equal(derived.promptCache.remainingMs, 270000);
  assert.equal(toUiPayload(derived).display.cacheTtl, 'TTL 4m30s');

  assert.equal(formatCacheTtl(4 * 60 * 1000 + 12000), '4m12s');
  assert.equal(formatCacheTtl(58 * 60 * 1000), '58m');
  assert.equal(formatCacheTtl(3600000), '1h');
  assert.equal(formatCacheTtl(3660000), '1h1m');
  assert.equal(formatCacheTtl(0), 'expired');
  assert.equal(formatCacheTtl(-1000), 'expired');
  assert.equal(formatCacheTtl(null), null);
  assert.equal(formatCacheTtl('nope'), null);
});

test('tool call counts come from SQLite turn_items, with subagent and compaction detection', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-items-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  const missingTableDbPath = path.join(tempDir, 'no-turn-items.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT,
        driver TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT,
        status TEXT,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        thread_id TEXT,
        type TEXT
      );
    `);
    const insertThread = db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_threads (thread_id, driver, updated_at, payload_json) VALUES (?, ?, ?, ?)',
    );
    const insertTurn = db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns (thread_id, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?)',
    );
    const insertItem = db.prepare(
      'INSERT INTO orchestration_v2_projection_turn_items (thread_id, type) VALUES (?, ?)',
    );

    insertThread.run(
      'tools-thread',
      'opencode',
      '2026-01-02T00:00:00.000Z',
      JSON.stringify({
        status: 'idle',
        contextUsage: {
          usedTokens: 10,
          maxTokens: 100,
          compactsAutomatically: true,
        },
      }),
    );
    insertTurn.run(
      'tools-thread',
      'completed',
      '2026-01-02T10:00:00.000Z',
      '2026-01-02T10:00:05.000Z',
      JSON.stringify({
        status: 'completed',
        model: 'model-x',
        turnTokenUsage: {
          inputTokens: 100,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
          hasSubagents: false,
          usageStatus: 'complete',
        },
      }),
    );
    for (const type of [
      'command_execution',
      'command_execution',
      'command_execution',
      'dynamic_tool',
      'dynamic_tool',
      'file_search',
      'web_search',
      'subagent',
      'subagent',
      'user_message',
      'user_message',
      'reasoning',
    ]) {
      insertItem.run('tools-thread', type);
    }

    insertThread.run(
      'flagged-thread',
      'claudeAgent',
      '2026-01-03T00:00:00.000Z',
      JSON.stringify({
        status: 'idle',
        contextUsage: {
          usedTokens: 10,
          maxTokens: 100,
          compactsAutomatically: true,
        },
      }),
    );
    insertTurn.run(
      'flagged-thread',
      'completed',
      '2026-01-03T10:00:00.000Z',
      '2026-01-03T10:00:05.000Z',
      JSON.stringify({
        status: 'completed',
        tokenUsage: {
          usedTokens: 10,
          maxTokens: 100,
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 1,
          compactsAutomatically: false,
          updatedAt: '2026-01-03T11:00:00.000Z',
        },
        turnTokenUsage: {
          inputTokens: 5,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 3,
          reasoningTokens: 1,
          hasSubagents: true,
          usageStatus: 'complete',
        },
      }),
    );
    db.close();

    const store = new StatsStore({ dbPath });
    try {
      const now = Date.parse('2026-01-04T00:00:00.000Z');
      const tools = store.getThreadStats('tools-thread', { now });
      assertNoInvalidNumbers(tools);
      assert.equal(tools.toolCalls.total, 7);
      assert.deepEqual(tools.toolCalls.breakdown, [
        { type: 'command_execution', count: 3 },
        { type: 'dynamic_tool', count: 2 },
        { type: 'file_search', count: 1 },
        { type: 'web_search', count: 1 },
      ]);
      assert.equal(tools.hasSubagents, true);
      assert.equal(tools.subagentCount, 2);
      assert.equal(tools.compactsAutomatically, true);
      assert.equal(tools.latestModel, 'model-x');

      const toolsUi = toUiPayload(tools);
      assert.equal(toolsUi.details.toolCalls, 7);
      assert.deepEqual(toolsUi.details.toolBreakdown, tools.toolCalls.breakdown);
      assert.equal(toolsUi.details.hasSubagents, true);
      assert.equal(toolsUi.details.subagentCount, 2);
      assert.equal(toolsUi.details.compactsAutomatically, true);
      assert.equal(toolsUi.raw.toolCallCount, 7);
      assert.ok(toolsUi.title.includes('Tool calls: 7 (command_execution 3, dynamic_tool 2, file_search 1, web_search 1)'));
      assert.ok(toolsUi.title.includes('Subagents: yes (2)'));
      assert.ok(toolsUi.title.includes('Auto-compaction: on'));

      const flagged = store.getThreadStats('flagged-thread', { now });
      assert.equal(flagged.toolCalls.total, 0);
      assert.deepEqual(flagged.toolCalls.breakdown, []);
      assert.equal(flagged.hasSubagents, true);
      assert.equal(flagged.subagentCount, null);
      assert.equal(flagged.compactsAutomatically, false);
      const flaggedUi = toUiPayload(flagged);
      assert.ok(flaggedUi.title.includes('Tool calls: 0'));
      assert.ok(flaggedUi.title.includes('Subagents: yes'));
      assert.ok(!flaggedUi.title.includes('Subagents: yes ('));
      assert.ok(flaggedUi.title.includes('Auto-compaction: off'));
    } finally {
      store.close();
    }

    // Databases without the turn_items table fall back to zero tool counts.
    const db2 = new DatabaseSync(missingTableDbPath);
    db2.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT,
        driver TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT,
        status TEXT,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
    `);
    db2.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns (thread_id, status, started_at, completed_at, payload_json) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'plain-thread',
      'completed',
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:05.000Z',
      JSON.stringify({
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 2,
          reasoningTokens: 0,
          hasSubagents: false,
          usageStatus: 'complete',
        },
      }),
    );
    db2.close();
    const originalBytes = fs.readFileSync(missingTableDbPath);
    const store2 = new StatsStore({ dbPath: missingTableDbPath });
    try {
      const plain = store2.getThreadStats('plain-thread', {
        now: Date.parse('2026-01-02T00:00:00.000Z'),
      });
      assert.equal(plain.toolCalls.total, 0);
      assert.deepEqual(plain.toolCalls.breakdown, []);
      assert.equal(plain.hasSubagents, false);
      assert.equal(plain.subagentCount, null);
      assert.equal(plain.compactsAutomatically, null);
    } finally {
      store2.close();
    }
    assert.ok(originalBytes.equals(fs.readFileSync(missingTableDbPath)));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('turn duration, model names, reasoning, cache creation and auto-compaction in payload', () => {
  const turns = [
    turnRow({
      startedAt: '2026-01-01T10:00:00.000Z',
      completedAt: '2026-01-01T10:00:12.400Z',
      payload: {
        status: 'completed',
        turnTokenUsage: {
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheCreationTokens: 40,
          outputTokens: 20,
          reasoningTokens: 10,
          models: ['model-a'],
          usageStatus: 'complete',
        },
      },
    }),
    turnRow({
      startedAt: '2026-01-01T10:01:00.000Z',
      completedAt: '2026-01-01T10:03:15.000Z',
      payload: {
        status: 'completed',
        model: 'opencode-go/model-b',
        turnTokenUsage: {
          inputTokens: 200,
          cachedInputTokens: 100,
          cacheCreationTokens: 60,
          outputTokens: 100,
          reasoningTokens: 1200,
          usageStatus: 'complete',
        },
      },
    }),
  ];
  const stats = aggregateThreadStats([], turns, {
    now: Date.parse('2026-01-01T11:00:00.000Z'),
  });
  assertNoInvalidNumbers(stats);
  assert.equal(stats.latestTurnDurationMs, 135000);
  assert.equal(stats.totalTurnDurationMs, 147400);
  assert.equal(stats.latestModel, 'opencode-go/model-b');
  assert.deepEqual(stats.models, ['model-a', 'opencode-go/model-b']);
  assert.equal(stats.latestReasoningTokens, 1200);
  assert.equal(stats.totals.reasoningTokens, 1210);
  assert.equal(stats.totals.cacheCreationTokens, 100);
  assert.equal(stats.compactsAutomatically, null);

  const ui = toUiPayload(stats);
  assert.equal(ui.details.model, 'opencode-go/model-b');
  assert.deepEqual(ui.details.models, ['model-a', 'opencode-go/model-b']);
  assert.equal(ui.details.turnDuration, '2m 15s');
  assert.equal(ui.details.totalTurnDuration, '2m 27s');
  assert.equal(ui.details.reasoningTokens, '1.2k');
  assert.equal(ui.details.latestReasoningTokens, '1.2k');
  assert.equal(ui.details.cacheCreationTokens, '100');
  assert.equal(ui.details.hasSubagents, false);
  assert.equal(ui.details.compactsAutomatically, null);
  assert.ok(ui.title.includes('Latest reasoning: 1.2k tokens'));
  assert.ok(ui.title.includes('Cache write: 100 tokens'));
  assert.ok(ui.title.includes('Models: opencode-go/model-b (used: model-a, opencode-go/model-b)'));
  assert.ok(ui.title.includes('Turn time: 2m 15s (total 2m 27s)'));
  assert.ok(ui.title.includes('Tool calls: 0'));
  assert.ok(ui.title.includes('Subagents: no'));
  assert.ok(ui.title.includes('Auto-compaction: unknown'));

  assert.equal(formatDuration(12400), '12.4s');
  assert.equal(formatDuration(135000), '2m 15s');
  assert.equal(formatDuration(0), '0.0s');
  assert.equal(formatDuration(null), '--');
  assert.equal(formatDuration(-5), '--');

  // Running turn duration is measured from startedAt to now.
  const runningNow = Date.parse('2026-01-01T12:00:00.000Z');
  const running = aggregateThreadStats(
    [],
    [
      turnRow({
        status: 'running',
        startedAt: '2026-01-01T11:57:57.000Z',
        payload: {
          status: 'running',
          tokenUsage: {
            usedTokens: 10,
            maxTokens: 100,
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 5,
            reasoningOutputTokens: 0,
            updatedAt: '2026-01-01T11:59:59.000Z',
          },
        },
      }),
    ],
    { now: runningNow },
  );
  assert.equal(running.latestTurnDurationMs, 123000);
  assert.equal(running.totalTurnDurationMs, 123000);
  assert.equal(toUiPayload(running).details.turnDuration, '2m 3s');
});

test('in-flight reasoning items update live tok/s, total tokens, reasoning and context before turn completes', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-inflight-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        thread_id TEXT, provider_turn_id TEXT, type TEXT, updated_at TEXT, payload_json TEXT
      );
    `);
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)',
    ).run(
      'live-thread',
      'antigravity',
      '2026-01-01T12:00:00.000Z',
      JSON.stringify({ status: 'active', contextUsage: { usedTokens: 1000, maxTokens: 10000 } }),
    );
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?)',
    ).run(
      'live-thread',
      'running',
      '2026-01-01T12:00:00.000Z',
      null,
      JSON.stringify({ id: 'pt-live-1', status: 'running', startedAt: '2026-01-01T12:00:00.000Z' }),
    );
    // Reasoning text streamed while provider_turns still has no tokenUsage yet (400 ASCII chars -> 100 est tokens).
    db.prepare(
      'INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)',
    ).run(
      'live-thread',
      'pt-live-1',
      'reasoning',
      '2026-01-01T12:00:02.000Z',
      JSON.stringify({ type: 'reasoning', text: 'a'.repeat(400), streaming: true }),
    );
    db.close();

    const store = new StatsStore({ dbPath });
    try {
      const stats = store.getThreadStats('live-thread', {
        now: Date.parse('2026-01-01T12:00:02.000Z'),
      });
      assert.equal(stats.isRunning, true);
      assert.equal(stats.speedSource, 'running');
      assert.equal(stats.tokPerSec, 50);
      assert.equal(stats.totals.totalTokens, 100);
      assert.equal(stats.totals.reasoningTokens, 100);
      assert.equal(stats.context.usedTokens, 1100);
      assert.equal(stats.context.percent, 11);
      const ui = toUiPayload(stats);
      assert.equal(ui.display.speed, '50.0 tok/s');
      assert.equal(ui.raw.speedTokens, 100);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('in-flight items older than tokenUsage.updatedAt are not double-counted into context', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-h2-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        thread_id TEXT, provider_turn_id TEXT, type TEXT, updated_at TEXT, payload_json TEXT
      );
    `);
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)',
    ).run(
      'h2-thread',
      'claudeAgent',
      '2026-01-01T12:00:05.000Z',
      JSON.stringify({ status: 'active', contextUsage: { usedTokens: 50000, maxTokens: 200000 } }),
    );
    db.prepare(
      'INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?)',
    ).run(
      'h2-thread',
      'running',
      '2026-01-01T12:00:00.000Z',
      null,
      JSON.stringify({
        id: 'pt-h2-1',
        status: 'running',
        startedAt: '2026-01-01T12:00:00.000Z',
        tokenUsage: {
          inputTokens: 49900,
          cachedInputTokens: 40000,
          outputTokens: 100,
          reasoningOutputTokens: 250,
          usedTokens: 50000,
          maxTokens: 200000,
          updatedAt: '2026-01-01T12:00:05.000Z',
        },
      }),
    );
    // Step 1 item already snapped into tokenUsage at 12:00:05 (1000 est tokens).
    db.prepare(
      'INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)',
    ).run(
      'h2-thread',
      'pt-h2-1',
      'reasoning',
      '2026-01-01T12:00:04.000Z',
      JSON.stringify({ type: 'reasoning', text: 'a'.repeat(4000) }),
    );
    // Step 2 item streamed AFTER tokenUsage.updatedAt (80 est tokens).
    db.prepare(
      'INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)',
    ).run(
      'h2-thread',
      'pt-h2-1',
      'assistant_message',
      '2026-01-01T12:00:07.000Z',
      JSON.stringify({ type: 'assistant_message', text: 'b'.repeat(320) }),
    );
    db.close();

    const store = new StatsStore({ dbPath });
    try {
      const stats = store.getThreadStats('h2-thread', {
        now: Date.parse('2026-01-01T12:00:07.000Z'),
      });
      // L1: tokenUsage effectiveOutputTokens is outputTokens (100), not reasoningOutputTokens (250).
      // H2: only post-snapshot item (80 tok) is added to context (50000 + 80 = 50080), never step 1 (1000 tok).
      assert.equal(stats.context.usedTokens, 50080);
      assert.equal(stats.totals.totalTokens, 49900 + 100 + 80);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('partialCost is flagged when usageStatus is partial, otherUsage is non-zero, or a turn is running', () => {
  const ratesDocument = {
    'test-model': {
      input_cost_per_token: 0.00001,
      output_cost_per_token: 0.00002,
    },
  };
  const baseTurn = {
    startedAt: '2026-01-01T10:00:00.000Z',
    completedAt: '2026-01-01T10:00:10.000Z',
    payload: {
      status: 'completed',
      model: 'test-model',
      turnTokenUsage: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
      },
    },
  };

  // Complete turn: no ≥ prefix.
  const completeStats = aggregateThreadStats([], [turnRow(baseTurn)], { ratesDocument });
  assert.equal(completeStats.partialCost, false);
  assert.equal(toUiPayload(completeStats).display.cost, '$0.02');

  // usageStatus === 'partial' -> ≥ prefix.
  const partialStatusStats = aggregateThreadStats(
    [],
    [
      turnRow({
        ...baseTurn,
        payload: {
          ...baseTurn.payload,
          turnTokenUsage: { ...baseTurn.payload.turnTokenUsage, usageStatus: 'partial' },
        },
      }),
    ],
    { ratesDocument },
  );
  assert.equal(partialStatusStats.partialCost, true);
  assert.equal(toUiPayload(partialStatusStats).display.cost, '≥$0.02');
  assert.equal(toUiPayload(partialStatusStats).details.cost, '≥$0.02 (partial)');

  // Non-zero otherUsage -> ≥ prefix.
  const otherUsageStats = aggregateThreadStats(
    [],
    [
      turnRow({
        ...baseTurn,
        payload: {
          ...baseTurn.payload,
          turnTokenUsage: {
            ...baseTurn.payload.turnTokenUsage,
            otherUsage: { inputTokens: 200, outputTokens: 50 },
          },
        },
      }),
    ],
    { ratesDocument },
  );
  assert.equal(otherUsageStats.partialCost, true);
  assert.equal(toUiPayload(otherUsageStats).display.cost, '≥$0.02');

  // Running turn -> ≥ prefix.
  const runningStats = aggregateThreadStats(
    [],
    [
      turnRow({
        status: 'running',
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: null,
        payload: { ...baseTurn.payload, status: 'running' },
      }),
    ],
    { ratesDocument, now: Date.parse('2026-01-01T10:00:05.000Z') },
  );
  assert.equal(runningStats.partialCost, true);
  assert.equal(toUiPayload(runningStats).display.cost, '≥$0.02');
});

test('M5/L8: -fast models are not mispriced, tiered/subagent costs are flagged partial, and 59.97s rounds cleanly', () => {
  const ratesDocument = {
    'claude-opus-5-5': {
      input_cost_per_token: 0.000015,
      output_cost_per_token: 0.000075,
      input_cost_per_token_above_200k_tokens: 0.00003,
    },
    'simple-model': {
      input_cost_per_token: 0.00001,
      output_cost_per_token: 0.00002,
    },
  };
  assert.equal(matchModelRate(ratesDocument, 'claude-opus-5-5-fast'), null);
  assert.ok(matchModelRate(ratesDocument, 'claude-opus-5-5-high'));

  // Long context (>128k) on a model with tiered pricing marks partialCost = true.
  const tieredStats = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          model: 'claude-opus-5-5',
          turnTokenUsage: {
            inputTokens: 250000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1000,
            reasoningTokens: 0,
          },
        },
      }),
    ],
    { ratesDocument },
  );
  assert.equal(tieredStats.partialCost, true);
  assert.ok(toUiPayload(tieredStats).display.cost.startsWith('≥$'));

  // Subagents present marks partialCost = true (main_agent usage excludes subagents).
  const subagentStats = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          model: 'simple-model',
          turnTokenUsage: {
            inputTokens: 1000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 500,
            reasoningTokens: 0,
            hasSubagents: true,
          },
        },
      }),
    ],
    { ratesDocument },
  );
  assert.equal(subagentStats.partialCost, true);
  assert.equal(toUiPayload(subagentStats).display.cost, '≥$0.02');

  // L8: 59.97s rounds to 1m 0s instead of 60.0s.
  assert.equal(formatDuration(59_970), '1m 0s');
  assert.equal(formatDuration(59_900), '59.9s');
});

test('H2/M4: provider hyphen/underscore normalization, no cross-provider mispricing, missing cache read rate, and T3CODE_HOME', () => {
  const ratesDoc = {
    'kyma/deepseek-v4.1-flash': {
      input_cost_per_token: 0.00000027,
      output_cost_per_token: 0.0000011,
      // No cache_read_input_token_cost!
    },
    'opencode_go/deepseek-v4.1-flash': {
      input_cost_per_token: 0.00000027,
      output_cost_per_token: 0.0000011,
      cache_read_input_token_cost: 0.000000006,
    },
  };

  // opencode-go/ matches opencode_go/ directly, NOT kyma/!
  const matched = matchModelRate(ratesDoc, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(matched?.key, 'opencode_go/deepseek-v4.1-flash');

  // Unknown provider must NOT fall back to kyma/.
  assert.equal(matchModelRate(ratesDoc, 'other-provider/deepseek-v4.1-flash'), null);

  // Missing cache_read_input_token_cost returns null when cachedInputTokens > 0.
  const kymaCost = estimateTurnCost(
    { inputTokens: 1_000_000, cachedInputTokens: 900_000, outputTokens: 1000 },
    'kyma/deepseek-v4.1-flash',
    ratesDoc,
  );
  assert.equal(kymaCost, null);

  // Valid opencode-go rate computes the true low cached cost instead of 21x inflated cost.
  const opencodeCost = estimateTurnCost(
    { inputTokens: 1_000_000, cachedInputTokens: 900_000, outputTokens: 1000 },
    'opencode-go/deepseek-v4.1-flash',
    ratesDoc,
  );
  assert.ok(opencodeCost !== null && opencodeCost < 0.05, `expected <$0.05, got ${opencodeCost}`);

  // M4: T3CODE_HOME overrides default DB and rates path.
  const customHome = path.join('D:', 'CustomT3Home');
  assert.equal(
    getDefaultDbPath('C:\\Users\\ignored', { T3CODE_HOME: customHome }),
    path.join(path.resolve(customHome), 'userdata', 'statev2.sqlite'),
  );
  assert.equal(
    getDefaultRatesPath('C:\\Users\\ignored', { T3CODE_HOME: customHome }),
    path.join(path.resolve(customHome), 'userdata', 'usage-model-rates.json'),
  );
});

test('M3/L7: straddling turn_items started before tokenUsage.updatedAt are not double-counted, and interrupted turn duration is shown', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-m3-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        thread_id TEXT, provider_turn_id TEXT, type TEXT, updated_at TEXT, payload_json TEXT
      );
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(
      'm3-thread',
      'codex',
      '2026-01-01T12:00:10.000Z',
      JSON.stringify({ status: 'active' }),
    );
    db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?)').run(
      'm3-thread',
      'running',
      '2026-01-01T12:00:00.000Z',
      null,
      JSON.stringify({
        id: 'pt-m3-1',
        status: 'running',
        startedAt: '2026-01-01T12:00:00.000Z',
        tokenUsage: {
          inputTokens: 50000,
          outputTokens: 1000,
          usedTokens: 51000,
          maxTokens: 200000,
          updatedAt: '2026-01-01T12:00:05.000Z',
        },
      }),
    );
    // Real turn_items schema has no created_at column; item start time is payload.startedAt.
    // Item started BEFORE tokenUsage.updatedAt (12:00:01) and finalized 10ms AFTER (12:00:05.010):
    // must NOT be added again on top of 51,000.
    db.prepare(
      'INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)',
    ).run(
      'm3-thread',
      'pt-m3-1',
      'assistant_message',
      '2026-01-01T12:00:05.010Z',
      JSON.stringify({
        type: 'assistant_message',
        startedAt: '2026-01-01T12:00:01.000Z',
        text: 'x'.repeat(4000),
      }),
    );
    db.close();

    const store = new StatsStore({ dbPath });
    try {
      const stats = store.getThreadStats('m3-thread', {
        now: Date.parse('2026-01-01T12:00:06.000Z'),
      });
      assert.equal(stats.context.usedTokens, 51000, 'straddling item must not double-count into context');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  // L7: Interrupted turn duration is reported as latestTurnDurationMs.
  const interrupted = aggregateThreadStats(
    [],
    [
      turnRow({
        status: 'interrupted',
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:14.000Z',
        payload: { status: 'interrupted' },
      }),
    ],
  );
  assert.equal(interrupted.latestTurnDurationMs, 14_000);
});

test('M1/L1/L3: provider switch uses new provider contextUsage, orphaned running row is ignored, multi-model turn sets partialCost', () => {
  // M1: Thread started on claudeAgent (with tokenUsage) then switched to antigravity (contextUsage only).
  const switched = aggregateThreadStats(
    [
      {
        threadId: 'switch-thread',
        driver: 'claudeAgent',
        updatedAt: '2026-01-01T10:00:10.000Z',
        payload: { contextUsage: { usedTokens: 209731, maxTokens: 1000000 }, status: 'idle' },
      },
      {
        threadId: 'switch-thread',
        driver: 'antigravity',
        updatedAt: '2026-01-01T10:05:00.000Z',
        payload: { contextUsage: { usedTokens: 318015, maxTokens: 1048576 }, status: 'idle' },
      },
    ],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          driver: 'claudeAgent',
          tokenUsage: { usedTokens: 209731, maxTokens: 1000000, updatedAt: '2026-01-01T10:00:10.000Z' },
        },
      }),
      turnRow({
        startedAt: '2026-01-01T10:04:00.000Z',
        completedAt: '2026-01-01T10:05:00.000Z',
        payload: {
          status: 'completed',
          driver: 'antigravity',
          turnTokenUsage: { inputTokens: 300000, outputTokens: 1000, reasoningTokens: 0 },
        },
      }),
    ],
  );
  assert.equal(switched.context.source, 'thread');
  assert.equal(switched.context.usedTokens, 318015);
  assert.equal(switched.context.maxTokens, 1048576);

  // L1: Orphaned earlier running row does not keep isRunning=true when a newer turn completed.
  const orphanRunning = aggregateThreadStats(
    [],
    [
      turnRow({
        status: 'running',
        startedAt: '2026-01-01T09:00:00.000Z',
        completedAt: null,
        payload: { status: 'running' },
      }),
      turnRow({
        status: 'completed',
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: { status: 'completed' },
      }),
    ],
    { now: Date.parse('2026-01-02T10:00:00.000Z') },
  );
  assert.equal(orphanRunning.isRunning, false);
  assert.equal(orphanRunning.totalTurnDurationMs, 10_000, 'L1: orphaned running row must not inflate totalTurnDurationMs');

  // L3: Multi-model turn flags partialCost=true.
  const multiModel = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          turnTokenUsage: {
            models: ['big', 'small'],
            inputTokens: 1000,
            outputTokens: 500,
          },
        },
      }),
    ],
    {
      ratesDocument: {
        big: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
      },
    },
  );
  assert.equal(multiModel.approximateCost, true, 'L1: multi-model turn uses ~ (approximateCost), not ≥');
  assert.ok(toUiPayload(multiModel).display.cost.startsWith('~$'));

  // H2: Non-zero otherUsage also sets partialTokens=true so totalTokens shows ≥.
  const otherUsageOnly = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          turnTokenUsage: {
            inputTokens: 1000,
            outputTokens: 500,
            otherUsage: { inputTokens: 50000 },
          },
        },
      }),
    ],
  );
  assert.equal(otherUsageOnly.partialTokens, true);
  assert.ok(toUiPayload(otherUsageOnly).display.totalTokens.startsWith('≥'));

  // M3: Latest turn's expired 5m cache TTL is NOT masked by an older turn's 1h TTL.
  const ttlTurns = [
    turnRow({
      startedAt: '2026-01-01T10:00:00.000Z',
      completedAt: '2026-01-01T10:00:10.000Z',
      payload: {
        status: 'completed',
        tokenUsage: {
          promptCacheExpiresAt: '2026-01-01T11:00:00.000Z',
          promptCacheTtlMs: 3600000,
        },
      },
    }),
    turnRow({
      startedAt: '2026-01-01T10:01:00.000Z',
      completedAt: '2026-01-01T10:01:10.000Z',
      payload: {
        status: 'completed',
        tokenUsage: {
          promptCacheExpiresAt: '2026-01-01T10:06:00.000Z',
          promptCacheTtlMs: 300000,
        },
      },
    }),
  ];
  const latestExpired = aggregateThreadStats([], ttlTurns, {
    now: Date.parse('2026-01-01T10:08:00.000Z'),
  });
  assert.equal(latestExpired.promptCache.expired, true);
  assert.equal(toUiPayload(latestExpired).display.cacheTtl, '');

  // L1: Finished turn with unavailable/missing usage flags partialTokens & partialCost.
  const withUnavailable = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          model: 'big',
          turnTokenUsage: { inputTokens: 1000, outputTokens: 500 },
        },
      }),
      turnRow({
        startedAt: '2026-01-01T10:01:00.000Z',
        completedAt: '2026-01-01T10:01:10.000Z',
        payload: {
          status: 'completed',
          turnTokenUsage: { usageStatus: 'unavailable' },
        },
      }),
    ],
    {
      ratesDocument: {
        big: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
      },
    },
  );
  assert.equal(withUnavailable.partialTokens, true);
  assert.equal(withUnavailable.partialCost, true);

  // M2: Rate entry with off_peak_pricing uses ~ (approximate) instead of ≥ (lower bound).
  const offPeakStats = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          model: 'opencode-go/deepseek-v4.1-flash',
          turnTokenUsage: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1000 },
        },
      }),
    ],
    {
      ratesDocument: {
        'opencode_go/deepseek-v4.1-flash': {
          input_cost_per_token: 0.0000003,
          output_cost_per_token: 0.000001,
          cache_read_input_token_cost: 0.00000001,
          off_peak_pricing: { input_cost_per_token: 0.00000015 },
        },
      },
    },
  );
  assert.equal(offPeakStats.approximateCost, true);
  assert.equal(toUiPayload(offPeakStats).display.cost, '~$0.30');
  assert.match(toUiPayload(offPeakStats).details.cost, /^~\$0\.30/);

  // M2: Switching provider from Claude (1h TTL, claude model) to Codex clears stale model & TTL.
  const switchedMeta = aggregateThreadStats(
    [],
    [
      turnRow({
        startedAt: '2026-01-01T10:00:00.000Z',
        completedAt: '2026-01-01T10:00:10.000Z',
        payload: {
          status: 'completed',
          driver: 'claudeAgent',
          model: 'claude-opus-5-5',
          tokenUsage: {
            promptCacheExpiresAt: '2026-01-01T11:00:00.000Z',
            promptCacheTtlMs: 3600000,
          },
        },
      }),
      turnRow({
        startedAt: '2026-01-01T10:05:00.000Z',
        completedAt: '2026-01-01T10:05:10.000Z',
        payload: {
          status: 'completed',
          driver: 'codex',
          tokenUsage: { inputTokens: 1000, outputTokens: 200 },
        },
      }),
    ],
    { now: Date.parse('2026-01-01T10:06:00.000Z') },
  );
  assert.equal(switchedMeta.latestModel, null, 'M2: previous provider model must not leak after provider switch');
  assert.equal(switchedMeta.promptCache.expiresAt, null, 'M2: previous provider TTL must not leak after provider switch');
});

test('M3: StatsStore recovers missing turn model from orchestration_v2_projection_runs via run_attempt_id', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-r11m3-'));
  const dbPath = path.join(tempDir, 'statev2.sqlite');
  const ratesPath = path.join(tempDir, 'usage-model-rates.json');
  try {
    fs.writeFileSync(
      ratesPath,
      JSON.stringify({
        document: {
          'gpt-6.1-sol': {
            input_cost_per_token: 0.000002,
            output_cost_per_token: 0.000008,
            cache_read_input_token_cost: 0.0000002,
          },
        },
      }),
    );
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (
        thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, run_attempt_id TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_run_attempts (
        attempt_id TEXT, thread_id TEXT, run_id TEXT
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT, thread_id TEXT, provider TEXT, payload_json TEXT
      );
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(
      'codex-thread',
      'codex',
      '2026-01-01T10:00:10.000Z',
      JSON.stringify({ status: 'idle' }),
    );
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)').run(
      'run-1',
      'codex-thread',
      'codex',
      JSON.stringify({ modelSelection: { model: 'gpt-6.1-sol' } }),
    );
    db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?)').run(
      'attempt-1',
      'codex-thread',
      'run-1',
    );
    db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?)').run(
      'codex-thread',
      'completed',
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:10.000Z',
      'attempt-1',
      JSON.stringify({
        status: 'completed',
        turnTokenUsage: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 1000, models: [] },
      }),
    );
    db.close();

    const store = new StatsStore({ dbPath, ratesPath });
    try {
      const stats = store.getThreadStats('codex-thread');
      assert.equal(stats.latestModel, 'gpt-6.1-sol');
      assert.ok(stats.estimatedCostUsd > 0, 'M3: recovered model should enable cost estimation');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
