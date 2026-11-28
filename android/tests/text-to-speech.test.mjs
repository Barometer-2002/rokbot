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
} from '../patchers/build-hbc-recipe.mjs';
import {
  loadBytepatchRecipe,
  loadGatewayTemplateMetadata,
  patchHermesBundleSafely,
} from '../patchers/hermes.mjs';
import { HbcVm } from './hbc-vm.mjs';

// Voice memos (`voice_memo: true` text messages) are synthesized by the RN client itself through
// /aiserver.v1.AiService/TextToSpeech ({ text, voiceId } -> { audio: base64, mimeType }). Without a
// mapping the request reached the Host unchanged and playback failed. Each interceptor forwards it
// to the Host's /local/audio/speech with the device token and Accept: application/json.
const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');
const RPC = '/aiserver.v1.AiService/TextToSpeech';

for (const name of ['R8OkHttpInterceptor127.java', 'R8OkHttpInterceptor126.java', 'R8OkHttpInterceptor.java', 'NetworkInterceptor.java']) {
  test(`${name} forwards TextToSpeech to the Host like TranscribeAudio`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    assert.match(source, /boolean isTextToSpeech = "POST"\.equals\(httpMethod\)\s*&& GatewayEndpointRouter\.TEXT_TO_SPEECH_RPC\.equals\(path\);/);
    // Unpaired: answered on the device, never sent to the cloud.
    const flags = source.match(/\(isVoiceMint \|\| [^)]*\)/g) ?? [];
    assert.equal(flags.filter(list => list.includes('isTextToSpeech')).length, 2,
      'token check and no-Host fallback both cover TextToSpeech');
    const branch = source.indexOf('} else if (isTextToSpeech) {');
    assert.ok(branch > 0, 'rewrites the request body');
    const block = source.slice(branch, source.indexOf('} else if (isAppIntent)', branch));
    assert.match(block, /GatewayEndpointRouter\.normalizeTextToSpeechBody\(/);
    assert.match(block, /MAX_SPEECH_REQ_BYTES/);
    assert.match(block, /jsonErrorResponse\(request, 400,/);
    assert.match(block, /"Content-Type", "application\/json"/);
    assert.ok(source.indexOf('rewriteRpcPath(path)') < branch, 'uses the rewritten Host path');
    // Accept: application/json makes the Host reply in the RPC's JSON shape.
    assert.match(source, /hasSseAcceptHeader\(request\.(header|h)\("Accept"\)\)\) \{\s*newReq\.(header|e)\("Accept", "application\/json"\);/);
  });
}

test('GatewayEndpointRouter maps TextToSpeech next to TranscribeAudio', () => {
  const source = fs.readFileSync(path.join(SOURCE_DIR, 'GatewayEndpointRouter.java'), 'utf8');
  assert.match(source, new RegExp(`TEXT_TO_SPEECH_RPC = "${RPC.replace(/[./]/g, '\\$&')}"`));
  assert.match(source, /if \(TEXT_TO_SPEECH_RPC\.equals\(path\)\) \{\s*return "\/local\/audio\/speech";/);
});

test('the committed companion dex contains the TextToSpeech mapping', () => {
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  assert.ok(dex.includes(Buffer.from(RPC)), 'RPC path');
  assert.ok(dex.includes(Buffer.from('/local/audio/speech')), 'Host path');
  assert.ok(dex.includes(Buffer.from('normalizeTextToSpeechBody')), 'body normalizer');
});

test('GatewayEndpointRouter.rewriteRpcPath sends TextToSpeech to /local/audio/speech (JVM)', (t) => {
  const sdkRoot = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk'), '/Users/lianqishi/Library/Android/sdk']
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdkRoot || !javac) return t.skip('Android SDK (android-36) and a JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdkRoot, 'platforms/android-36/android.jar');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-rpc-'));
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
  const harness = path.join(tmp, 'TextToSpeechRpcHarness.java');
  fs.writeFileSync(harness, `
import dev.rokbot.nativeapp.GatewayEndpointRouter;
public class TextToSpeechRpcHarness {
  static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  public static void main(String[] args) {
    check("/local/audio/speech".equals(GatewayEndpointRouter.rewriteRpcPath("${RPC}")), "TextToSpeech");
    check("/local/audio/transcriptions".equals(GatewayEndpointRouter.rewriteRpcPath("/aiserver.v1.AiService/TranscribeAudio")), "TranscribeAudio unchanged");
    check("/local/voice/session".equals(GatewayEndpointRouter.rewriteRpcPath("/aiserver.v1.GrokBotService/MintSandVoiceCallSecret")), "voice mint unchanged");
    check("${RPC}/x".equals(GatewayEndpointRouter.rewriteRpcPath("${RPC}/x")), "exact path");
    check(GatewayEndpointRouter.normalizeTextToSpeechBody(null) == null, "missing body");
    System.out.println("TTS_RPC_OK");
  }
}
`);
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(classes);
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', androidJar, '-d', classes, ...files, harness], { stdio: 'pipe' });
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'TextToSpeechRpcHarness'], { encoding: 'utf8' });
  assert.match(out, /TTS_RPC_OK/);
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

  // HBC v98 header fields read by parseHbc / parseHbcV98
  buf.writeBigUInt64LE(0x1f1903c103bc1fc6n, 0);
  buf.writeUInt32LE(98, 8);
  buf.writeUInt32LE(totalLen, 32);
  buf.writeUInt32LE(1, 40); // functionCount
  buf.writeUInt32LE(strings.length, 52); // stringCount
  buf.writeUInt32LE(ssSize, 60); // stringStorageSize

  // SmallFuncHeader for fn[0]
  const paramCount = 4;
  const nonPtrRegs = 0;
  const w0 = (bcOff & 0x01ffffff) | ((paramCount & 0x1f) << 25);
  const w1 = (callBody.length & 0x3fff) | ((nonPtrRegs & 0x1f) << 27);
  buf.writeUInt32LE(w0 >>> 0, fhOff);
  buf.writeUInt32LE(w1 >>> 0, fhOff + 4);
  buf[fhOff + 8] = 16; // frameSize
  buf[fhOff + 9] = 2; // readCacheSize
  buf[fhOff + 10] = 2; // writeCacheSize
  buf[fhOff + 11] = 5; // flags: ProhibitConstruct | StrictMode

  for (let i = 0; i < strings.length; i++) {
    const word = ((strOffsets[i] & 0x7fffff) << 1) | ((strChunks[i].length & 0xff) << 24);
    buf.writeUInt32LE(word >>> 0, stOff + 4 * i);
    strChunks[i].copy(buf, ssOff + strOffsets[i]);
  }
  callBody.copy(buf, bcOff);
  crypto.createHash('sha1').update(buf.subarray(0, totalLen - 20)).digest().copy(buf, totalLen - 20);
  return buf;
}

test('BACKEND_LOCAL_BYPASS_RPCS includes aiserver.v1.AiService/TextToSpeech', () => {
  assert.ok(
    BACKEND_LOCAL_BYPASS_RPCS.includes('aiserver.v1.AiService/TextToSpeech'),
    'BackendClient.call / callPublic whitelist must bypass cloud auth for TextToSpeech'
  );
});

test('Android HBC recipes and manifest.json hashes/sizes match after regeneration', () => {
  const recipesDir = path.join(NATIVE_ROOT, 'recipes');
  const manifest = JSON.parse(fs.readFileSync(path.join(recipesDir, 'manifest.json'), 'utf8'));

  for (const res of manifest.resources) {
    const recipe = loadBytepatchRecipe(path.join(recipesDir, res.patch));
    assert.equal(recipe.schema, 'rokbot-bytepatch/v1');
    assert.equal(recipe.sourceSha256, manifest.hbcSha256);
    assert.equal(recipe.targetSha256, res.targetSha256, `${res.patch} targetSha256 must match manifest`);
    assert.equal(recipe.targetBytes, res.targetBytes, `${res.patch} targetBytes must match manifest`);
  }

  for (const suffix of ['-3283', '']) {
    const metaPath = path.join(recipesDir, `gateway-template${suffix}.json`);
    const metaRaw = fs.readFileSync(metaPath);
    const meta = loadGatewayTemplateMetadata(metaPath);
    const hbcRecipe = loadBytepatchRecipe(path.join(recipesDir, `gateway-template${suffix}.hbc.gbp.gz`));
    const jsonRecipe = loadBytepatchRecipe(path.join(recipesDir, `gateway-template${suffix}.json.gbp.gz`));

    assert.equal(meta.originalSha256, hbcRecipe.sourceSha256);
    assert.equal(meta.templateSha256, hbcRecipe.targetSha256, `gateway-template${suffix}.json templateSha256 must match .hbc recipe`);
    assert.equal(jsonRecipe.targetSha256, crypto.createHash('sha256').update(metaRaw).digest('hex'));
    assert.equal(jsonRecipe.targetBytes, metaRaw.length);
  }
});

test('buildBackendCallBody routes TextToSpeech directly to this.post (bypassing cloud auth) in HbcVm', () => {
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
      return 'post-result';
    },
  };

  for (const rpc of [
    'aiserver.v1.AiService/TextToSpeech',
    'aiserver.v1.AiService/TranscribeAudio',
    'aiserver.v1.GrokBotService/MintSandVoiceCallSecret',
  ]) {
    calls.length = 0;
    const req = { text: 'hello', voiceId: 'v1' };
    const opts = { signal: 'sig' };
    const out = vm.run(0, null, client, [rpc, req, opts]);
    assert.equal(out, 'post-result');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].thisArg, client);
    assert.deepEqual(calls[0].args, [rpc, req, undefined, opts]);
  }

  calls.length = 0;
  // Non-whitelisted RPC falls through to the original async dispatch (starts at ReifyArgumentsStrict, opcode 162).
  assert.throws(
    () => vm.run(0, null, client, ['aiserver.v1.AiService/NotWhitelisted', {}, {}]),
    /opcode 162 not supported by the test VM/
  );
  assert.equal(calls.length, 0);
});

const OFFICIAL_BUNDLES = [
  { label: '1.27.0 (3283)', file: '/tmp/apk127/ai.x.grok.bot/assets/index.android.bundle' },
  { label: '1.26.0 (3212)', file: '/tmp/apk126/base/assets/index.android.bundle' },
];

for (const { label, file } of OFFICIAL_BUNDLES) {
  test(
    `Patched ${label} bundle loads cleanly and BackendClient.call/callPublic bypass auth for TextToSpeech`,
    { skip: !fs.existsSync(file) && `Official bundle not found at ${file}` },
    () => {
      const origBuf = fs.readFileSync(file);
      const { anchors } = discoverHbcAnchors(origBuf);
      const patched = patchHermesBundleSafely(origBuf, {
        host: 'http://127.0.0.1:18080',
        token: 'tok-voice',
      });
      assert.equal(patched.patched, true);
      assert.equal(patched.bytepatchApplied, true);
      assert.equal(patched.mode, 'bytepatch-hbc-synthesized');
      assert.equal(patched.buffer.readUInt32LE(32), patched.buffer.length);
      const expectedSha1 = crypto.createHash('sha1').update(patched.buffer.subarray(0, patched.buffer.length - 20)).digest();
      assert.ok(patched.buffer.subarray(patched.buffer.length - 20).equals(expectedSha1));

      const vm = new HbcVm(patched.buffer);
      for (const fnAnchor of [anchors.call, anchors.callPublic]) {
        const calls = [];
        const client = {
          post(...args) {
            calls.push({ thisArg: this, args });
            return 'ok';
          },
        };
        const req = { text: '语音消息测试', voiceId: 'default' };
        const opts = { timeoutMs: 30000 };
        const res = vm.run(fnAnchor.index, null, client, ['aiserver.v1.AiService/TextToSpeech', req, opts]);
        assert.equal(res, 'ok', `${label} ${fnAnchor.name} must return post() result`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].thisArg, client);
        assert.deepEqual(calls[0].args, ['aiserver.v1.AiService/TextToSpeech', req, undefined, opts]);
      }
    }
  );
}
