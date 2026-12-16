import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const THREADS_TABLE = 'orchestration_v2_projection_provider_threads';
export const TURNS_TABLE = 'orchestration_v2_projection_provider_turns';
export const TURN_ITEMS_TABLE = 'orchestration_v2_projection_turn_items';
export const RUNS_TABLE = 'orchestration_v2_projection_runs';
export const RUN_ATTEMPTS_TABLE = 'orchestration_v2_projection_run_attempts';

export const TOOL_CALL_TYPES = Object.freeze([
  'command_execution',
  'dynamic_tool',
  'file_change',
  'file_search',
  'web_search',
  'mcp_tool_call',
  'dynamic_tool_call',
  'collab_agent_tool_call',
  'image_view',
]);

const TOOL_CALL_TYPE_SET = new Set(TOOL_CALL_TYPES);
const MODEL_EFFORT_SUFFIX = /-(?:none|minimal|xlow|low|medium|high|xhigh|max|thinking)$/i;
const RATE_INDEX_CACHE = new WeakMap();

const USAGE_KEYS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheCreationTokens',
  'outputTokens',
  'reasoningTokens',
  'reasoningOutputTokens',
];

// Route segments that can never be an environment id on T3 Code's legacy
// `/<environmentId>/<threadId>` route.
const NON_THREAD_ROUTE_ROOTS = new Set([
  'approve-agent',
  'browser',
  'connect',
  'connect-agent',
  'draft',
  'guest',
  'issues',
  'linked',
  'new',
  'pair',
  'projects',
  'pull-requests',
  'settings',
  'threads',
  'usage',
  'welcome',
  'workflows',
]);

export function resolveT3Home(home = null, env = process.env) {
  const override = typeof env?.T3CODE_HOME === 'string' ? env.T3CODE_HOME.trim() : '';
  if (override) return path.resolve(override);
  return path.join(home || os.homedir(), '.t3');
}

export function getDefaultDbPath(home = null, env = process.env) {
  return path.join(resolveT3Home(home, env), 'userdata', 'statev2.sqlite');
}

export function getDefaultRatesPath(home = null, env = process.env) {
  return path.join(resolveT3Home(home, env), 'userdata', 'usage-model-rates.json');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function tokenValue(value) {
  return finiteNonNegative(value) ?? 0;
}

export function parseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    const parsed = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  return null;
}

function normalizeNow(now) {
  if (now instanceof Date) {
    const time = now.getTime();
    return Number.isFinite(time) ? time : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string') {
    const time = parseTimestamp(now);
    if (time !== null) return time;
  }
  return Date.now();
}

export class ModelRatesCache {
  constructor({ ratesPath = getDefaultRatesPath() } = {}) {
    this.ratesPath = ratesPath;
    this._mtimeMs = null;
    this._document = null;
    this._loaded = false;
  }

  getDocument() {
    let stat;
    try {
      stat = fs.statSync(this.ratesPath);
    } catch {
      this._loaded = true;
      this._mtimeMs = null;
      this._document = null;
      return null;
    }
    if (!stat.isFile()) {
      this._loaded = true;
      this._mtimeMs = null;
      this._document = null;
      return null;
    }
    if (this._loaded && this._mtimeMs === stat.mtimeMs) return this._document;

    let document = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.ratesPath, 'utf8'));
      if (isObject(parsed) && isObject(parsed.document)) document = parsed.document;
    } catch {
      document = null;
    }
    this._loaded = true;
    this._mtimeMs = stat.mtimeMs;
    this._document = document;
    return document;
  }
}

export function normalizeRateEntry(entry) {
  if (!isObject(entry)) return null;
  const inputCostPerToken = finiteNonNegative(entry.input_cost_per_token);
  const outputCostPerToken = finiteNonNegative(entry.output_cost_per_token);
  if (inputCostPerToken === null || outputCostPerToken === null) return null;
  const cacheReadCost = finiteNonNegative(entry.cache_read_input_token_cost);
  const cacheCreateCost = finiteNonNegative(entry.cache_creation_input_token_cost);
  const cacheCreate1hCost = finiteNonNegative(entry.cache_creation_input_token_cost_above_1hr);
  const hasTieredPricing = Object.keys(entry).some(
    (key) => /_above_\d/i.test(key) && !/^cache_creation_input_token_cost_above_1hr$/i.test(key),
  );
  const hasOffPeakPricing =
    isObject(entry.off_peak_pricing) && Object.keys(entry.off_peak_pricing).length > 0;
  return {
    inputCostPerToken,
    outputCostPerToken,
    cacheReadInputTokenCost: cacheReadCost,
    cacheCreationInputTokenCost: cacheCreateCost ?? inputCostPerToken,
    cacheCreationInputTokenCostAbove1hr: cacheCreate1hCost ?? cacheCreateCost ?? inputCostPerToken,
    hasTieredPricing,
    hasOffPeakPricing,
  };
}

function compareRateKeys(a, b) {
  const slashCount = (key) => (key.match(/\//g) || []).length;
  const aSlashes = slashCount(a);
  const bSlashes = slashCount(b);
  if (aSlashes !== bSlashes) return aSlashes - bSlashes;
  if (a.length !== b.length) return a.length - b.length;
  return a.localeCompare(b);
}

function normalizeProviderPrefix(key) {
  const slash = key.indexOf('/');
  if (slash < 0) return key.toLowerCase();
  const provider = key.slice(0, slash).toLowerCase().replace(/-/g, '_');
  const rest = key.slice(slash + 1).toLowerCase();
  return `${provider}/${rest}`;
}

function getRateIndex(document) {
  const cached = RATE_INDEX_CACHE.get(document);
  if (cached) return cached;
  const exactMap = new Map();
  const bareOnlyMap = new Map();
  const anyProviderMap = new Map();
  for (const key of Object.keys(document)) {
    if (!normalizeRateEntry(document[key])) continue;
    const lowered = key.toLowerCase();
    const normFull = normalizeProviderPrefix(key);
    for (const fullKey of new Set([lowered, normFull])) {
      const existing = exactMap.get(fullKey);
      if (!existing || compareRateKeys(key, existing) < 0) exactMap.set(fullKey, key);
    }

    const firstSlash = key.indexOf('/');
    const lastSlash = key.lastIndexOf('/');
    if (firstSlash < 0) {
      const existingBare = bareOnlyMap.get(lowered);
      if (!existingBare || compareRateKeys(key, existingBare) < 0) bareOnlyMap.set(lowered, key);
    }
    const variants = new Set([key]);
    if (firstSlash >= 0) variants.add(key.slice(firstSlash + 1));
    if (lastSlash >= 0) variants.add(key.slice(lastSlash + 1));
    for (const variant of variants) {
      const vLower = variant.toLowerCase();
      const existing = anyProviderMap.get(vLower);
      if (!existing || compareRateKeys(key, existing) < 0) anyProviderMap.set(vLower, key);
    }
  }
  const index = { exactMap, bareOnlyMap, anyProviderMap };
  RATE_INDEX_CACHE.set(document, index);
  return index;
}

function stripModelEffortSuffix(value) {
  let current = value;
  for (let i = 0; i < 2; i += 1) {
    const next = current.replace(MODEL_EFFORT_SUFFIX, '');
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function modelNameCandidates(modelName) {
  const raw = typeof modelName === 'string' ? modelName.trim() : '';
  if (!raw) return { hasProvider: false, full: [], bare: [] };
  const hasProvider = raw.includes('/');
  const full = [];
  const bare = [];
  const addFull = (value) => {
    if (value && !full.includes(value)) full.push(value);
  };
  const addBare = (value) => {
    if (value && !bare.includes(value)) bare.push(value);
  };

  const addWithEffortStripped = (target, value) => {
    target(value);
    const stripped = stripModelEffortSuffix(value);
    if (stripped !== value) target(stripped);
  };

  if (hasProvider) {
    addWithEffortStripped(addFull, raw);
    const norm = normalizeProviderPrefix(raw);
    addWithEffortStripped(addFull, norm);
    const firstSlash = raw.indexOf('/');
    const lastSlash = raw.lastIndexOf('/');
    if (firstSlash >= 0) addWithEffortStripped(addBare, raw.slice(firstSlash + 1));
    if (lastSlash >= 0) addWithEffortStripped(addBare, raw.slice(lastSlash + 1));
  } else {
    addWithEffortStripped(addFull, raw);
    addWithEffortStripped(addBare, raw);
  }
  return { hasProvider, full, bare };
}

export function matchModelRate(document, modelName) {
  if (!isObject(document)) return null;
  const { hasProvider, full, bare } = modelNameCandidates(modelName);
  if (full.length === 0 && bare.length === 0) return null;
  const { exactMap, bareOnlyMap, anyProviderMap } = getRateIndex(document);

  // 1. Exact or provider-normalized match (treats '-' and '_' equally in provider prefix).
  for (const candidate of full) {
    if (Object.prototype.hasOwnProperty.call(document, candidate)) {
      const parsed = normalizeRateEntry(document[candidate]);
      if (parsed) return { key: candidate, ...parsed };
    }
    const key =
      exactMap.get(candidate.toLowerCase()) ?? exactMap.get(normalizeProviderPrefix(candidate));
    if (key) {
      const parsed = normalizeRateEntry(document[key]);
      if (parsed) return { key, ...parsed };
    }
  }

  // 2. When a provider was explicitly specified, only fall back to unprefixed
  // canonical model keys—never silently price using a different provider's rate.
  if (hasProvider) {
    for (const candidate of bare) {
      const key = bareOnlyMap.get(candidate.toLowerCase());
      if (key) {
        const parsed = normalizeRateEntry(document[key]);
        if (parsed) return { key, ...parsed };
      }
    }
    return null;
  }

  // 3. When no provider was specified, match any provider's entry for the model.
  for (const candidate of bare) {
    const key = anyProviderMap.get(candidate.toLowerCase());
    if (key) {
      const parsed = normalizeRateEntry(document[key]);
      if (parsed) return { key, ...parsed };
    }
  }
  return null;
}

export function estimateTurnCost(usage, modelName, ratesDocument, options = {}) {
  if (!isObject(usage)) return null;
  const rate = matchModelRate(ratesDocument, modelName);
  if (!rate) return null;
  const inputTokens = tokenValue(usage.inputTokens);
  const cachedInputTokens = tokenValue(usage.cachedInputTokens);
  const cacheCreationTokens = tokenValue(usage.cacheCreationTokens);
  // Never price cached reads at full input rate when the rate entry lacks a
  // cache_read_input_token_cost (can overstate cost by >40x).
  if (cachedInputTokens > 0 && rate.cacheReadInputTokenCost === null) {
    return null;
  }
  const uncachedInput = Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens);
  const ttlMs = finiteNonNegative(options.promptCacheTtlMs);
  const cacheCreationRate =
    ttlMs !== null && ttlMs > 300_000
      ? rate.cacheCreationInputTokenCostAbove1hr
      : rate.cacheCreationInputTokenCost;
  const cost =
    uncachedInput * rate.inputCostPerToken +
    cachedInputTokens * (rate.cacheReadInputTokenCost ?? 0) +
    cacheCreationTokens * cacheCreationRate +
    effectiveOutputTokens(usage) * rate.outputCostPerToken;
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function rowPayload(row) {
  if (!isObject(row)) return {};
  if (isObject(row.payload)) return row.payload;
  return parseJson(row.payload_json) ?? {};
}

function usageHasAnyTokens(usage) {
  if (!isObject(usage)) return false;
  return USAGE_KEYS.some((key) => (finiteNonNegative(usage[key]) ?? 0) > 0);
}

/**
 * A turn can carry two usage shapes:
 *  - `tokenUsage`: per-step/context usage (always present for opencode, claude, codex)
 *  - `turnTokenUsage`: aggregated usage for the whole turn (always present for antigravity)
 * Prefer the whole-turn aggregate when it has data, otherwise fall back to `tokenUsage`.
 */
export function estimateTokensFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.round(ascii / 4 + nonAscii / 1.5));
}

export function effectiveOutputTokens(usage) {
  if (!isObject(usage)) return 0;
  const output = tokenValue(usage.outputTokens);
  const reasoning = tokenValue(usage.reasoningTokens);
  // M2: In per-step `tokenUsage`, opencode reports outputTokens and
  // reasoningOutputTokens separately (turnOutput = stepOutput + reasoning),
  // whereas codex/claudeAgent already include reasoning inside outputTokens.
  if (usage.source === 'tokenUsage') {
    if (usage.driver === 'opencode') {
      return output + reasoning;
    }
    return output;
  }
  // `turnTokenUsage.outputTokens` generally includes reasoning tokens; use
  // Math.max defensively so reasoning is never double-counted.
  return Math.max(output, reasoning);
}

export function pickTurnUsage(payload, driverHint = null) {
  if (!isObject(payload)) return null;
  const turnUsage = isObject(payload.turnTokenUsage) ? payload.turnTokenUsage : null;
  const stepUsage = isObject(payload.tokenUsage) ? payload.tokenUsage : null;
  const rawDriver =
    driverHint ?? payload?.nativeTurnRef?.driver ?? payload?.driver ?? null;
  const driver =
    typeof rawDriver === 'string' && rawDriver.trim() !== ''
      ? rawDriver.trim().toLowerCase()
      : null;

  if (turnUsage && (usageHasAnyTokens(turnUsage) || !stepUsage || !usageHasAnyTokens(stepUsage))) {
    return {
      source: 'turnTokenUsage',
      driver,
      inputTokens: tokenValue(turnUsage.inputTokens),
      cachedInputTokens: tokenValue(turnUsage.cachedInputTokens),
      cacheCreationTokens: tokenValue(turnUsage.cacheCreationTokens),
      outputTokens: tokenValue(turnUsage.outputTokens),
      reasoningTokens: tokenValue(
        turnUsage.reasoningTokens ?? turnUsage.reasoningOutputTokens,
      ),
    };
  }

  if (stepUsage) {
    return {
      source: 'tokenUsage',
      driver,
      inputTokens: tokenValue(stepUsage.inputTokens),
      cachedInputTokens: tokenValue(stepUsage.cachedInputTokens),
      cacheCreationTokens: tokenValue(stepUsage.cacheCreationTokens),
      outputTokens: tokenValue(stepUsage.outputTokens),
      reasoningTokens: tokenValue(
        stepUsage.reasoningOutputTokens ?? stepUsage.reasoningTokens,
      ),
    };
  }

  return null;
}

function normalizeThreadRow(row) {
  if (!isObject(row)) return null;
  const payload = rowPayload(row);
  const updatedAtMs =
    parseTimestamp(row.updated_at) ??
    parseTimestamp(row.updatedAt) ??
    parseTimestamp(payload.updatedAt) ??
    null;
  const contextUsage = isObject(payload.contextUsage) ? payload.contextUsage : null;
  const usedTokens = finiteNonNegative(contextUsage?.usedTokens);
  const maxTokens = finiteNonNegative(contextUsage?.maxTokens);
  const context =
    usedTokens !== null && maxTokens !== null && maxTokens > 0
      ? {
          usedTokens,
          maxTokens,
          updatedAtMs: updatedAtMs ?? parseTimestamp(payload.updatedAt),
        }
      : null;

  return {
    threadId: row.thread_id ?? payload.appThreadId ?? null,
    driver: row.driver ?? payload.driver ?? payload.provider ?? null,
    status: payload.status ?? row.status ?? null,
    updatedAtMs,
    payload,
    context,
  };
}

function otherUsageHasTokens(otherUsage) {
  if (!otherUsage) return false;
  if (Array.isArray(otherUsage)) return otherUsage.some(otherUsageHasTokens);
  if (!isObject(otherUsage)) return false;
  if (usageHasAnyTokens(otherUsage) || (finiteNonNegative(otherUsage.totalTokens) ?? 0) > 0) {
    return true;
  }
  return Object.values(otherUsage).some(
    (val) => (isObject(val) || Array.isArray(val)) && otherUsageHasTokens(val),
  );
}

function normalizeTurnRow(row, index, fallbackDriver = null, runModels = null) {
  if (!isObject(row)) return null;
  const payload = rowPayload(row);
  const tokenUsage = isObject(payload.tokenUsage) ? payload.tokenUsage : null;
  const status = String(row.status ?? payload.status ?? 'unknown').toLowerCase();
  const startedAtMs =
    parseTimestamp(row.started_at) ??
    parseTimestamp(row.startedAt) ??
    parseTimestamp(payload.startedAt) ??
    null;
  const completedAtMs =
    parseTimestamp(row.completed_at) ??
    parseTimestamp(row.completedAt) ??
    parseTimestamp(payload.completedAt) ??
    null;
  const driver = payload?.nativeTurnRef?.driver ?? payload?.driver ?? fallbackDriver ?? null;
  const usage = pickTurnUsage(payload, driver);
  const updatedAtMs =
    parseTimestamp(tokenUsage?.updatedAt) ??
    parseTimestamp(payload.updatedAt) ??
    completedAtMs ??
    startedAtMs ??
    null;
  const ordinal = finiteNonNegative(payload.ordinal) ?? 0;
  const turnTokenUsage = isObject(payload.turnTokenUsage) ? payload.turnTokenUsage : null;
  let model = null;
  if (Array.isArray(turnTokenUsage?.models)) {
    const first = turnTokenUsage.models.find(
      (candidate) => typeof candidate === 'string' && candidate.trim() !== '',
    );
    if (first) model = first.trim();
  }
  if (!model && typeof payload.model === 'string' && payload.model.trim() !== '') {
    model = payload.model.trim();
  }
  // M3: Fall back to modelSelection.model joined from orchestration_v2_projection_runs.
  if (!model && runModels instanceof Map) {
    const attemptId = row.run_attempt_id ?? payload.runAttemptId ?? null;
    if (attemptId && runModels.has(attemptId)) {
      model = runModels.get(attemptId);
    }
  }

  return {
    index,
    payload,
    status,
    usage,
    tokenUsage,
    startedAtMs,
    completedAtMs,
    updatedAtMs,
    ordinal,
    model,
    modelCount: Array.isArray(turnTokenUsage?.models)
      ? new Set(
          turnTokenUsage.models
            .filter((candidate) => typeof candidate === 'string' && candidate.trim() !== '')
            .map((candidate) => candidate.trim()),
        ).size
      : model
        ? 1
        : 0,
    driver: payload?.nativeTurnRef?.driver ?? payload?.driver ?? null,
    hasSubagents: turnTokenUsage?.hasSubagents === true,
    usageStatus:
      typeof turnTokenUsage?.usageStatus === 'string'
        ? turnTokenUsage.usageStatus.trim().toLowerCase()
        : null,
    hasOtherUsage: otherUsageHasTokens(turnTokenUsage?.otherUsage),
  };
}

function compareTurns(a, b) {
  const aTime = a.startedAtMs ?? a.completedAtMs ?? a.updatedAtMs;
  const bTime = b.startedAtMs ?? b.completedAtMs ?? b.updatedAtMs;
  if (aTime !== null && bTime !== null && aTime !== bTime) return aTime - bTime;
  if (aTime === null && bTime !== null) return 1;
  if (aTime !== null && bTime === null) return -1;
  if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  const aCompleted = a.completedAtMs ?? 0;
  const bCompleted = b.completedAtMs ?? 0;
  if (aCompleted !== bCompleted) return aCompleted - bCompleted;
  return a.index - b.index;
}

function ratioPercent(numerator, denominator) {
  if (!(denominator > 0)) return null;
  const percent = (numerator / denominator) * 100;
  if (!Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, percent));
}

function maxTimestamp(current, candidate) {
  if (candidate === null || candidate === undefined) return current;
  if (current === null || current === undefined) return candidate;
  return candidate > current ? candidate : current;
}

function normalizeTurnItemCounts(value) {
  const counts = {};
  const add = (type, count) => {
    if (typeof type !== 'string' || type === '') return;
    counts[type] = tokenValue(count);
  };
  if (Array.isArray(value)) {
    for (const row of value) {
      if (isObject(row)) add(row.type, row.cnt ?? row.count);
    }
  } else if (isObject(value)) {
    for (const [type, count] of Object.entries(value)) add(type, count);
  }
  return counts;
}

/**
 * Pure aggregation over provider thread rows and turn rows for one app thread.
 * Rows may be raw SQLite rows (`payload_json`, `updated_at`, ...) or objects
 * carrying a parsed `payload`.
 */
export function aggregateThreadStats(threadRowsInput = [], turnRowsInput = [], options = {}) {
  const nowMs = normalizeNow(options.now);
  const normalizedThreads = toArray(threadRowsInput)
    .map(normalizeThreadRow)
    .filter(Boolean);

  let latestThread = null;
  for (const thread of normalizedThreads) {
    if (!latestThread) {
      latestThread = thread;
      continue;
    }
    const candidateTime = thread.updatedAtMs ?? -Infinity;
    const currentTime = latestThread.updatedAtMs ?? -Infinity;
    if (candidateTime >= currentTime) latestThread = thread;
  }

  const fallbackDriver = latestThread?.driver ?? normalizedThreads[0]?.driver ?? null;
  const runModels = options.runModels instanceof Map ? options.runModels : null;
  const normalizedTurns = toArray(turnRowsInput)
    .map((row, index) => normalizeTurnRow(row, index, fallbackDriver, runModels))
    .filter(Boolean)
    .sort(compareTurns);

  const totals = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };

  let lastCompletedSpeed = null;
  let lastCompletedPositiveSpeed = null;
  let runningSpeed = null;

  const ratesInput = options.ratesDocument ?? options.modelRates ?? null;
  const ratesDocument =
    isObject(ratesInput) && isObject(ratesInput.document)
      ? ratesInput.document
      : isObject(ratesInput)
        ? ratesInput
        : null;
  const itemCounts = normalizeTurnItemCounts(options.turnItemCounts);

  let latestReasoningTokens = null;
  let estimatedCostUsd = null;
  let pricedTurnCount = 0;
  let usageTurnCount = 0;
  let hasPartialUsage = false;
  let hasApproximatePricing = false;
  let hasStepOnlyTurn = false;
  let promptCacheExpiryMs = null;
  let promptCacheTtlMs = null;
  let latestModel = null;
  const models = [];
  let hasSubagentsFromTurns = false;
  let compactsAutomatically = null;
  let compactionTimestamp = -Infinity;

  let prevTurnDriver = null;
  for (const turn of normalizedTurns) {
    // M2: When a thread switches providers, clear stale model and prompt-cache
    // state from the previous provider so it never leaks into the new provider's display.
    if (turn.driver && prevTurnDriver && turn.driver !== prevTurnDriver) {
      latestModel = null;
      promptCacheExpiryMs = null;
      promptCacheTtlMs = null;
    }
    if (turn.driver) prevTurnDriver = turn.driver;

    if (turn.model) {
      latestModel = turn.model;
      if (!models.includes(turn.model)) models.push(turn.model);
    }
    if (turn.hasSubagents) hasSubagentsFromTurns = true;
    if (turn.usageStatus === 'partial' || turn.usageStatus === 'unavailable' || turn.hasOtherUsage) {
      hasPartialUsage = true;
    }
    // L1: Multi-model turns priced with models[0] are an estimate (~), not a lower bound (≥).
    if (turn.modelCount > 1) {
      hasApproximatePricing = true;
    }

    if (isObject(turn.tokenUsage)) {
      const ttlMs = finiteNonNegative(turn.tokenUsage.promptCacheTtlMs);
      let expiresAtMs = parseTimestamp(turn.tokenUsage.promptCacheExpiresAt);
      if (expiresAtMs === null && ttlMs !== null) {
        const baseTime =
          parseTimestamp(turn.tokenUsage.updatedAt) ??
          turn.updatedAtMs ??
          turn.completedAtMs ??
          turn.startedAtMs;
        if (baseTime !== null) expiresAtMs = baseTime + ttlMs;
      }
      // M2/M3: Use the latest turn's prompt cache state in chronological order;
      // clear when the latest turn has no prompt-cache expiry/TTL.
      if (expiresAtMs !== null) {
        promptCacheExpiryMs = expiresAtMs;
        promptCacheTtlMs = ttlMs;
      } else if (ttlMs !== null) {
        promptCacheExpiryMs = null;
        promptCacheTtlMs = ttlMs;
      } else {
        promptCacheExpiryMs = null;
        promptCacheTtlMs = null;
      }

      if (typeof turn.tokenUsage.compactsAutomatically === 'boolean') {
        const ts =
          parseTimestamp(turn.tokenUsage.updatedAt) ??
          turn.updatedAtMs ??
          turn.completedAtMs ??
          turn.startedAtMs ??
          -Infinity;
        if (ts >= compactionTimestamp) {
          compactionTimestamp = ts;
          compactsAutomatically = turn.tokenUsage.compactsAutomatically;
        }
      }
    }

    if (turn.usage) {
      totals.inputTokens += turn.usage.inputTokens;
      totals.cachedInputTokens += turn.usage.cachedInputTokens;
      totals.cacheCreationTokens += turn.usage.cacheCreationTokens;
      totals.outputTokens += turn.usage.outputTokens;
      totals.reasoningTokens += turn.usage.reasoningTokens;
      // Cached input and cache creation tokens are subsets of inputTokens.
      // Use effectiveOutputTokens so reasoningTokens is not double-counted when
      // already included inside turnTokenUsage.outputTokens.
      totals.totalTokens += turn.usage.inputTokens + effectiveOutputTokens(turn.usage);
      latestReasoningTokens = turn.usage.reasoningTokens;
      if (usageHasAnyTokens(turn.usage)) {
        usageTurnCount += 1;
        if (turn.usage.source === 'tokenUsage') {
          hasStepOnlyTurn = true;
          hasPartialUsage = true;
        }
        if (turn.model && ratesDocument) {
          const rate = matchModelRate(ratesDocument, turn.model);
          const turnCost = estimateTurnCost(turn.usage, turn.model, ratesDocument, {
            promptCacheTtlMs: finiteNonNegative(turn.tokenUsage?.promptCacheTtlMs),
          });
          if (turnCost !== null) {
            estimatedCostUsd = (estimatedCostUsd ?? 0) + turnCost;
            pricedTurnCount += 1;
            if (rate?.hasTieredPricing && turn.usage.inputTokens > 128_000) {
              hasPartialUsage = true;
            }
            if (rate?.hasOffPeakPricing) {
              hasApproximatePricing = true;
            }
          }
        }
      } else if (turn.status !== 'running') {
        hasPartialUsage = true;
      }
    } else if (turn.status !== 'running') {
      hasPartialUsage = true;
    }

    if (turn.status === 'completed') {
      if (turn.usage && turn.startedAtMs !== null && turn.completedAtMs !== null) {
        const elapsedSeconds = (turn.completedAtMs - turn.startedAtMs) / 1000;
        if (elapsedSeconds > 0) {
          const combinedOutput = effectiveOutputTokens(turn.usage);
          const candidate = {
            tokPerSec: combinedOutput / elapsedSeconds,
            source: 'completed',
            effectiveOutputTokens: combinedOutput,
            outputTokens: turn.usage.outputTokens,
            reasoningTokens: turn.usage.reasoningTokens,
            elapsedSeconds,
            turnStatus: 'completed',
          };
          lastCompletedSpeed = candidate;
          if (combinedOutput > 0) lastCompletedPositiveSpeed = candidate;
        }
      }
    }
  }

  // Fall back to the most recent productive completed turn when the latest
  // completed row is an empty/no-op turn (e.g. claudeAgent zero-usage turns).
  if (lastCompletedPositiveSpeed) {
    lastCompletedSpeed = lastCompletedPositiveSpeed;
  }

  // L1: Ignore orphaned `running` rows when a newer turn has already started/completed.
  const lastTurn = normalizedTurns.length > 0 ? normalizedTurns[normalizedTurns.length - 1] : null;
  const runningTurns = lastTurn && lastTurn.status === 'running' ? [lastTurn] : [];
  const latestRunning = runningTurns.length > 0 ? runningTurns[0] : null;

  const inFlightInput = isObject(options.inFlight) ? options.inFlight : null;
  const inFlightTotal =
    latestRunning && inFlightInput ? (finiteNonNegative(inFlightInput.totalTokens) ?? 0) : 0;
  const inFlightReasoning =
    latestRunning && inFlightInput ? (finiteNonNegative(inFlightInput.reasoningTokens) ?? 0) : 0;
  const inFlightAfterSnapshot = Boolean(inFlightInput?.afterSnapshot);
  const recordedRunningOutput = latestRunning?.usage
    ? effectiveOutputTokens(latestRunning.usage)
    : 0;
  const recordedRunningReasoning = latestRunning?.usage
    ? latestRunning.usage.reasoningTokens
    : 0;
  const extraInFlightOutput = inFlightAfterSnapshot
    ? inFlightTotal
    : Math.max(0, inFlightTotal - recordedRunningOutput);
  const extraInFlightReasoning = inFlightAfterSnapshot
    ? inFlightReasoning
    : Math.max(0, inFlightReasoning - recordedRunningReasoning);

  if (extraInFlightOutput > 0) {
    totals.totalTokens += extraInFlightOutput;
  }
  if (extraInFlightReasoning > 0) {
    totals.reasoningTokens += extraInFlightReasoning;
  }

  if (latestRunning && latestRunning.startedAtMs !== null) {
    const elapsedSeconds = (nowMs - latestRunning.startedAtMs) / 1000;
    const combinedOutput = recordedRunningOutput + extraInFlightOutput;
    if (elapsedSeconds > 0 && combinedOutput > 0) {
      runningSpeed = {
        tokPerSec: combinedOutput / elapsedSeconds,
        source: 'running',
        effectiveOutputTokens: combinedOutput,
        outputTokens: latestRunning.usage?.outputTokens ?? combinedOutput,
        reasoningTokens: recordedRunningReasoning + extraInFlightReasoning,
        elapsedSeconds,
        turnStatus: 'running',
        snapshotAt:
          typeof latestRunning.tokenUsage?.updatedAt === 'string'
            ? latestRunning.tokenUsage.updatedAt
            : null,
      };
    }
  }

  for (const thread of normalizedThreads) {
    const contextUsage = isObject(thread.payload?.contextUsage)
      ? thread.payload.contextUsage
      : null;
    if (typeof contextUsage?.compactsAutomatically !== 'boolean') continue;
    const ts = thread.updatedAtMs ?? -Infinity;
    if (ts >= compactionTimestamp) {
      compactionTimestamp = ts;
      compactsAutomatically = contextUsage.compactsAutomatically;
    }
  }

  const promptCacheRemainingMs =
    promptCacheExpiryMs === null ? null : promptCacheExpiryMs - nowMs;
  const promptCache = {
    expiresAt:
      promptCacheExpiryMs === null ? null : new Date(promptCacheExpiryMs).toISOString(),
    ttlMs: promptCacheTtlMs,
    remainingMs: promptCacheRemainingMs,
    expired: promptCacheRemainingMs !== null && promptCacheRemainingMs <= 0,
  };

  let totalTurnDurationMs = null;
  for (const turn of normalizedTurns) {
    if (turn.startedAtMs === null) continue;
    let durationMs = null;
    if (turn === latestRunning) {
      if (Number.isFinite(nowMs) && nowMs >= turn.startedAtMs) {
        durationMs = nowMs - turn.startedAtMs;
      }
    } else if (turn.completedAtMs !== null && turn.completedAtMs >= turn.startedAtMs) {
      durationMs = turn.completedAtMs - turn.startedAtMs;
    }
    if (durationMs !== null && durationMs >= 0) {
      totalTurnDurationMs = (totalTurnDurationMs ?? 0) + durationMs;
    }
  }

  let latestTurnDurationMs = null;
  if (
    latestRunning &&
    latestRunning.startedAtMs !== null &&
    Number.isFinite(nowMs) &&
    nowMs >= latestRunning.startedAtMs
  ) {
    latestTurnDurationMs = nowMs - latestRunning.startedAtMs;
  } else {
    for (let i = normalizedTurns.length - 1; i >= 0; i -= 1) {
      const turn = normalizedTurns[i];
      if (
        turn.status !== 'running' &&
        turn.startedAtMs !== null &&
        turn.completedAtMs !== null &&
        turn.completedAtMs >= turn.startedAtMs
      ) {
        latestTurnDurationMs = turn.completedAtMs - turn.startedAtMs;
        break;
      }
    }
  }

  const toolBreakdown = [];
  let totalToolCalls = 0;
  for (const [type, rawCount] of Object.entries(itemCounts)) {
    if (!TOOL_CALL_TYPE_SET.has(type)) continue;
    const count = finiteNonNegative(rawCount);
    if (count === null || count <= 0) continue;
    toolBreakdown.push({ type, count });
    totalToolCalls += count;
  }
  toolBreakdown.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

  const subagentItemCount = finiteNonNegative(itemCounts.subagent) ?? 0;
  const hasSubagents = hasSubagentsFromTurns || subagentItemCount > 0;
  const subagentCount = subagentItemCount > 0 ? subagentItemCount : null;

  const speed = runningSpeed ?? lastCompletedSpeed ?? null;

  // Context usage: compare the thread-level `contextUsage` snapshot with the
  // latest turn-level `tokenUsage` snapshot and keep the freshest valid one.
  let bestTurnContext = null;
  for (const turn of normalizedTurns) {
    const snapshot = turn.tokenUsage;
    if (!isObject(snapshot)) continue;
    const usedTokens = finiteNonNegative(snapshot.usedTokens);
    const maxTokens = finiteNonNegative(snapshot.maxTokens);
    if (usedTokens === null || maxTokens === null || maxTokens <= 0) continue;
    const snapshotTime =
      parseTimestamp(snapshot.updatedAt) ?? turn.updatedAtMs ?? turn.completedAtMs ?? turn.startedAtMs;
    const snapshotTs = snapshotTime ?? 0;
    if (!bestTurnContext || snapshotTs >= bestTurnContext.sortTs) {
      bestTurnContext = {
        usedTokens,
        maxTokens,
        updatedAtMs: snapshotTime,
        sortTs: snapshotTs,
        driver: turn.driver ?? null,
      };
    }
  }

  let context = {
    usedTokens: null,
    maxTokens: null,
    percent: null,
    source: null,
    updatedAt: null,
  };
  const threadContext = latestThread?.context
    ? {
        usedTokens: latestThread.context.usedTokens,
        maxTokens: latestThread.context.maxTokens,
        updatedAtMs: latestThread.context.updatedAtMs,
        source: 'thread',
      }
    : null;

  // Context usage: `provider_threads.contextUsage` has no own timestamp and its
  // row `updated_at` is bumped at turn end, often leaving it one turn behind
  // when the active provider writes `turn.tokenUsage`. However, when a thread
  // switches providers to one that only writes `contextUsage` (e.g. antigravity
  // or acpRegistry), prefer the newer provider's `threadContext`.
  const switchedAwayFromTokenUsage =
    Boolean(threadContext && bestTurnContext) &&
    ((Boolean(bestTurnContext.driver && latestThread?.driver) &&
      bestTurnContext.driver !== latestThread.driver) ||
      (Boolean(lastTurn && !lastTurn.tokenUsage) &&
        (threadContext.updatedAtMs ?? 0) > (bestTurnContext.updatedAtMs ?? 0)));

  let chosenContext = null;
  if (bestTurnContext && !switchedAwayFromTokenUsage) {
    chosenContext = { ...bestTurnContext, source: 'turn' };
  } else if (threadContext) {
    chosenContext = threadContext;
  } else if (bestTurnContext) {
    chosenContext = { ...bestTurnContext, source: 'turn' };
  }

  if (chosenContext) {
    const liveUsedTokens = chosenContext.usedTokens + extraInFlightOutput;
    const percent =
      chosenContext.maxTokens > 0
        ? (liveUsedTokens / chosenContext.maxTokens) * 100
        : null;
    context = {
      usedTokens: liveUsedTokens,
      maxTokens: chosenContext.maxTokens,
      percent: Number.isFinite(percent) ? percent : null,
      source: chosenContext.source,
      updatedAt: chosenContext.updatedAtMs
        ? new Date(chosenContext.updatedAtMs).toISOString()
        : null,
    };
  }

  const cacheHitPercent = ratioPercent(totals.cachedInputTokens, totals.inputTokens);

  let lastUpdatedMs = null;
  for (const thread of normalizedThreads) {
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, thread.updatedAtMs);
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, parseTimestamp(thread.payload?.updatedAt));
  }
  for (const turn of normalizedTurns) {
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, turn.updatedAtMs);
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, parseTimestamp(turn.tokenUsage?.updatedAt));
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, parseTimestamp(turn.payload?.updatedAt));
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, turn.completedAtMs);
    lastUpdatedMs = maxTimestamp(lastUpdatedMs, turn.startedAtMs);
  }

  const firstThread = normalizedThreads[0] ?? null;
  const latestTurn = normalizedTurns[normalizedTurns.length - 1] ?? null;
  const driver =
    latestThread?.driver ??
    firstThread?.driver ??
    latestTurn?.payload?.nativeTurnRef?.driver ??
    latestTurn?.payload?.driver ??
    null;
  const isRunning = runningTurns.length > 0;
  const resolvedThreadId =
    latestThread?.threadId ??
    firstThread?.threadId ??
    options.threadId ??
    null;

  return {
    threadId: resolvedThreadId,
    resolvedThreadId,
    requestedThreadId: options.requestedThreadId ?? options.threadId ?? null,
    fallback: Boolean(options.fallback),
    available: true,
    empty: normalizedThreads.length === 0 && normalizedTurns.length === 0,
    driver,
    provider: driver,
    status: isRunning ? 'running' : (latestThread?.status ?? null),
    isRunning,
    turnCount: normalizedTurns.length,
    completedTurnCount: normalizedTurns.filter((turn) => turn.status === 'completed').length,
    runningTurnCount: runningTurns.length,
    totals,
    context,
    cacheHitPercent,
    tokPerSec: speed ? speed.tokPerSec : null,
    speedSource: speed?.source ?? null,
    speedDetails: speed,
    lastCompletedTokPerSec: lastCompletedSpeed ? lastCompletedSpeed.tokPerSec : null,
    lastUpdatedAt: lastUpdatedMs === null ? null : new Date(lastUpdatedMs).toISOString(),
    promptCache,
    latestReasoningTokens,
    estimatedCostUsd,
    pricedTurnCount,
    usageTurnCount,
    partialTokens:
      totals.totalTokens > 0 && (hasStepOnlyTurn || isRunning || hasPartialUsage || hasSubagents),
    approximateCost: pricedTurnCount > 0 && hasApproximatePricing,
    partialCost:
      pricedTurnCount > 0 &&
      (pricedTurnCount < usageTurnCount || isRunning || hasPartialUsage || hasSubagents),
    latestTurnDurationMs,
    totalTurnDurationMs,
    latestModel,
    models,
    toolCalls: {
      total: totalToolCalls,
      breakdown: toolBreakdown,
    },
    hasSubagents,
    subagentCount,
    compactsAutomatically,
  };
}

export function formatTokenCount(value) {
  const amount = finiteNonNegative(value) ?? 0;
  const scaled = (unit, suffix, nextUnit, nextSuffix) => {
    const rounded = Math.round((amount / unit) * 10) / 10;
    if (nextUnit && rounded >= 1000) {
      return `${(Math.round((amount / nextUnit) * 10) / 10).toFixed(1)}${nextSuffix}`;
    }
    return `${rounded.toFixed(1)}${suffix}`;
  };
  if (amount >= 1e9) return scaled(1e9, 'B');
  if (amount >= 1e6) return scaled(1e6, 'M', 1e9, 'B');
  if (amount >= 1e3) return scaled(1e3, 'k', 1e6, 'M');
  return String(Math.round(amount));
}

export function formatPercent(value) {
  if (value === null || value === undefined || value === '') return '--%';
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return '--%';
  const rounded = Math.round(numeric);
  return `${Math.max(0, rounded)}%`;
}

export function formatSpeed(value) {
  if (value === null || value === undefined || value === '') return '-- tok/s';
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return '-- tok/s';
  return `${numeric.toFixed(1)} tok/s`;
}

export function formatInteger(value) {
  const numeric = finiteNonNegative(value);
  if (numeric === null) return '--';
  return String(Math.round(numeric)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format a remaining prompt-cache lifetime:
 *   positive -> `4m12s` / `58m` / `1h2m`
 *   expired  -> `expired`
 *   missing  -> null
 */
export function formatCacheTtl(remainingMs) {
  if (remainingMs === null || remainingMs === undefined || remainingMs === '') return null;
  const numeric = typeof remainingMs === 'number' ? remainingMs : Number(remainingMs);
  if (!Number.isFinite(numeric)) return null;
  if (numeric <= 0) return 'expired';
  const totalSeconds = Math.floor(numeric / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h${remainingMinutes}m` : `${hours}h`;
}

/**
 * Format a turn duration: `12.4s` under a minute, `2m 15s` above.
 */
export function formatDuration(ms) {
  if (ms === null || ms === undefined || ms === '') return '--';
  const numeric = typeof ms === 'number' ? ms : Number(ms);
  if (!Number.isFinite(numeric) || numeric < 0) return '--';
  if (numeric < 59_950) return `${(numeric / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(numeric / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${seconds}s`;
}

/**
 * Format an estimated USD cost: `$0.0042`, `$0.42`, `$12.34`.
 */
export function formatCost(value) {
  if (value === null || value === undefined || value === '') return '--';
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return '--';
  if (numeric === 0) return '$0.00';
  if (numeric >= 0.01) return `$${numeric.toFixed(2)}`;
  return `$${numeric.toFixed(4)}`;
}

function formatLocalTimestamp(iso) {
  if (!iso) return '--';
  const time = parseTimestamp(iso);
  if (time === null) return '--';
  const date = new Date(time);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function buildStatsTitle(stats) {
  if (!stats || !stats.available) return 'T3 Code stats unavailable';
  const totals = stats.totals ?? {};
  const context = stats.context ?? {};
  const lines = [];
  const driverLabel = stats.driver ? ` (${stats.driver})` : '';
  const statusLabel =
    stats.status === 'running' || stats.isRunning ? ' · running' : '';
  lines.push(`T3 Code stats${driverLabel}${statusLabel}`);

  const speedLabel =
    stats.speedSource === 'running'
      ? 'streaming turn'
      : stats.speedSource === 'completed'
        ? 'last turn avg (incl. tools)'
        : 'unavailable';
  lines.push(`Speed: ${formatSpeed(stats.tokPerSec)} (${speedLabel})`);

  const hasContext =
    context.usedTokens !== null &&
    context.usedTokens !== undefined &&
    context.maxTokens !== null &&
    context.maxTokens !== undefined &&
    context.maxTokens > 0;
  if (hasContext) {
    lines.push(
      `Context: ${formatInteger(context.usedTokens)} / ${formatInteger(context.maxTokens)} tokens (${formatPercent(context.percent)})`,
    );
  } else {
    lines.push('Context: unavailable');
  }

  lines.push(
    `Cache: ${formatInteger(totals.cachedInputTokens)} cached / ${formatInteger(totals.inputTokens)} input (${formatPercent(stats.cacheHitPercent)})`,
  );
  lines.push(
    `Tokens: ${formatTokenCount(totals.totalTokens)} total (input ${formatTokenCount(totals.inputTokens)}, output ${formatTokenCount(totals.outputTokens)}, reasoning ${formatTokenCount(totals.reasoningTokens)})`,
  );
  lines.push(`Reasoning: ${formatTokenCount(totals.reasoningTokens)} tokens`);
  const latestReasoning =
    stats.latestReasoningTokens === null || stats.latestReasoningTokens === undefined
      ? '--'
      : formatTokenCount(stats.latestReasoningTokens);
  lines.push(`Latest reasoning: ${latestReasoning} tokens`);
  lines.push(`Cache write: ${formatTokenCount(totals.cacheCreationTokens)} tokens`);

  const promptCache = stats.promptCache ?? {};
  const cacheTtlText =
    promptCache.remainingMs === null || promptCache.remainingMs === undefined
      ? 'unavailable'
      : promptCache.remainingMs > 0
        ? `expires in ${formatCacheTtl(promptCache.remainingMs)}`
        : 'expired';
  const cacheTtlSetting =
    promptCache.ttlMs !== null &&
    promptCache.ttlMs !== undefined &&
    Number(promptCache.ttlMs) > 0
      ? ` (TTL ${formatCacheTtl(promptCache.ttlMs)})`
      : '';
  lines.push(`Prompt cache: ${cacheTtlText}${cacheTtlSetting}`);

  const costLabel =
    stats.estimatedCostUsd === null || stats.estimatedCostUsd === undefined
      ? 'unavailable'
      : stats.approximateCost
        ? `~${formatCost(stats.estimatedCostUsd)}`
        : stats.partialCost
          ? `≥${formatCost(stats.estimatedCostUsd)}`
          : formatCost(stats.estimatedCostUsd);
  lines.push(`Estimated cost: ${costLabel}`);

  const latestModel =
    typeof stats.latestModel === 'string' && stats.latestModel ? stats.latestModel : null;
  const models = Array.isArray(stats.models)
    ? stats.models.filter((model) => typeof model === 'string' && model)
    : [];
  lines.push(
    `Models: ${latestModel ?? '--'}${models.length > 0 ? ` (used: ${models.join(', ')})` : ''}`,
  );
  lines.push(
    `Turn time: ${formatDuration(stats.latestTurnDurationMs)} (total ${formatDuration(stats.totalTurnDurationMs)})`,
  );

  const toolCalls = stats.toolCalls ?? { total: 0, breakdown: [] };
  const breakdown = Array.isArray(toolCalls.breakdown) ? toolCalls.breakdown : [];
  const breakdownText =
    breakdown.length > 0
      ? ` (${breakdown.map((item) => `${item.type} ${formatInteger(item.count)}`).join(', ')})`
      : '';
  lines.push(`Tool calls: ${formatInteger(toolCalls.total)}${breakdownText}`);

  const subagentLabel = stats.hasSubagents
    ? stats.subagentCount
      ? `yes (${formatInteger(stats.subagentCount)})`
      : 'yes'
    : 'no';
  lines.push(`Subagents: ${subagentLabel}`);
  lines.push(
    `Auto-compaction: ${stats.compactsAutomatically === true ? 'on' : stats.compactsAutomatically === false ? 'off' : 'unknown'}`,
  );
  lines.push(
    `Turns: ${formatInteger(stats.completedTurnCount)} completed${stats.runningTurnCount > 0 ? `, ${formatInteger(stats.runningTurnCount)} running` : ''}`,
  );
  lines.push(`Last updated: ${formatLocalTimestamp(stats.lastUpdatedAt)}`);
  if (stats.fallback) {
    lines.push(
      `Requested thread was not found; showing latest thread${stats.resolvedThreadId ? ` (${stats.resolvedThreadId})` : ''}.`,
    );
  }
  return lines.join('\n');
}

export function toUiPayload(stats) {
  if (!stats || stats.available === false) {
    return unavailableUiPayload({
      threadId: stats?.resolvedThreadId ?? stats?.threadId ?? null,
      requestedThreadId: stats?.requestedThreadId ?? null,
    });
  }
  const totals = stats.totals ?? {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
  const context = stats.context ?? {
    usedTokens: null,
    maxTokens: null,
    percent: null,
  };
  const rawContextPercent =
    typeof context.percent === 'number' && Number.isFinite(context.percent)
      ? context.percent
      : null;
  const contextRing =
    rawContextPercent === null
      ? 0
      : Math.min(100, Math.max(0, rawContextPercent));

  const promptCache = stats.promptCache ?? {
    expiresAt: null,
    ttlMs: null,
    remainingMs: null,
    expired: false,
  };
  const promptCacheRemainingMs =
    typeof promptCache.remainingMs === 'number' && Number.isFinite(promptCache.remainingMs)
      ? promptCache.remainingMs
      : null;
  const promptCacheTtlMs =
    typeof promptCache.ttlMs === 'number' && Number.isFinite(promptCache.ttlMs)
      ? promptCache.ttlMs
      : null;
  const cacheTtlText =
    promptCacheRemainingMs === null ? null : formatCacheTtl(promptCacheRemainingMs);
  const cacheTtlBadge =
    promptCacheRemainingMs !== null && promptCacheRemainingMs > 0
      ? `TTL ${formatCacheTtl(promptCacheRemainingMs)}`
      : '';

  const estimatedCostUsd =
    typeof stats.estimatedCostUsd === 'number' && Number.isFinite(stats.estimatedCostUsd)
      ? stats.estimatedCostUsd
      : null;
  const rawCostDisplay = estimatedCostUsd === null ? '' : formatCost(estimatedCostUsd);
  const approximateCost = Boolean(stats.approximateCost);
  const partialCost = Boolean(stats.partialCost);
  const costPrefix = approximateCost ? '~' : partialCost ? '≥' : '';
  const costDisplay = rawCostDisplay ? `${costPrefix}${rawCostDisplay}` : '';
  const costDetails = rawCostDisplay
    ? stats.pricedTurnCount < stats.usageTurnCount
      ? `${costPrefix}${rawCostDisplay} (${stats.pricedTurnCount}/${stats.usageTurnCount} turns)`
      : approximateCost
        ? `~${rawCostDisplay} (est., off-peak rates not applied)`
        : partialCost
          ? `≥${rawCostDisplay} (partial)`
          : rawCostDisplay
    : null;

  const latestReasoningTokens =
    typeof stats.latestReasoningTokens === 'number' &&
    Number.isFinite(stats.latestReasoningTokens)
      ? stats.latestReasoningTokens
      : null;
  const latestTurnDurationMs =
    typeof stats.latestTurnDurationMs === 'number' &&
    Number.isFinite(stats.latestTurnDurationMs)
      ? stats.latestTurnDurationMs
      : null;
  const totalTurnDurationMs =
    typeof stats.totalTurnDurationMs === 'number' &&
    Number.isFinite(stats.totalTurnDurationMs)
      ? stats.totalTurnDurationMs
      : null;
  const latestModel =
    typeof stats.latestModel === 'string' && stats.latestModel ? stats.latestModel : null;
  const models = Array.isArray(stats.models)
    ? stats.models.filter((model) => typeof model === 'string' && model)
    : [];

  const rawToolBreakdown = Array.isArray(stats.toolCalls?.breakdown)
    ? stats.toolCalls.breakdown
    : [];
  const toolBreakdown = rawToolBreakdown
    .filter((item) => isObject(item) && typeof item.type === 'string')
    .map((item) => ({ type: item.type, count: tokenValue(item.count) }));
  const totalToolCalls = finiteNonNegative(stats.toolCalls?.total) ?? 0;
  const hasSubagents = stats.hasSubagents === true;
  const subagentCount =
    typeof stats.subagentCount === 'number' && Number.isFinite(stats.subagentCount)
      ? stats.subagentCount
      : null;
  const compactsAutomatically =
    typeof stats.compactsAutomatically === 'boolean' ? stats.compactsAutomatically : null;

  return {
    visible: true,
    available: true,
    threadId: stats.resolvedThreadId ?? stats.threadId ?? null,
    requestedThreadId: stats.requestedThreadId ?? null,
    fallback: Boolean(stats.fallback),
    driver: stats.driver ?? null,
    status: stats.status ?? null,
    isRunning: Boolean(stats.isRunning),
    display: {
      speed: formatSpeed(stats.tokPerSec),
      totalTokens: `${stats.partialTokens && totals.totalTokens > 0 ? '≥' : ''}${formatTokenCount(totals.totalTokens)} tok`,
      cacheHit: `Cache hit ${formatPercent(stats.cacheHitPercent)}`,
      contextPercent: formatPercent(context.percent),
      contextRing,
      cacheTtl: cacheTtlBadge,
      cost: costDisplay,
    },
    details: {
      model: latestModel,
      models,
      turnDuration: latestTurnDurationMs === null ? null : formatDuration(latestTurnDurationMs),
      totalTurnDuration:
        totalTurnDurationMs === null ? null : formatDuration(totalTurnDurationMs),
      reasoningTokens: formatTokenCount(totals.reasoningTokens),
      latestReasoningTokens:
        latestReasoningTokens === null ? null : formatTokenCount(latestReasoningTokens),
      cacheCreationTokens: formatTokenCount(totals.cacheCreationTokens),
      cacheTtl: cacheTtlText,
      cacheTtlDuration:
        promptCacheTtlMs !== null && promptCacheTtlMs > 0
          ? formatCacheTtl(promptCacheTtlMs)
          : null,
      cacheExpiresAt: promptCache.expiresAt ?? null,
      cost: costDetails,
      partialCost,
      toolCalls: totalToolCalls,
      toolBreakdown,
      hasSubagents,
      subagentCount,
      compactsAutomatically,
    },
    raw: {
      tokPerSec: stats.tokPerSec ?? null,
      speedSource: stats.speedSource ?? null,
      speedTokens: stats.speedDetails
        ? (stats.speedDetails.effectiveOutputTokens ??
            stats.speedDetails.outputTokens + stats.speedDetails.reasoningTokens)
        : null,
      speedSnapshotAt: stats.speedDetails?.snapshotAt ?? null,
      lastCompletedTokPerSec: stats.lastCompletedTokPerSec ?? null,
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      cachedInputTokens: totals.cachedInputTokens,
      cacheCreationTokens: totals.cacheCreationTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      cacheHitPercent: stats.cacheHitPercent ?? null,
      contextUsedTokens: context.usedTokens ?? null,
      contextMaxTokens: context.maxTokens ?? null,
      contextPercent: rawContextPercent,
      turnCount: stats.turnCount ?? 0,
      completedTurnCount: stats.completedTurnCount ?? 0,
      runningTurnCount: stats.runningTurnCount ?? 0,
      lastUpdatedAt: stats.lastUpdatedAt ?? null,
      promptCacheExpiresAt: promptCache.expiresAt ?? null,
      promptCacheTtlMs,
      promptCacheRemainingMs,
      promptCacheExpired: Boolean(promptCache.expired),
      latestReasoningTokens,
      estimatedCostUsd,
      latestTurnDurationMs,
      totalTurnDurationMs,
      latestModel,
      models,
      toolCallCount: totalToolCalls,
      toolBreakdown,
      subagentCount,
      hasSubagents,
      compactsAutomatically,
    },
    title: buildStatsTitle(stats),
  };
}

/**
 * Replace the UI speed value/title line without re-formatting the whole
 * payload. Used by the CDP bridge for measured streaming increments or the
 * previous completed turn value while a turn is running.
 */
export function applySpeedOverride(payload, tokPerSec, sourceLabel = 'streaming increment') {
  if (!payload || typeof payload !== 'object' || !payload.display) return payload;
  const numeric =
    tokPerSec !== null && tokPerSec !== undefined && Number.isFinite(Number(tokPerSec))
      ? Number(tokPerSec)
      : null;
  const label =
    sourceLabel || (numeric === null ? 'unavailable' : 'streaming increment');
  const speedText = formatSpeed(numeric);
  const nextTitle = String(payload.title ?? '')
    .split('\n')
    .map((line) => (line.startsWith('Speed: ') ? `Speed: ${speedText} (${label})` : line))
    .join('\n');
  const speedSource =
    numeric === null
      ? null
      : label === 'previous completed turn'
        ? 'fallback'
        : 'running';
  return {
    ...payload,
    display: {
      ...payload.display,
      speed: speedText,
    },
    raw: {
      ...(payload.raw ?? {}),
      tokPerSec: numeric,
      speedSource,
      speedLabel: label,
    },
    title: nextTitle,
  };
}

export function unavailableUiPayload({ threadId = null, requestedThreadId = null, error = null } = {}) {
  const detail = error ? `\n${String(error)}` : '';
  return {
    visible: true,
    available: false,
    threadId,
    requestedThreadId,
    fallback: false,
    driver: null,
    status: null,
    isRunning: false,
    display: {
      speed: '-- tok/s',
      totalTokens: '0 tok',
      cacheHit: 'Cache hit --%',
      contextPercent: '--%',
      contextRing: 0,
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
      cacheTtl: null,
      cacheTtlDuration: null,
      cacheExpiresAt: null,
      cost: null,
      toolCalls: 0,
      toolBreakdown: [],
      hasSubagents: false,
      subagentCount: null,
      compactsAutomatically: null,
    },
    raw: {
      tokPerSec: null,
      speedSource: null,
      speedTokens: null,
      lastCompletedTokPerSec: null,
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheHitPercent: null,
      contextUsedTokens: null,
      contextMaxTokens: null,
      contextPercent: null,
      turnCount: 0,
      completedTurnCount: 0,
      runningTurnCount: 0,
      lastUpdatedAt: null,
      promptCacheExpiresAt: null,
      promptCacheTtlMs: null,
      promptCacheRemainingMs: null,
      promptCacheExpired: false,
      latestReasoningTokens: null,
      estimatedCostUsd: null,
      latestTurnDurationMs: null,
      totalTurnDurationMs: null,
      latestModel: null,
      models: [],
      toolCallCount: 0,
      toolBreakdown: [],
      subagentCount: null,
      hasSubagents: false,
      compactsAutomatically: null,
    },
    title: `T3 Code stats unavailable${threadId ? ` for ${threadId}` : ''}${detail}`,
  };
}

/**
 * Read-only SQLite store for T3 Code's projection tables. The connection is
 * opened lazily and kept open for efficient polling; errors close it so the
 * next call can recover (e.g. after T3 recreates the database).
 */
export class StatsStore {
  constructor({
    dbPath = getDefaultDbPath(),
    DatabaseSyncImpl = DatabaseSync,
    ratesPath = null,
    ratesCache = null,
  } = {}) {
    this.dbPath = dbPath;
    this.DatabaseSyncImpl = DatabaseSyncImpl;
    this.ratesCache =
      ratesCache ??
      new ModelRatesCache({
        ratesPath: ratesPath ?? path.join(path.dirname(dbPath), 'usage-model-rates.json'),
      });
    this._db = null;
  }

  _open() {
    if (this._db) return this._db;
    const db = new this.DatabaseSyncImpl(this.dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;');
    } catch {
      // Setting connection pragmas is best-effort; readOnly already protects the file.
    }
    this._db = db;
    return db;
  }

  close() {
    if (!this._db) return;
    try {
      this._db.close();
    } catch {
      // Ignore close errors while recovering.
    }
    this._db = null;
  }

  _findLatestThreadId(db) {
    const latestThread = db
      .prepare(
        `SELECT thread_id FROM ${THREADS_TABLE} WHERE thread_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1`,
      )
      .get();
    if (latestThread?.thread_id) return latestThread.thread_id;
    const latestTurn = db
      .prepare(
        `SELECT thread_id FROM ${TURNS_TABLE} WHERE thread_id IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
      )
      .get();
    return latestTurn?.thread_id ?? null;
  }

  _readInFlightOutput(db, threadId, turnRows) {
    const runningRows = Array.isArray(turnRows)
      ? turnRows.filter((row) => String(row?.status ?? '').toLowerCase() === 'running')
      : [];
    if (runningRows.length === 0) return null;
    const latestRunning = runningRows[runningRows.length - 1];
    const startedAt = typeof latestRunning.started_at === 'string' ? latestRunning.started_at : null;
    const turnPayload = parseJson(latestRunning.payload_json);
    const providerTurnId =
      typeof turnPayload?.id === 'string' && turnPayload.id ? turnPayload.id : null;
    const tokenUsageUpdatedAtMs = parseTimestamp(turnPayload?.tokenUsage?.updatedAt);
    try {
      let rows = [];
      let hasUpdatedAtColumn = true;
      if (providerTurnId) {
        try {
          rows = db
            .prepare(
              `SELECT type, updated_at, payload_json FROM ${TURN_ITEMS_TABLE} WHERE thread_id = ? AND provider_turn_id = ? AND type IN ('reasoning', 'assistant_message')`,
            )
            .all(threadId, providerTurnId);
        } catch {
          try {
            hasUpdatedAtColumn = false;
            rows = db
              .prepare(
                `SELECT type, payload_json FROM ${TURN_ITEMS_TABLE} WHERE thread_id = ? AND provider_turn_id = ? AND type IN ('reasoning', 'assistant_message')`,
              )
              .all(threadId, providerTurnId);
          } catch {
            rows = [];
          }
        }
      }
      if ((!rows || rows.length === 0) && startedAt) {
        hasUpdatedAtColumn = true;
        rows = db
          .prepare(
            `SELECT type, updated_at, payload_json FROM ${TURN_ITEMS_TABLE} WHERE thread_id = ? AND updated_at >= ? AND type IN ('reasoning', 'assistant_message')`,
          )
          .all(threadId, startedAt);
      }
      if (!rows || rows.length === 0) return null;
      const filterAfterSnapshot = tokenUsageUpdatedAtMs !== null && hasUpdatedAtColumn;
      let reasoningTokens = 0;
      let assistantTokens = 0;
      for (const row of rows) {
        const payload = parseJson(row?.payload_json);
        if (!payload) continue;
        if (filterAfterSnapshot) {
          const itemUpdatedAtMs = parseTimestamp(row?.updated_at);
          if (itemUpdatedAtMs === null || itemUpdatedAtMs <= tokenUsageUpdatedAtMs) {
            continue;
          }
          // M2: Real turn_items rows record item start time in payload.startedAt.
          // Skip items that started before tokenUsage.updatedAt so straddling
          // items finalizing after the snapshot are not double-counted in full.
          const itemStartedAtMs =
            parseTimestamp(payload.startedAt) ?? parseTimestamp(payload.createdAt);
          if (itemStartedAtMs !== null && itemStartedAtMs <= tokenUsageUpdatedAtMs) {
            continue;
          }
        }
        const text =
          typeof payload.text === 'string'
            ? payload.text
            : typeof payload.content === 'string'
              ? payload.content
              : '';
        if (!text) continue;
        const est = estimateTokensFromText(text);
        if (row.type === 'reasoning') reasoningTokens += est;
        else assistantTokens += est;
      }
      const totalTokens = reasoningTokens + assistantTokens;
      if (totalTokens <= 0) return null;
      return {
        reasoningTokens,
        assistantTokens,
        totalTokens,
        afterSnapshot: filterAfterSnapshot,
      };
    } catch {
      return null;
    }
  }

  _readRunModels(db, threadId) {
    try {
      const rows = db
        .prepare(
          `SELECT a.attempt_id, json_extract(r.payload_json, '$.modelSelection.model') AS model FROM ${RUN_ATTEMPTS_TABLE} a JOIN ${RUNS_TABLE} r ON a.run_id = r.run_id WHERE a.thread_id = ?`,
        )
        .all(threadId);
      const map = new Map();
      for (const row of rows) {
        if (row?.attempt_id && typeof row.model === 'string' && row.model.trim() !== '') {
          map.set(row.attempt_id, row.model.trim());
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  _readTurnItemCounts(db, threadId) {
    try {
      const rows = db
        .prepare(
          `SELECT type, COUNT(*) AS cnt FROM ${TURN_ITEMS_TABLE} WHERE thread_id = ? GROUP BY type`,
        )
        .all(threadId);
      const counts = {};
      for (const row of rows) {
        if (!isObject(row) || typeof row.type !== 'string') continue;
        counts[row.type] = tokenValue(row.cnt);
      }
      return counts;
    } catch {
      // The projection table may not exist on older/smaller T3 Code databases.
      return {};
    }
  }

  getThreadStats(threadId = null, { now = Date.now(), fallbackToLatest = false } = {}) {
    const requestedThreadId =
      typeof threadId === 'string' && threadId.trim() !== '' ? threadId.trim() : null;

    try {
      const db = this._open();
      const selectThreadRows = (id) =>
        db
          .prepare(
            `SELECT thread_id, driver, updated_at, payload_json FROM ${THREADS_TABLE} WHERE thread_id = ? ORDER BY updated_at ASC`,
          )
          .all(id);
      const selectTurnRows = (id) => {
        try {
          return db
            .prepare(
              `SELECT thread_id, status, started_at, completed_at, run_attempt_id, payload_json FROM ${TURNS_TABLE} WHERE thread_id = ? ORDER BY COALESCE(started_at, '') ASC`,
            )
            .all(id);
        } catch {
          return db
            .prepare(
              `SELECT thread_id, status, started_at, completed_at, payload_json FROM ${TURNS_TABLE} WHERE thread_id = ? ORDER BY COALESCE(started_at, '') ASC`,
            )
            .all(id);
        }
      };

      let resolvedThreadId = requestedThreadId;
      let fallback = false;
      let threadRows = [];

      if (resolvedThreadId) {
        threadRows = selectThreadRows(resolvedThreadId);
        if (threadRows.length === 0) {
          const hasTurns = db
            .prepare(`SELECT 1 AS present FROM ${TURNS_TABLE} WHERE thread_id = ? LIMIT 1`)
            .get(resolvedThreadId);
          if (!hasTurns) {
            if (fallbackToLatest) {
              fallback = true;
              resolvedThreadId = this._findLatestThreadId(db);
            } else {
              // Newly created thread with no rows yet: show empty stats instead of
              // leaking another thread's context/tokens.
              const empty = aggregateThreadStats([], [], {
                now,
                threadId: resolvedThreadId,
                requestedThreadId,
                fallback: false,
              });
              return {
                ...empty,
                available: true,
                empty: true,
                threadId: resolvedThreadId,
                resolvedThreadId,
                requestedThreadId,
                fallback: false,
              };
            }
          }
        }
      } else {
        resolvedThreadId = this._findLatestThreadId(db);
      }

      if (!resolvedThreadId) {
        const empty = aggregateThreadStats([], [], {
          now,
          threadId: null,
          requestedThreadId,
          fallback,
        });
        return {
          ...empty,
          available: true,
          empty: true,
          threadId: null,
          resolvedThreadId: null,
          requestedThreadId,
          fallback,
        };
      }

      if (resolvedThreadId !== requestedThreadId || threadRows.length === 0) {
        threadRows = selectThreadRows(resolvedThreadId);
      }
      const turnRows = selectTurnRows(resolvedThreadId);
      const ratesDocument = this.ratesCache?.getDocument?.() ?? null;
      const turnItemCounts = this._readTurnItemCounts(db, resolvedThreadId);
      const runModels = this._readRunModels(db, resolvedThreadId);
      const inFlight = this._readInFlightOutput(db, resolvedThreadId, turnRows);
      const stats = aggregateThreadStats(threadRows, turnRows, {
        now,
        threadId: resolvedThreadId,
        requestedThreadId,
        fallback,
        ratesDocument,
        turnItemCounts,
        runModels,
        inFlight,
      });
      return {
        ...stats,
        available: true,
        threadId: resolvedThreadId,
        resolvedThreadId,
        requestedThreadId,
        fallback,
      };
    } catch (error) {
      this.close();
      throw error;
    }
  }
}

export function readThreadStats({
  dbPath = getDefaultDbPath(),
  threadId = null,
  now = Date.now(),
  ratesPath = null,
} = {}) {
  const store = new StatsStore({ dbPath, ratesPath });
  try {
    return store.getThreadStats(threadId, { now });
  } finally {
    store.close();
  }
}

/**
 * Convenience wrapper used by the CDP bridge: never throws, always returns a
 * UI payload. Pass an existing `store` to reuse the read-only connection.
 */
export function readUiPayload({ store = null, dbPath = getDefaultDbPath(), threadId = null, now = Date.now() } = {}) {
  const ownStore = !store;
  const activeStore = store ?? new StatsStore({ dbPath });
  try {
    const stats = activeStore.getThreadStats(threadId, { now });
    return toUiPayload(stats);
  } catch (error) {
    return unavailableUiPayload({
      threadId: null,
      requestedThreadId: threadId,
      error: error?.message ?? String(error),
    });
  } finally {
    if (ownStore) activeStore.close();
  }
}

function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function threadIdFromPath(pathname) {
  if (typeof pathname !== 'string') return null;
  const clean = pathname.split('?')[0].split('#')[0];
  const rawParts = clean.split('/').filter((part) => part.length > 0);
  if (rawParts.length === 0) return null;
  const parts = rawParts.map(safeDecodeSegment);

  const first = parts[0].toLowerCase();

  // Canonical route: /threads/<environmentId>/<threadId>
  if (first === 'threads') {
    return parts.length === 3 && parts[2] ? parts[2] : null;
  }

  // Linked thread route: /linked/<via>/<linkedEnvironmentId>/<linkedThreadId>
  if (first === 'linked') {
    return parts.length === 4 && parts[3] ? parts[3] : null;
  }

  // Legacy/current desktop route: /<environmentId>/<threadId>
  if (parts.length === 2 && !NON_THREAD_ROUTE_ROOTS.has(first)) {
    return parts[1] || null;
  }

  return null;
}

/**
 * Extract the app thread id from a location pathname, href, hash route, or
 * t3code:// link. Returns null for non-thread routes (settings, /new, ...).
 */
export function extractThreadId(input) {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (!value) return null;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    let pathname = url.pathname || '/';
    const host = url.hostname.toLowerCase();
    if (host === 'threads' && pathname !== '/') {
      pathname = `/threads${pathname}`;
    } else if (host === 'linked' && pathname !== '/') {
      pathname = `/linked${pathname}`;
    }
    const fromPath = threadIdFromPath(pathname);
    if (fromPath) return fromPath;
    if (url.hash && url.hash.startsWith('#/')) return threadIdFromPath(url.hash.slice(1));
    return null;
  }

  const hashIndex = value.indexOf('#');
  if (hashIndex >= 0) {
    const afterHash = value.slice(hashIndex + 1);
    if (afterHash.startsWith('/')) {
      value = afterHash;
    } else {
      value = value.slice(0, hashIndex);
    }
  }
  return threadIdFromPath(value);
}
