import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runJournaledTool, withToolJournalScope } from '../runtime/reliability/tool-journal.mjs';

// The journal fsyncs directories, which Windows rejects with EPERM; its tests need a POSIX filesystem.
const skip = process.platform === 'win32' && 'directory fsync is not available on Windows';
const test = (name, body) => nodeTest(name, { skip }, body);

class Deferred extends Error {}

async function withDataRoot(body) {
  const root = await mkdtemp(join(tmpdir(), 'rokbot-journal-'));
  const previous = process.env.SAND_DATA_ROOT;
  process.env.SAND_DATA_ROOT = root;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.SAND_DATA_ROOT;
    else process.env.SAND_DATA_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function capturedErrors() {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  return { lines, restore: () => { console.error = original; } };
}

const run = (id, options) => withToolJournalScope('conversation-1', () => runJournaledTool({
  descriptor: { toolCallId: id, toolName: 'Computer' },
  argumentsText: JSON.stringify({ action: 'screenshot' }),
  turnId: 'turn-1',
  ...options,
}));

const statusOf = (result) => result.providerOptions.cursor.highLevelToolCallResult.output.executionStatus;

test('a finished call is journaled and a repeat replays the saved result without running again', () => withDataRoot(async () => {
  const first = await run('call-ok', { execute: async () => ({ ok: true }) });
  assert.deepEqual(first, { ok: true });
  const replays = [];
  const second = await run('call-ok', {
    execute: async () => { throw new Error('must not run again'); },
    onReplay: async (delivery, result) => { replays.push(result); },
  });
  assert.deepEqual(second, { ok: true });
  assert.deepEqual(replays, [{ ok: true }]);
}));

test('a failed call logs why it failed, and repeating that call ID is reported as UNKNOWN', () => withDataRoot(async () => {
  const errors = capturedErrors();
  try {
    await assert.rejects(run('call-fail', { execute: async () => { throw new Error('desktop unavailable'); } }), /desktop unavailable/);
  } finally {
    errors.restore();
  }
  assert.ok(errors.lines.some((line) => line.includes('Computer') && line.includes('call-fail') && line.includes('desktop unavailable')), errors.lines.join(' | '));
  let executed = false;
  const second = await run('call-fail', { execute: async () => { executed = true; return { ok: true }; } });
  assert.equal(executed, false);
  assert.equal(statusOf(second), 'unknown');
}));

test('failing to announce the UNKNOWN outcome must not replace the UNKNOWN result', () => withDataRoot(async () => {
  const errors = capturedErrors();
  try {
    await assert.rejects(run('call-announce', { execute: async () => { throw new Error('first attempt failed'); } }), /first attempt failed/);
    const second = await run('call-announce', {
      execute: async () => ({ ok: true }),
      onReplay: async () => { throw new TypeError("Cannot read properties of undefined (reading 'case')"); },
    });
    assert.equal(statusOf(second), 'unknown');
  } finally {
    errors.restore();
  }
  assert.ok(errors.lines.some((line) => line.includes('could not announce the unknown outcome of Computer call-announce')));
}));

test('an abort while announcing the UNKNOWN outcome is still thrown', () => withDataRoot(async () => {
  const errors = capturedErrors();
  try {
    await assert.rejects(run('call-abort', { execute: async () => { throw new Error('first attempt failed'); } }), /first attempt failed/);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await assert.rejects(run('call-abort', { execute: async () => ({ ok: true }), onReplay: async () => { throw abort; } }), (error) => error === abort);
  } finally {
    errors.restore();
  }
}));

test('a deferred interaction is resumed rather than reported UNKNOWN', () => withDataRoot(async () => {
  const isDeferred = (error) => error instanceof Deferred;
  await assert.rejects(run('call-defer', { isDeferred, execute: async () => { throw new Deferred('waiting for the user'); } }), Deferred);
  const resumed = await run('call-defer', { isDeferred, execute: async () => ({ resumed: true }) });
  assert.deepEqual(resumed, { resumed: true });
}));

test('a cancelled call does not log a failure', () => withDataRoot(async () => {
  const errors = capturedErrors();
  try {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await assert.rejects(run('call-cancel', { execute: async () => { throw abort; } }), (error) => error === abort);
  } finally {
    errors.restore();
  }
  assert.deepEqual(errors.lines, []);
}));