import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAgentImagePersister } from '../runtime/local-harness-bridge.mjs';

test('Bot images are saved under the agent assets and reported by file URL as stored off the box', async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'rokbot-persist-image-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const persist = createAgentImagePersister(agentDir);
  const bytes = Buffer.from('RIFF0000WEBPVP8 ');

  // Computer/Screenshot persistence: without fileUrl the capture is reported as having no attachment path.
  const saved = await persist(bytes, 'image/webp');
  assert.equal(saved.storedOffBox, true);
  assert.equal(saved.absolutePath, join(agentDir, 'assets', basename(saved.absolutePath)));
  assert.match(basename(saved.absolutePath), /^generated-\d+\.webp$/);
  assert.equal(fileURLToPath(saved.fileUrl), saved.absolutePath);
  assert.deepEqual(await readFile(saved.absolutePath), bytes);

  // GenerateImage reads absolutePath only, and an unnamed type is still saved as PNG.
  assert.match((await persist(Buffer.from([1]))).absolutePath, /\.png$/);
});