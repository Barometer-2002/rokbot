import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../server/security.mjs';
import { AUTO_COMPACTION_PROMPT, isSummarizingAgent, summarizeAgent } from './host-summarize.mjs';
import { outputReserveFor } from './model-policy.mjs';

export const AUTO_COMPACTION_FILE = 'auto-compaction.json';

export const DEFAULT_AUTO_COMPACTION_CONFIG = Object.freeze({
  enabled: true,
  thresholdTokens: null,
  thresholdPercent: null,
  capTokens: null,
  capPercent: 90,
  idleMs: 5 * 60_000,
  minGrowthTokens: 1_000,
  failureCooldownMs: 60_000,
});

const MAX_TOKENS = 100_000_000;
const MAX_IDLE_MS = 86_400_000;
const MAX_GROWTH_TOKENS = 10_000_000;
const MAX_COOLDOWN_MS = 3_600_000;
const CONFIG_FIELDS = Object.keys(DEFAULT_AUTO_COMPACTION_CONFIG);

const configCache = new Map();

function isOptionalInt(value, min, max) {
  if (value === undefined || value === null) return true;
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

/** Validate and normalize auto-compaction settings (strict on write: throws 400 on invalid fields). */
export function validateAutoCompactionConfig(input = {}) {
  check(input !== null && typeof input === 'object' && !Array.isArray(input), 400, '自动压缩配置无效');
  const next = {};

  check(input.enabled === undefined || typeof input.enabled === 'boolean', 400, 'enabled 必须为布尔值');
  next.enabled = input.enabled ?? DEFAULT_AUTO_COMPACTION_CONFIG.enabled;

  check(isOptionalInt(input.thresholdTokens, 1, MAX_TOKENS), 400, `thresholdTokens 必须为 1–${MAX_TOKENS} 的整数或 null`);
  next.thresholdTokens = input.thresholdTokens ?? null;

  check(isOptionalInt(input.thresholdPercent, 1, 100), 400, 'thresholdPercent 必须为 1–100 的整数或 null');
  next.thresholdPercent = input.thresholdPercent ?? null;

  check(isOptionalInt(input.capTokens, 1, MAX_TOKENS), 400, `capTokens 必须为 1–${MAX_TOKENS} 的整数或 null`);
  next.capTokens = input.capTokens ?? null;

  check(input.capPercent === undefined || (Number.isSafeInteger(input.capPercent) && input.capPercent >= 1 && input.capPercent <= 100),
    400, 'capPercent 必须为 1–100 的整数');
  next.capPercent = input.capPercent ?? DEFAULT_AUTO_COMPACTION_CONFIG.capPercent;

  check(input.idleMs === undefined || (Number.isSafeInteger(input.idleMs) && input.idleMs >= 0 && input.idleMs <= MAX_IDLE_MS),
    400, `idleMs 必须为 0–${MAX_IDLE_MS} 的整数`);
  next.idleMs = input.idleMs ?? DEFAULT_AUTO_COMPACTION_CONFIG.idleMs;

  check(input.minGrowthTokens === undefined || (Number.isSafeInteger(input.minGrowthTokens) && input.minGrowthTokens >= 0 && input.minGrowthTokens <= MAX_GROWTH_TOKENS),
    400, `minGrowthTokens 必须为 0–${MAX_GROWTH_TOKENS} 的整数`);
  next.minGrowthTokens = input.minGrowthTokens ?? DEFAULT_AUTO_COMPACTION_CONFIG.minGrowthTokens;

  check(input.failureCooldownMs === undefined || (Number.isSafeInteger(input.failureCooldownMs) && input.failureCooldownMs >= 0 && input.failureCooldownMs <= MAX_COOLDOWN_MS),
    400, `failureCooldownMs 必须为 0–${MAX_COOLDOWN_MS} 的整数`);
  next.failureCooldownMs = input.failureCooldownMs ?? DEFAULT_AUTO_COMPACTION_CONFIG.failureCooldownMs;

  return next;
}

/** Lenient reader for persisted settings: drops corrupted individual fields back to defaults. */
export function readAutoCompactionConfig(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  if (typeof raw.enabled !== 'boolean') delete raw.enabled;
  if (!isOptionalInt(raw.thresholdTokens, 1, MAX_TOKENS)) delete raw.thresholdTokens;
  if (!isOptionalInt(raw.thresholdPercent, 1, 100)) delete raw.thresholdPercent;
  if (!isOptionalInt(raw.capTokens, 1, MAX_TOKENS)) delete raw.capTokens;
  if (!Number.isSafeInteger(raw.capPercent) || raw.capPercent < 1 || raw.capPercent > 100) delete raw.capPercent;
  if (!Number.isSafeInteger(raw.idleMs) || raw.idleMs < 0 || raw.idleMs > MAX_IDLE_MS) delete raw.idleMs;
  if (!Number.isSafeInteger(raw.minGrowthTokens) || raw.minGrowthTokens < 0 || raw.minGrowthTokens > MAX_GROWTH_TOKENS) delete raw.minGrowthTokens;
  if (!Number.isSafeInteger(raw.failureCooldownMs) || raw.failureCooldownMs < 0 || raw.failureCooldownMs > MAX_COOLDOWN_MS) delete raw.failureCooldownMs;
  return validateAutoCompactionConfig(raw);
}

function parseBoolEnv(raw) {
  if (raw === undefined || raw === null) return undefined;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) return undefined;
  if (['0', 'false', 'off', 'no'].includes(normalized)) return false;
  if (['1', 'true', 'on', 'yes'].includes(normalized)) return true;
  return undefined;
}

function parseIntEnv(raw, min, max) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

/** Parse ROKBOT_AUTO_COMPACTION_* environment overrides. */
export function parseAutoCompactionEnv(env = process.env) {
  const overrides = {};
  const enabled = parseBoolEnv(env?.ROKBOT_AUTO_COMPACTION_ENABLED);
  if (enabled !== undefined) overrides.enabled = enabled;

  const rawThresholdTokens = String(env?.ROKBOT_AUTO_COMPACTION_THRESHOLD_TOKENS ?? '').trim().toLowerCase();
  if (['off', 'disabled', 'false', '0'].includes(rawThresholdTokens)) {
    overrides.enabled = false;
  } else {
    const thresholdTokens = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_THRESHOLD_TOKENS, 1, MAX_TOKENS);
    if (thresholdTokens !== undefined) overrides.thresholdTokens = thresholdTokens;
  }

  const thresholdPercent = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_THRESHOLD_PERCENT, 1, 100);
  if (thresholdPercent !== undefined) overrides.thresholdPercent = thresholdPercent;

  const capTokens = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_CAP_TOKENS, 1, MAX_TOKENS);
  if (capTokens !== undefined) overrides.capTokens = capTokens;

  const capPercent = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_CAP_PERCENT, 1, 100);
  if (capPercent !== undefined) overrides.capPercent = capPercent;

  const idleMs = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_IDLE_MS, 0, MAX_IDLE_MS);
  if (idleMs !== undefined) {
    overrides.idleMs = idleMs;
  } else {
    const idleMinutes = env?.ROKBOT_AUTO_COMPACTION_IDLE_MINUTES;
    if (idleMinutes !== undefined && String(idleMinutes).trim() !== '') {
      const minutes = Number(String(idleMinutes).trim());
      if (Number.isFinite(minutes) && minutes >= 0) {
        const computed = Math.round(minutes * 60_000);
        if (computed <= MAX_IDLE_MS) overrides.idleMs = computed;
      }
    }
  }

  const minGrowthTokens = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_MIN_GROWTH_TOKENS, 0, MAX_GROWTH_TOKENS);
  if (minGrowthTokens !== undefined) overrides.minGrowthTokens = minGrowthTokens;

  const failureCooldownMs = parseIntEnv(env?.ROKBOT_AUTO_COMPACTION_FAILURE_COOLDOWN_MS, 0, MAX_COOLDOWN_MS);
  if (failureCooldownMs !== undefined) overrides.failureCooldownMs = failureCooldownMs;

  return overrides;
}

/** Merge defaults <- persisted file <- environment overrides, caching file reads by mtime/size. */
export function loadAutoCompactionConfigSync({ dataDir, env = process.env } = {}) {
  let fileConfig = { ...DEFAULT_AUTO_COMPACTION_CONFIG };
  if (dataDir) {
    const filePath = join(dataDir, AUTO_COMPACTION_FILE);
    try {
      if (existsSync(filePath)) {
        const st = statSync(filePath);
        const cached = configCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
          fileConfig = cached.config;
        } else {
          const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
          const normalized = readAutoCompactionConfig(parsed?.settings ?? parsed);
          configCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, config: normalized });
          fileConfig = normalized;
        }
      }
    } catch {
      fileConfig = { ...DEFAULT_AUTO_COMPACTION_CONFIG };
    }
  }
  const envOverrides = parseAutoCompactionEnv(env);
  const merged = { ...fileConfig };
  for (const key of CONFIG_FIELDS) {
    if (Object.hasOwn(envOverrides, key)) merged[key] = envOverrides[key];
  }
  return merged;
}

/**
 * Resolve the effective compaction trigger threshold and upper cap.
 *
 * Precedence (when enabled):
 *   1. model       — per-model explicit summaryThresholdTokens
 *   2. percent     — thresholdPercent (1-100) of (contextWindowTokens - outputReserve)
 *   3. absolute    — global thresholdTokens
 *   4. default-90% — 90% of contextWindowTokens
 *
 * Then clamped by `cap = min(capTokens, floor(contextWindowTokens * capPercent / 100))`
 * (default capPercent = 90).
 */
export function resolveAutoCompactionThreshold({
  config = DEFAULT_AUTO_COMPACTION_CONFIG,
  contextWindowTokens = 0,
  modelSummaryThresholdTokens = 0,
  apiFormat,
  model,
  maxTokens,
  outputReserve,
} = {}) {
  const effective = readAutoCompactionConfig(config);
  const windowTokens = Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0 ? contextWindowTokens : 0;

  if (!effective.enabled) {
    return {
      enabled: false,
      threshold: null,
      rawThreshold: null,
      source: 'disabled',
      cap: null,
      capSource: 'none',
      capped: false,
      contextWindowTokens: windowTokens,
      outputReserve: 0,
      inputBudget: 0,
    };
  }

  const reserve = windowTokens > 0
    ? outputReserveFor(windowTokens, { apiFormat, model, maxTokens, outputReserve })
    : 0;
  let inputBudget = windowTokens;
  if (windowTokens > 0 && reserve > 0) {
    inputBudget = windowTokens > reserve
      ? windowTokens - reserve
      : Math.max(1, Math.floor(windowTokens * 0.5));
  }

  let rawThreshold = null;
  let source = 'none';
  if (Number.isSafeInteger(modelSummaryThresholdTokens) && modelSummaryThresholdTokens > 0) {
    rawThreshold = modelSummaryThresholdTokens;
    source = 'model';
  } else if (Number.isSafeInteger(effective.thresholdPercent) && effective.thresholdPercent >= 1 &&
      effective.thresholdPercent <= 100 && inputBudget > 0) {
    rawThreshold = Math.max(1, Math.floor(inputBudget * (effective.thresholdPercent / 100)));
    source = 'percent';
  } else if (Number.isSafeInteger(effective.thresholdTokens) && effective.thresholdTokens > 0) {
    rawThreshold = effective.thresholdTokens;
    source = 'absolute';
  } else if (windowTokens > 0) {
    rawThreshold = Math.max(1, Math.floor(windowTokens * 0.9));
    source = 'default-90%';
  }

  const capPercent = effective.capPercent ?? 90;
  const percentCap = windowTokens > 0 ? Math.max(1, Math.floor(windowTokens * (capPercent / 100))) : null;
  const absoluteCap = Number.isSafeInteger(effective.capTokens) && effective.capTokens > 0 ? effective.capTokens : null;

  let cap = null;
  let capSource = 'none';
  if (absoluteCap !== null && percentCap !== null) {
    if (absoluteCap <= percentCap) {
      cap = absoluteCap;
      capSource = 'cap-tokens';
    } else {
      cap = percentCap;
      capSource = capPercent === 90 ? 'default-90%' : 'cap-percent';
    }
  } else if (absoluteCap !== null) {
    cap = absoluteCap;
    capSource = 'cap-tokens';
  } else if (percentCap !== null) {
    cap = percentCap;
    capSource = capPercent === 90 ? 'default-90%' : 'cap-percent';
  }

  let threshold = rawThreshold;
  let capped = false;
  if (cap !== null && (rawThreshold === null || rawThreshold > cap)) {
    threshold = cap;
    capped = true;
  }

  return {
    enabled: true,
    threshold,
    rawThreshold,
    source,
    cap,
    capSource,
    capped,
    contextWindowTokens: windowTokens,
    outputReserve: reserve,
    inputBudget,
  };
}

function isBackgroundSessionOptions(options) {
  return Boolean(options?.isSubagent || options?.isSummarizationSession || options?.modelId === 'sand-memory-extraction');
}

function isGroupAgent(host, agentId) {
  const agents = host?.transcript?.listAgentsSync?.();
  if (!Array.isArray(agents)) return false;
  return Boolean(agents.find(item => item?.id === agentId)?.isGroup);
}

function isAgentRunning(host, agentId) {
  const transcript = host?.transcript;
  const lifecycle = transcript?.runLifecycle;
  if (!lifecycle) return false;
  if (lifecycle.runningAgentIds?.()?.has?.(agentId)) return true;
  const session = transcript.sessions?.activeSession?.id === agentId
    ? transcript.sessions.activeSession
    : transcript.sessions?.liveSessions?.get?.(agentId);
  if (session && lifecycle.inFlightRunCounts?.has?.(session)) return true;
  return false;
}

function isUpgradePaused(host) {
  const transcript = host?.transcript;
  if (transcript?.isForcedUpgradePauseActive?.()) return true;
  if ((transcript?.getPauseState?.()?.owner ?? null) !== null) return true;
  return false;
}

function readObservationFromSession(session) {
  if (!session) return null;
  const direct = session.getContextObservation?.();
  if (direct && typeof direct === 'object') {
    return direct;
  }
  // Fallback bridge for sessions exposing only getEarlyCompaction() + getLocalContextPolicy().
  const early = session.getEarlyCompaction?.();
  if (!early) return null;
  const policy = session.getLocalContextPolicy?.() ?? {};
  return {
    inputTokens: early.inputTokens ?? 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    contextWindowTokens: policy.contextWindowTokens ?? 0,
    summaryThresholdTokens: early.threshold ?? policy.summaryThresholdTokens ?? 0,
    explicitSummaryThresholdTokens: early.threshold ?? 0,
    model: session.getResolvedModelId?.() ?? session.getModelId?.(),
    observedAt: Date.now(),
  };
}

function observedInputTokens(observation) {
  if (!observation) return 0;
  const input = Number.isFinite(observation.inputTokens) && observation.inputTokens >= 0 ? observation.inputTokens : 0;
  if (input > 0) return input;
  const cacheRead = Number.isFinite(observation.cacheReadTokens) && observation.cacheReadTokens >= 0
    ? observation.cacheReadTokens
    : 0;
  return cacheRead;
}

/**
 * Host-side coordinator for configurable, idle-aware automatic context compaction.
 * Runs between turns only (never mid-tool-loop) using the native summarizeAgent path.
 */
export function createAutoCompactionController({
  host,
  library = {},
  dataDir,
  env = process.env,
  config,
  getConfig,
  summarizeImpl = summarizeAgent,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  log = line => console.info(line),
} = {}) {
  const resolveConfig = () => {
    if (typeof getConfig === 'function') return readAutoCompactionConfig(getConfig());
    if (config !== undefined) return readAutoCompactionConfig(config);
    return loadAutoCompactionConfigSync({ dataDir, env });
  };

  const agentStates = new Map();
  const pendingEvaluations = new Set();
  let disposed = false;

  const ensureState = agentId => {
    let state = agentStates.get(agentId);
    if (!state) {
      state = {
        latestSession: null,
        lastObserved: null,
        turnSeq: 0,
        lastTurnEndedAt: null,
        lastUserMessageAt: null,
        pendingUserSends: 0,
        needsEvaluation: false,
        compacting: false,
        idleTimer: null,
        idleFireAt: null,
        lastCompacted: null,
        lastFailureAt: null,
        lastDecision: null,
      };
      agentStates.set(agentId, state);
    }
    return state;
  };

  const cancelIdleTimer = state => {
    if (state.idleTimer !== null) {
      clearTimer(state.idleTimer);
      state.idleTimer = null;
    }
    state.idleFireAt = null;
  };

  const emitLog = payload => {
    try {
      log(`[auto-compaction] ${JSON.stringify(payload)}`);
    } catch {
      // Logging never interrupts host execution.
    }
  };

  const recordDecision = (agentId, state, {
    action,
    reason,
    trigger,
    resolved,
    inputTokens,
    idleMs,
    idleElapsedMs = null,
    idleRemainingMs = null,
    error,
  }) => {
    const entry = {
      agentId,
      action,
      reason,
      trigger,
      inputTokens,
      threshold: resolved?.threshold ?? null,
      rawThreshold: resolved?.rawThreshold ?? null,
      thresholdSource: resolved?.source ?? 'none',
      cap: resolved?.cap ?? null,
      capSource: resolved?.capSource ?? 'none',
      capped: Boolean(resolved?.capped),
      contextWindowTokens: resolved?.contextWindowTokens ?? 0,
      outputReserve: resolved?.outputReserve ?? 0,
      model: state.lastObserved?.model ?? null,
      idleMs,
      ...(idleElapsedMs !== null ? { idleElapsedMs } : {}),
      ...(idleRemainingMs !== null ? { idleRemainingMs } : {}),
      ...(error ? { error } : {}),
      at: now(),
    };
    state.lastDecision = entry;
    emitLog(entry);
    return entry;
  };

  const scheduleEvaluation = (agentId, delayMs, trigger) => {
    if (disposed) return;
    const state = ensureState(agentId);
    cancelIdleTimer(state);
    const delay = Math.max(0, Math.floor(delayMs));
    state.idleFireAt = now() + delay;
    const timer = setTimer(() => {
      if (state.idleTimer !== timer) return;
      state.idleTimer = null;
      state.idleFireAt = null;
      if (!disposed) {
        const pending = Promise.resolve(evaluateAgent(agentId, { trigger })).finally(() => {
          pendingEvaluations.delete(pending);
        });
        pendingEvaluations.add(pending);
      }
    }, delay);
    timer?.unref?.();
    state.idleTimer = timer;
  };

  const resolveForState = (state, currentConfig) => {
    const obs = state.lastObserved;
    return resolveAutoCompactionThreshold({
      config: currentConfig,
      contextWindowTokens: obs?.contextWindowTokens ?? 0,
      modelSummaryThresholdTokens: obs?.explicitSummaryThresholdTokens ?? 0,
      apiFormat: obs?.apiFormat,
      model: obs?.reportedModel ?? obs?.model,
      maxTokens: obs?.maxTokens,
    });
  };

  const runCompaction = async (agentId, state, resolved, inputTokens, trigger, triggerReason, currentConfig, idleElapsedMs) => {
    state.compacting = true;
    state.needsEvaluation = false;
    cancelIdleTimer(state);
    recordDecision(agentId, state, {
      action: 'trigger',
      reason: triggerReason,
      trigger,
      resolved,
      inputTokens,
      idleMs: currentConfig.idleMs,
      idleElapsedMs,
    });
    const compactedTurnSeq = state.turnSeq;
    try {
      const result = await summarizeImpl(host, library, agentId, {
        source: 'auto-compaction',
        prompt: AUTO_COMPACTION_PROMPT,
        shouldProceed: () => !disposed && state.pendingUserSends === 0 && !isUpgradePaused(host),
      });
      if (result && result.ok === false && result.status === 'skipped') {
        recordDecision(agentId, state, {
          action: 'skip',
          reason: result.reason ?? 'running',
          trigger,
          resolved,
          inputTokens,
          idleMs: currentConfig.idleMs,
        });
        return { triggered: false, reason: result.reason ?? 'running' };
      }
      state.lastFailureAt = null;
      state.lastCompacted = {
        at: now(),
        turnSeq: compactedTurnSeq,
        inputTokensAtCompaction: inputTokens,
        postCompactionInputTokens: null,
        source: 'auto',
        cleared: false,
      };
      recordDecision(agentId, state, {
        action: 'completed',
        reason: triggerReason,
        trigger,
        resolved,
        inputTokens,
        idleMs: currentConfig.idleMs,
        idleElapsedMs,
      });
      return { triggered: true, reason: triggerReason, result };
    } catch (error) {
      if (error?.status === 409) {
        recordDecision(agentId, state, {
          action: 'aborted',
          reason: 'running',
          trigger,
          resolved,
          inputTokens,
          idleMs: currentConfig.idleMs,
          error: error.message,
        });
        return { triggered: false, reason: 'running' };
      }
      state.lastFailureAt = now();
      recordDecision(agentId, state, {
        action: 'error',
        reason: triggerReason,
        trigger,
        resolved,
        inputTokens,
        idleMs: currentConfig.idleMs,
        error: error?.message ?? String(error),
      });
      return { triggered: false, reason: 'error', error };
    } finally {
      state.compacting = false;
    }
  };

  async function evaluateAgent(agentId, { trigger = 'turn-end' } = {}) {
    if (disposed || !agentId) return { triggered: false, reason: 'disposed' };
    const state = ensureState(agentId);
    const currentConfig = resolveConfig();
    const resolved = resolveForState(state, currentConfig);
    const inputTokens = observedInputTokens(state.lastObserved);

    if (!currentConfig.enabled) {
      state.needsEvaluation = false;
      cancelIdleTimer(state);
      recordDecision(agentId, state, {
        action: 'skip', reason: 'disabled', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'disabled' };
    }

    if (isGroupAgent(host, agentId)) {
      state.needsEvaluation = false;
      cancelIdleTimer(state);
      recordDecision(agentId, state, {
        action: 'skip', reason: 'group', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'group' };
    }

    if (state.compacting || state.pendingUserSends > 0 || isAgentRunning(host, agentId) || isUpgradePaused(host)) {
      cancelIdleTimer(state);
      recordDecision(agentId, state, {
        action: 'skip', reason: 'running', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'running' };
    }

    if (!state.lastObserved || resolved.threshold === null) {
      state.needsEvaluation = false;
      cancelIdleTimer(state);
      recordDecision(agentId, state, {
        action: 'skip', reason: 'below-threshold', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'below-threshold' };
    }

    if (state.lastCompacted && !state.lastCompacted.cleared && state.turnSeq <= state.lastCompacted.turnSeq) {
      state.needsEvaluation = false;
      cancelIdleTimer(state);
      recordDecision(agentId, state, {
        action: 'skip', reason: 'already-compacted', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'already-compacted' };
    }

    if (inputTokens < resolved.threshold) {
      state.needsEvaluation = false;
      cancelIdleTimer(state);
      if (state.lastCompacted) {
        state.lastCompacted.cleared = true;
      }
      recordDecision(agentId, state, {
        action: 'skip', reason: 'below-threshold', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
      });
      return { triggered: false, reason: 'below-threshold' };
    }

    if (state.lastCompacted && !state.lastCompacted.cleared) {
      if (state.lastCompacted.postCompactionInputTokens === null) {
        state.lastCompacted.postCompactionInputTokens = inputTokens;
        if (inputTokens <= state.lastCompacted.inputTokensAtCompaction) {
          state.needsEvaluation = false;
          cancelIdleTimer(state);
          recordDecision(agentId, state, {
            action: 'skip', reason: 'already-compacted', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
          });
          return { triggered: false, reason: 'already-compacted' };
        }
      } else if (inputTokens < state.lastCompacted.postCompactionInputTokens + currentConfig.minGrowthTokens) {
        state.needsEvaluation = false;
        cancelIdleTimer(state);
        recordDecision(agentId, state, {
          action: 'skip', reason: 'already-compacted', trigger, resolved, inputTokens, idleMs: currentConfig.idleMs,
        });
        return { triggered: false, reason: 'already-compacted' };
      }
    }

    if (state.lastFailureAt !== null && currentConfig.failureCooldownMs > 0) {
      const elapsedSinceFail = Math.max(0, now() - state.lastFailureAt);
      if (elapsedSinceFail < currentConfig.failureCooldownMs) {
        const remaining = currentConfig.failureCooldownMs - elapsedSinceFail;
        scheduleEvaluation(agentId, remaining, 'cooldown-timer');
        recordDecision(agentId, state, {
          action: 'skip', reason: 'idle-wait', trigger, resolved, inputTokens,
          idleMs: currentConfig.idleMs, idleElapsedMs: elapsedSinceFail, idleRemainingMs: remaining,
        });
        return { triggered: false, reason: 'idle-wait', idleRemainingMs: remaining };
      }
    }

    const isAboveCap = resolved.cap !== null && inputTokens > resolved.cap;
    const idleAnchor = Math.max(state.lastUserMessageAt ?? 0, state.lastTurnEndedAt ?? 0);
    const idleElapsedMs = idleAnchor > 0 ? Math.max(0, now() - idleAnchor) : currentConfig.idleMs;

    if (!isAboveCap && currentConfig.idleMs > 0 && idleElapsedMs < currentConfig.idleMs) {
      const idleRemainingMs = currentConfig.idleMs - idleElapsedMs;
      scheduleEvaluation(agentId, idleRemainingMs, 'idle-timer');
      recordDecision(agentId, state, {
        action: 'skip', reason: 'idle-wait', trigger, resolved, inputTokens,
        idleMs: currentConfig.idleMs, idleElapsedMs, idleRemainingMs,
      });
      return { triggered: false, reason: 'idle-wait', idleRemainingMs };
    }

    const triggerReason = isAboveCap ? 'above-cap' : 'threshold';
    return await runCompaction(agentId, state, resolved, inputTokens, trigger, triggerReason, currentConfig, idleElapsedMs);
  }

  return {
    wrapInference(agentId, port) {
      if (!port || typeof port.createSession !== 'function' || !agentId) return port;
      return {
        ...port,
        createSession(onRequestId, options) {
          const session = port.createSession(onRequestId, options);
          if (session && !isBackgroundSessionOptions(options)) {
            const state = ensureState(agentId);
            state.latestSession = session;
          }
          return session;
        },
      };
    },

    beginUserSend(agentId, at = now()) {
      if (!agentId || disposed) return;
      const state = ensureState(agentId);
      state.pendingUserSends += 1;
      state.lastUserMessageAt = at;
      cancelIdleTimer(state);
    },

    endUserSend(agentId) {
      if (!agentId) return;
      const state = ensureState(agentId);
      state.pendingUserSends = Math.max(0, state.pendingUserSends - 1);
      if (!disposed && state.pendingUserSends === 0 && state.needsEvaluation && !state.compacting) {
        scheduleEvaluation(agentId, 0, 'user-send-settled');
      }
    },

    noteUserMessage(agentId, at = now()) {
      if (!agentId || disposed) return;
      const state = ensureState(agentId);
      state.lastUserMessageAt = at;
      cancelIdleTimer(state);
    },

    noteCompacted(agentId, { source = 'manual', inputTokens } = {}) {
      if (!agentId) return;
      const state = ensureState(agentId);
      cancelIdleTimer(state);
      state.needsEvaluation = false;
      state.lastFailureAt = null;
      state.lastCompacted = {
        at: now(),
        turnSeq: state.turnSeq,
        inputTokensAtCompaction: inputTokens ?? observedInputTokens(state.lastObserved),
        postCompactionInputTokens: null,
        source,
        cleared: false,
      };
    },

    isCompacting(agentId) {
      return Boolean(agentId && agentStates.get(agentId)?.compacting);
    },

    onTurnFinished(agentId, { aborted = false, isGroup = false, observation } = {}) {
      if (!agentId || disposed) return;
      const state = ensureState(agentId);
      if (state.compacting || isSummarizingAgent(agentId)) return;

      const currentConfig = resolveConfig();
      if (isGroup || isGroupAgent(host, agentId)) {
        const resolved = resolveForState(state, currentConfig);
        recordDecision(agentId, state, {
          action: 'skip',
          reason: 'group',
          trigger: 'turn-end',
          resolved,
          inputTokens: observedInputTokens(state.lastObserved),
          idleMs: currentConfig.idleMs,
        });
        return;
      }

      const obs = observation ?? readObservationFromSession(state.latestSession);
      if (!aborted && obs) {
        state.turnSeq += 1;
        state.lastObserved = obs;
        state.lastTurnEndedAt = now();
        state.needsEvaluation = true;
      } else if (!aborted) {
        state.lastTurnEndedAt = now();
      }

      if (state.needsEvaluation) {
        scheduleEvaluation(agentId, 0, 'turn-end');
      }
    },

    evaluateAgent,

    async flush() {
      while (pendingEvaluations.size > 0) {
        await Promise.all([...pendingEvaluations]);
      }
    },

    getStatus() {
      const currentConfig = resolveConfig();
      const agents = {};
      for (const [agentId, state] of agentStates.entries()) {
        const resolved = resolveForState(state, currentConfig);
        agents[agentId] = {
          model: state.lastObserved?.model ?? null,
          contextWindowTokens: resolved.contextWindowTokens,
          inputTokens: observedInputTokens(state.lastObserved),
          threshold: resolved.threshold,
          rawThreshold: resolved.rawThreshold,
          thresholdSource: resolved.source,
          cap: resolved.cap,
          capSource: resolved.capSource,
          capped: resolved.capped,
          turnSeq: state.turnSeq,
          lastTurnEndedAt: state.lastTurnEndedAt,
          lastUserMessageAt: state.lastUserMessageAt,
          pendingUserSends: state.pendingUserSends,
          idleScheduled: state.idleTimer !== null,
          idleFireAt: state.idleFireAt,
          compacting: state.compacting,
          lastCompacted: state.lastCompacted ? { ...state.lastCompacted } : null,
          lastDecision: state.lastDecision ? { ...state.lastDecision } : null,
        };
      }
      return {
        enabled: currentConfig.enabled,
        config: currentConfig,
        agents,
      };
    },

    dispose() {
      disposed = true;
      for (const state of agentStates.values()) {
        cancelIdleTimer(state);
      }
    },
  };
}

/** Attach one auto-compaction controller per TranscriptManager (`tm.rokbotAutoCompaction`). */
export function installAutoCompaction(tm, { library, dataDir, env = process.env, config, getConfig, summarizeImpl, log } = {}) {
  if (!tm) return undefined;
  if (tm.rokbotAutoCompaction) return tm.rokbotAutoCompaction;
  const controller = createAutoCompactionController({
    host: { transcript: tm },
    library,
    dataDir,
    env,
    config,
    getConfig,
    summarizeImpl,
    log,
  });
  tm.rokbotAutoCompaction = controller;
  return controller;
}
