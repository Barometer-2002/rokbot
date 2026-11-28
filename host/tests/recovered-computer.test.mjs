import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRecoveredComputer } from '../runtime/recovered-computer.mjs';

class AiServerToolCall {
  static typeName = 'aiserver.v1.ToolCall';
  constructor(init = {}) {
    this.toolCall = init.toolCall;
  }
}

class AgentToolCall {
  static typeName = 'agent.v1.ToolCall';
  constructor(init = {}) {
    this.tool = init.tool;
  }
}

const TOOL_MODULE_SOURCE = `
export function createRecoveredModule(deps) {
  const createComputerTool = () => ({
    serializeError: () => new deps.ToolCall({
      tool: { case: 'computerUseToolCall', value: { error: true } },
    }),
    auditKey: deps.toolDecisionAuditKey,
  });
  const createScreenshotTool = createComputerTool;
  return { createComputerTool, createScreenshotTool };
}
`;

const BOX_MODULE_SOURCE = `
export function createRecoveredModule(deps) {
  class FakeLoopbackSandBox {
    static clock = deps.realClock;
    static diag = deps.reportHostDiagnostic;
  }
  return { LoopbackSandBox: FakeLoopbackSandBox };
}
`;

test('installRecoveredComputer loads unshadowed runner bindings from adjacent sand-eval-library-reliable.cjs while keeping host-owned bindings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rokbot-rec-comp-disk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coreDir = join(root, 'reliable-core', 'v1');
  await mkdir(coreDir, { recursive: true });
  await writeFile(join(coreDir, 'computer-box.mjs'), BOX_MODULE_SOURCE, 'utf8');
  await writeFile(join(coreDir, 'computer-tool.mjs'), TOOL_MODULE_SOURCE, 'utf8');
  await writeFile(
    join(root, 'sand-eval-library-reliable.cjs'),
    `
    const runnerAuditKey = Symbol('runner-audit-key');
    const runnerClock = { id: 'runner-clock' };
    const runnerDiag = () => 'runner-diag';
    class SandEvalAgentToolCall {
      static typeName = 'agent.v1.ToolCall';
      constructor(init = {}) { this.tool = init.tool; }
    }
    module.exports = {
      getComputerRunnerRecoveryBindings: () => ({
        ToolCall: SandEvalAgentToolCall,
        toolDecisionAuditKey: runnerAuditKey,
        realClock: runnerClock,
        reportHostDiagnostic: runnerDiag,
      }),
    };
    `,
    'utf8',
  );

  const hostAuditKey = Symbol('host-audit-key');
  const hostClock = { id: 'host-clock' };
  const hostDiag = () => 'host-diag';
  let installed;
  const library = {
    computerRecoveryPlan: {
      modules: [
        {
          name: 'computer-box.mjs',
          exports: ['LoopbackSandBox'],
          dependencies: ['realClock', 'reportHostDiagnostic'],
          recoveredDependencies: [],
          originalDependencies: ['realClock', 'reportHostDiagnostic'],
        },
        {
          name: 'computer-tool.mjs',
          exports: ['createComputerTool', 'createScreenshotTool'],
          dependencies: ['ToolCall', 'toolDecisionAuditKey'],
          recoveredDependencies: [],
          originalDependencies: ['ToolCall', 'toolDecisionAuditKey'],
        },
      ],
    },
    getComputerRecoveryBindings: () => ({
      ToolCall: AiServerToolCall,
      toolDecisionAuditKey: hostAuditKey,
      realClock: hostClock,
      reportHostDiagnostic: hostDiag,
    }),
    installRecoveredComputer: (bindings) => {
      installed = bindings;
      return Object.keys(bindings);
    },
  };

  await installRecoveredComputer(library, coreDir);
  const serialized = installed.createComputerTool().serializeError(new Error('x'));
  assert.equal(serialized.tool?.case, 'computerUseToolCall');
  assert.equal(installed.createComputerTool().auditKey.description, 'runner-audit-key');
  assert.notEqual(installed.createComputerTool().auditKey, hostAuditKey);
  assert.equal(installed.LoopbackSandBox.clock, hostClock);
  assert.equal(installed.LoopbackSandBox.diag, hostDiag);
});

test('installRecoveredComputer falls back to engine ToolCall when sand-eval-library is absent and host ToolCall is aiserver.v1.ToolCall', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-rec-comp-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'computer-tool.mjs'), TOOL_MODULE_SOURCE, 'utf8');

  const hostAuditKey = Symbol('host-audit-key');
  let installed;
  const library = {
    computerRecoveryPlan: {
      modules: [
        {
          name: 'computer-tool.mjs',
          exports: ['createComputerTool', 'createScreenshotTool'],
          dependencies: ['ToolCall', 'toolDecisionAuditKey'],
          recoveredDependencies: [],
          originalDependencies: ['ToolCall', 'toolDecisionAuditKey'],
        },
      ],
    },
    getComputerRecoveryBindings: () => ({
      ToolCall: AiServerToolCall,
      toolDecisionAuditKey: hostAuditKey,
    }),
    getEngineRecoveryBindings: () => ({
      ToolCall: AgentToolCall,
    }),
    installRecoveredComputer: (bindings) => {
      installed = bindings;
      return Object.keys(bindings);
    },
  };

  await installRecoveredComputer(library, dir);
  const serialized = installed.createScreenshotTool().serializeError(new Error('x'));
  assert.equal(serialized instanceof AgentToolCall, true);
  assert.equal(serialized.tool?.case, 'computerUseToolCall');
});
