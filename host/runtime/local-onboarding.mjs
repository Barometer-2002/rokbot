import {
  fallbackCreateSendMessageEntry,
  fallbackNextEntryId,
  postUndeliveredText,
  readSessionTranscriptEntries,
  undeliveredFinalText,
  withBackgroundSessionLease,
} from './local-harness-bridge.mjs';

const INSTALLED = Symbol.for('rokbot.localOnboarding.installed');
const WRAPPED = Symbol.for('rokbot.localOnboarding.wrapped');
const managerStates = new WeakMap();

export const LOCAL_ONBOARDING_KICKSTART_PROMPT = [
  '[首次启动] 这是你的第一轮对话。用户刚刚创建了你，还没有发送消息；这条提示只是让你主动开场，不要在回复中提及或复述它。',
  '请主动向用户打招呼并开启对话：先用简短自然的中文问候（你的名称和简介已在上方 Agent profile 中，不要照本宣科地背诵），也不要为了确认配置去读取 profile 文件。',
  '如果上方 Agent profile 没有具体任务说明（Description 为空），说明用户还没交代具体事项：像自然聊天一样逐步了解他们希望你帮什么、偏好怎样的工作方式和表达风格、常用资料或工作区在哪里；每次只问最关键的一个问题，不要做成问卷表单。一旦用户给出真实任务，就停止寒暄并直接开始执行。',
  '如果上方 Agent profile 的 Description 已经给出了明确的具体任务，就把它当作用户创建你来做的事：跳过引导提问，先发一条简短消息说明你将立即着手处理，然后马上开始执行，并在拿到结果或需要确认时第一时间发给用户。',
  '不要罗列你的工具列表，也不要向用户复述这些内部说明。如果后续任务需要连接外部服务，先按当前已配置的能力处理，或引导用户在本地设置中配置，不要凭空编造外部连接链接。',
  '请使用 SendToUser（type: "text"）发送简短问候；如果要提供选项，再单独发一条 SendToUser（type: "widget"，问题放在 widget.prompt）。不要提及这条首次启动提示或你收到了引导指令。',
].join('\n');

function stateFor(manager) {
  let state = managerStates.get(manager);
  if (!state) {
    state = {
      inFlight: new Map(),
      suppressed: new Set(),
      scheduledOnce: new Set(),
    };
    managerStates.set(manager, state);
  }
  return state;
}

function resolveTarget(hostOrManager) {
  if (hostOrManager?.transcript && typeof hostOrManager.transcript === 'object') {
    return { host: hostOrManager, manager: hostOrManager.transcript };
  }
  return { host: null, manager: hostOrManager };
}

function resolveEntryBuilders(library) {
  const hostFlowBindings = library?.getHostFlowRecoveryBindings?.() ?? {};
  return {
    nextEntryId: hostFlowBindings.nextEntryId ?? fallbackNextEntryId,
    createSendMessageEntry: hostFlowBindings.createSendMessageEntry ?? fallbackCreateSendMessageEntry,
  };
}

function entriesFrom(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.entries)) return value.entries;
  if (Array.isArray(value?.transcript)) return value.transcript;
  return [];
}

async function readTranscriptEntriesForAgent(manager, agentId) {
  if (manager?.sessions?.activeSession?.id === agentId && typeof manager.sessions?.getEntries === 'function') {
    const live = manager.sessions.getEntries();
    if (Array.isArray(live)) return live;
  }
  if (typeof manager?.getAgentTranscriptTail === 'function') {
    return entriesFrom(await manager.getAgentTranscriptTail(agentId, { limit: 1 }));
  }
  if (typeof manager?.getAgentTranscript === 'function') {
    return entriesFrom(await manager.getAgentTranscript(agentId));
  }
  return [];
}

function hasUserMessage(entries) {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) =>
    entry?.kind === 'user-attachment'
    || entry?.kind === 'user-message'
    || (entry?.kind === 'message' && entry?.role === 'user'));
}

function getRunnerForSession(manager, host, session) {
  if (typeof manager?.ensureRunnerRegistry === 'function') {
    const runtimeCtx = {
      extensions: (id) => host?.hostExtensions?.api?.(id) ?? host?.requireHostExtensions?.()?.api?.(id),
    };
    return manager.ensureRunnerRegistry(runtimeCtx)?.getRunner?.(session);
  }
  if (typeof manager?.runnerRegistry?.getRunner === 'function') {
    return manager.runnerRegistry.getRunner(session);
  }
  if (typeof manager?.getRunner === 'function') {
    return manager.getRunner(session);
  }
  return undefined;
}

async function withOptionalSessionLease(sessions, agentId, fn) {
  if (typeof sessions?.leaseBackgroundSession === 'function' || typeof sessions?.resolveBackgroundSession === 'function') {
    return await withBackgroundSessionLease(sessions, agentId, fn);
  }
  return await fn({ id: agentId });
}

function agentIdOf(args) {
  const id = typeof args === 'string' ? args : (args?.id ?? args?.agentId);
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function normalizeInterruptResult(result) {
  if (typeof result === 'boolean') return { hadActiveRun: result };
  if (result && typeof result === 'object') return { ...result, hadActiveRun: Boolean(result.hadActiveRun) };
  return { hadActiveRun: false };
}

/**
 * Wrap the gateway API so newly created local Bots run their onboarding welcome turn locally,
 * `kickstartAgent` triggers or reports that in-flight turn idempotently, and `interruptAgentRun`
 * delegates to the local transcript manager instead of returning the upstream empty stub.
 */
export function withLocalOnboarding(api, hostOrManager, { library, prompt = LOCAL_ONBOARDING_KICKSTART_PROMPT } = {}) {
  const { host, manager } = resolveTarget(hostOrManager);
  if (api == null || manager == null) return api;
  if (api.createAgent?.[WRAPPED]) return api;

  const state = stateFor(manager);
  const entryBuilders = resolveEntryBuilders(library);
  const baseCreateAgent = typeof api.createAgent === 'function' ? api.createAgent.bind(api) : null;
  const baseKickstartAgent = typeof api.kickstartAgent === 'function' ? api.kickstartAgent.bind(api) : null;
  const baseInterruptAgentRun = typeof api.interruptAgentRun === 'function' ? api.interruptAgentRun.bind(api) : null;
  const baseSendPrompt = typeof api.sendPrompt === 'function' ? api.sendPrompt.bind(api) : null;
  const baseDeleteAgent = typeof api.deleteAgent === 'function' ? api.deleteAgent.bind(api) : null;
  const baseDeleteAgents = typeof api.deleteAgents === 'function' ? api.deleteAgents.bind(api) : null;

  function cancelInFlight(agentId, reason) {
    const active = state.inFlight.get(agentId);
    if (active) active.cancelled = true;
    const runner = manager?.runnerRegistry?.peekRunner?.(agentId);
    if (typeof runner?.interrupt === 'function') {
      return Boolean(runner.interrupt(reason));
    }
    return false;
  }

  function scheduleOnboarding(agentId) {
    if (state.inFlight.has(agentId)) return true;
    const entry = { cancelled: false, promise: null };
    state.inFlight.set(agentId, entry);

    const runPromise = (async () => {
      try {
        await withOptionalSessionLease(manager.sessions, agentId, async (session) => {
          const task = async () => {
            if (entry.cancelled || manager.disposed || manager.sessions?.isAgentGone?.(agentId)) return;
            if (readSessionTranscriptEntries(manager, session).length > 0) return;
            const runner = getRunnerForSession(manager, host, session);
            if (!runner || typeof runner.run !== 'function') return;

            manager.runLifecycle?.beginSessionRun?.(session);
            const entryIdsBeforeRun = new Set(readSessionTranscriptEntries(manager, session).map((e) => e?.id));
            try {
              if (entry.cancelled || readSessionTranscriptEntries(manager, session).length > 0) return;
              const result = await runner.run(prompt, {
                hidden: true,
                isSilenceAllowed: false,
                agentId,
                requestSource: 'onboarding',
              }, { kind: 'all' });
              if (
                entry.cancelled
                || result?.aborted
                || result?.pausedForUpgrade === true
                || result?.awaitingUserSelection === true
              ) {
                return;
              }
              const entries = readSessionTranscriptEntries(manager, session);
              if (hasUserMessage(entries)) return;
              const fallbackText = undeliveredFinalText(result);
              if (fallbackText) {
                postUndeliveredText(manager, session, fallbackText, entryIdsBeforeRun, entryBuilders);
              }
            } catch (error) {
              manager.hostLog?.(`local onboarding kickstart failed for ${agentId}: ${error?.message ?? error}`, 'error');
            } finally {
              if (state.inFlight.get(agentId) === entry) {
                state.inFlight.delete(agentId);
              }
              manager.runLifecycle?.endSessionRun?.(session);
              await manager.roster?.emitAgentUpdate?.(agentId);
            }
          };

          if (typeof manager.runLifecycle?.enqueueExclusiveRun === 'function') {
            await manager.runLifecycle.enqueueExclusiveRun(agentId, task, {
              lane: 'background',
              source: 'onboarding',
              onCancelled: () => { entry.cancelled = true; },
            });
            return;
          }
          await task();
        });
      } catch (error) {
        manager.hostLog?.(`local onboarding kickstart setup failed for ${agentId}: ${error?.message ?? error}`, 'error');
      } finally {
        if (state.inFlight.get(agentId) === entry) {
          state.inFlight.delete(agentId);
        }
      }
    })();

    entry.promise = runPromise;
    return true;
  }

  const wrappedCreateAgent = baseCreateAgent
    ? async (args = {}) => {
      const result = await baseCreateAgent(args);
      const agentId = result?.agent?.id;
      if (typeof agentId === 'string' && agentId) {
        if (args?.isIntroductionSuppressed === true) {
          state.suppressed.add(agentId);
        } else if (
          args?.isKickstartRequested !== false
          && result?.agent?.isGroup !== true
          && !manager.sessions?.isServerHostedAgent?.(agentId)
          && !state.scheduledOnce.has(agentId)
        ) {
          const initialEntries = entriesFrom(result?.transcript);
          if (initialEntries.length === 0) {
            const currentEntries = await readTranscriptEntriesForAgent(manager, agentId).catch(() => []);
            if (currentEntries.length === 0 && !state.inFlight.has(agentId) && !state.scheduledOnce.has(agentId)) {
              state.scheduledOnce.add(agentId);
              scheduleOnboarding(agentId);
            }
          }
        }
      }
      return result;
    }
    : undefined;
  if (wrappedCreateAgent) wrappedCreateAgent[WRAPPED] = true;

  const wrappedKickstartAgent = async (args = {}) => {
    const targetId = agentIdOf(args);
    if (!targetId) return { isIntroductionInFlight: false };
    if (state.inFlight.has(targetId)) return { isIntroductionInFlight: true };
    if (state.suppressed.has(targetId)) return { isIntroductionInFlight: false };
    if (manager.sessions?.isAgentGone?.(targetId)) return { isIntroductionInFlight: false };
    if (manager.sessions?.isServerHostedAgent?.(targetId)) {
      return baseKickstartAgent ? await baseKickstartAgent(args) : { isIntroductionInFlight: false };
    }
    if (typeof manager.listAgents === 'function') {
      const agents = await manager.listAgents();
      if (Array.isArray(agents)) {
        const agent = agents.find((item) => item?.id === targetId);
        if (!agent || agent.isGroup === true) return { isIntroductionInFlight: false };
      }
    }
    let entries;
    try {
      entries = await readTranscriptEntriesForAgent(manager, targetId);
    } catch {
      return { isIntroductionInFlight: false };
    }
    if (entries.length > 0) return { isIntroductionInFlight: false };
    scheduleOnboarding(targetId);
    return { isIntroductionInFlight: true };
  };
  wrappedKickstartAgent[WRAPPED] = true;

  const wrappedInterruptAgentRun = async (args = {}) => {
    const targetId = agentIdOf(args);
    if (targetId && manager.sessions?.isServerHostedAgent?.(targetId)) {
      return baseInterruptAgentRun ? await baseInterruptAgentRun(args) : { hadActiveRun: false };
    }
    const hadInFlightOnboarding = Boolean(targetId && state.inFlight.has(targetId));
    if (hadInFlightOnboarding) {
      state.inFlight.get(targetId).cancelled = true;
    }
    if (typeof manager.interruptAgentRun === 'function') {
      const result = normalizeInterruptResult(await manager.interruptAgentRun(args));
      return hadInFlightOnboarding ? { ...result, hadActiveRun: true } : result;
    }
    if (hadInFlightOnboarding) {
      cancelInFlight(targetId, 'user');
      return { hadActiveRun: true };
    }
    return baseInterruptAgentRun ? await baseInterruptAgentRun(args) : { hadActiveRun: false };
  };

  const wrappedSendPrompt = baseSendPrompt
    ? async (args = {}) => {
      const targetId = args?.agentId ?? manager.sessions?.activeSession?.id;
      if (typeof targetId === 'string' && targetId && state.inFlight.has(targetId)) {
        cancelInFlight(targetId, 'superseded by a new user message');
      }
      return await baseSendPrompt(args);
    }
    : undefined;

  const forgetIds = (ids) => {
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      cancelInFlight(id, 'deleted');
      state.suppressed.delete(id);
      state.scheduledOnce.delete(id);
    }
  };

  return {
    ...api,
    ...(wrappedCreateAgent ? { createAgent: wrappedCreateAgent } : {}),
    kickstartAgent: wrappedKickstartAgent,
    interruptAgentRun: wrappedInterruptAgentRun,
    ...(wrappedSendPrompt ? { sendPrompt: wrappedSendPrompt } : {}),
    ...(baseDeleteAgent ? {
      deleteAgent: async (args = {}) => {
        const result = await baseDeleteAgent(args);
        forgetIds([agentIdOf(args)]);
        return result;
      },
    } : {}),
    ...(baseDeleteAgents ? {
      deleteAgents: async (args = {}) => {
        const result = await baseDeleteAgents(args);
        forgetIds(Array.isArray(args?.ids) ? args.ids : []);
        return result;
      },
    } : {}),
  };
}

/** Patch `SandHost#getApi` so every gateway/internal API triggers and tracks local onboarding. */
export function installLocalOnboarding(library, options = {}) {
  const proto = library?.SandHost?.prototype;
  if (!proto || typeof proto.getApi !== 'function' || proto[INSTALLED]) return;
  const original = proto.getApi;
  proto.getApi = function getApiWithLocalOnboarding(...args) {
    return withLocalOnboarding(original.apply(this, args), this, { library, ...options });
  };
  Object.defineProperty(proto, INSTALLED, { value: true });
}
