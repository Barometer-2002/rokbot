import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ATTACHMENT_MAX_BYTES,
  uploadAttachmentViaChunks,
} from '../server/attachments.mjs';
import { createSelfHostServer } from '../server/index.mjs';
import { HttpError } from '../server/security.mjs';

const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('uploadAttachmentViaChunks sends a single chunk for small files and returns { path }', async () => {
  const payload = Buffer.from('hello-127-attachment');
  const calls = [];
  const res = await uploadAttachmentViaChunks(
    {
      agentId: AGENT_ID,
      filename: 'shot.png',
      bytesBase64: payload.toString('base64'),
    },
    async (method, args) => {
      calls.push({ method, args });
      return { committedPath: `/data/agents/${args.agentId}/attachments/${args.filename}` };
    },
  );
  assert.deepEqual(res, { path: `/data/agents/${AGENT_ID}/attachments/shot.png` });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'uploadAttachmentChunk');
  assert.equal(calls[0].args.offset, 0);
  assert.equal(calls[0].args.totalSize, payload.length);
  assert.equal(Buffer.from(calls[0].args.bytesBase64, 'base64').toString('utf8'), 'hello-127-attachment');
});

test('uploadAttachmentViaChunks splits large payloads across ordered chunks sharing one uploadId', async () => {
  const payload = Buffer.from('0123456789abcdef0123'); // 20 bytes
  const seen = [];
  let uploadId = null;
  const res = await uploadAttachmentViaChunks(
    {
      agentId: AGENT_ID,
      filename: 'multi.png',
      bytesBase64: payload.toString('base64'),
    },
    async (method, args) => {
      assert.equal(method, 'uploadAttachmentChunk');
      if (!uploadId) uploadId = args.uploadId;
      assert.equal(args.uploadId, uploadId);
      assert.equal(args.totalSize, payload.length);
      seen.push({ offset: args.offset, bytes: Buffer.from(args.bytesBase64, 'base64') });
      if (args.offset + seen[seen.length - 1].bytes.length === args.totalSize) {
        return { committedPath: `/data/agents/${args.agentId}/attachments/${args.filename}` };
      }
      return { ok: true };
    },
    { chunkBytes: 6 },
  );
  assert.deepEqual(res, { path: `/data/agents/${AGENT_ID}/attachments/multi.png` });
  assert.deepEqual(seen.map(c => c.offset), [0, 6, 12, 18]);
  assert.equal(Buffer.concat(seen.map(c => c.bytes)).equals(payload), true);
});

test('uploadAttachmentViaChunks validates agentId, filename, base64, size limit, and missing commit path', async () => {
  const noop = async () => ({ committedPath: '/x' });
  await assert.rejects(
    uploadAttachmentViaChunks({ agentId: '../bad', filename: 'a.png', bytesBase64: 'YQ==' }, noop),
    err => err instanceof HttpError && err.status === 400,
  );
  await assert.rejects(
    uploadAttachmentViaChunks({ agentId: AGENT_ID, filename: '../evil.png', bytesBase64: 'YQ==' }, noop),
    err => err instanceof HttpError && err.status === 400,
  );
  await assert.rejects(
    uploadAttachmentViaChunks({ agentId: AGENT_ID, filename: 'a.png', bytesBase64: 'not*base64' }, noop),
    err => err instanceof HttpError && err.status === 400,
  );
  await assert.rejects(
    uploadAttachmentViaChunks(
      { agentId: AGENT_ID, filename: 'huge.png', bytesBase64: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1).toString('base64') },
      noop,
    ),
    err => err instanceof HttpError && err.status === 413,
  );
  await assert.rejects(
    uploadAttachmentViaChunks({ agentId: AGENT_ID, filename: 'a.png', bytesBase64: 'YQ==' }, async () => ({ ok: true })),
    err => err instanceof HttpError && err.status === 502,
  );
});

test('Host server handles POST /api/uploadAttachment (1.27) and preserves POST /api/uploadAttachmentChunk (1.26)', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-upload-att-'));
  const uploads = new Map();
  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath === '/api/uploadAttachmentChunk') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const buf = Buffer.from(body.bytesBase64, 'base64');
      let list = uploads.get(body.uploadId);
      if (!list) { list = []; uploads.set(body.uploadId, list); }
      list.push({ offset: body.offset, buf });
      const received = list.reduce((n, item) => n + item.buf.length, 0);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (received >= body.totalSize) {
        list.sort((a, b) => a.offset - b.offset);
        uploads.set(`done:${body.uploadId}`, Buffer.concat(list.map(i => i.buf)));
        res.end(JSON.stringify({ committedPath: `/data/agents/${body.agentId}/attachments/${body.filename}` }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('null');
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: 'u'.repeat(40),
  });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  await host.auth.setup(host.auth.setupKey, 'demo-admin-password');
  const { pairingKey } = await host.auth.createPairing();
  const device = await host.auth.pair({ pairingKey, deviceName: 'Pixel 1.27', platform: 'ios' });
  const origin = `http://127.0.0.1:${host.server.address().port}`;

  // Unauthenticated request fails closed.
  const unauth = await fetch(`${origin}/api/uploadAttachment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: AGENT_ID, filename: 'a.png', bytesBase64: 'YQ==' }),
  });
  assert.equal(unauth.status, 401);

  // 1.27 client single-request upload -> adapted to uploadAttachmentChunk and returns { path }.
  const imgBytes = Buffer.from('fake-png-127-bytes');
  const v127 = await fetch(`${origin}/api/uploadAttachment`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${device.token}`,
    },
    body: JSON.stringify({
      agentId: AGENT_ID,
      filename: 'cat.png',
      bytesBase64: imgBytes.toString('base64'),
    }),
  });
  assert.equal(v127.status, 200);
  const v127Json = await v127.json();
  assert.equal(v127Json.path, `/data/agents/${AGENT_ID}/attachments/cat.png`);

  // 1.26 client chunked upload -> still proxied cleanly and returns { committedPath }.
  const chunkBytes = Buffer.from('fake-png-126-chunk');
  const v126 = await fetch(`${origin}/api/uploadAttachmentChunk`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${device.token}`,
    },
    body: JSON.stringify({
      agentId: AGENT_ID,
      uploadId: '126-chunk-id',
      filename: 'legacy.png',
      offset: 0,
      totalSize: chunkBytes.length,
      bytesBase64: chunkBytes.toString('base64'),
    }),
  });
  assert.equal(v126.status, 200);
  const v126Json = await v126.json();
  assert.equal(v126Json.committedPath, `/data/agents/${AGENT_ID}/attachments/legacy.png`);
  assert.equal(uploads.get('done:126-chunk-id')?.toString('utf8'), 'fake-png-126-chunk');
});
