import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  installLocalOnboarding,
  LOCAL_ONBOARDING_KICKSTART_PROMPT,
  withLocalOnboarding,
} from '../runtime/local-onboarding.mjs';
import { createExtensionStarter } from '../runtime/host-extensions.mjs';
import { defaultPolicy } from '../runtime/model-policy.mjs';
import { loadRecoveredHostCore } from '../runtime/recovered-host-core.mjs';

const HOST_DIR = resolve(import.meta.dirname, '..');

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

async function waitFor(predicate, { timeoutMs = 20_000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function createHarnessMock({ runImpl } = {}) {
  const entriesByAgent = new Map();
  const agents = new Map();
  const inFlightCounts = new Map();
  const emissions = [];
  const runnerRuns = [];
  const interruptCalls = [];
  const lifecycleEvents = [];
  const runners = new Map();
  let nextSeq = 1;

  const ensureEntries = (agentId) => {
    if (!entriesByAgent.has(agentId)) entriesByAgent.set(agentId, []);
    return entriesByAgent.get(agentId);
  };

  const sessionFor = (agentId) => ({
    id: agentId,
    db: {
      isOpen: true,
      getTranscriptEntries: () => [...ensureEntries(agentId)],
      getTranscriptEntryIds: () => new Set(ensureEntries(agentId).map((e) => e.id)),
      appendTranscriptEntry: (entry) => {
        ensureEntries(agentId).push(entry);
      },
      setIntroductionPending: () => {},
      setAwaitingUserResponse: () => {},
    },
  });

  const sessions = new Map();
  const getSession = (agentId) => {
    if (!sessions.has(agentId)) sessions.set(agentId, sessionFor(agentId));
    return sessions.get(agentId);
  };

  const manager = {
    disposed: false,
    hostLog: () => {},
    sessions: {
      activeSession: null,
      getEntries: () => {
        const id = manager.sessions.activeSession?.id;
        return id ? [...ensureEntries(id)] : [];
      },
      appendEntry: (entry) => {
        const id = manager.sessions.activeSession?.id;
        if (!id) return;
        ensureEntries(id).push(entry);
        emissions.push({ type: 'appended', agentId: id, entry });
      },
      leaseBackgroundSession: async (agentId) => ({
        session: getSession(agentId),
        [Symbol.dispose]() {},
      }),
      resolveBackgroundSession: async (agentId) => getSession(agentId),
      isServerHostedAgent: () => false,
      isAgentGone: (agentId) => !agents.has(agentId),
    },
    sessionStore: {
      markSessionActivity: () => {},
    },
    roster: {
      emit: (event, agentId) => emissions.push({ ...event, agentId }),
      emitAgentUpdate: async (agentId) => {
        const isRunning = (inFlightCounts.get(agentId) ?? 0) > 0;
        if (agents.has(agentId)) {
          agents.set(agentId, { ...agents.get(agentId), isRunning });
        }
        emissions.push({ type: 'agent-upserted', agentId, isRunning });
      },
    },
    runLifecycle: {
      beginSessionRun: (session) => {
        const count = (inFlightCounts.get(session.id) ?? 0) + 1;
        inFlightCounts.set(session.id, count);
        lifecycleEvents.push({ op: 'begin', agentId: session.id, count });
        if (agents.has(session.id)) {
          agents.set(session.id, { ...agents.get(session.id), isRunning: true });
        }
      },
      endSessionRun: (session) => {
        const next = Math.max(0, (inFlightCounts.get(session.id) ?? 1) - 1);
        if (next === 0) inFlightCounts.delete(session.id);
        else inFlightCounts.set(session.id, next);
        lifecycleEvents.push({ op: 'end', agentId: session.id, count: next });
        if (agents.has(session.id)) {
          agents.set(session.id, { ...agents.get(session.id), isRunning: next > 0 });
        }
      },
      enqueueExclusiveRun: async (_agentId, task) => await task(),
    },
    runnerRegistry: {
      getRunner: (session) => {
        if (!runners.has(session.id)) {
          let activeInterrupt = null;
          const runner = {
            interrupt: (reason) => {
              interruptCalls.push({ agentId: session.id, reason });
              if (activeInterrupt) {
                activeInterrupt(reason);
                return true;
              }
              return false;
            },
            run: async (prompt, options, scope) => {
              runnerRuns.push({ agentId: session.id, prompt, options, scope });
              return await runImpl({
                agentId: session.id,
                session,
                prompt,
                options,
                entries: ensureEntries(session.id),
                setInterruptHandler: (fn) => { activeInterrupt = fn; },
                clearInterruptHandler: () => { activeInterrupt = null; },
                pushSendMessage: (content) => {
                  const entry = {
                    kind: 'send-message',
                    id: `send-${nextSeq++}`,
                    message: { type: 'text', content },
                    timestampMs: Date.now(),
                  };
                  ensureEntries(session.id).push(entry);
                  emissions.push({ type: 'appended', agentId: session.id, entry });
                  return entry;
                },
              });
            },
          };
          runners.set(session.id, runner);
        }
        return runners.get(session.id);
      },
      peekRunner: (agentId) => runners.get(agentId),
    },
    ensureRunnerRegistry: () => manager.runnerRegistry,
    getAgentTranscriptTail: async (agentId) => ({ entries: [...ensureEntries(agentId)] }),
    getAgentTranscript: async (agentId) => [...ensureEntries(agentId)],
    listAgents: async () => [...agents.values()],
    interruptAgentRun: async (args) => {
      const id = typeof args === 'string' ? args : (args?.id ?? args?.agentId);
      const runner = id ? runners.get(id) : undefined;
      return { hadActiveRun: Boolean(runner?.interrupt?.('user')) };
    },
  };

  let seq = 1;
  const baseApi = {
    createAgent: async (args = {}) => {
      const id = `bot-${seq++}`;
      const agent = {
        id,
        name: args.name ?? 'New Bot',
        description: args.description ?? '',
        isGroup: false,
        isRunning: false,
      };
      agents.set(id, agent);
      ensureEntries(id);
      manager.sessions.activeSession = getSession(id);
      return { agent, transcript: [] };
    },
    kickstartAgent: async () => ({ isIntroductionInFlight: false }),
    interruptAgentRun: async () => ({ hadActiveRun: false }),
    listAgents: async () => [...agents.values()],
    getAgentTranscript: async ({ id }) => [...ensureEntries(id)],
    sendPrompt: async ({ agentId, prompt }) => {
      const id = agentId ?? manager.sessions.activeSession?.id;
      const entry = {
        kind: 'message',
        id: `user-${nextSeq++}`,
        role: 'user',
        content: prompt,
        timestampMs: Date.now(),
      };
      ensureEntries(id).push(entry);
      return { accepted: true };
    },
  };

  const api = withLocalOnboarding(baseApi, manager);
  return {
    api,
    manager,
    agents,
    entriesByAgent,
    emissions,
    runnerRuns,
    interruptCalls,
    lifecycleEvents,
  };
}

test('unit 1: createAgent schedules onboarding asynchronously, persists SendToUser welcome, and settles isRunning to false', async () => {
  const gate = deferred();
  const ctx = createHarnessMock({
    runImpl: async ({ pushSendMessage }) => {
      await gate.promise;
      pushSendMessage('你好！我是你的新助手，有什么可以帮你的吗？');
      return { sentMessageCount: 1, text: '' };
    },
  });

  const created = await ctx.api.createAgent({ name: '助手小一' });
  const agentId = created.agent.id;
  // Non-blocking: createAgent resolves before the welcome turn settles.
  assert.equal(ctx.entriesByAgent.get(agentId).length, 0);

  await waitFor(() => ctx.runnerRuns.length === 1, { label: 'onboarding run started' });
  assert.equal(ctx.runnerRuns[0].options.hidden, true);
  assert.equal(ctx.runnerRuns[0].options.requestSource, 'onboarding');
  assert.equal(ctx.runnerRuns[0].prompt, LOCAL_ONBOARDING_KICKSTART_PROMPT);
  assert.equal(ctx.agents.get(agentId).isRunning, true);

  gate.resolve();
  await waitFor(() => !ctx.agents.get(agentId).isRunning && ctx.entriesByAgent.get(agentId).length === 1, {
    label: 'onboarding completed and settled',
  });

  const entries = ctx.entriesByAgent.get(agentId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'send-message');
  assert.match(entries[0].message.content, /你好/);
  assert.equal(ctx.agents.get(agentId).isRunning, false);
  assert.deepEqual(
    ctx.lifecycleEvents.map((e) => e.op),
    ['begin', 'end'],
    'beginSessionRun and endSessionRun are paired',
  );
  assert.ok(ctx.emissions.some((e) => e.type === 'agent-upserted' && e.agentId === agentId && e.isRunning === false));
});

test('unit 2: kickstartAgent is idempotent while in flight and returns false once transcript is non-empty', async () => {
  const gate = deferred();
  const ctx = createHarnessMock({
    runImpl: async ({ pushSendMessage }) => {
      await gate.promise;
      pushSendMessage('欢迎消息');
      return { sentMessageCount: 1, text: '' };
    },
  });

  const created = await ctx.api.createAgent({ name: '幂等测试' });
  const agentId = created.agent.id;

  const firstKick = await ctx.api.kickstartAgent({ id: agentId });
  const secondKick = await ctx.api.kickstartAgent({ agentId });
  assert.deepEqual(firstKick, { isIntroductionInFlight: true });
  assert.deepEqual(secondKick, { isIntroductionInFlight: true });

  gate.resolve();
  await waitFor(() => !ctx.agents.get(agentId).isRunning && ctx.entriesByAgent.get(agentId).length === 1, {
    label: 'welcome persisted',
  });

  assert.equal(ctx.runnerRuns.length, 1, 'onboarding only runs once');
  assert.equal(ctx.entriesByAgent.get(agentId).length, 1, 'only one welcome message persisted');

  const afterKick = await ctx.api.kickstartAgent({ id: agentId });
  assert.deepEqual(afterKick, { isIntroductionInFlight: false });
  assert.equal(ctx.runnerRuns.length, 1, 'does not trigger a second welcome run');
});

test('unit 3: isIntroductionSuppressed or isKickstartRequested=false does not trigger onboarding', async () => {
  const ctx = createHarnessMock({
    runImpl: async ({ pushSendMessage }) => {
      pushSendMessage('should not run');
      return { sentMessageCount: 1, text: '' };
    },
  });

  const suppressed = await ctx.api.createAgent({ name: '静默导入', isIntroductionSuppressed: true });
  const notRequested = await ctx.api.createAgent({ name: '不自动开场', isKickstartRequested: false });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctx.runnerRuns.length, 0);
  assert.equal(ctx.entriesByAgent.get(suppressed.agent.id).length, 0);
  assert.equal(ctx.entriesByAgent.get(notRequested.agent.id).length, 0);

  // Suppressed bots also stay suppressed on explicit kickstartAgent.
  assert.deepEqual(await ctx.api.kickstartAgent({ id: suppressed.agent.id }), { isIntroductionInFlight: false });
  assert.equal(ctx.runnerRuns.length, 0);
});

test('unit 4: plain-text-only onboarding response still persists a send-message and emits update', async () => {
  const ctx = createHarnessMock({
    runImpl: async () => ({
      sentMessageCount: 0,
      text: '你好！我已经准备好了，你想先让我处理什么任务？',
    }),
  });

  const created = await ctx.api.createAgent({ name: '纯文本兜底' });
  const agentId = created.agent.id;

  await waitFor(() => ctx.entriesByAgent.get(agentId).length === 1 && !ctx.agents.get(agentId).isRunning, {
    label: 'plain text fallback persisted',
  });

  const entries = ctx.entriesByAgent.get(agentId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'send-message');
  assert.equal(entries[0].message.content, '你好！我已经准备好了，你想先让我处理什么任务？');
  assert.ok(ctx.emissions.some((e) => e.type === 'appended' && e.entry.id === entries[0].id));
  assert.equal(ctx.agents.get(agentId).isRunning, false);
});

test('unit 5a: model failure during onboarding resets isRunning and clears inFlight', async () => {
  const ctx = createHarnessMock({
    runImpl: async () => {
      throw new Error('simulated inference outage');
    },
  });

  const created = await ctx.api.createAgent({ name: '失败恢复' });
  const agentId = created.agent.id;

  await waitFor(() => ctx.lifecycleEvents.some((e) => e.op === 'end' && e.agentId === agentId), {
    label: 'failed onboarding ends session run',
  });

  assert.equal(ctx.agents.get(agentId).isRunning, false);
  assert.equal(ctx.entriesByAgent.get(agentId).length, 0);
  // inFlight was cleared, so a later kickstartAgent can retry when transcript is still empty.
  const retry = await ctx.api.kickstartAgent({ id: agentId });
  assert.deepEqual(retry, { isIntroductionInFlight: true });
  await waitFor(() => ctx.lifecycleEvents.filter((e) => e.op === 'end' && e.agentId === agentId).length === 2, {
    label: 'retry run also settles cleanly',
  });
  assert.equal(ctx.agents.get(agentId).isRunning, false);
});

test('unit 5b: user message preempts onboarding cleanly without duplicate/fallback welcome and resets isRunning', async () => {
  const abortedGate = deferred();
  const ctx = createHarnessMock({
    runImpl: async ({ setInterruptHandler, clearInterruptHandler }) => {
      return await new Promise((resolveRun) => {
        setInterruptHandler(() => {
          clearInterruptHandler();
          resolveRun({
            aborted: true,
            sentMessageCount: 0,
            text: '不该被兜底发送的半截欢迎语',
          });
          abortedGate.resolve();
        });
      });
    },
  });

  const created = await ctx.api.createAgent({ name: '用户抢发' });
  const agentId = created.agent.id;
  await waitFor(() => ctx.runnerRuns.length === 1, { label: 'onboarding run active' });
  assert.equal(ctx.agents.get(agentId).isRunning, true);

  await ctx.api.sendPrompt({ agentId, prompt: '先帮我查一下今天日程' });
  await abortedGate.promise;
  await waitFor(() => !ctx.agents.get(agentId).isRunning, { label: 'isRunning reset after interrupt' });

  assert.equal(ctx.interruptCalls.length, 1);
  assert.equal(ctx.agents.get(agentId).isRunning, false);
  const entries = ctx.entriesByAgent.get(agentId);
  assert.equal(entries.filter((e) => e.kind === 'send-message').length, 0, 'aborted onboarding sends nothing');
  assert.equal(entries.filter((e) => e.kind === 'message' && e.role === 'user').length, 1);
  assert.deepEqual(await ctx.api.kickstartAgent({ id: agentId }), { isIntroductionInFlight: false });
});

test('unit 5c: interruptAgentRun bridges to manager.interruptAgentRun and installLocalOnboarding is idempotent', async () => {
  class SandHost {
    constructor() {
      this.transcript = {
        sessions: { isServerHostedAgent: () => false },
        interruptAgentRun: async ({ id }) => ({ hadActiveRun: id === 'busy-bot' }),
      };
    }
    getApi() {
      return {
        createAgent: async () => ({ agent: { id: 'a1' }, transcript: [] }),
        kickstartAgent: async () => ({ isIntroductionInFlight: false }),
        interruptAgentRun: async () => ({ hadActiveRun: false }),
      };
    }
  }
  const library = { SandHost };
  installLocalOnboarding(library);
  const patchedGetApi = SandHost.prototype.getApi;
  installLocalOnboarding(library);
  assert.equal(SandHost.prototype.getApi, patchedGetApi, 'installLocalOnboarding patches once');

  const api = new SandHost().getApi();
  assert.deepEqual(await api.interruptAgentRun({ id: 'busy-bot' }), { hadActiveRun: true });
  assert.deepEqual(await api.interruptAgentRun({ id: 'idle-bot' }), { hadActiveRun: false });
});

// ---------------------------------------------------------------------------
// Real 2bb5e41 Host E2E tests
// Run with: ROKBOT_TEST_HOST_SEED=/tmp/seed-2bb5e41/seed node --test host/tests/local-onboarding.test.mjs
// ---------------------------------------------------------------------------
const configuredSeed = process.env.ROKBOT_TEST_HOST_SEED || process.env.PROKBOT_TEST_HOST_SEED;
const configuredArchive = process.env.ROKBOT_TEST_HOST_ARCHIVE || process.env.PROKBOT_TEST_HOST_ARCHIVE;

async function materializeSeed(stateDir) {
  let seedDir = configuredSeed;
  if (!seedDir) {
    const matOut = join(stateDir, 'materialized');
    const res = spawnSync(
      process.platform === 'win32' ? 'python' : 'python3',
      [join(HOST_DIR, 'release/patch-host.py'), '--archive', configuredArchive, '--output', matOut],
      { encoding: 'utf8', timeout: 60_000 },
    );
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    seedDir = join(matOut, 'seed');
  }
  const workSeed = join(stateDir, 'seed');
  await cp(seedDir, workSeed, { recursive: true });
  const reliableDir = join(workSeed, 'reliable-core', 'v1');
  await cp(join(workSeed, 'release-reliability'), reliableDir, { recursive: true });
  await cp(join(workSeed, 'release-reliability/host-library-reliable.cjs'), join(workSeed, 'host-library-reliable.cjs'));
  await cp(join(workSeed, 'release-reliability/sand-eval-library-reliable.cjs'), join(workSeed, 'sand-eval-library-reliable.cjs'));
  return { workSeed, reliableDir };
}

function listen(server) {
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));
}

function closeServer(server) {
  return new Promise((done) => {
    server.closeAllConnections?.();
    server.close(done);
  });
}

const sseChunk = (res, delta, finish) => {
  res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
};

function sseSay(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sseChunk(res, { role: 'assistant', content }, null);
  sseChunk(res, {}, 'stop');
  res.end('data: [DONE]\n\n');
}

function sseSendToUser(res, content, id = 'call_welcome_1') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sseChunk(res, {
    role: 'assistant',
    tool_calls: [{ index: 0, id, type: 'function', function: { name: 'SendToUser', arguments: JSON.stringify({ type: 'text', content, end_turn: true }) } }],
  }, null);
  sseChunk(res, {}, 'tool_calls');
  res.end('data: [DONE]\n\n');
}

const textOfBody = (body) => (body.messages ?? [])
  .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
  .join('\n');

async function bootRealHost(t, handleChat) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'rokbot-local-onboarding-')));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { workSeed, reliableDir } = await materializeSeed(stateDir);
  const tokenFile = join(stateDir, 'internal-host-token');
  await writeFile(tokenFile, '0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

  const requests = [];
  const modelServer = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      await handleChat(req, res, body, requests.length);
      return;
    }
    if (req.url === '/internal/connectors/runtime') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revision: 0, config: { mcpServers: {} }, display: { servers: [] } }));
      return;
    }
    if (req.url?.startsWith('/internal/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const modelBase = await listen(modelServer);
  t.after(() => closeServer(modelServer));

  const execServer = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const ct = req.headers['content-type'] || '';
    if (ct.includes('application/connect+proto')) {
      res.writeHead(200, { 'content-type': 'application/connect+proto' });
      res.end(Buffer.from([2, 0, 0, 0, 2, 0x7b, 0x7d]));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }
  });
  const execBase = await listen(execServer);
  t.after(() => closeServer(execServer));

  const envOverrides = {
    ROKBOT_RUNTIME_DIR: join(HOST_DIR, 'runtime'),
    ROKBOT_STATE_DIR: stateDir,
    ROKBOT_DATA_DIR: stateDir,
    ROKBOT_INTERNAL_HOST_TOKEN_FILE: tokenFile,
    ROKBOT_NOTIFICATION_URL: modelBase,
    ROKBOT_CONNECTORS_URL: `${modelBase}/internal/connectors`,
    ROKBOT_SHARING_URL: `${modelBase}/internal/sharing`,
    ROKBOT_EXECUTION_URL: execBase,
    ROKBOT_BOX_TOKEN: 'test-box-token',
    ROKBOT_REMOTE_BOX_DESKTOP: undefined,
    SAND_DATA_ROOT: join(stateDir, 'host-data'),
    SAND_BACKEND_URL: 'http://127.0.0.1:9',
    SAND_DISABLE_TELEMETRY: '1',
    SAND_DISABLE_ANALYTICS: '1',
    SAND_HOST_IN_BOX: '1',
    SAND_PACKAGED: '1',
    SAND_BOX_MAX_WINDOWS: '1',
  };
  const prevEnv = new Map();
  for (const [k, v] of Object.entries(envOverrides)) {
    prevEnv.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of prevEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const require = createRequire(import.meta.url);
  const library = require(join(workSeed, 'host-library-reliable.cjs'));
  await loadRecoveredHostCore(library, reliableDir);
  installLocalOnboarding(library);

  const modelConfig = {
    apiFormat: 'openai',
    baseUrl: `${modelBase}/v1`,
    apiKey: 'test-key',
    model: 'gpt-4o-mini',
    policy: defaultPolicy('gpt-4o-mini'),
    usageDirectory: join(stateDir, 'usage'),
    routingDirectory: join(stateDir, 'routing'),
  };
  const host = new library.SandHost({
    environment: library.readSandHostEnvironment(process.env),
    startExtensions: createExtensionStarter(library, modelConfig),
  });
  await host.start();
  t.after(() => host.dispose());
  return { host, api: host.getApi(), requests };
}

const transcriptOf = async (api, agentId) => {
  const t = await api.getAgentTranscript({ id: agentId });
  return Array.isArray(t) ? t : (t?.entries ?? t?.transcript ?? []);
};

if (configuredSeed || configuredArchive) {
  test('e2e 1 & 2 & 3: real 2bb5e41 host runs onboarding once via SendToUser, kickstartAgent is idempotent, and suppression flags skip it', async (t) => {
    const onboardingGate = deferred();
    const { host, api, requests } = await bootRealHost(t, async (_req, res, body) => {
      const hasSendToolResult = (body.messages ?? []).some((m) => m.role === 'tool');
      if (hasSendToolResult) {
        sseSay(res, '');
        return;
      }
      await onboardingGate.promise;
      sseSendToUser(res, '你好！我是你的本地助手，有什么我可以帮你开始的？');
    });

    const suppressed = await api.createAgent({ name: 'Suppressed Bot', description: '', isIntroductionSuppressed: true });
    const skipped = await api.createAgent({ name: 'No Kickstart Bot', description: '', isKickstartRequested: false });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(requests.length, 0, 'suppressed / not-requested bots do not call model');

    const created = await api.createAgent({ name: 'Welcome Bot', description: '' });
    const agentId = created.agent.id;
    assert.deepEqual(await api.kickstartAgent({ id: agentId }), { isIntroductionInFlight: true });
    assert.deepEqual(await api.kickstartAgent({ id: agentId }), { isIntroductionInFlight: true });

    await waitFor(() => requests.length >= 1, { label: 'onboarding model request' });
    assert.ok(textOfBody(requests[0]).includes('[首次启动]'));

    onboardingGate.resolve();
    await host.transcript.runLifecycle.drainExclusiveRuns(agentId);

    const entries = await waitFor(async () => {
      const list = await transcriptOf(api, agentId);
      return list.some((e) => e?.kind === 'send-message') ? list : null;
    }, { label: 'welcome message persisted' });

    const sends = entries.filter((e) => e?.kind === 'send-message');
    assert.equal(sends.length, 1, 'only one welcome message persisted');
    assert.match(JSON.stringify(sends[0]), /你好！我是你的本地助手/);
    assert.equal(entries.some((e) => e?.kind === 'message' && e?.role === 'user'), false, 'prompt is hidden');

    const summary = (await api.listAgents()).find((a) => a.id === agentId);
    assert.equal(summary.isRunning, false);
    assert.deepEqual(await api.kickstartAgent({ id: agentId }), { isIntroductionInFlight: false });
    assert.equal((await transcriptOf(api, suppressed.agent.id)).length, 0);
    assert.equal((await transcriptOf(api, skipped.agent.id)).length, 0);
  });

  test('e2e 4: real 2bb5e41 host delivers plain-text-only onboarding response as send-message', async (t) => {
    const { host, api } = await bootRealHost(t, async (_req, res) => {
      sseSay(res, '你好！我是刚创建的助手，请问今天想先聊些什么？');
    });

    const created = await api.createAgent({ name: 'Plain Text Bot', description: '' });
    const agentId = created.agent.id;
    await waitFor(async () => {
      const list = await transcriptOf(api, agentId);
      return list.some((e) => e?.kind === 'send-message') ? list : null;
    }, { label: 'plain-text welcome fallback persisted' });
    await host.transcript.runLifecycle.drainExclusiveRuns(agentId);

    const entries = await transcriptOf(api, agentId);
    const sends = entries.filter((e) => e?.kind === 'send-message');
    assert.equal(sends.length, 1);
    assert.match(JSON.stringify(sends[0]), /请问今天想先聊些什么/);
    const summary = (await api.listAgents()).find((a) => a.id === agentId);
    assert.equal(summary.isRunning, false);
  });

  test('e2e 5: real 2bb5e41 host resets isRunning on model error and aborts cleanly when user sends a prompt first', async (t) => {
    let failOnboarding = true;
    const holdOnboarding = deferred();
    const { host, api, requests } = await bootRealHost(t, async (req, res, body) => {
      const text = textOfBody(body);
      if (failOnboarding) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      if (text.includes('用户抢发的问题')) {
        if ((body.messages ?? []).some((m) => m.role === 'tool')) {
          sseSay(res, '');
          return;
        }
        sseSendToUser(res, '收到你的问题，这是直接回复。', 'call_user_1');
        return;
      }
      await holdOnboarding.promise;
      if (!res.writableEnded && !req.destroyed) {
        sseSay(res, '迟到的欢迎语');
      }
    });

    const failedBot = await api.createAgent({ name: 'Fail Bot', description: '' });
    await waitFor(() => requests.length >= 1, { label: 'failed onboarding request attempted' });
    await host.transcript.runLifecycle.drainExclusiveRuns(failedBot.agent.id);
    const failedSummary = (await api.listAgents()).find((a) => a.id === failedBot.agent.id);
    assert.equal(failedSummary.isRunning, false);

    failOnboarding = false;
    const preemptedBot = await api.createAgent({ name: 'Preempt Bot', description: '' });
    const preemptId = preemptedBot.agent.id;
    await waitFor(() => requests.length >= 2 && textOfBody(requests.at(-1)).includes('[首次启动]'), {
      label: 'second bot onboarding in flight',
    });

    await api.openAgent({ id: preemptId });
    await api.sendPrompt({ agentId: preemptId, prompt: '用户抢发的问题', clientNonce: 'preempt-1' });
    holdOnboarding.resolve();
    await host.transcript.runLifecycle.drainExclusiveRuns(preemptId);

    const entries = await transcriptOf(api, preemptId);
    const sends = entries.filter((e) => e?.kind === 'send-message');
    assert.ok(sends.some((e) => JSON.stringify(e).includes('这是直接回复')));
    assert.equal(sends.some((e) => JSON.stringify(e).includes('迟到的欢迎语')), false);
    const summary = (await api.listAgents()).find((a) => a.id === preemptId);
    assert.equal(summary.isRunning, false);
  });
}
