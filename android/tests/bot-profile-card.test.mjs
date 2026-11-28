import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverHbcAnchors,
  parseHbcV98,
} from '../patchers/build-hbc-recipe.mjs';
import { patchHermesBundleSafely } from '../patchers/hermes.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';
import { HbcVm } from './hbc-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(NATIVE_ROOT, '..');
const SRC = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');
const OPCODES_JSON_PATH = path.join(PROJECT_ROOT, 'ios/tools/hbc98/opcodes-v98.json');

function resolveXapk(envVar, filename) {
  const candidates = [
    process.env[envVar],
    path.join(PROJECT_ROOT, 'inputs/android', filename),
    path.join('/Volumes/ORICO/grokbot/inputs/android', filename),
    path.join(process.env.HOME || '', '.cache/rokbot-inputs', filename),
  ];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

const OFFICIAL_XAPKS = [
  { label: '1.26.0 (3212)', xapk: resolveXapk('ROKBOT_ANDROID_TEST_XAPK', 'grok-bot-1.26.0.xapk') },
  { label: '1.27.0 (3283)', xapk: resolveXapk('ROKBOT_ANDROID_TEST_XAPK_127', 'grok-bot-1.27.0.xapk') },
];

// A. Interceptor, DEX, and overlay retirement checks
test('All 4 OkHttp interceptors route https://rokbot.local/bot/* via BotProfileCardBridge', () => {
  for (const name of [
    'R8OkHttpInterceptor.java',
    'R8OkHttpInterceptor126.java',
    'R8OkHttpInterceptor127.java',
    'NetworkInterceptor.java',
  ]) {
    const src = fs.readFileSync(path.join(SRC, name), 'utf8');
    assert.match(src, /BotProfileCardBridge\.isBridgeRequest\(/, `${name} checks BotProfileCardBridge.isBridgeRequest`);
    assert.match(src, /BotProfileCardBridge\.handleHttpRequest\(/, `${name} delegates to BotProfileCardBridge.handleHttpRequest`);
  }

  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  for (const marker of ['BotProfileCardBridge', '/bot/profile', '/bot/action']) {
    assert.ok(dex.includes(Buffer.from(marker)), `classes2.dex contains ${marker}`);
  }
  for (const removed of ['formatConnectionDetail', 'isHealthySnapshot', 'hasActiveTunnelSnapshot']) {
    assert.ok(!dex.includes(Buffer.from(removed)), `classes2.dex does not contain removed ${removed}`);
  }

  const bridgeSrc = fs.readFileSync(path.join(SRC, 'BotProfileCardBridge.java'), 'utf8');
  assert.ok(!bridgeSrc.includes('ACTION_CONNECTION'), 'BotProfileCardBridge removed ACTION_CONNECTION');
  assert.ok(!bridgeSrc.includes('连接与配对'), 'BotProfileCardBridge removed 连接与配对 row');

  const tailcatSrc = fs.readFileSync(path.join(SRC, 'TailcatManager.java'), 'utf8');
  assert.ok(!tailcatSrc.includes('isHealthySnapshot'), 'TailcatManager reverted isHealthySnapshot');
  assert.ok(!tailcatSrc.includes('hasActiveTunnelSnapshot'), 'TailcatManager reverted hasActiveTunnelSnapshot');

  const manifest = JSON.parse(fs.readFileSync(path.join(NATIVE_ROOT, 'recipes/manifest.json'), 'utf8'));
  const dexSha = crypto.createHash('sha256').update(dex).digest('hex');
  assert.equal(manifest.companionDexSha256, dexSha, 'manifest.json companionDexSha256 matches classes2.dex');

  const boot = fs.readFileSync(path.join(SRC, 'RokBotBootstrap.java'), 'utf8');
  assert.ok(!boot.includes('BotProfileModelOverlay.onReactResumed'), 'duplicate bottom BotProfileModelOverlay retired');
  assert.ok(boot.includes('getActiveActivity()'), 'RokBotBootstrap exposes getActiveActivity()');
  assert.ok(boot.includes('hasUsageSubtitleInRow'), 'RokBotBootstrap skips Usage tap hijack when row has subtitle');

  const models = fs.readFileSync(path.join(SRC, 'ModelsActivity.java'), 'utf8');
  assert.ok(models.includes('BotProfileCardBridge.invalidateCache()'), 'ModelsActivity invalidates card cache on save');

  const usage = fs.readFileSync(path.join(SRC, 'UsageActivity.java'), 'utf8');
  assert.ok(usage.includes('EXTRA_AGENT_ID'), 'UsageActivity accepts EXTRA_AGENT_ID');
});

// B. HBC disassembly & HbcVm execution on BOTH 1.26.0 and 1.27.0 patched bundles
function decodeAllOpcodes(buf, fn, opById) {
  const OPERAND_WIDTH = { Reg8: 1, Reg32: 4, UInt8: 1, UInt16: 2, UInt32: 4, Addr8: 1, Addr32: 4, Imm32: 4, Double: 8 };
  const out = [];
  let pos = fn.offset;
  const end = fn.offset + fn.bytecodeSize;
  while (pos < end) {
    const op = opById[buf[pos]];
    assert.ok(op, `fn[${fn.index}] unknown opcode ${buf[pos]} at +${pos - fn.offset}`);
    const step = 1 + op.operands.reduce((s, t) => s + OPERAND_WIDTH[t], 0);
    out.push({ rel: pos - fn.offset, name: op.name });
    pos += step;
  }
  assert.equal(pos, end, `fn[${fn.index}] bytecode decoded cleanly to exact end`);
  return out;
}

for (const { label, xapk } of OFFICIAL_XAPKS) {
  test(
    `HBC disassembly & HbcVm execution of Bot Profile Card on ${label}`,
    { skip: !xapk && `Official ${label} XAPK not found` },
    async () => {
      const xz = readZip(fs.readFileSync(xapk));
      const base = readZip(entryBytes(xz.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
      const origBuf = entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));

      const { anchors } = discoverHbcAnchors(origBuf);
      assert.ok(anchors.profileSuggestionsSection.index > 0);
      assert.ok(anchors.pssEffectFn.index > 0);
      assert.ok(anchors.pssWorkerFn.index > 0);
      assert.ok(anchors.pssOnPressFn.index > 0);
      assert.ok(anchors.reactModuleId > 0);
      assert.ok(anchors.rnModuleId > 0);

      const patched = patchHermesBundleSafely(origBuf, {
        host: 'http://127.0.0.1:18080',
        token: 'tok-card',
      });
      assert.equal(patched.patched, true);
      assert.equal(patched.mode, 'bytepatch-hbc-synthesized');

      // Disassemble & verify GC register classes and file bounds
      const opRaw = JSON.parse(fs.readFileSync(OPCODES_JSON_PATH, 'utf8'));
      const opById = Object.keys(opRaw).map((name, id) => ({ id, name, operands: opRaw[name] }));
      const hbcPatched = parseHbcV98(patched.buffer);
      const footerOff = patched.buffer.length - 20;
      for (const anchorFn of [
        anchors.profileSuggestionsSection,
        anchors.pssEffectFn,
        anchors.pssWorkerFn,
        anchors.pssOnPressFn,
      ]) {
        const fn = hbcPatched.functions[anchorFn.index];
        assert.equal(fn.overflow, true, `fn[${fn.index}] must use LargeFuncHeader`);
        assert.equal(fn.numberRegCount, 0, `fn[${fn.index}] numberRegCount must be 0`);
        assert.equal(fn.nonPointerRegCount, 0, `fn[${fn.index}] nonPointerRegCount must be 0`);
        assert.ok(fn.offset + fn.bytecodeSize <= footerOff, `fn[${fn.index}] stays strictly before SHA-1 footer`);
        const insns = decodeAllOpcodes(patched.buffer, fn, opById);
        assert.ok(insns.length > 5 && insns[insns.length - 1].name === 'Ret');
      }

      // Execute patched ProfileSuggestionsSection in HbcVm with React / RN / fetch mocks
      let hookStates = [];
      let stateSetterCalls = [];
      let effectCalls = [];
      let appStateListeners = [];
      let removedSubscriptions = 0;
      const fetchCalls = [];
      const pendingResponses = [];

      const ReactMock = {
        useState(init) {
          hookStates.push({ kind: 'useState', init });
          const setter = val => stateSetterCalls.push(val);
          return [currentState, setter];
        },
        useEffect(fn, deps) {
          hookStates.push({ kind: 'useEffect', deps });
          effectCalls.push({ fn, deps });
        },
      };
      const RNMock = {
        AppState: {
          addEventListener(type, cb) {
            assert.equal(type, 'change');
            appStateListeners.push(cb);
            return {
              remove() {
                removedSubscriptions++;
              },
            };
          },
        },
      };

      const makePromiseLike = executor => {
        const p = {
          then(onFulfilled) {
            const val = executor();
            if (val && typeof val.then === 'function') return val.then(onFulfilled);
            return makePromiseLike(() => (typeof onFulfilled === 'function' ? onFulfilled(val) : val));
          },
        };
        return p;
      };

      let nextProfileResponse = {
        ok: true,
        header: '模型与状态',
        rows: [
          { key: 'model', label: '模型', detail: 'Claude Opus 4.5 · 高', action: 'model' },
          { key: 'usage', label: '用量', detail: '今日 1.23 万 tokens · 18 次请求', action: 'usage' },
        ],
      };

      const globalMock = {
        encodeURIComponent,
        JSON,
        Function,
        __r(id) {
          if (id === anchors.reactModuleId) return ReactMock;
          if (id === anchors.rnModuleId) return RNMock;
          throw new Error(`Unexpected module id ${id}`);
        },
        fetch(url, opts) {
          fetchCalls.push({ url, opts });
          if (opts && opts.method === 'POST') {
            return makePromiseLike(() => ({ ok: true }));
          }
          return {
            then(onRes) {
              let deferred;
              pendingResponses.push(payload => {
                const resObj = {
                  json() {
                    return {
                      then(onJson) {
                        deferred = () => onJson(payload);
                        return { then() {} };
                      },
                    };
                  },
                };
                const mid = onRes(resObj);
                if (mid && typeof mid.then === 'function') {
                  // chained promise style
                  mid.then(x => x);
                }
                if (deferred) deferred();
              });
              // Support fetch(url).then(onSettled, noop).then(onSettled, noop)
              return {
                then(onJson) {
                  const lastIdx = pendingResponses.length - 1;
                  pendingResponses[lastIdx] = payload => {
                    const resObj = { json: () => payload };
                    const parsed = onRes(resObj);
                    onJson(parsed);
                  };
                  return { then() {} };
                },
              };
            },
          };
        },
      };

      const vm = new HbcVm(patched.buffer, { global: globalMock });

      // Build module environment matching the owner module of ProfileSuggestionsSection
      const InsetGroup = Symbol('InsetGroup');
      const InsetGroupNavRow = Symbol('InsetGroupNavRow');
      const jsx = (type, props, key) => ({ $$type: 'jsx', type, props, key });
      const jsxs = (type, props, key) => ({ $$type: 'jsxs', type, props, key });
      const parentEnv = { parent: null, slots: [] };
      parentEnv.slots[anchors.pssInsetGroupEnvSlot] = { InsetGroup, InsetGroupNavRow };
      parentEnv.slots[anchors.pssJsxEnvSlot] = { jsx, jsxs };

      let currentState = null;
      const render = props => {
        hookStates = [];
        effectCalls = [];
        return vm.run(anchors.profileSuggestionsSection.index, parentEnv, undefined, [props]);
      };

      // 1. Null props / null agent -> fixed hook order, no fetch, returns null
      assert.equal(render(null), null);
      assert.deepEqual(hookStates.map(h => h.kind), ['useState', 'useEffect']);
      assert.deepEqual(hookStates[1].deps, ['', '']);
      const nullCleanup = effectCalls[0].fn.vm.run(effectCalls[0].fn.index, effectCalls[0].fn.env, undefined, []);
      assert.equal(nullCleanup, undefined);
      assert.equal(fetchCalls.length, 0);

      // 2. Group chat -> fixed hook order, no fetch, returns null
      assert.equal(render({ agent: { id: 'grp-1', name: 'Design', isGroup: true } }), null);
      assert.deepEqual(hookStates.map(h => h.kind), ['useState', 'useEffect']);
      assert.deepEqual(hookStates[1].deps, ['', '']);
      assert.equal(fetchCalls.length, 0);

      // 3. Valid Bot -> triggers GET /bot/profile, updates state, renders InsetGroup + 2 rows
      assert.equal(render({ agent: { id: 'bot-1', name: 'Coder Bot', isGroup: false } }), null);
      assert.deepEqual(hookStates.map(h => h.kind), ['useState', 'useEffect']);
      assert.deepEqual(hookStates[1].deps, ['bot-1', 'Coder Bot']);
      const effClosure = effectCalls[0].fn;
      const cleanup = effClosure.vm.run(effClosure.index, effClosure.env, undefined, []);
      assert.equal(typeof cleanup, 'function');
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, 'https://rokbot.local/bot/profile?agentId=bot-1&agentName=Coder%20Bot');
      assert.equal(appStateListeners.length, 1);

      // Background AppState does not refetch; 'active' does refetch
      appStateListeners[0]('background');
      assert.equal(fetchCalls.length, 1);
      appStateListeners[0]('active');
      assert.equal(fetchCalls.length, 2);

      // Resolve first fetch -> calls setData
      pendingResponses[0](nextProfileResponse);
      assert.equal(stateSetterCalls.length, 1);
      currentState = stateSetterCalls[0];

      // Re-render with populated data
      const tree = render({ agent: { id: 'bot-1', name: 'Coder Bot', isGroup: false } });
      assert.equal(tree.$$type, 'jsxs');
      assert.equal(tree.type, InsetGroup);
      assert.equal(tree.props.header, '模型与状态');
      assert.equal(tree.props.children.length, 2);
      assert.deepEqual(
        tree.props.children.map(c => [c.key, c.props.label, c.props.detail, c.props.detailNumberOfLines]),
        [
          ['model', '模型', 'Claude Opus 4.5 · 高', 2],
          ['usage', '用量', '今日 1.23 万 tokens · 18 次请求', 2],
        ]
      );

      // 4. Tap each row's onPress -> POST /bot/action
      const beforeActionCount = fetchCalls.length;
      for (const child of tree.props.children) {
        child.props.onPress();
      }
      const actionPosts = fetchCalls.slice(beforeActionCount);
      assert.equal(actionPosts.length, 2);
      assert.deepEqual(
        actionPosts.map(c => ({ url: c.url, method: c.opts.method, body: JSON.parse(c.opts.body) })),
        [
          { url: 'https://rokbot.local/bot/action', method: 'POST', body: { action: 'model', agentId: 'bot-1', agentName: 'Coder Bot' } },
          { url: 'https://rokbot.local/bot/action', method: 'POST', body: { action: 'usage', agentId: 'bot-1', agentName: 'Coder Bot' } },
        ]
      );

      // 5. Cleanup cancels in-flight responses and unsubscribes AppState
      cleanup();
      assert.equal(removedSubscriptions, 1);
      const setterCountBeforeLateResolve = stateSetterCalls.length;
      pendingResponses[1](nextProfileResponse);
      assert.equal(stateSetterCalls.length, setterCountBeforeLateResolve, 'cancelled guard prevents late setData');
      appStateListeners[0]('active');
      assert.equal(fetchCalls.length, beforeActionCount + 2, 'cancelled guard stops subsequent fetches');
    }
  );
}

// C. Plain-JVM unit tests for BotProfileCardBridge using real org.json shim
const ORG_JSON_SHIM = {
  'org/json/JSONObject.java': `package org.json;
import java.util.*;
public class JSONObject {
  public static final Object NULL = new Object() { @Override public String toString() { return "null"; } };
  final Map<String, Object> map;
  public JSONObject() { this.map = new LinkedHashMap<>(); }
  public JSONObject(String json) { this(asMap(Mini.parse(json))); }
  @SuppressWarnings("unchecked") static Map<String, Object> asMap(Object o) {
    if (!(o instanceof Map)) throw new RuntimeException("not an object");
    return (Map<String, Object>) o;
  }
  JSONObject(Map<String, Object> m) { this.map = m; }
  public boolean has(String k) { return map.containsKey(k); }
  public boolean isNull(String k) { Object v = map.get(k); return v == null || v == NULL; }
  public Object opt(String k) { Object v = map.get(k); if (v instanceof Map) return new JSONObject((Map) v); if (v instanceof List) return new JSONArray((List) v); return v; }
  public Object remove(String k) { return map.remove(k); }
  public JSONObject put(String k, Object v) {
    if (v instanceof JSONObject) map.put(k, ((JSONObject) v).map);
    else if (v instanceof JSONArray) map.put(k, ((JSONArray) v).list);
    else map.put(k, v == null ? NULL : v);
    return this;
  }
  public JSONObject put(String k, boolean v) { map.put(k, Boolean.valueOf(v)); return this; }
  public JSONObject put(String k, int v) { map.put(k, Integer.valueOf(v)); return this; }
  public JSONObject put(String k, long v) { map.put(k, Long.valueOf(v)); return this; }
  public JSONObject put(String k, double v) { map.put(k, Double.valueOf(v)); return this; }
  public String getString(String k) { Object v = map.get(k); if (v == null || v == NULL) throw new RuntimeException("missing " + k); return String.valueOf(v); }
  public int getInt(String k) { return optInt(k, 0); }
  public long getLong(String k) { return optLong(k, 0L); }
  public boolean getBoolean(String k) { return optBoolean(k, false); }
  @SuppressWarnings("unchecked") public JSONObject getJSONObject(String k) { Object v = map.get(k); if (!(v instanceof Map)) throw new RuntimeException("not object " + k); return new JSONObject((Map<String, Object>) v); }
  @SuppressWarnings("unchecked") public JSONArray getJSONArray(String k) { Object v = map.get(k); if (!(v instanceof List)) throw new RuntimeException("not array " + k); return new JSONArray((List<Object>) v); }
  public String optString(String k) { return optString(k, ""); }
  public String optString(String k, String d) { Object v = map.get(k); return v == null || v == NULL ? d : String.valueOf(v); }
  public long optLong(String k) { return optLong(k, 0L); }
  public long optLong(String k, long d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }
  public int optInt(String k) { return optInt(k, 0); }
  public int optInt(String k, int d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).intValue() : d; }
  public double optDouble(String k) { return optDouble(k, Double.NaN); }
  public double optDouble(String k, double d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).doubleValue() : d; }
  public boolean optBoolean(String k) { return optBoolean(k, false); }
  public boolean optBoolean(String k, boolean d) { Object v = map.get(k); return v instanceof Boolean ? (Boolean) v : d; }
  @SuppressWarnings("unchecked") public JSONObject optJSONObject(String k) { Object v = map.get(k); return v instanceof Map ? new JSONObject((Map<String, Object>) v) : null; }
  @SuppressWarnings("unchecked") public JSONArray optJSONArray(String k) { Object v = map.get(k); return v instanceof List ? new JSONArray((List<Object>) v) : null; }
  public Iterator<String> keys() { return map.keySet().iterator(); }
  public int length() { return map.size(); }
  public JSONArray names() { return map.isEmpty() ? null : new JSONArray(new ArrayList<>(map.keySet())); }
  @Override public String toString() { return Mini.stringify(map); }
}`,
  'org/json/JSONArray.java': `package org.json;
import java.util.*;
public class JSONArray {
  final List<Object> list;
  public JSONArray() { this.list = new ArrayList<>(); }
  public JSONArray(String json) { this(asList(Mini.parse(json))); }
  public JSONArray(Collection<?> c) { this.list = new ArrayList<>(c); }
  @SuppressWarnings("unchecked") static List<Object> asList(Object o) {
    if (!(o instanceof List)) throw new RuntimeException("not an array");
    return (List<Object>) o;
  }
  JSONArray(List<Object> l) { this.list = l; }
  public int length() { return list.size(); }
  public boolean isNull(int i) { Object v = opt(i); return v == null || v == JSONObject.NULL; }
  public Object remove(int i) { return i >= 0 && i < list.size() ? list.remove(i) : null; }
  public JSONArray put(Object v) {
    if (v instanceof JSONObject) list.add(((JSONObject) v).map);
    else if (v instanceof JSONArray) list.add(((JSONArray) v).list);
    else list.add(v == null ? JSONObject.NULL : v);
    return this;
  }
  public JSONArray put(int v) { list.add(Integer.valueOf(v)); return this; }
  public JSONArray put(long v) { list.add(Long.valueOf(v)); return this; }
  public JSONArray put(boolean v) { list.add(Boolean.valueOf(v)); return this; }
  public Object opt(int i) { return i >= 0 && i < list.size() ? list.get(i) : null; }
  public String getString(int i) { Object v = opt(i); if (v == null || v == JSONObject.NULL) throw new RuntimeException("missing " + i); return String.valueOf(v); }
  @SuppressWarnings("unchecked") public JSONObject getJSONObject(int i) { Object v = opt(i); if (!(v instanceof Map)) throw new RuntimeException("not object " + i); return new JSONObject((Map<String, Object>) v); }
  public String optString(int i) { return optString(i, ""); }
  public String optString(int i, String d) { Object v = opt(i); return v == null || v == JSONObject.NULL ? d : String.valueOf(v); }
  public int optInt(int i) { return optInt(i, 0); }
  public int optInt(int i, int d) { Object v = opt(i); return v instanceof Number ? ((Number) v).intValue() : d; }
  public long optLong(int i) { return optLong(i, 0L); }
  public long optLong(int i, long d) { Object v = opt(i); return v instanceof Number ? ((Number) v).longValue() : d; }
  public boolean optBoolean(int i) { return optBoolean(i, false); }
  public boolean optBoolean(int i, boolean d) { Object v = opt(i); return v instanceof Boolean ? (Boolean) v : d; }
  @SuppressWarnings("unchecked") public JSONObject optJSONObject(int i) { Object v = opt(i); return v instanceof Map ? new JSONObject((Map<String, Object>) v) : null; }
  @Override public String toString() { return Mini.stringify(list); }
}`,
  'org/json/Mini.java': `package org.json;
import java.util.*;
final class Mini {
  final String s; int i;
  Mini(String s) { this.s = s; }
  static Object parse(String s) { return new Mini(s).val(); }
  void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
  Object val() {
    ws(); char c = s.charAt(i);
    if (c == '{') { i++; Map<String, Object> m = new LinkedHashMap<>(); ws(); if (s.charAt(i) == '}') { i++; return m; }
      while (true) { ws(); String k = str(); ws(); i++; m.put(k, val()); ws(); if (s.charAt(i++) == '}') return m; } }
    if (c == '[') { i++; List<Object> l = new ArrayList<>(); ws(); if (s.charAt(i) == ']') { i++; return l; }
      while (true) { l.add(val()); ws(); if (s.charAt(i++) == ']') return l; } }
    if (c == '"') return str();
    if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
    if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
    if (s.startsWith("null", i)) { i += 4; return JSONObject.NULL; }
    int start = i; while (i < s.length() && "0123456789.-+eE".indexOf(s.charAt(i)) >= 0) i++;
    String n = s.substring(start, i);
    return n.matches("-?\\\\d+") ? (Object) Long.parseLong(n) : (Object) Double.parseDouble(n);
  }
  String str() {
    i++; StringBuilder b = new StringBuilder();
    while (true) { char c = s.charAt(i++); if (c == '"') return b.toString();
      if (c == '\\\\') { char e = s.charAt(i++); if (e == 'u') { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
        else b.append(e == 'n' ? '\\n' : e == 't' ? '\\t' : e == 'r' ? '\\r' : e); }
      else b.append(c); }
  }
  static String stringify(Object v) {
    if (v == null || v == JSONObject.NULL) return "null";
    if (v instanceof Boolean || v instanceof Number) return v.toString();
    if (v instanceof JSONObject) return v.toString();
    if (v instanceof JSONArray) return v.toString();
    if (v instanceof Map) {
      StringBuilder sb = new StringBuilder("{");
      boolean first = true;
      for (Object entryObj : ((Map<?, ?>) v).entrySet()) {
        Map.Entry<?, ?> e = (Map.Entry<?, ?>) entryObj;
        if (!first) sb.append(',');
        first = false;
        sb.append(quote(String.valueOf(e.getKey()))).append(':').append(stringify(e.getValue()));
      }
      return sb.append('}').toString();
    }
    if (v instanceof List) {
      StringBuilder sb = new StringBuilder("[");
      boolean first = true;
      for (Object item : (List<?>) v) {
        if (!first) sb.append(',');
        first = false;
        sb.append(stringify(item));
      }
      return sb.append(']').toString();
    }
    return quote(String.valueOf(v));
  }
  static String quote(String str) {
    StringBuilder sb = new StringBuilder("\\"");
    for (int k = 0; k < str.length(); k++) {
      char c = str.charAt(k);
      if (c == '\\\\' || c == '"') sb.append('\\\\').append(c);
      else if (c == '\\n') sb.append("\\\\n");
      else if (c == '\\r') sb.append("\\\\r");
      else if (c == '\\t') sb.append("\\\\t");
      else sb.append(c);
    }
    return sb.append('"').toString();
  }
}`,
};

test('BotProfileCardBridge JVM unit tests: default/dedicated model, 403/404 fallbacks, 2-row payload, actions, group guard', (t) => {
  const sdkRoot = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk'), '/Users/lianqishi/Library/Android/sdk']
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdkRoot || !javac) return t.skip('Android SDK (android-36) and a JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdkRoot, 'platforms/android-36/android.jar');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-card-jvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const shimSrc = path.join(tmp, 'shim-src');
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(shimSrc);
  fs.mkdirSync(classes);
  const shimFiles = [];
  for (const [rel, body] of Object.entries(ORG_JSON_SHIM)) {
    const out = path.join(shimSrc, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    shimFiles.push(out);
  }
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-d', classes, ...shimFiles], { stdio: 'pipe' });

  const companionFiles = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.java')) companionFiles.push(full);
    }
  };
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));

  const harness = path.join(tmp, 'BotProfileCardHarness.java');
  fs.writeFileSync(harness, `package dev.rokbot.nativeapp;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.Map;

public class BotProfileCardHarness {
  static void eq(Object actual, Object expected, String label) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(label + ": expected <" + expected + "> got <" + actual + ">");
    }
  }
  static void ok(boolean cond, String label) {
    if (!cond) throw new AssertionError(label);
  }
  public static void main(String[] args) throws Exception {
    // 1. Bridge URL matching
    ok(BotProfileCardBridge.isBridgeRequest("https", "rokbot.local", "/bot/profile"), "profile match");
    ok(BotProfileCardBridge.isBridgeRequest("HTTPS", "ROKBOT.LOCAL", "/bot/action"), "action match case-insensitive");
    ok(!BotProfileCardBridge.isBridgeRequest("http", "rokbot.local", "/bot/profile"), "reject http");
    ok(!BotProfileCardBridge.isBridgeRequest("https", "rokbot.local", "/other"), "reject other path");

    // 2. Default model vs dedicated botRoutes[agentId]
    String modelPayload = "{"
      + "\\"ok\\":true,"
      + "\\"config\\":{"
      + "  \\"profiles\\":["
      + "    {\\"id\\":\\"p-def\\",\\"name\\":\\"GPT-5.2\\",\\"model\\":\\"gpt-5.2\\"},"
      + "    {\\"id\\":\\"p-bot\\",\\"name\\":\\"Claude Opus 4.5\\",\\"model\\":\\"claude-opus-4-5\\"},"
      + "    {\\"id\\":\\"p-plain\\",\\"name\\":\\"\\",\\"model\\":\\"gemini-2.5-pro\\"}"
      + "  ],"
      + "  \\"defaultRoute\\":{\\"profileId\\":\\"p-def\\",\\"effort\\":\\"medium\\"},"
      + "  \\"botRoutes\\":{"
      + "    \\"bot-opus\\":{\\"profileId\\":\\"p-bot\\",\\"effort\\":\\"high\\"},"
      + "    \\"bot-plain\\":{\\"profileId\\":\\"p-plain\\",\\"effort\\":\\"default\\"}"
      + "  }"
      + "}}";
    JSONObject cfg = new JSONObject(modelPayload);
    eq(BotProfileCardBridge.formatModelDetail(cfg, "bot-default", 0, true), "跟随默认模型（GPT-5.2 · 中）", "default zh");
    eq(BotProfileCardBridge.formatModelDetail(cfg, "bot-default", 0, false), "Follow default (GPT-5.2 · medium)", "default en");
    eq(BotProfileCardBridge.formatModelDetail(cfg, "bot-opus", 0, true), "Claude Opus 4.5 · 高", "dedicated zh");
    eq(BotProfileCardBridge.formatModelDetail(cfg, "bot-opus", 0, false), "Claude Opus 4.5 · high", "dedicated en");
    eq(BotProfileCardBridge.formatModelDetail(cfg, "bot-plain", 0, true), "gemini-2.5-pro", "dedicated default effort");

    // 3. 403 guest degradation + canConfigureModel:false degradation
    eq(BotProfileCardBridge.formatModelDetail(null, "bot-1", 403, true), "需管理员权限查看", "403 zh");
    eq(BotProfileCardBridge.formatModelDetail(null, "bot-1", 403, false), "Admin permission required", "403 en");
    JSONObject guestCfg = new JSONObject("{\\"ok\\":true,\\"canConfigureModel\\":false}");
    eq(BotProfileCardBridge.formatModelDetail(guestCfg, "bot-1", 0, true), "需管理员权限查看", "canConfigureModel false zh");

    // 4. Usage formatting & 404 degradation
    JSONObject usageOk = new JSONObject("{\\"totals\\":{\\"total\\":12345,\\"requests\\":18}}");
    eq(BotProfileCardBridge.formatUsageDetail(usageOk, 0, true), "今日 1.23 万 tokens · 18 次请求", "usage zh");
    eq(BotProfileCardBridge.formatUsageDetail(usageOk, 0, false), "Today 12.3K tokens · 18 requests", "usage en");
    eq(BotProfileCardBridge.formatUsageDetail(null, 404, true), "今日用量暂不可用（需升级 Host）", "usage 404 zh");
    eq(BotProfileCardBridge.formatUsageDetail(null, 404, false), "Today's usage unavailable (update Host)", "usage 404 en");

    // 5. Action parsing & routing (connection removed)
    BotProfileCardBridge.ActionRequest req = BotProfileCardBridge.parseActionRequest(
      "{\\"action\\":\\"usage\\",\\"agentId\\":\\"bot-opus\\",\\"agentName\\":\\"Opus\\"}".getBytes(StandardCharsets.UTF_8));
    eq(req.action, "usage", "parsed action");
    eq(req.agentId, "bot-opus", "parsed agentId");
    eq(BotProfileCardBridge.resolveActionTarget("model"), "ModelsActivity", "route model");
    eq(BotProfileCardBridge.resolveActionTarget("connection"), null, "reject removed connection action");
    eq(BotProfileCardBridge.resolveActionTarget("usage"), "UsageActivity", "route usage");
    eq(BotProfileCardBridge.resolveActionTarget("unknown"), null, "reject unknown action");
    BotProfileCardBridge.BridgeResponse connAct = BotProfileCardBridge.handleHttpRequest(
      null, "POST", "/bot/action", "https://rokbot.local/bot/action",
      "{\\"action\\":\\"connection\\"}".getBytes(StandardCharsets.UTF_8));
    eq(connAct.statusCode, 400, "connection action returns 400");
    BotProfileCardBridge.BridgeResponse badAct = BotProfileCardBridge.handleHttpRequest(
      null, "POST", "/bot/action", "https://rokbot.local/bot/action",
      "{\\"action\\":\\"bad\\"}".getBytes(StandardCharsets.UTF_8));
    eq(badAct.statusCode, 400, "bad action returns 400");

    // 6. Group / empty agentId fallback
    BotProfileCardBridge.BridgeResponse groupRes = BotProfileCardBridge.handleHttpRequest(
      null, "GET", "/bot/profile", "https://rokbot.local/bot/profile?agentId=grp-1&isGroup=1", null);
    eq(groupRes.statusCode, 200, "group status 200");
    eq(new JSONObject(groupRes.jsonBody).optBoolean("ok", true), false, "group returns ok=false");
    BotProfileCardBridge.BridgeResponse emptyRes = BotProfileCardBridge.handleHttpRequest(
      null, "GET", "/bot/profile", "https://rokbot.local/bot/profile?agentId=", null);
    eq(new JSONObject(emptyRes.jsonBody).optBoolean("ok", true), false, "empty agentId returns ok=false");

    // 7. Payload structure (2 rows: model + usage)
    JSONObject payload = BotProfileCardBridge.buildProfilePayload("m", "u", true);
    eq(payload.optString("header"), "模型与状态", "payload header zh");
    JSONArray rows = payload.optJSONArray("rows");
    eq(rows.length(), 2, "payload has 2 rows");
    eq(rows.optJSONObject(0).optString("key"), "model", "row 0 key");
    eq(rows.optJSONObject(0).optString("label"), "模型", "row 0 label");
    eq(rows.optJSONObject(0).optString("action"), "model", "row 0 action");
    eq(rows.optJSONObject(1).optString("key"), "usage", "row 1 key");
    eq(rows.optJSONObject(1).optString("label"), "用量", "row 1 label");
    eq(rows.optJSONObject(1).optString("action"), "usage", "row 1 action");

    JSONObject payloadEn = BotProfileCardBridge.buildProfilePayload("m", "u", false);
    eq(payloadEn.optString("header"), "Model & Status", "payload header en");
    JSONArray rowsEn = payloadEn.optJSONArray("rows");
    eq(rowsEn.length(), 2, "en payload has 2 rows");
    eq(rowsEn.optJSONObject(0).optString("label"), "Model", "en row 0 label");
    eq(rowsEn.optJSONObject(1).optString("label"), "Usage", "en row 1 label");

    System.out.println("BOT_PROFILE_CARD_JVM_OK");
  }
}
`);

  cp.execFileSync(
    javac,
    ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', `${classes}:${androidJar}`, '-d', classes, ...companionFiles, harness],
    { stdio: 'pipe' }
  );
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'dev.rokbot.nativeapp.BotProfileCardHarness'], { encoding: 'utf8' });
  assert.match(out, /BOT_PROFILE_CARD_JVM_OK/);
});
