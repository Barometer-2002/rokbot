import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  EAGER_SPLIT_CUTS,
  parseEsmModule,
  partitionEagerModule,
  rewriteHtmlPreloads,
  scanReferences,
  splitTopLevelStatements,
  splitWebRenderer,
  verifyRendererLinks,
} from '../patchers/split-eager.mjs';

test('splitTopLevelStatements handles comments, regexes, nested templates, destructuring, and try/catch boundaries', () => {
  const src = [
    '// leading comment',
    'import{a as x,b}from"./dep.js";',
    'var{u,v:w}=fn(/a\\/b{1}/g,`hi ${`nested ${x}`}`),z=1/2;',
    'var[first,second]=pair;',
    'try{setup()}catch{}function afterTry(p){return p+w}',
    'export function publicHelper(){return z}',
    'export{x as outX};',
  ].join('\n');

  const stmts = splitTopLevelStatements(src);
  assert.equal(stmts.length, 7);
  assert.ok(stmts[0].startsWith('import{'));
  assert.ok(stmts[1].startsWith('var{u,v:w}'));
  assert.ok(stmts[2].startsWith('var[first,second]'));
  assert.ok(stmts[3].startsWith('try{setup()}catch{}'));
  assert.ok(stmts[4].startsWith('function afterTry'));
  assert.ok(stmts[5].startsWith('export function publicHelper'));
  assert.ok(stmts[6].startsWith('export{x as outX}'));

  const parsed = parseEsmModule(src);
  assert.equal(parsed.imports.length, 1);
  assert.deepEqual(parsed.imports[0].specifiers.map(s => s.local), ['x', 'b']);
  const names = parsed.nodes.flatMap(n => n.names);
  assert.deepEqual(names, ['u', 'w', 'z', 'first', 'second', 'afterTry']);
});

test('scanReferences distinguishes reads, writes, property accesses, and local shadows', () => {
  const code = 'function f(p){let local=0;local+=1;obj.prop=9;globalCount++;other={prop:globalRead};return p+local}';
  const { refs, writes } = scanReferences(code, new Set(['p', 'local']));
  assert.equal(refs.has('local'), false);
  assert.equal(refs.has('p'), false);
  assert.equal(refs.has('prop'), false);
  assert.equal(writes.has('local'), false);
  assert.equal(writes.has('prop'), false);
  assert.equal(refs.has('globalCount'), true);
  assert.equal(writes.has('globalCount'), true);
  assert.equal(refs.has('globalRead'), true);
  assert.equal(writes.has('globalRead'), false);
});

test('partitionEagerModule retains contextual keyword bindings (e.g. `of`) and `.catch(fn)` callbacks', () => {
  const src = [
    'function of(){return 42}',
    'function onErr(e){return e}',
    'function entryFn(p){p&&p.catch(onErr);return of()}',
    'function unusedLazy(){return "unused"}',
    'export{entryFn,unusedLazy};',
  ].join('\n');
  const parsed = parseEsmModule(src);
  const part = partitionEagerModule(parsed, { entryImportedNames: new Set(['entryFn']) });
  assert.equal(part.coreDefinedNames.has('of'), true);
  assert.equal(part.coreDefinedNames.has('onErr'), true);
  assert.equal(part.coreDefinedNames.has('unusedLazy'), false);
});

test('partitionEagerModule pulls deferred mutations of core bindings into core and preserves ESM singletons', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rokbot-split-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const assets = path.join(dir, 'renderer/assets');
  await mkdir(assets, { recursive: true });

  // Large filler in lazy-only section so savings exceed MIN_SPLIT_SAVINGS_BYTES (8 KB).
  const filler = JSON.stringify('x'.repeat(12000));
  const eagerCommon = [
    'var sharedRegistry=new Set();',
    `var lazyCatalog=${filler};`,
    'function getShared(){return sharedRegistry}',
    'function getLazyCatalog(){return lazyCatalog}',
    'export{getShared as a,getLazyCatalog as b};',
  ].join('\n');

  const eagerApp = [
    'import{a as getShared}from"./index.eager-common-ABC12345.js";',
    'let mutableCounter=0;',
    'function coreBoot(){getShared().add("boot");return mutableCounter}',
    'function deferredMutator(){mutableCounter+=1}',
    `function lazyOnlyPage(){const pad=${filler};return{pad,shared:getShared()}}`,
    'export{coreBoot as boot,deferredMutator as bump,lazyOnlyPage as page};',
  ].join('\n');

  const entry = [
    'import{boot}from"./index.eager-app-XYZ98765.js";',
    'globalThis.__testBootResult=boot();',
  ].join('\n');

  const lazyChunk = [
    'import{bump,page}from"./index.eager-app-XYZ98765.js";',
    'import{a as getShared}from"./index.eager-common-ABC12345.js";',
    'export function runLazy(){bump();const p=page();return{sameSingleton:p.shared===getShared(),len:p.pad.length};}',
  ].join('\n');

  const html = [
    '<!doctype html><html><head>',
    '<script type="module" crossorigin src="./assets/index-ENTRY123.js"></script>',
    '<link rel="modulepreload" crossorigin href="./assets/index.eager-common-ABC12345.js">',
    '<link rel="modulepreload" crossorigin href="./assets/index.eager-app-XYZ98765.js">',
    '<link rel="modulepreload" crossorigin href="./assets/chunk-prompt-editor-AAA11111.js">',
    '</head><body><div id="root"></div></body></html>',
  ].join('\n');

  await writeFile(path.join(assets, 'index.eager-common-ABC12345.js'), eagerCommon);
  await writeFile(path.join(assets, 'index.eager-app-XYZ98765.js'), eagerApp);
  await writeFile(path.join(assets, 'index-ENTRY123.js'), entry);
  await writeFile(path.join(assets, 'chunk-lazy-111.js'), lazyChunk);
  await writeFile(path.join(dir, 'renderer/index.html'), html);

  const result = await splitWebRenderer(path.join(dir, 'renderer'), 'unknown-version');
  assert.equal(result.splitFiles, 2);
  assert.ok(result.savedBytes > 20000);

  const nextHtml = await readFile(path.join(dir, 'renderer/index.html'), 'utf8');
  assert.ok(!nextHtml.includes('chunk-prompt-editor-'));
  assert.ok(!nextHtml.includes('index.eager-app-XYZ98765.js'));
  assert.ok(!nextHtml.includes('index.eager-common-ABC12345.js'));
  assert.match(nextHtml, /index\.eager-app-core-[0-9a-f]{8}\.js/);
  assert.match(nextHtml, /index\.eager-common-core-[0-9a-f]{8}\.js/);

  // Execute the split ESM graph directly in Node!
  execFileSync('node', ['--check', path.join(assets, 'index-ENTRY123.js')]);
  await import(pathToFileURL(path.join(assets, 'index-ENTRY123.js')).href);
  assert.equal(globalThis.__testBootResult, 0);
  delete globalThis.__testBootResult;

  // Verify deferredMutator (which mutated `mutableCounter` in core) works without throwing TypeError: Assignment to constant variable,
  // AND singleton identity (`p.shared === getShared()`) holds across core and deferred modules!
  const lazyMod = await import(pathToFileURL(path.join(assets, 'chunk-lazy-111.js')).href);
  const lazyRes = lazyMod.runLazy();
  assert.equal(lazyRes.sameSingleton, true);
  assert.equal(lazyRes.len, 12000);
});

test('guarded lazy-component, gated-component, async-fn, and noop-preload wrappers defer loading until opened', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rokbot-split-cuts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const assets = path.join(dir, 'renderer/assets');
  await mkdir(assets, { recursive: true });

  const filler = JSON.stringify('z'.repeat(12000));
  const stubReact = [
    'export function lazy(loader){let loaded=null;const C=(props)=>{if(!loaded)throw loader().then(m=>{loaded=m.default});return loaded(props)};C.__isLazy=!0;return C}',
    'export function Suspense({children}){return children}',
    'export function useState(init){return[typeof init==="function"?init():init,()=>{}]}',
    'export function useEffect(){}',
    'export function jsx(type,props){return typeof type==="function"?type(props):{type,props}}',
  ].join('\n');

  const eagerApp = [
    'import{lazy as l,Suspense as S,useState as uS,useEffect as uE,jsx as J}from"./stub-react.js";',
    'var X={lazy:l,Suspense:S,useState:uS,useEffect:uE},Z={jsx:J};',
    'function coreApp(open){return open?Z.jsx(MyModal,{ok:1}):Z.jsx(MyGated,{pane:{isOpen:!1}})}',
    `function MyModal(p){const d=${filler};return{modal:p.ok,len:d.length}}`,
    `function MyGated(p){const d=${filler};return{gated:p.pane.isOpen,len:d.length}}`,
    `async function MyAsync(v){const d=${filler};return v+":"+d.length}`,
    'function secondaryPreload(){return Promise.resolve("preloaded")}',
    'export{coreApp,secondaryPreload};',
  ].join('\n');

  const entry = [
    'import{coreApp,secondaryPreload}from"./index.eager-app-TST00001.js";',
    'export{coreApp,secondaryPreload};',
  ].join('\n');

  await writeFile(path.join(assets, 'stub-react.js'), stubReact);
  await writeFile(path.join(assets, 'index.eager-app-TST00001.js'), eagerApp);
  await writeFile(path.join(assets, 'index-TST00001.js'), entry);
  await writeFile(path.join(dir, 'renderer/index.html'), '<script type="module" crossorigin src="./assets/index-TST00001.js"></script><link rel="modulepreload" crossorigin href="./assets/index.eager-app-TST00001.js">');

  // Temporarily register a test version cut spec on EAGER_SPLIT_CUTS
  EAGER_SPLIT_CUTS['test-cuts'] = {
    reactId: 'X',
    jsxId: 'Z',
    cuts: [
      { name: 'MyModal', kind: 'lazy-component', label: 'modal' },
      { name: 'MyGated', kind: 'gated-component', gateExpr: 'Boolean(e?.pane?.isOpen)', label: 'gated' },
      { name: 'MyAsync', kind: 'async-fn', label: 'async' },
      { name: 'secondaryPreload', kind: 'noop-preload', label: 'preload' },
    ],
  };
  t.after(() => { delete EAGER_SPLIT_CUTS['test-cuts']; });

  const res = await splitWebRenderer(path.join(dir, 'renderer'), 'test-cuts');
  assert.equal(res.splitFiles, 1);

  const entryMod = await import(pathToFileURL(path.join(assets, 'index-TST00001.js')).href);
  // 1. Rendering closed app (open=false) returns null from MyGated without suspending or loading deferred chunk!
  assert.equal(entryMod.coreApp(false), null);
  // 2. Calling noop-preload resolves cleanly without loading deferred chunk.
  assert.equal(await entryMod.secondaryPreload(), undefined);
  // 3. Rendering open modal triggers lazy Suspense promise -> resolves -> renders MyModal from deferred chunk!
  let pendingPromise = null;
  try {
    entryMod.coreApp(true);
  } catch (err) {
    if (err && typeof err.then === 'function') pendingPromise = err;
    else throw err;
  }
  assert.ok(pendingPromise, 'opening MyModal should trigger dynamic import of deferred module');
  await pendingPromise;
  const rendered = entryMod.coreApp(true);
  assert.deepEqual(rendered, { modal: 1, len: 12000 });
});

test('rewriteHtmlPreloads updates split chunk preloads and drops chunk-prompt-editor preload', () => {
  const html = [
    '<link rel="modulepreload" crossorigin href="./assets/chunk-rolldown-runtime-ABC.js">',
    '<link rel="modulepreload" crossorigin href="./assets/index.eager-app-ORIG.js">',
    '<link rel="modulepreload" crossorigin href="./assets/chunk-prompt-editor-XYZ.js">',
  ].join('\n');
  const out = rewriteHtmlPreloads(html, new Map([['index.eager-app-ORIG.js', 'index.eager-app-core-12345678.js']]));
  assert.ok(out.includes('./assets/chunk-rolldown-runtime-ABC.js'));
  assert.ok(out.includes('./assets/index.eager-app-core-12345678.js'));
  assert.ok(!out.includes('index.eager-app-ORIG.js'));
  assert.ok(!out.includes('chunk-prompt-editor-XYZ.js'));
});

test('verifyRendererLinks fails closed on broken exports or core-to-deferred circular imports', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rokbot-verify-links-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'index-a.js'), 'import{missing}from"./index.eager-app-b.js";export{missing};');
  await writeFile(path.join(dir, 'index.eager-app-b.js'), 'export const present=1;');
  await assert.rejects(() => verifyRendererLinks(dir), /does not export "missing"/);

  await writeFile(path.join(dir, 'index.eager-app-core-111.js'), 'import{present}from"./index.eager-app-b.js";export{present};');
  await writeFile(path.join(dir, 'index-a.js'), 'import{present}from"./index.eager-app-core-111.js";export{present};');
  await assert.rejects(() => verifyRendererLinks(dir, new Set(['index.eager-app-b.js'])), /Circular dependency/);
});
