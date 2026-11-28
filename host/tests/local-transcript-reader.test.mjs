import test from 'node:test';
import assert from 'node:assert/strict';

import { createLocalTranscriptReaderPort } from '../runtime/local-state-tools.mjs';

// The harness (host bundle 2bb5e41) renders a transcript search outcome through coverageNotice,
// speakerLabelOf and the hit fields below. These mirror that consumer so the port is held to the shape
// it really reads: an outcome without coverage used to make every SearchTranscripts call throw
// Cannot read properties of undefined (reading 'kind').
function coverageNotice(coverage) {
  if (coverage === 'complete') return undefined;
  if (coverage.kind === 'noted') return coverage.note;
  return coverage.reason;
}
function speakerLabelOf(hit) {
  return hit.speaker ?? hit.role;
}
function consume(outcome) {
  const notice = coverageNotice(outcome.coverage);
  const lines = outcome.hits.map((hit) => {
    const when = hit.at === undefined ? '' : new Date(hit.at).toISOString();
    return speakerLabelOf(hit) + '|' + hit.text + '|' + when;
  });
  return { notice, lines };
}

const SELF = 'self-agent';
const OTHER = 'other-agent';
const T0 = Date.UTC(2026, 10, 28, 8, 0, 0);
const message = (role, content, minutes) => ({ kind: 'message', role, content, timestampMs: T0 + minutes * 60_000 });

function makePort() {
  const transcripts = {
    [SELF]: [
      message('user', 'remember the blue robot icon', 0),
      message('assistant', 'Noted: a blue robot icon.', 1),
      { kind: 'tool-call' },
      message('user', 'what about lunch', 2),
    ],
    [OTHER]: [
      message('user', 'blue robot in the other bot', 3),
      message('assistant', 'ok', 4),
    ],
  };
  const tm = {
    roster: { listAgentsSync: () => [{ id: SELF, name: 'Self' }, { id: OTHER, name: 'Other' }] },
    sessions: {
      activeSession: { id: SELF },
      getEntries: () => transcripts[SELF],
      getAgentTranscript: async (id) => transcripts[id] ?? [],
    },
  };
  return createLocalTranscriptReaderPort({ tm, session: { id: SELF }, agentId: SELF });
}

test('searching every session returns a complete outcome the harness can render', async () => {
  const outcome = await makePort().searchReadableTranscripts({}, { query: 'blue robot', limit: 10 });
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.coverage, 'complete');
  assert.equal(outcome.searched, 5);
  assert.equal(outcome.matched, 3);
  assert.deepEqual(outcome.hits.map((hit) => hit.sessionId), [OTHER, undefined, undefined]);
  assert.ok(outcome.hits.every((hit) => Number.isFinite(hit.at)));
  const rendered = consume(outcome);
  assert.equal(rendered.notice, undefined);
  assert.equal(rendered.lines.length, 3);
});

test('without a query it returns the newest messages first and reports how many matched', async () => {
  const outcome = await makePort().searchReadableTranscripts({}, { limit: 2 });
  assert.equal(outcome.hits.length, 2);
  assert.equal(outcome.matched, 5);
  assert.equal(outcome.searched, 5);
  assert.deepEqual(outcome.hits.map((hit) => hit.text), ['ok', 'blue robot in the other bot']);
  assert.doesNotThrow(() => consume(outcome));
});

test('searchTranscript on this session is labelled and complete', async () => {
  const port = makePort();
  const target = await port.resolveTranscriptId({}, 'this');
  assert.deepEqual(target, { kind: 'self' });
  const outcome = await port.searchTranscript({}, target, { query: 'lunch', limit: 10 });
  assert.equal(outcome.coverage, 'complete');
  assert.equal(outcome.label, 'this session');
  assert.equal(outcome.searched, 3);
  assert.equal(outcome.matched, 1);
  assert.equal(outcome.hits[0].text, 'what about lunch');
});

test('searchTranscript on another session names that session', async () => {
  const port = makePort();
  const target = await port.resolveTranscriptId({}, OTHER);
  assert.deepEqual(target, { kind: 'session', sessionId: OTHER });
  const outcome = await port.searchTranscript({}, target, { query: 'robot', limit: 10 });
  assert.equal(outcome.label, 'Other (other-agent)');
  assert.equal(outcome.searched, 2);
  assert.equal(outcome.matched, 1);
  assert.doesNotThrow(() => consume(outcome));
});

test('time bounds and onlyWhereViewerSpoke narrow what counts as a match', async () => {
  const port = makePort();
  const onlyUser = await port.searchReadableTranscripts({}, { onlyWhereViewerSpoke: true, limit: 10 });
  assert.equal(onlyUser.matched, 3);
  const bounded = await port.searchReadableTranscripts({}, { afterMs: T0 + 2 * 60_000, beforeMs: T0 + 3 * 60_000, limit: 10 });
  assert.deepEqual(bounded.hits.map((hit) => hit.text), ['blue robot in the other bot', 'what about lunch']);
  assert.equal(bounded.searched, 5);
});

test('an outcome without coverage is what crashed the harness', () => {
  assert.throws(() => consume({ kind: 'ok', hits: [] }), /reading 'kind'/);
});

test('ReadTranscript pages spoken messages newest-last with a nextBefore cursor', async () => {
  const port = makePort();
  const source = await port.openSpokenTranscript({}, { kind: 'self' });
  assert.equal(source.kind, 'messages-only');
  const page = await source.readMessages({ limit: 2 });
  assert.deepEqual(page.messages.map((entry) => entry.position), [1, 2]);
  assert.equal(page.nextBefore, 1);
  assert.ok(page.messages.every((entry) => entry.role && entry.speaker && typeof entry.text === 'string'));
});