import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BACKEND_LOCAL_BYPASS_RPCS,
  buildBackendCallBody,
  discoverHbcAnchors,
  parseHbcV98,
} from '../patchers/build-hbc-recipe.mjs';
import { patchHermesBundleSafely } from '../patchers/hermes.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';
import { HbcVm } from './hbc-vm.mjs';

// Bot avatar page > Generate. The official RN client (1.26.0 build 3212, 1.27.0 build 3283) calls
// /aiserver.v1.AiService/RunGenerateImage through the same RPC transport as TextToSpeech, with
// { description: <full avatar prompt>, modelId: 'grok-4.5', maxMode: false, aspectRatio: '1:1' }
// and reads { success: { imageData } } or { error: { error, ... } } (Hermes: AvatarGeneration.request
// / reply / failure). No interceptor mapped it, so it reached the Host unchanged and got a 404,
// which the pane shows as "Unable to generate avatar. Please retry." Each interceptor now forwards
// it to the Host's /local/avatar/generate with the device token and Accept: application/json.
const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');
const RPC = '/aiserver.v1.AiService/RunGenerateImage';

for (const name of ['R8OkHttpInterceptor127.java', 'R8OkHttpInterceptor126.java', 'R8OkHttpInterceptor.java', 'NetworkInterceptor.java']) {
  test(`${name} forwards RunGenerateImage (avatar Generate) to the Host`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    assert.match(source, /boolean isAvatarImage = "POST"\.equals\(httpMethod\)\s*&& GatewayEndpointRouter\.AVATAR_IMAGE_RPC\.equals\(path\);/);
    // Unpaired: answered on the device, never sent to the cloud.
    const flags = source.match(/\(isVoiceMint \|\| [^)]*\)/g) ?? [];
    assert.equal(flags.filter(list => list.includes('isAvatarImage')).length, 2, 'token check and no-Host fallback both cover RunGenerateImage');
    const branch = source.indexOf('} else if (isAvatarImage) {');
    assert.ok(branch > 0, 'rewrites the request body');
    const block = source.slice(branch, source.indexOf('} else if (isAppIntent)', branch));
    assert.match(block, /GatewayEndpointRouter\.normalizeAvatarImageBody\(/);
    assert.match(block, /MAX_AVATAR_REQ_BYTES/);
    assert.match(block, /jsonErrorResponse\(request, 400,/);
    assert.match(block, /"Content-Type", "application\/json"/);
    assert.ok(source.indexOf('rewriteRpcPath(path)') < branch, 'uses the rewritten Host path');
  });
}

test('GatewayEndpointRouter maps RunGenerateImage to /local/avatar/generate', () => {
  const source = fs.readFileSync(path.join(SOURCE_DIR, 'GatewayEndpointRouter.java'), 'utf8');
  assert.match(source, new RegExp(`AVATAR_IMAGE_RPC = "${RPC.replace(/[./]/g, '\\$&')}"`));
  assert.match(source, /if \(AVATAR_IMAGE_RPC\.equals\(path\)\) \{\s*return "\/local\/avatar\/generate";/);
});

test('the committed companion dex contains the RunGenerateImage mapping', () => {
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  assert.ok(dex.includes(Buffer.from(RPC)), 'RPC path');
  assert.ok(dex.includes(Buffer.from('/local/avatar/generate')), 'Host path');
  assert.ok(dex.includes(Buffer.from('normalizeAvatarImageBody')), 'body normalizer');
});

test('GatewayEndpointRouter routes and normalizes RunGenerateImage (JVM)', (t) => {
  const sdkRoot = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk'), '/Users/lianqishi/Library/Android/sdk']
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdkRoot || !javac) return t.skip('Android SDK (android-36) and a JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdkRoot, 'platforms/android-36/android.jar');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-avatar-rpc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.java')) files.push(full);
    }
  };
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));
  const harness = path.join(tmp, 'AvatarImageRpcHarness.java');
  // android.jar's org.json is a stub, so the body normalizer is checked on a device, not here.
  fs.writeFileSync(harness, `
import dev.rokbot.nativeapp.GatewayEndpointRouter;
public class AvatarImageRpcHarness {
  static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  public static void main(String[] args) {
    check("/local/avatar/generate".equals(GatewayEndpointRouter.rewriteRpcPath("${RPC}")), "RunGenerateImage");
    check("/local/audio/speech".equals(GatewayEndpointRouter.rewriteRpcPath("/aiserver.v1.AiService/TextToSpeech")), "TextToSpeech unchanged");
    check("${RPC}/x".equals(GatewayEndpointRouter.rewriteRpcPath("${RPC}/x")), "exact path");
    check(GatewayEndpointRouter.normalizeAvatarImageBody(null) == null, "missing body");
    check(GatewayEndpointRouter.normalizeAvatarImageBody(new byte[0]) == null, "empty body");
    System.out.println("AVATAR_RPC_OK");
  }
}
`);
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(classes);
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', androidJar, '-d', classes, ...files, harness], { stdio: 'pipe' });
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'AvatarImageRpcHarness'], { encoding: 'utf8' });
  assert.match(out, /AVATAR_RPC_OK/);
});

function buildSyntheticHbcWithBackendCall(extraStrings = []) {
  const strings = ['', 'post', 'apply', ...BACKEND_LOCAL_BYPASS_RPCS, ...extraStrings];
  const stringFirstId = new Map(strings.map((s, idx) => [s, idx]));
  const callBody = buildBackendCallBody({ stringFirstId }, 0);

  const align4 = n => (n + 3) & ~3;
  const fhOff = 128;
  const stOff = align4(fhOff + 12);
  const ssOff = align4(stOff + 4 * strings.length);
  const strChunks = strings.map(s => Buffer.from(s, 'latin1'));
  const strOffsets = [];
  let ssSize = 0;
  for (const chunk of strChunks) {
    assert.ok(chunk.length < 255);
    strOffsets.push(ssSize);
    ssSize += chunk.length;
  }
  const bcOff = align4(ssOff + ssSize);
  const totalLen = bcOff + callBody.length + 20;
  const buf = Buffer.alloc(totalLen);

  buf.writeBigUInt64LE(0x1f1903c103bc1fc6n, 0);
  buf.writeUInt32LE(98, 8);
  buf.writeUInt32LE(totalLen, 32);
  buf.writeUInt32LE(1, 40);
  buf.writeUInt32LE(strings.length, 52);
  buf.writeUInt32LE(ssSize, 60);

  const paramCount = 4;
  const nonPtrRegs = 0;
  const w0 = (bcOff & 0x01ffffff) | ((paramCount & 0x1f) << 25);
  const w1 = (callBody.length & 0x3fff) | ((nonPtrRegs & 0x1f) << 27);
  buf.writeUInt32LE(w0 >>> 0, fhOff);
  buf.writeUInt32LE(w1 >>> 0, fhOff + 4);
  buf[fhOff + 8] = 16;
  buf[fhOff + 9] = 2;
  buf[fhOff + 10] = 2;
  buf[fhOff + 11] = 5;

  for (let i = 0; i < strings.length; i++) {
    const word = ((strOffsets[i] & 0x7fffff) << 1) | ((strChunks[i].length & 0xff) << 24);
    buf.writeUInt32LE(word >>> 0, stOff + 4 * i);
    strChunks[i].copy(buf, ssOff + strOffsets[i]);
  }
  callBody.copy(buf, bcOff);
  crypto.createHash('sha1').update(buf.subarray(0, totalLen - 20)).digest().copy(buf, totalLen - 20);
  return buf;
}

test('BACKEND_LOCAL_BYPASS_RPCS includes RunGenerateImage and UpdateGrokBotAgent', () => {
  assert.ok(
    BACKEND_LOCAL_BYPASS_RPCS.includes('aiserver.v1.AiService/RunGenerateImage'),
    'BackendClient.call / callPublic whitelist must bypass cloud auth for RunGenerateImage'
  );
  assert.ok(
    BACKEND_LOCAL_BYPASS_RPCS.includes('aiserver.v1.GrokBotService/UpdateGrokBotAgent'),
    'BackendClient.call / callPublic whitelist must bypass cloud auth for UpdateGrokBotAgent (saving generated avatar)'
  );
});

test('buildBackendCallBody routes RunGenerateImage directly to this.post (bypassing cloud auth) in HbcVm', () => {
  const buf = buildSyntheticHbcWithBackendCall(['aiserver.v1.AiService/NotWhitelisted']);
  const vm = new HbcVm(buf);
  const calls = [];
  const client = {
    auth: {
      validAccessToken() {
        throw new Error('SandNetError notAuthenticated');
      },
    },
    post(...args) {
      calls.push({ thisArg: this, args });
      return 'post-avatar-ok';
    },
  };

  const req = { description: 'minimalist geometric fox', modelId: 'grok-4.5', maxMode: false, aspectRatio: '1:1' };
  const opts = { signal: 'sig' };
  const out = vm.run(0, null, client, ['aiserver.v1.AiService/RunGenerateImage', req, opts]);
  assert.equal(out, 'post-avatar-ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].thisArg, client);
  assert.deepEqual(calls[0].args, ['aiserver.v1.AiService/RunGenerateImage', req, undefined, opts]);

  calls.length = 0;
  assert.throws(
    () => vm.run(0, null, client, ['aiserver.v1.AiService/NotWhitelisted', {}, {}]),
    /opcode 162 not supported by the test VM/
  );
  assert.equal(calls.length, 0);
});

const PROJECT_ROOT = path.resolve(NATIVE_ROOT, '..');
const OFFICIAL_XAPKS = [
  {
    label: '1.27.0 (3283)',
    xapk: [
      process.env.ROKBOT_ANDROID_TEST_XAPK_127,
      path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.27.0.xapk'),
      '/Volumes/ORICO/grokbot/inputs/android/grok-bot-1.27.0.xapk',
    ].find(p => p && fs.existsSync(p)) || null,
  },
  {
    label: '1.26.0 (3212)',
    xapk: [
      process.env.ROKBOT_ANDROID_TEST_XAPK,
      path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.26.0.xapk'),
      '/Volumes/ORICO/grokbot/inputs/android/grok-bot-1.26.0.xapk',
    ].find(p => p && fs.existsSync(p)) || null,
  },
];

for (const { label, xapk } of OFFICIAL_XAPKS) {
  test(
    `Patched ${label} bundle bypasses cloud auth for RunGenerateImage in BackendClient.call/callPublic`,
    { skip: !xapk && `Official ${label} XAPK not found` },
    () => {
      const xz = readZip(fs.readFileSync(xapk));
      const base = readZip(entryBytes(xz.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
      const origBuf = entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));
      const { anchors } = discoverHbcAnchors(origBuf);
      const patched = patchHermesBundleSafely(origBuf, {
        host: 'http://127.0.0.1:18080',
        token: 'tok-avatar',
      });
      assert.equal(patched.patched, true);
      assert.equal(patched.mode, 'bytepatch-hbc-synthesized');

      const vm = new HbcVm(patched.buffer);
      for (const fnAnchor of [anchors.call, anchors.callPublic]) {
        for (const rpcPath of ['aiserver.v1.AiService/RunGenerateImage', 'aiserver.v1.GrokBotService/UpdateGrokBotAgent']) {
          const calls = [];
          const client = {
            post(...args) {
              calls.push({ thisArg: this, args });
              return 'avatar-ok';
            },
          };
          const req = rpcPath.endsWith('RunGenerateImage')
            ? { description: 'cyberpunk owl', modelId: 'grok-4.5', maxMode: false, aspectRatio: '1:1' }
            : { id: 'agent-default', avatarDataUrl: 'data:image/png;base64,AAAA' };
          const opts = { timeoutMs: 30000 };
          const res = vm.run(fnAnchor.index, null, client, [rpcPath, req, opts]);
          assert.equal(res, 'avatar-ok', `${label} ${fnAnchor.name} must return post() result for ${rpcPath}`);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].thisArg, client);
          assert.deepEqual(calls[0].args, [rpcPath, req, undefined, opts]);
        }
      }

      // Verify JS BackendDeadlines gives RunGenerateImage 180s (covers 50-90s image generation).
      const u32 = off => origBuf.readUInt32LE(off);
      const align4 = n => (n + 3) & ~3;
      let p = 128;
      p = align4(p + 12 * u32(40)); // functionHeaders
      p = align4(p + 4 * u32(44));  // stringKinds
      p = align4(p + 4 * u32(48));  // identifierHashes
      p = align4(p + 4 * u32(52));  // smallStringTable
      p = align4(p + 8 * u32(56));  // overflowStringTable
      p = align4(p + u32(60));      // stringStorage -> literalValueBuffer follows directly
      const litBuf = origBuf.subarray(p, p + u32(80));
      const hbc = parseHbcV98(origBuf);
      const strId = hbc.strings.indexOf('aiserver.v1.AiService/RunGenerateImage');
      assert.ok(strId >= 0, `${label} must contain RunGenerateImage string`);
      let found180s = false;
      for (let off = 0; off + 7 <= litBuf.length; off++) {
        const tag0 = litBuf[off];
        let afterStr = -1;
        if (tag0 === 0x41 && off + 5 <= litBuf.length && litBuf.readUInt32LE(off + 1) === strId) afterStr = off + 5;
        else if (tag0 === 0x51 && off + 3 <= litBuf.length && litBuf.readUInt16LE(off + 1) === strId) afterStr = off + 3;
        if (afterStr < 0 || afterStr >= litBuf.length) continue;
        const tag1 = litBuf[afterStr];
        if (tag1 === 0x71 && afterStr + 5 <= litBuf.length && litBuf.readInt32LE(afterStr + 1) === 180000) {
          found180s = true;
          break;
        }
        if (tag1 === 0x31 && afterStr + 9 <= litBuf.length && litBuf.readDoubleLE(afterStr + 1) === 180000) {
          found180s = true;
          break;
        }
      }
      assert.ok(found180s, `${label} BackendDeadlines must assign 180000ms to RunGenerateImage`);
    }
  );
}

for (const hookName of ['R8OkHttpHook127.java', 'R8OkHttpHook126.java']) {
  test(`${hookName} sets infinite OkHttp read/write timeouts so long image generation is not cut off at 60s`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, hookName), 'utf8');
    assert.match(source, /\.Q\(0L,\s*TimeUnit\.MILLISECONDS\)/, `${hookName} must set readTimeout to 0ms`);
    assert.match(source, /\.R\(0L,\s*TimeUnit\.MILLISECONDS\)/, `${hookName} must set writeTimeout to 0ms`);
    assert.doesNotMatch(source, /\.Q\(60000L,\s*TimeUnit\.MILLISECONDS\)/, `${hookName} must not cap readTimeout at 60s`);
    assert.doesNotMatch(source, /\.R\(60000L,\s*TimeUnit\.MILLISECONDS\)/, `${hookName} must not cap writeTimeout at 60s`);
  });
}

for (const name of ['R8OkHttpInterceptor127.java', 'R8OkHttpInterceptor126.java', 'R8OkHttpInterceptor.java', 'NetworkInterceptor.java']) {
  test(`${name} logs RokBotAvatar failure diagnostics on RunGenerateImage errors`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    assert.match(source, /Log\.w\("RokBotAvatar",\s*"RunGenerateImage failed:/);
  });
}

test('GatewayEndpointRouter.normalizeAvatarImageBody keeps description/aspectRatio and strips cloud modelId', () => {
  const source = fs.readFileSync(path.join(SOURCE_DIR, 'GatewayEndpointRouter.java'), 'utf8');
  const start = source.indexOf('public static byte[] normalizeAvatarImageBody(byte[] raw)');
  const end = source.indexOf('public static String rewriteRpcPath', start);
  const body = source.slice(start, end);
  assert.match(body, /input\.opt\("description"\)/);
  assert.match(body, /output\.put\("description",\s*description\)/);
  assert.match(body, /input\.opt\("aspectRatio"\)/);
  assert.match(body, /output\.put\("aspectRatio",\s*aspectRatio\)/);
  assert.doesNotMatch(body, /output\.put\("modelId"/);
  assert.doesNotMatch(body, /output\.put\("maxMode"/);
});

test('GatewayEndpointRouter routes UpdateGrokBotAgent to /local/app-intents/UpdateGrokBotAgent', () => {
  const source = fs.readFileSync(path.join(SOURCE_DIR, 'GatewayEndpointRouter.java'), 'utf8');
  assert.match(source, /"UpdateGrokBotAgent"\.equals\(method\)/);
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  assert.ok(dex.includes(Buffer.from('UpdateGrokBotAgent')), 'classes2.dex must contain UpdateGrokBotAgent route');
});
