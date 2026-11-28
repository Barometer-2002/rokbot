import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AUTO_COMPACTION_FILE,
  DEFAULT_AUTO_COMPACTION_CONFIG,
  createAutoCompactionController,
  installAutoCompaction,
  loadAutoCompactionConfigSync,
  parseAutoCompactionEnv,
  resolveAutoCompactionThreshold,
} from '../runtime/auto-compaction.mjs';
import { summarizeAgent } from '../runtime/host-summarize.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { AutoCompactionSettings } from '../server/auto-compaction-settings.mjs';

function sseResponse(text = 'OK', usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }, model = 'demo-model') {
  const chunks = [
    `data: ${JSON.stringify({
      id: 'cmpl-1',
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
      usage,
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(chunks, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeHostFixture({
  agentId = '7bbf2710-6f8d-4393-a952-7c6392719ff6',
  isGroup = false,
  running = false,
  upgradePaused = false,
  onSummarizeRun,
} = {}) {
  const session = { id: agentId };
  const calls = [];
  const original = async () => ({ action: 'original' });
  const runner = {
    promptGlue: { assembleTurnAction: original },
    async run(prompt, options, scope) {
      const action = await this.promptGlue.assembleTurnAction({});
      calls.push({ type: 'run', prompt, options, scope, action });
      if (typeof onSummarizeRun === 'function') {
        return await onSummarizeRun({ prompt, options, scope, action });
      }
      return {};
    },
  };
  const lifecycle = {
    inFlightRunCounts: new Map(running ? [[session, 1]] : []),
    runningAgentIds() {
      return new Set([...this.inFlightRunCounts.keys()].map(item => item.id));
    },
    beginSessionRun(value) {
      calls.push({ type: 'begin', session: value });
      this.inFlightRunCounts.set(value, (this.inFlightRunCounts.get(value) ?? 0) + 1);
    },
    endSessionRun(value) {
      calls.push({ type: 'end', session: value });
      const count = (this.inFlightRunCounts.get(value) ?? 1) - 1;
      if (count <= 0) this.inFlightRunCounts.delete(value);
      else this.inFlightRunCounts.set(value, count);
    },
    async enqueueExclusiveRun(id, task, options) {
      calls.push({ type: 'enqueue', id, options });
      return await task();
    },
  };
  const host = {
    transcript: {
      listAgentsSync: () => [{ id: agentId, name: isGroup ? '测试群组' : '测试 Bot', isGroup }],
      sessions: {
        activeSession: session,
        resolveBackgroundSession: async id => {
          calls.push({ type: 'resolve', id });
          return session;
        },
      },
      runnerRegistry: {
        getRunner: value => {
          calls.push({ type: 'runner', session: value });
          return runner;
        },
      },
      runLifecycle: lifecycle,
      roster: {
        emitAgentUpdate: async id => {
          calls.push({ type: 'update', id });
        },
      },
      isForcedUpgradePauseActive: () => upgradePaused,
    },
  };
  return { agentId, session, host, runner, original, lifecycle, calls };
}

function fakeTimers() {
  let nextId = 1;
  const scheduled = new Map();
  const setTimer = (fn, ms) => {
    const id = nextId++;
    scheduled.set(id, { id, fn, ms, unref() {} });
    return id;
  };
  const clearTimer = id => {
    scheduled.delete(id);
  };
  const runNext = async controller => {
    const first = scheduled.values().next().value;
    if (!first) return false;
    scheduled.delete(first.id);
    await first.fn();
    await controller?.flush?.();
    return true;
  };
  const drainAll = async controller => {
    let count = 0;
    while (await runNext(controller)) count++;
    return count;
  };
  return { scheduled, setTimer, clearTimer, runNext, drainAll };
}

test('threshold resolution: default-90%, percent with outputReserve, absolute, model, disabled, cap, and exact priority', () => {
  // 1. Default 90%
  const def = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG },
    contextWindowTokens: 1_000_000,
  });
  assert.equal(def.enabled, true);
  assert.equal(def.threshold, 900_000);
  assert.equal(def.source, 'default-90%');
  assert.equal(def.cap, 900_000);
  assert.equal(def.capped, false);

  // 2. Percent (1-100) deducts outputReserve (OpenAI maxTokens & Anthropic Claude traits)
  const pctOpenAi = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 80 },
    contextWindowTokens: 200_000,
    apiFormat: 'openai',
    model: 'gpt-5',
    maxTokens: 20_000,
  });
  assert.equal(pctOpenAi.outputReserve, 20_000);
  assert.equal(pctOpenAi.inputBudget, 180_000);
  assert.equal(pctOpenAi.threshold, 144_000);
  assert.equal(pctOpenAi.source, 'percent');

  const pctClaude = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 75 },
    contextWindowTokens: 200_000,
    apiFormat: 'anthropic',
    model: 'claude-opus-4-6',
  });
  assert.equal(pctClaude.outputReserve, 64_000);
  assert.equal(pctClaude.inputBudget, 136_000);
  assert.equal(pctClaude.threshold, 102_000);
  assert.equal(pctClaude.source, 'percent');

  // 3. Global absolute override
  const abs = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdTokens: 120_000 },
    contextWindowTokens: 1_000_000,
  });
  assert.equal(abs.threshold, 120_000);
  assert.equal(abs.source, 'absolute');

  // 4. Priority: model > percent > absolute > default-90%
  const prioModel = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 80, thresholdTokens: 120_000 },
    contextWindowTokens: 1_048_576,
    modelSummaryThresholdTokens: 160_000,
  });
  assert.equal(prioModel.threshold, 160_000);
  assert.equal(prioModel.source, 'model');

  const prioPercent = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 80, thresholdTokens: 120_000 },
    contextWindowTokens: 200_000,
    modelSummaryThresholdTokens: 0,
  });
  assert.equal(prioPercent.threshold, 160_000);
  assert.equal(prioPercent.source, 'percent');

  // When contextWindowTokens is unknown (0), percent has no budget and falls back to absolute
  const pctNoWindow = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 80, thresholdTokens: 120_000 },
    contextWindowTokens: 0,
  });
  assert.equal(pctNoWindow.threshold, 120_000);
  assert.equal(pctNoWindow.source, 'absolute');

  // 5. Cap enforcement: absolute cap clamps large context window (e.g. 2M window capped to 400K)
  const giantWindow = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, capTokens: 400_000 },
    contextWindowTokens: 2_000_000,
  });
  assert.equal(giantWindow.rawThreshold, 1_800_000);
  assert.equal(giantWindow.cap, 400_000);
  assert.equal(giantWindow.capSource, 'cap-tokens');
  assert.equal(giantWindow.threshold, 400_000);
  assert.equal(giantWindow.source, 'default-90%');
  assert.equal(giantWindow.capped, true);

  // Default 90% cap clamps an oversized thresholdPercent=100 or oversized per-model threshold
  const cappedPercent = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, thresholdPercent: 100 },
    contextWindowTokens: 100_000,
  });
  assert.equal(cappedPercent.rawThreshold, 100_000);
  assert.equal(cappedPercent.cap, 90_000);
  assert.equal(cappedPercent.threshold, 90_000);
  assert.equal(cappedPercent.source, 'percent');
  assert.equal(cappedPercent.capped, true);

  const customCapPct = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, capPercent: 85, modelSummaryThresholdTokens: 95_000 },
    contextWindowTokens: 100_000,
    modelSummaryThresholdTokens: 95_000,
  });
  assert.equal(customCapPct.cap, 85_000);
  assert.equal(customCapPct.capSource, 'cap-percent');
  assert.equal(customCapPct.threshold, 85_000);
  assert.equal(customCapPct.source, 'model');
  assert.equal(customCapPct.capped, true);

  // 6. Disabled
  const disabled = resolveAutoCompactionThreshold({
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, enabled: false, thresholdTokens: 10_000 },
    contextWindowTokens: 200_000,
    modelSummaryThresholdTokens: 160_000,
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.threshold, null);
  assert.equal(disabled.source, 'disabled');
});

test('idle compaction waits for idleMs, cancels on new user message, and bypasses idle wait when above-cap', async () => {
  const fixture = makeHostFixture();
  const timers = fakeTimers();
  const logs = [];
  let currentNow = 1_000_000;
  let cfg = { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 5 * 60_000, capTokens: 500_000 };

  const controller = createAutoCompactionController({
    host: fixture.host,
    getConfig: () => cfg,
    now: () => currentNow,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: line => logs.push(line),
  });

  // Turn ends at 200K (>= 160K model threshold, <= 500K cap) -> idle-wait
  controller.beginUserSend(fixture.agentId, currentNow - 10_000);
  controller.onTurnFinished(fixture.agentId, {
    observation: {
      inputTokens: 200_000,
      contextWindowTokens: 1_048_576,
      explicitSummaryThresholdTokens: 160_000,
      model: 'deepseek-v4.1-flash',
    },
  });
  controller.endUserSend(fixture.agentId);
  await timers.runNext(controller); // user-send-settled immediate check -> arms idle timer

  let status = controller.getStatus().agents[fixture.agentId];
  assert.equal(status.lastDecision.reason, 'idle-wait');
  assert.equal(status.lastDecision.threshold, 160_000);
  assert.equal(status.lastDecision.thresholdSource, 'model');
  assert.equal(status.idleScheduled, true);
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 0);

  // New user message arrives 2 minutes later -> resets idle clock and cancels pending timer
  currentNow += 2 * 60_000;
  controller.noteUserMessage(fixture.agentId, currentNow);
  assert.equal(controller.getStatus().agents[fixture.agentId].idleScheduled, false);

  // Advance 5 minutes with no further user activity -> re-evaluate and trigger
  currentNow += 5 * 60_000;
  const evalRes = await controller.evaluateAgent(fixture.agentId, { trigger: 'idle-timer' });
  assert.equal(evalRes.triggered, true);
  assert.equal(evalRes.reason, 'threshold');
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 1);
  assert.equal(fixture.calls.find(c => c.type === 'enqueue').options.source, 'auto-compaction');
  assert.equal(fixture.runner.promptGlue.assembleTurnAction, fixture.original);

  // Next turn jumps to 550K (> capTokens 500K) -> above-cap bypasses idle-wait immediately between turns
  currentNow += 1_000;
  controller.onTurnFinished(fixture.agentId, {
    observation: {
      inputTokens: 550_000,
      contextWindowTokens: 1_048_576,
      explicitSummaryThresholdTokens: 160_000,
      model: 'deepseek-v4.1-flash',
    },
  });
  await timers.drainAll(controller);
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 2);
  status = controller.getStatus().agents[fixture.agentId];
  assert.equal(status.lastDecision.action, 'completed');
  assert.equal(status.lastDecision.reason, 'above-cap');
  assert.ok(logs.some(line => line.includes('"reason":"idle-wait"') && line.includes('"thresholdSource":"model"')));
  assert.ok(logs.some(line => line.includes('"reason":"above-cap"') && line.includes('"threshold":160000')));
  controller.dispose();
});

test('all observable skip/trigger reasons, non-duplication, growth guard, and manual summary compatibility', async () => {
  const logs = [];
  let currentNow = 10_000;
  let cfg = { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 0, minGrowthTokens: 2_000 };

  // 1. disabled
  const disabledFix = makeHostFixture();
  cfg = { ...cfg, enabled: false };
  const ctrl = createAutoCompactionController({
    host: disabledFix.host,
    getConfig: () => cfg,
    now: () => currentNow,
    log: line => logs.push(line),
  });
  let res = await ctrl.evaluateAgent(disabledFix.agentId, { trigger: 'manual-check' });
  assert.equal(res.reason, 'disabled');

  // 2. group
  cfg = { ...cfg, enabled: true };
  const groupFix = makeHostFixture({ isGroup: true });
  const groupCtrl = createAutoCompactionController({
    host: groupFix.host,
    getConfig: () => cfg,
    now: () => currentNow,
    log: line => logs.push(line),
  });
  groupCtrl.onTurnFinished(groupFix.agentId, { isGroup: true });
  assert.equal(groupCtrl.getStatus().agents[groupFix.agentId].lastDecision.reason, 'group');
  assert.equal((await groupCtrl.evaluateAgent(groupFix.agentId)).reason, 'group');

  // 3. running (active lifecycle run AND pendingUserSends > 0)
  const runningFix = makeHostFixture({ running: true });
  const runningCtrl = createAutoCompactionController({
    host: runningFix.host,
    getConfig: () => cfg,
    now: () => currentNow,
    log: line => logs.push(line),
  });
  assert.equal((await runningCtrl.evaluateAgent(runningFix.agentId)).reason, 'running');

  // 4. below-threshold -> threshold -> already-compacted -> growth -> re-compact -> manual compatibility
  const mainFix = makeHostFixture();
  const timers = fakeTimers();
  const mainCtrl = createAutoCompactionController({
    host: mainFix.host,
    getConfig: () => cfg,
    now: () => currentNow,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: line => logs.push(line),
  });
  mainFix.host.transcript.rokbotAutoCompaction = mainCtrl;

  // Below threshold (100K < 160K)
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 100_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainCtrl.getStatus().agents[mainFix.agentId].lastDecision.reason, 'below-threshold');
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 0);

  // Above threshold (170K >= 160K) -> triggers
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 170_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 1);

  // Re-evaluating same turn -> already-compacted
  assert.equal((await mainCtrl.evaluateAgent(mainFix.agentId)).reason, 'already-compacted');

  // Next turn after compaction stays sticky at 165K (<= 170K) -> already-compacted
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 165_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainCtrl.getStatus().agents[mainFix.agentId].lastDecision.reason, 'already-compacted');
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 1);

  // Slight growth (+1000 < minGrowthTokens 2000) -> still already-compacted
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 166_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainCtrl.getStatus().agents[mainFix.agentId].lastDecision.reason, 'already-compacted');

  // Significant growth (+2500 >= minGrowthTokens 2000) -> compacts again
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 167_500, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 2);

  // Drop below threshold (30K), then grow back above (162K) -> compacts cleanly
  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 30_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainCtrl.getStatus().agents[mainFix.agentId].lastDecision.reason, 'below-threshold');

  mainCtrl.onTurnFinished(mainFix.agentId, {
    observation: { inputTokens: 162_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await timers.drainAll(mainCtrl);
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 3);

  // Manual summarizeAgent still uses 'manual-summary' and suppresses duplicate auto-compaction
  const manualRes = await summarizeAgent(mainFix.host, {}, mainFix.agentId);
  assert.deepEqual(manualRes, { ok: true, agentId: mainFix.agentId, status: 'completed' });
  assert.equal(mainFix.calls.filter(c => c.type === 'enqueue').at(-1).options.source, 'manual-summary');
  assert.equal((await mainCtrl.evaluateAgent(mainFix.agentId)).reason, 'already-compacted');
  assert.equal(mainFix.calls.filter(c => c.type === 'run').length, 4);

  for (const reason of ['disabled', 'group', 'running', 'below-threshold', 'already-compacted']) {
    assert.ok(logs.some(line => line.includes(`"reason":"${reason}"`)), `missing log for reason ${reason}`);
  }
  ctrl.dispose();
  groupCtrl.dispose();
  runningCtrl.dispose();
  mainCtrl.dispose();
});

test('concurrency & tool-loop safety: mid-loop stream calls do not compact, pending user sends hold compaction, and 409 abort does not mark compacted', async () => {
  const fixture = makeHostFixture();
  const timers = fakeTimers();
  const controller = createAutoCompactionController({
    host: fixture.host,
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 0 },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: () => {},
  });

  // Real createModelSession simulating 3 model calls inside ONE multi-step tool loop turn
  let callIndex = 0;
  const session = createModelSession({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4.1-flash',
    contextWindowTokens: 1_048_576,
    summaryThresholdTokens: 160_000,
    fetchImpl: async () => {
      callIndex += 1;
      const prompts = [120_000, 170_000, 210_000];
      return sseResponse(`step-${callIndex}`, { prompt_tokens: prompts[callIndex - 1], completion_tokens: 50 }, 'deepseek-v4.1-flash');
    },
  });
  const wrappedPort = controller.wrapInference(fixture.agentId, { createSession: () => session });
  const trackedSession = wrappedPort.createSession(() => {}, {});

  // User send starts -> 3 tool-loop steps stream -> no compaction happens mid-loop
  controller.beginUserSend(fixture.agentId);
  const executor = trackedSession.getExecutor([{ role: 'user', content: 'multi-step task' }]);
  for (let i = 0; i < 3; i++) {
    const stream = executor.stream({}, `step-${i}`, []);
    for await (const _chunk of stream.fullStream) { /* consume */ }
    await stream.response;
    assert.equal(fixture.calls.filter(c => c.type === 'run').length, 0, 'must not compact mid tool loop');
  }
  // Suppose a second queued user message arrives before the first turn settles
  controller.beginUserSend(fixture.agentId);
  controller.onTurnFinished(fixture.agentId);
  controller.endUserSend(fixture.agentId); // 1 user send still pending
  await timers.drainAll(controller);
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 0, 'must wait until pending user sends clear');
  assert.equal(controller.getStatus().agents[fixture.agentId].lastDecision.reason, 'running');

  // Second user send finishes -> now idle -> compacts once
  controller.endUserSend(fixture.agentId);
  await timers.drainAll(controller);
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 1);

  // Mid-compaction abort (e.g. new user message superseded summarize run) does NOT set lastCompacted
  const abortFix = makeHostFixture({
    onSummarizeRun: async () => ({ aborted: true }),
  });
  const abortTimers = fakeTimers();
  const abortCtrl = createAutoCompactionController({
    host: abortFix.host,
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 0 },
    setTimer: abortTimers.setTimer,
    clearTimer: abortTimers.clearTimer,
    log: () => {},
  });
  abortCtrl.onTurnFinished(abortFix.agentId, {
    observation: { inputTokens: 200_000, contextWindowTokens: 1_048_576, explicitSummaryThresholdTokens: 160_000 },
  });
  await abortTimers.drainAll(abortCtrl);
  assert.equal(abortCtrl.getStatus().agents[abortFix.agentId].lastCompacted, null);
  assert.equal(abortCtrl.getStatus().agents[abortFix.agentId].lastDecision.action, 'aborted');

  controller.dispose();
  abortCtrl.dispose();
});

test('production scenario: deepseek-v4.1-flash 1048576 / 160000 at 600K input tokens, and summaryThresholdTokens=0 using default-90%', async () => {
  const fixture = makeHostFixture();
  const timers = fakeTimers();
  const logs = [];
  const controller = createAutoCompactionController({
    host: fixture.host,
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 0 },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: line => logs.push(line),
  });

  // Case A: explicit per-model threshold 160K on 1048576 window at 600K input tokens
  const sessionA = createModelSession({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4.1-flash',
    contextWindowTokens: 1_048_576,
    summaryThresholdTokens: 160_000,
    fetchImpl: async () => sseResponse('ok', {
      prompt_tokens: 600_000,
      completion_tokens: 120,
      prompt_cache_hit_tokens: 590_000,
    }, 'deepseek-v4.1-flash'),
  });
  const portA = controller.wrapInference(fixture.agentId, { createSession: () => sessionA });
  const trackedA = portA.createSession(() => {}, {});
  const streamA = trackedA.getExecutor([{ role: 'user', content: 'long chat' }]).stream({}, 'prod-1', []);
  for await (const _chunk of streamA.fullStream) { /* consume */ }
  await streamA.response;
  assert.deepEqual(trackedA.getEarlyCompaction(), { threshold: 160_000, inputTokens: 600_000 });
  assert.equal(trackedA.getContextObservation().explicitSummaryThresholdTokens, 160_000);

  controller.onTurnFinished(fixture.agentId);
  await timers.drainAll(controller);
  assert.equal(fixture.calls.filter(c => c.type === 'run').length, 1);
  const statusA = controller.getStatus().agents[fixture.agentId];
  assert.equal(statusA.threshold, 160_000);
  assert.equal(statusA.thresholdSource, 'model');
  assert.equal(statusA.inputTokens, 600_000);

  // Case B: summaryThresholdTokens=0 (getEarlyCompaction is undefined, getContextObservation still drives default-90%)
  const fixtureB = makeHostFixture({ agentId: '88888888-6f8d-4393-a952-7c6392719ff6' });
  const ctrlB = createAutoCompactionController({
    host: fixtureB.host,
    config: { ...DEFAULT_AUTO_COMPACTION_CONFIG, idleMs: 0 },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: line => logs.push(line),
  });
  const sessionB = createModelSession({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4.1-flash',
    contextWindowTokens: 100_000,
    summaryThresholdTokens: 0,
    fetchImpl: async () => sseResponse('ok', { prompt_tokens: 91_000, completion_tokens: 10 }, 'deepseek-v4.1-flash'),
  });
  const portB = ctrlB.wrapInference(fixtureB.agentId, { createSession: () => sessionB });
  const trackedB = portB.createSession(() => {}, {});
  const streamB = trackedB.getExecutor([{ role: 'user', content: '91k' }]).stream({}, 'prod-2', []);
  for await (const _chunk of streamB.fullStream) { /* consume */ }
  await streamB.response;
  assert.equal(trackedB.getEarlyCompaction(), undefined);
  assert.equal(trackedB.getContextObservation().inputTokens, 91_000);

  ctrlB.onTurnFinished(fixtureB.agentId);
  await timers.drainAll(ctrlB);
  assert.equal(fixtureB.calls.filter(c => c.type === 'run').length, 1);
  const statusB = ctrlB.getStatus().agents[fixtureB.agentId];
  assert.equal(statusB.threshold, 90_000);
  assert.equal(statusB.thresholdSource, 'default-90%');

  controller.dispose();
  ctrlB.dispose();
});

test('AutoCompactionSettings persistence, validation, hot-reload, and env overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = await new AutoCompactionSettings(dir, { env: {} }).load();
  assert.equal(store.current().enabled, true);
  assert.equal(store.current().capPercent, 90);
  assert.equal(store.current().idleMs, 5 * 60_000);

  // Invalid config returns 400
  await assert.rejects(store.save({ thresholdPercent: 101 }), err => err.status === 400);
  await assert.rejects(store.save({ thresholdTokens: 0 }), err => err.status === 400);
  await assert.rejects(store.save({ enabled: 'yes' }), err => err.status === 400);

  // Save valid config and verify runtime hot-reloads from disk
  await store.save({
    enabled: true,
    thresholdPercent: 80,
    capTokens: 300_000,
    capPercent: 85,
    idleMs: 120_000,
  });
  const loaded = loadAutoCompactionConfigSync({ dataDir: dir, env: {} });
  assert.equal(loaded.thresholdPercent, 80);
  assert.equal(loaded.capTokens, 300_000);
  assert.equal(loaded.capPercent, 85);
  assert.equal(loaded.idleMs, 120_000);

  // Update file and verify mtime/ino cache invalidation picks up new values
  await writeFile(join(dir, AUTO_COMPACTION_FILE), JSON.stringify({
    version: 1,
    settings: { ...loaded, thresholdTokens: 150_000, thresholdPercent: null },
  }));
  const reloaded = loadAutoCompactionConfigSync({ dataDir: dir, env: {} });
  assert.equal(reloaded.thresholdTokens, 150_000);
  assert.equal(reloaded.thresholdPercent, null);

  // Env overrides take precedence over persisted file
  const withEnv = loadAutoCompactionConfigSync({
    dataDir: dir,
    env: {
      ROKBOT_AUTO_COMPACTION_THRESHOLD_PERCENT: '70',
      ROKBOT_AUTO_COMPACTION_IDLE_MINUTES: '3',
    },
  });
  assert.equal(withEnv.thresholdPercent, 70);
  assert.equal(withEnv.idleMs, 180_000);

  // ROKBOT_AUTO_COMPACTION_THRESHOLD_TOKENS=off disables
  assert.equal(parseAutoCompactionEnv({ ROKBOT_AUTO_COMPACTION_THRESHOLD_TOKENS: 'off' }).enabled, false);

  // installAutoCompaction attaches idempotently
  const fix = makeHostFixture();
  const c1 = installAutoCompaction(fix.host.transcript, { dataDir: dir, env: {} });
  const c2 = installAutoCompaction(fix.host.transcript, { dataDir: dir, env: {} });
  assert.equal(c1, c2);
  c1.dispose();
});
