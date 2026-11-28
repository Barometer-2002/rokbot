import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { constructRecoveredModules } from './recovered-modules.mjs';
import { installRemoteBoxAdapter } from './remote-box.mjs';

const requireFromHere = createRequire(import.meta.url);
const HOST_OWNED_BINDINGS = new Set([
  'realClock',
  'reportHostDiagnostic',
  'reportHostDiagnosticOrStderr',
  'LoopbackSandBox',
  'SandBoxAgentDeletedError',
  'SandBoxDaemonUnreachableError',
  'SandBoxFeatureUnsupportedError',
  'SandBoxNoMonitorAvailableError',
  'SandBoxWindowSeatStaleError',
]);

function isAgentToolCallType(ToolCall) {
  if (typeof ToolCall !== 'function') return false;
  if (ToolCall.typeName === 'agent.v1.ToolCall') return true;
  if (ToolCall.typeName === 'aiserver.v1.ToolCall') return false;
  try {
    return new ToolCall({ tool: { case: 'computerUseToolCall', value: {} } })?.tool?.case === 'computerUseToolCall';
  } catch {
    return false;
  }
}

function loadRunnerBindingsFromDisk(directory) {
  if (typeof directory !== 'string' || !directory) return undefined;
  const preferReliable = basename(dirname(directory)) === 'reliable-core';
  const fileNames = preferReliable
    ? ['sand-eval-library-reliable.cjs', 'sand-eval-library.cjs']
    : ['sand-eval-library.cjs', 'sand-eval-library-reliable.cjs'];
  for (const base of [resolve(directory, '../..'), resolve(directory, '..'), directory]) {
    for (const fileName of fileNames) {
      const candidate = join(base, fileName);
      if (!existsSync(candidate)) continue;
      const mod = requireFromHere(candidate);
      if (typeof mod?.getComputerRunnerRecoveryBindings === 'function') {
        return mod.getComputerRunnerRecoveryBindings();
      }
    }
  }
  return undefined;
}

/**
 * Resolve runner-side Computer/Screenshot dependencies from sand-eval-library so `host-library`
 * bundle duplicates (most critically `aiserver.v1.ToolCall` shadowing `agent.v1.ToolCall`, plus
 * runner context keys and input/auto-review error classes) cannot break `createComputerTool`.
 */
export function resolveComputerRecoveryBindings(library, directory) {
  const original = library.getComputerRecoveryBindings();
  const resolved = { ...original };
  const runnerBindings = typeof library.getComputerRunnerRecoveryBindings === 'function'
    ? library.getComputerRunnerRecoveryBindings()
    : loadRunnerBindingsFromDisk(directory);
  if (runnerBindings && typeof runnerBindings === 'object') {
    for (const [name, value] of Object.entries(runnerBindings)) {
      if (!HOST_OWNED_BINDINGS.has(name) && value !== undefined) {
        resolved[name] = value;
      }
    }
  }
  if (!isAgentToolCallType(resolved.ToolCall)) {
    for (const getter of [
      library.getEngineRecoveryBindings,
      library.getToolFrameworkRecoveryBindings,
      library.getHarnessRecoveryBindings,
    ]) {
      const candidate = typeof getter === 'function' ? getter()?.ToolCall : undefined;
      if (isAgentToolCallType(candidate)) {
        resolved.ToolCall = candidate;
        break;
      }
    }
  }
  return { original, resolved };
}

export async function installRecoveredComputer(library, directory) {
  const { original, resolved } = resolveComputerRecoveryBindings(library, directory);
  const constructed = await constructRecoveredModules(library.computerRecoveryPlan,
    resolved, directory, 'Computer/Box');
  const deployment = installRemoteBoxAdapter(constructed.bindings, original);
  const bindings = library.installRecoveredComputer(constructed.bindings);
  return { installed: true, factoryLifetime: 'Once per Host process, before Harness and Host construction',
    bindings, sharedBindings: library.computerRecoveryPlan.modules.flatMap(module => module.sharedExports ?? []),
    modules: constructed.modules, originalDependencyCount: constructed.originalDependencyCount, deployment };
}
