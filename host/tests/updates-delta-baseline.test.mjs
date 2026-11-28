import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyDesktopDeltas, verifyDesktopUpdateManifest } from '../../ci/release-sign.mjs';
import { verifyDesktopDeltasManifest, verifyDesktopManifest } from '../../mac/clients/desktop/updater.mjs';
import { applyDeltaBuffer, applyDeltaFile, readAsarHeaderInfo } from '../../mac/clients/shared/delta.mjs';
import { applyDelta as applyAndroidDelta } from '../../android/release/delta-update.mjs';
import { createEntry, createSigningIdentity, signApk, writeZip } from '../../android/patchers/signing.mjs';

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function makeAsarBuffer(manifestObj, payloadBuf) {
  const jsonBytes = Buffer.from(JSON.stringify(manifestObj), 'utf8');
  const alignedLen = Math.ceil((jsonBytes.length + 4) / 4) * 4;
  const headerBuf = Buffer.alloc(16 + alignedLen);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(alignedLen + 8, 4);
  headerBuf.writeUInt32LE(alignedLen + 4, 8);
  headerBuf.writeInt32LE(jsonBytes.length, 12);
  jsonBytes.copy(headerBuf, 16);
  return Buffer.concat([headerBuf, payloadBuf]);
}

async function startHostFixture(t, extraOptions = {}) {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-delta-baseline-'));
  const core = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/listAgents' ? [{ id: 'bot_1', name: 'Test Bot' }] : null));
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: 'c'.repeat(40),
    ...extraOptions,
  });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const adminToken = await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const adminCookie = `rokbot_admin=${adminToken}`;
  const devicePair = await host.auth.pair({
    password: 'AdminPass123',
    deviceName: 'Test Client',
    platform: 'desktop',
  });
  return {
    dir,
    host,
    origin,
    adminCookie,
    deviceToken: devicePair.token,
  };
}

function makeHelpers(origin, adminCookie, deviceToken) {
  const adminHeaders = { cookie: adminCookie, 'x-rokbot-csrf': '1' };
  const upload = async (platform, filename, bytes) => {
    const res = await fetch(
      `${origin}/admin/api/updates/upload?platform=${encodeURIComponent(platform)}&filename=${encodeURIComponent(filename)}`,
      { method: 'POST', headers: adminHeaders, body: bytes },
    );
    assert.equal(res.status, 201, `upload failed for ${platform}/${filename}`);
    return res.json();
  };
  const publishRaw = async body => {
    const res = await fetch(`${origin}/admin/api/updates/publish`, {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const publish = async body => {
    const { status, json } = await publishRaw(body);
    assert.equal(status, 201, `expected 201 from publish, got ${status}: ${JSON.stringify(json)}`);
    return json;
  };
  const getManifest = async feed => {
    const res = await fetch(`${origin}/local/updates/${feed}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(res.status, 200, `expected 200 for ${feed}`);
    return res.json();
  };
  const downloadBuffer = async url => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(res.status, 200, `expected 200 for ${url}`);
    return Buffer.from(await res.arrayBuffer());
  };
  return { upload, publishRaw, publish, getManifest, downloadBuffer };
}

test('(a) macOS delta baseline resolves targetPlatform and platform alias on same arch without cross-arch leakage', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { dir, origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publishRaw, publish, getManifest, downloadBuffer } = makeHelpers(origin, adminCookie, deviceToken);

  const sharedPkg = randomBytes(48 * 1024);
  const arm136 = Buffer.concat([Buffer.from('MAC-ARM64-1.3.6:'), sharedPkg, Buffer.from(':END-136')]);
  const arm137 = Buffer.concat([Buffer.from('MAC-ARM64-1.3.7:'), sharedPkg, Buffer.from(':END-137')]);
  const arm138 = Buffer.concat([Buffer.from('MAC-ARM64-1.3.8:'), sharedPkg, Buffer.from(':END-138')]);
  const x64136 = Buffer.concat([Buffer.from('MAC-X64-1.3.6:'), randomBytes(48 * 1024), Buffer.from(':X64')]);

  const sharedAsar = randomBytes(32 * 1024);
  const asarArm136 = makeAsarBuffer({ files: { 'app.js': { size: 100, offset: '0' } } }, Buffer.concat([Buffer.from('ASAR-136:'), sharedAsar]));
  const asarArm137 = makeAsarBuffer({ files: { 'app.js': { size: 120, offset: '0' } } }, Buffer.concat([Buffer.from('ASAR-137:'), sharedAsar]));
  const asarArm138 = makeAsarBuffer({ files: { 'app.js': { size: 140, offset: '0' } } }, Buffer.concat([Buffer.from('ASAR-138:'), sharedAsar]));
  const asarX64136 = makeAsarBuffer({ files: { 'x64.js': { size: 80, offset: '0' } } }, randomBytes(32 * 1024));

  await upload('macos', 'RokBot-1.3.6-mac-arm64.zip', arm136);
  await upload('macos', 'app-1.3.6-arm64.asar', asarArm136);
  const pubArm136 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.3.6',
    filename: 'RokBot-1.3.6-mac-arm64.zip',
    asarFilename: 'app-1.3.6-arm64.asar',
  });

  await upload('macos', 'RokBot-1.3.6-mac-x64.zip', x64136);
  await upload('macos', 'app-1.3.6-x64.asar', asarX64136);
  await publish({
    platform: 'macos',
    targetPlatform: 'darwin-x64',
    version: '1.3.6',
    filename: 'RokBot-1.3.6-mac-x64.zip',
    asarFilename: 'app-1.3.6-x64.asar',
  });

  // targetPlatform: ["darwin-arm64"] must match darwin-arm64 1.3.6
  await upload('macos', 'RokBot-1.3.7-mac-arm64.zip', arm137);
  await upload('macos', 'app-1.3.7-arm64.asar', asarArm137);
  const pubArm137 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.3.7',
    filename: 'RokBot-1.3.7-mac-arm64.zip',
    asarFilename: 'app-1.3.7-arm64.asar',
    generateDeltaFrom: ['darwin-arm64'],
  });

  assert.equal(pubArm137.release.deltas.length, 1);
  assert.equal(pubArm137.release.deltas[0].fromReleaseId, pubArm136.release.id);
  assert.equal(pubArm137.release.deltas[0].baseFilename, 'RokBot-1.3.6-mac-arm64.zip');
  assert.equal(pubArm137.release.asarDeltas.length, 1);
  assert.equal(pubArm137.release.asarDeltas[0].fromReleaseId, pubArm136.release.id);
  assert.equal(pubArm137.release.asarDeltas[0].baseFilename, 'app-1.3.6-arm64.asar');
  assert.deepEqual(
    pubArm137.deltaResults.map(r => ({ kind: r.kind, status: r.status, matchedBy: r.matchedBy, fromReleaseId: r.fromReleaseId, baseFilename: r.baseFilename })),
    [
      { kind: 'installer', status: 'generated', matchedBy: 'targetPlatform', fromReleaseId: pubArm136.release.id, baseFilename: 'RokBot-1.3.6-mac-arm64.zip' },
      { kind: 'asar', status: 'generated', matchedBy: 'targetPlatform', fromReleaseId: pubArm136.release.id, baseFilename: 'app-1.3.6-arm64.asar' },
    ],
  );

  const manifest137 = await getManifest('darwin-arm64.json');
  verifyDesktopManifest(manifest137, manifest137.publicKeySpkiBase64);
  verifyDesktopDeltasManifest(manifest137, manifest137.publicKeySpkiBase64);
  verifyDesktopUpdateManifest(manifest137, manifest137.publicKeySpkiBase64);
  verifyDesktopDeltas(manifest137, manifest137.publicKeySpkiBase64);
  assert.equal(manifest137.deltas[0].fromReleaseId, pubArm136.release.id);
  assert.equal(manifest137.deltas[0].baseFilename, 'RokBot-1.3.6-mac-arm64.zip');
  assert.equal(manifest137.asarDeltas[0].fromReleaseId, pubArm136.release.id);
  assert.equal(manifest137.asarDeltas[0].baseFilename, 'app-1.3.6-arm64.asar');

  const instDelta137 = await downloadBuffer(manifest137.deltas[0].url);
  assert.ok(applyDeltaBuffer(arm136, instDelta137).equals(arm137));

  const workDir = join(dir, 'asar-work');
  await mkdir(workDir, { recursive: true });
  const asar136Path = join(workDir, '136.asar');
  const asarDeltaPath = join(workDir, '136-137.rbdelta');
  const asarOutPath = join(workDir, '137.asar');
  await writeFile(asar136Path, asarArm136);
  await writeFile(asarDeltaPath, await downloadBuffer(manifest137.asarDeltas[0].url));
  const applied = await applyDeltaFile(asar136Path, asarDeltaPath, asarOutPath, {
    expectedSourceSha256: manifest137.asarDeltas[0].baseSha256,
    expectedTargetSha256: manifest137.asarDeltas[0].targetSha256,
    expectedTargetSize: manifest137.asarDeltas[0].targetSize,
  });
  assert.equal(applied.sha256, sha256(asarArm137));
  assert.equal((await readAsarHeaderInfo(asarOutPath)).headerSha256, manifest137.asarDeltas[0].targetHeaderSha256);

  // Platform alias ["macos"] on darwin-arm64 resolves latest darwin-arm64 (1.3.7)
  await upload('macos', 'RokBot-1.3.8-mac-arm64.zip', arm138);
  await upload('macos', 'app-1.3.8-arm64.asar', asarArm138);
  const pubArm138 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.3.8',
    filename: 'RokBot-1.3.8-mac-arm64.zip',
    asarFilename: 'app-1.3.8-arm64.asar',
    generateDeltaFrom: ['macos'],
  });
  assert.equal(pubArm138.release.deltas[0].fromReleaseId, pubArm137.release.id);
  assert.equal(pubArm138.release.deltas[0].baseFilename, 'RokBot-1.3.7-mac-arm64.zip');
  assert.equal(pubArm138.deltaResults[0].matchedBy, 'platformAlias');
  assert.equal(pubArm138.deltaResults[1].baseFilename, 'app-1.3.7-arm64.asar');

  // Cross-arch targetPlatform ref on darwin-arm64 must fail 400
  await upload('macos', 'RokBot-1.3.9-mac-arm64.zip', Buffer.concat([Buffer.from('MAC-ARM64-1.3.9:'), sharedPkg]));
  const crossArchRes = await publishRaw({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.3.9',
    filename: 'RokBot-1.3.9-mac-arm64.zip',
    generateDeltaFrom: ['darwin-x64'],
  });
  assert.equal(crossArchRes.status, 400);
  assert.equal(crossArchRes.json.error, '未找到可用于生成增量的基础版本：darwin-x64');
});

test('(b) release id, published filename, and pre-uploaded artifact fallback resolve properly', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publish } = makeHelpers(origin, adminCookie, deviceToken);

  const shared = randomBytes(48 * 1024);
  const zip1 = Buffer.concat([Buffer.from('V1:'), shared]);
  const zip2 = Buffer.concat([Buffer.from('V2:'), shared]);
  const zip3 = Buffer.concat([Buffer.from('V3:'), shared]);
  const asarShared = randomBytes(24 * 1024);
  const asar1 = makeAsarBuffer({ files: { 'a.js': { size: 10, offset: '0' } } }, Buffer.concat([Buffer.from('A1:'), asarShared]));
  const asar2 = makeAsarBuffer({ files: { 'a.js': { size: 20, offset: '0' } } }, Buffer.concat([Buffer.from('A2:'), asarShared]));
  const asar3 = makeAsarBuffer({ files: { 'a.js': { size: 30, offset: '0' } } }, Buffer.concat([Buffer.from('A3:'), asarShared]));

  await upload('macos', 'RokBot-1.0.0-arm64.zip', zip1);
  await upload('macos', 'app-1.0.0.asar', asar1);
  const pub1 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.0',
    filename: 'RokBot-1.0.0-arm64.zip',
    asarFilename: 'app-1.0.0.asar',
  });

  // By release id
  await upload('macos', 'RokBot-1.0.1-arm64.zip', zip2);
  await upload('macos', 'app-1.0.1.asar', asar2);
  const pubById = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.1',
    filename: 'RokBot-1.0.1-arm64.zip',
    asarFilename: 'app-1.0.1.asar',
    generateDeltaFrom: pub1.release.id,
  });
  assert.equal(pubById.release.deltas[0].fromReleaseId, pub1.release.id);
  assert.equal(pubById.release.deltas[0].baseFilename, 'RokBot-1.0.0-arm64.zip');
  assert.equal(pubById.deltaResults[0].matchedBy, 'id');
  assert.equal(pubById.release.asarDeltas[0].fromReleaseId, pub1.release.id);
  assert.equal(pubById.release.asarDeltas[0].baseFilename, 'app-1.0.0.asar');

  // By published filename
  await upload('macos', 'RokBot-1.0.2-arm64.zip', zip3);
  await upload('macos', 'app-1.0.2.asar', asar3);
  const pubByFilename = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.2',
    filename: 'RokBot-1.0.2-arm64.zip',
    asarFilename: 'app-1.0.2.asar',
    generateDeltaFrom: 'RokBot-1.0.0-arm64.zip',
  });
  assert.equal(pubByFilename.release.deltas[0].fromReleaseId, pub1.release.id);
  assert.equal(pubByFilename.release.deltas[0].baseFilename, 'RokBot-1.0.0-arm64.zip');
  assert.equal(pubByFilename.deltaResults[0].matchedBy, 'filename');
  assert.equal(pubByFilename.release.asarDeltas[0].fromReleaseId, pub1.release.id);
  assert.equal(pubByFilename.release.asarDeltas[0].baseFilename, 'app-1.0.0.asar');

  // Pre-uploaded unpublished artifact file fallback (e.g., raw-base.asar)
  const rawBase = makeAsarBuffer({ files: { 'raw.js': { size: 5, offset: '0' } } }, Buffer.concat([Buffer.from('RAW:'), asarShared]));
  const rawTarget = makeAsarBuffer({ files: { 'raw.js': { size: 15, offset: '0' } } }, Buffer.concat([Buffer.from('RAW-V2:'), asarShared]));
  await upload('macos', 'raw-base.asar', rawBase);
  await upload('macos', 'app-1.0.3.asar', rawTarget);
  const pubRaw = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.3',
    filename: 'app-1.0.3.asar',
    generateDeltaFrom: 'raw-base.asar',
  });
  assert.equal(pubRaw.release.deltas.length, 1);
  assert.equal(pubRaw.release.deltas[0].fromReleaseId, null);
  assert.equal(pubRaw.release.deltas[0].baseFilename, 'raw-base.asar');
  assert.equal(pubRaw.deltaResults[0].matchedBy, 'artifactFile');
});

test('(c) multiple releases on same targetPlatform pick latest prior release (respecting track & publishedAt)', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { host, origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publish, getManifest, downloadBuffer } = makeHelpers(origin, adminCookie, deviceToken);

  const shared = randomBytes(48 * 1024);
  const buf135 = Buffer.concat([Buffer.from('VER-1.3.5:'), shared]);
  const buf136 = Buffer.concat([Buffer.from('VER-1.3.6:'), shared]);
  const bufNightly = Buffer.concat([Buffer.from('VER-NIGHTLY:'), shared]);
  const buf137 = Buffer.concat([Buffer.from('VER-1.3.7:'), shared]);

  await upload('macos', 'RokBot-1.3.5-arm64.zip', buf135);
  const pub135 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    track: 'stable',
    version: '1.3.5',
    filename: 'RokBot-1.3.5-arm64.zip',
  });

  await upload('macos', 'RokBot-1.3.6-arm64.zip', buf136);
  const pub136 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    track: 'stable',
    version: '1.3.6',
    filename: 'RokBot-1.3.6-arm64.zip',
  });

  await upload('macos', 'RokBot-1.3.9-nightly-arm64.zip', bufNightly);
  await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    track: 'nightly',
    version: '1.3.9-nightly.1',
    filename: 'RokBot-1.3.9-nightly-arm64.zip',
  });

  // Reverse publishedAt in store so 1.3.6 is newer even if 1.3.5 sits first in array
  await host.updates.store.mutate(state => {
    const r135 = state.releases.find(r => r.id === pub135.release.id);
    const r136 = state.releases.find(r => r.id === pub136.release.id);
    r135.publishedAt = '2026-11-28T01:00:00.000Z';
    r136.publishedAt = '2026-11-28T02:00:00.000Z';
    const others = state.releases.filter(r => r.id !== pub135.release.id && r.id !== pub136.release.id);
    state.releases = [r135, r136, ...others];
  });

  await upload('macos', 'RokBot-1.3.7-arm64.zip', buf137);
  const pub137 = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    track: 'stable',
    version: '1.3.7',
    filename: 'RokBot-1.3.7-arm64.zip',
    generateDeltaFrom: ['darwin-arm64'],
  });

  assert.equal(pub137.release.deltas.length, 1);
  assert.equal(pub137.release.deltas[0].fromReleaseId, pub136.release.id);
  assert.equal(pub137.release.deltas[0].baseFilename, 'RokBot-1.3.6-arm64.zip');

  const manifest = await getManifest('darwin-arm64.json');
  const deltaBuf = await downloadBuffer(manifest.deltas[0].url);
  assert.ok(applyDeltaBuffer(buf136, deltaBuf).equals(buf137));
});

test('(d) missing baseline returns 400 by default and distinguishes explicit skip vs delta_not_smaller', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publishRaw, publish } = makeHelpers(origin, adminCookie, deviceToken);

  const pkg1 = Buffer.concat([Buffer.from('BASE-ONE:'), randomBytes(32 * 1024)]);
  await upload('macos', 'RokBot-1.0.0-arm64.zip', pkg1);

  // 1. Missing targetPlatform baseline fails with 400 and does not persist release
  const missingTarget = await publishRaw({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.0',
    filename: 'RokBot-1.0.0-arm64.zip',
    generateDeltaFrom: ['darwin-arm64'],
  });
  assert.equal(missingTarget.status, 400);
  assert.equal(missingTarget.json.error, '未找到可用于生成增量的基础版本：darwin-arm64');

  // 2. Missing id / filename fails with 400
  const missingId = await publishRaw({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.0',
    filename: 'RokBot-1.0.0-arm64.zip',
    generateDeltaFrom: 'non-existent-release-id',
  });
  assert.equal(missingId.status, 400);
  assert.equal(missingId.json.error, '未找到可用于生成增量的基础版本：non-existent-release-id');

  const overviewAfterFail = await (await fetch(`${origin}/admin/api/updates`, {
    headers: { cookie: adminCookie },
  })).json();
  assert.equal(overviewAfterFail.releases.length, 0);

  // 3. Explicit skipMissingDeltaBaseline: true returns 201 and reports skipped reason
  const skippedPub = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.0',
    filename: 'RokBot-1.0.0-arm64.zip',
    generateDeltaFrom: ['darwin-arm64'],
    skipMissingDeltaBaseline: true,
  });
  assert.equal(skippedPub.release.deltas.length, 0);
  assert.deepEqual(skippedPub.deltaResults, [
    {
      ref: 'darwin-arm64',
      kind: 'installer',
      status: 'skipped',
      reason: 'baseline_not_found',
      message: '未找到可用于生成增量的基础版本：darwin-arm64',
      fromReleaseId: null,
      baseFilename: null,
    },
  ]);

  // 4. Uncompressible random target produces delta >= target -> delta_not_smaller with resolved baseline metadata
  const incompressible = randomBytes(32 * 1024);
  await upload('macos', 'RokBot-1.0.1-arm64.zip', incompressible);
  const notSmallerPub = await publish({
    platform: 'macos',
    targetPlatform: 'darwin-arm64',
    version: '1.0.1',
    filename: 'RokBot-1.0.1-arm64.zip',
    generateDeltaFrom: ['darwin-arm64'],
  });
  assert.equal(notSmallerPub.release.deltas.length, 0);
  assert.equal(notSmallerPub.deltaResults.length, 1);
  assert.equal(notSmallerPub.deltaResults[0].status, 'skipped');
  assert.equal(notSmallerPub.deltaResults[0].reason, 'delta_not_smaller');
  assert.equal(notSmallerPub.deltaResults[0].fromReleaseId, skippedPub.release.id);
  assert.equal(notSmallerPub.deltaResults[0].baseFilename, 'RokBot-1.0.0-arm64.zip');
});

test('(e) linux-x64 and linux-arm64 never cross-resolve each other', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publishRaw, publish, getManifest, downloadBuffer } = makeHelpers(origin, adminCookie, deviceToken);

  const shared = randomBytes(48 * 1024);
  const arm136 = Buffer.concat([Buffer.from('LINUX-ARM64-136:'), shared]);
  const arm137 = Buffer.concat([Buffer.from('LINUX-ARM64-137:'), shared]);
  const x64136 = Buffer.concat([Buffer.from('LINUX-X64-136:'), shared]);
  const x64137 = Buffer.concat([Buffer.from('LINUX-X64-137:'), shared]);

  await upload('linux', 'RokBotLocal-1.3.6-linux-arm64.deb', arm136);
  const pubArm136 = await publish({
    platform: 'linux',
    targetPlatform: 'linux-arm64',
    version: '1.3.6',
    filename: 'RokBotLocal-1.3.6-linux-arm64.deb',
  });

  await upload('linux', 'RokBotLocal-1.3.7-linux-x64.deb', x64137);
  for (const badRef of ['linux-x64', 'linux', 'linux-arm64', pubArm136.release.id, pubArm136.release.filename]) {
    const res = await publishRaw({
      platform: 'linux',
      targetPlatform: 'linux-x64',
      version: '1.3.7',
      filename: 'RokBotLocal-1.3.7-linux-x64.deb',
      generateDeltaFrom: [badRef],
    });
    assert.equal(res.status, 400, `Expected 400 when publishing linux-x64 with ref ${badRef}`);
    assert.equal(res.json.error, `未找到可用于生成增量的基础版本：${badRef}`);
  }

  await upload('linux', 'RokBotLocal-1.3.6-linux-x64.deb', x64136);
  const pubX64136 = await publish({
    platform: 'linux',
    targetPlatform: 'linux-x64',
    version: '1.3.6',
    filename: 'RokBotLocal-1.3.6-linux-x64.deb',
  });

  const pubX64137 = await publish({
    platform: 'linux',
    targetPlatform: 'linux-x64',
    version: '1.3.7',
    filename: 'RokBotLocal-1.3.7-linux-x64.deb',
    generateDeltaFrom: ['linux-x64'],
  });
  assert.equal(pubX64137.release.deltas.length, 1);
  assert.equal(pubX64137.release.deltas[0].fromReleaseId, pubX64136.release.id);
  assert.equal(pubX64137.release.deltas[0].baseFilename, 'RokBotLocal-1.3.6-linux-x64.deb');

  const x64Manifest = await getManifest('linux-x64.json');
  verifyDesktopManifest(x64Manifest, x64Manifest.publicKeySpkiBase64);
  verifyDesktopDeltasManifest(x64Manifest, x64Manifest.publicKeySpkiBase64);
  assert.ok(applyDeltaBuffer(x64136, await downloadBuffer(x64Manifest.deltas[0].url)).equals(x64137));

  await upload('linux', 'RokBotLocal-1.3.7-linux-arm64.deb', arm137);
  const pubArm137 = await publish({
    platform: 'linux',
    targetPlatform: 'linux-arm64',
    version: '1.3.7',
    filename: 'RokBotLocal-1.3.7-linux-arm64.deb',
    generateDeltaFrom: ['linux'],
  });
  assert.equal(pubArm137.release.deltas.length, 1);
  assert.equal(pubArm137.release.deltas[0].fromReleaseId, pubArm136.release.id);
  assert.equal(pubArm137.release.deltas[0].baseFilename, 'RokBotLocal-1.3.6-linux-arm64.deb');

  const armManifest = await getManifest('linux-arm64.json');
  verifyDesktopManifest(armManifest, armManifest.publicKeySpkiBase64);
  verifyDesktopDeltasManifest(armManifest, armManifest.publicKeySpkiBase64);
  assert.ok(applyDeltaBuffer(arm136, await downloadBuffer(armManifest.deltas[0].url)).equals(arm137));
});

test('(f) Android delta behavior remains intact with fromReleaseId and baseFilename metadata', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { origin, adminCookie, deviceToken } = await startHostFixture(t);
  const { upload, publishRaw, publish, getManifest, downloadBuffer } = makeHelpers(origin, adminCookie, deviceToken);

  const identity = createSigningIdentity({ type: 'rsa', modulusLength: 2048 });
  const sharedLib = randomBytes(128 * 1024);
  const makeApk = (fill, size) => signApk(
    writeZip([
      createEntry('classes.dex', Buffer.alloc(size, fill)),
      createEntry('lib/arm64-v8a/librokbot.so', sharedLib, { store: true }),
    ]),
    identity,
  );
  const apk1 = makeApk(0x11, 16 * 1024);
  const apk2 = makeApk(0x22, 17 * 1024 + 123);
  const apk3 = makeApk(0x33, 18 * 1024 + 456);

  await upload('android', 'RokBot-1.26.0-16.apk', apk1);
  const pub1 = await publish({
    platform: 'android',
    filename: 'RokBot-1.26.0-16.apk',
    packageName: 'dev.rokbot.nativeapp',
    versionName: '1.26.0-rokbot.16',
    versionCode: 321216,
  });

  await upload('android', 'RokBot-1.26.0-17.apk', apk2);
  const pub2 = await publish({
    platform: 'android',
    filename: 'RokBot-1.26.0-17.apk',
    packageName: 'dev.rokbot.nativeapp',
    versionName: '1.26.0-rokbot.17',
    versionCode: 321217,
    generateDeltaFrom: pub1.release.id,
  });
  assert.equal(pub2.release.deltas.length, 1);
  assert.equal(pub2.release.deltas[0].format, 'RBDELTA1');
  assert.equal(pub2.release.deltas[0].fromVersionCode, 321216);
  assert.equal(pub2.release.deltas[0].fromReleaseId, pub1.release.id);
  assert.equal(pub2.release.deltas[0].baseFilename, 'RokBot-1.26.0-16.apk');

  const manifest2 = await getManifest('android.json');
  assert.equal(manifest2.deltas[0].fromReleaseId, pub1.release.id);
  assert.equal(manifest2.deltas[0].baseFilename, 'RokBot-1.26.0-16.apk');
  assert.equal(manifest2.latest.deltas[0].fromVersionCode, 321216);
  assert.ok(applyAndroidDelta(apk1, await downloadBuffer(manifest2.deltas[0].url)).equals(apk2));

  await upload('android', 'RokBot-1.26.0-18.apk', apk3);
  const pub3 = await publish({
    platform: 'android',
    filename: 'RokBot-1.26.0-18.apk',
    packageName: 'dev.rokbot.nativeapp',
    versionName: '1.26.0-rokbot.18',
    versionCode: 321218,
    generateDeltaFrom: ['android'],
  });
  assert.equal(pub3.release.deltas[0].fromReleaseId, pub2.release.id);
  assert.equal(pub3.release.deltas[0].baseFilename, 'RokBot-1.26.0-17.apk');
  assert.equal(pub3.deltaResults[0].status, 'generated');
  assert.equal(pub3.deltaResults[0].format, 'RBDELTA1');
  const manifest3 = await getManifest('android.json');
  assert.ok(applyAndroidDelta(apk2, await downloadBuffer(manifest3.deltas[0].url)).equals(apk3));

  const missingAndroid = await publishRaw({
    platform: 'android',
    filename: 'RokBot-1.26.0-18.apk',
    packageName: 'dev.rokbot.nativeapp',
    versionName: '1.26.0-rokbot.19',
    versionCode: 321219,
    generateDeltaFrom: ['missing-android-baseline'],
  });
  assert.equal(missingAndroid.status, 400);
  assert.equal(missingAndroid.json.error, '未找到可用于生成增量的基础版本：missing-android-baseline');
});
