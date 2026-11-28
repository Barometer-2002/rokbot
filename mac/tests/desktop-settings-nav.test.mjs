// Desktop preload wiring and main-process IPC contract for grouped settings navigation,
// Input Suggestions scroll container, and the Bot details page.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '../clients/desktop');

test('bot-profile-loader wires IPC channels for contextIsolated desktop preload', async () => {
  const invoked = [];
  const listeners = new Map();
  let capturedOptions = null;

  const fakeElectron = {
    ipcRenderer: {
      sendSync: channel => {
        if (channel === 'rokbot-local:locale') return 'zh-CN';
        if (channel === 'rokbot-local:viewing-agent-get') return 'bot-99';
        return '';
      },
      invoke: (channel, payload) => {
        invoked.push([channel, payload]);
        return Promise.resolve({ ok: true });
      },
      on: (channel, fn) => { listeners.set(channel, fn); },
    },
  };
  const fakeProfile = {
    installBotProfile: opts => {
      capturedOptions = opts;
      return { setLocale() {}, destroy() {} };
    },
  };

  const origLoad = Module._load;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const loaderPath = require.resolve(path.join(DESKTOP, 'bot-profile-loader.cjs'));
  delete require.cache[loaderPath];

  globalThis.document = { readyState: 'complete' };
  globalThis.window = { top: null };
  globalThis.window.top = globalThis.window;

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === './bot-profile.cjs') return fakeProfile;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    require(loaderPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[loaderPath];
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  }

  assert.ok(capturedOptions, 'installBotProfile was called');
  assert.equal(capturedOptions.locale, 'zh-CN');
  assert.equal(capturedOptions.getViewingAgentId(), 'bot-99');
  listeners.get('rokbot-local:viewing-agent')?.(null, 'bot-100');
  assert.equal(capturedOptions.getViewingAgentId(), 'bot-100');

  await capturedOptions.getAgent('bot-100');
  await capturedOptions.getAutomations('bot-100');
  await capturedOptions.setNotify('bot-100', false);
  await capturedOptions.usage();
  await capturedOptions.modelConfig();
  await capturedOptions.connection();

  assert.deepEqual(invoked, [
    ['rokbot-local:bot-profile-get', { id: 'bot-100' }],
    ['rokbot-local:bot-automations-get', { id: 'bot-100' }],
    ['rokbot-local:bot-notify-set', { id: 'bot-100', isEnabled: false }],
    ['rokbot-local:usage', {}],
    ['rokbot-local:model-get', undefined],
    ['rokbot-local:status', undefined],
  ]);
});

test('desktop main.mjs registers Bot details IPC channels with trusted() guards and existing gateway commands', () => {
  const main = readFileSync(path.join(DESKTOP, 'main.mjs'), 'utf8');
  for (const [channel, command] of [
    ['rokbot-local:bot-profile-get', 'getAgent'],
    ['rokbot-local:bot-automations-get', 'getAgentAutomations'],
    ['rokbot-local:bot-notify-set', 'setAgentNotifyOnUpdates'],
  ]) {
    const at = main.indexOf(`ipcMain.handle('${channel}'`);
    assert.ok(at > 0, `${channel} is registered in main.mjs`);
    const body = main.slice(at, at + 420);
    assert.match(body, /trusted\(event, mainWindow\)/, `${channel} verifies trusted sender`);
    assert.match(body, new RegExp(`gateway\\.command\\('${command}'`), `${channel} reuses existing ${command} gateway command`);
  }
});

function createWhatwgMutationEnv() {
  const observers = [];
  const emitMutation = record => {
    for (const entry of observers) {
      if (!entry.target) continue;
      let cur = record.target;
      let underTarget = false;
      while (cur) {
        if (cur === entry.target) { underTarget = true; break; }
        if (!entry.options.subtree) break;
        cur = cur.parentNode;
      }
      if (!underTarget) continue;
      if (record.type === 'attributes') {
        if (!entry.options.attributes) continue;
        if (Array.isArray(entry.options.attributeFilter) && !entry.options.attributeFilter.includes(record.attributeName)) continue;
      } else if (record.type === 'childList') {
        if (!entry.options.childList) continue;
      }
      entry.queue.push(record);
    }
  };

  class DomClassList {
    constructor(el) { this.el = el; }
    _tokens() {
      const raw = this.el.attributes.get('class') || '';
      return raw.split(/\s+/).filter(Boolean);
    }
    contains(name) { return this._tokens().includes(name); }
    add(...names) {
      const set = new Set(this._tokens());
      for (const name of names) if (name) set.add(name);
      // Per WHATWG DOMTokenList update steps, classList.add always serializes and writes
      // the class attribute even when the token was already present, queuing a MutationRecord.
      this.el.setAttribute('class', [...set].join(' '));
    }
    remove(...names) {
      const hadAttr = this.el.attributes.has('class');
      const next = this._tokens().filter(t => !names.includes(t));
      // Per WHATWG DOMTokenList update steps, if the class attribute exists it is updated.
      if (hadAttr) this.el.setAttribute('class', next.join(' '));
    }
  }

  class DomElement {
    constructor(tagName, ownerDocument) {
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this._textContent = '';
      this.listeners = new Map();
      this.classList = new DomClassList(this);
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get className() { return this.attributes.get('class') || ''; }
    set className(value) { this.setAttribute('class', String(value ?? '')); }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map(c => c.textContent).join('');
    }
    set textContent(value) {
      const removed = this.children.splice(0);
      for (const c of removed) { c.parentElement = null; c.parentNode = null; }
      this._textContent = String(value ?? '');
      if (removed.length > 0) {
        emitMutation({ type: 'childList', target: this, addedNodes: [], removedNodes: removed, attributeName: null });
      }
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    hasAttribute(name) { return this.attributes.has(name); }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      emitMutation({ type: 'attributes', target: this, attributeName: name, addedNodes: [], removedNodes: [] });
    }
    removeAttribute(name) {
      if (!this.attributes.has(name)) return;
      this.attributes.delete(name);
      emitMutation({ type: 'attributes', target: this, attributeName: name, addedNodes: [], removedNodes: [] });
    }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      emitMutation({ type: 'childList', target: this, addedNodes: [child], removedNodes: [], attributeName: null });
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = null;
        child.parentNode = null;
        emitMutation({ type: 'childList', target: this, addedNodes: [], removedNodes: [child], attributeName: null });
      }
      return child;
    }
    remove() { this.parentElement?.removeChild(this); }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      this.listeners.set(type, (this.listeners.get(type) || []).filter(f => f !== fn));
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {}, stopPropagation() {} });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    matches(selector) {
      return String(selector).split(',').some(branch => {
        const s = branch.trim();
        if (!s) return false;
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        const attr = /^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(s);
        if (attr) {
          if (!this.hasAttribute(attr[1])) return false;
          return attr[2] === undefined ? true : this.getAttribute(attr[1]) === attr[2];
        }
        return this.tagName === s.toUpperCase();
      });
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.entry = { target: null, options: {}, queue: [], observer: this };
      observers.push(this.entry);
    }
    observe(target, options = {}) {
      this.entry.target = target;
      this.entry.options = options;
    }
    takeRecords() {
      return this.entry.queue.splice(0);
    }
    disconnect() {
      this.entry.target = null;
      this.entry.queue.length = 0;
    }
  }

  const doc = {
    readyState: 'complete',
    documentElement: null,
    head: null,
    body: null,
    createElement: tag => new DomElement(tag, doc),
    getElementById: id => doc.documentElement.querySelector(`[id="${id}"]`),
    querySelector: sel => doc.documentElement.querySelector(sel),
    querySelectorAll: sel => doc.documentElement.querySelectorAll(sel),
  };
  const html = new DomElement('html', doc);
  const head = new DomElement('head', doc);
  const body = new DomElement('body', doc);
  html.append(head, body);
  doc.documentElement = html;
  doc.head = head;
  doc.body = body;

  function flushMutations(maxIterations = 50) {
    let callbacks = 0;
    while (callbacks < maxIterations) {
      const ready = observers.filter(e => e.queue.length > 0);
      if (ready.length === 0) break;
      for (const entry of ready) {
        const records = entry.queue.splice(0);
        if (records.length > 0) {
          callbacks += 1;
          entry.observer.callback(records, entry.observer);
          if (callbacks >= maxIterations) break;
        }
      }
    }
    return { callbacks, runaway: callbacks >= maxIterations };
  }

  return { doc, MutationObserver: FakeMutationObserver, flushMutations, observers };
}

function mountSettingsLayout(doc) {
  const layout = doc.createElement('div');
  layout.className = 'sand-settings-layout';
  const nav = doc.createElement('nav');
  nav.className = 'sand-settings-nav';
  const makeBtn = (key, text, active = false) => {
    const b = doc.createElement('button');
    b.className = 'sand-settings-nav__item';
    if (active) {
      b.setAttribute('aria-controls', `sand-settings-panel-${key}`);
      b.setAttribute('aria-current', 'page');
      b.setAttribute('data-active', 'true');
    }
    b.textContent = text;
    return b;
  };
  nav.append(makeBtn('general', '通用', true), makeBtn('computer', '电脑'), makeBtn('updates', '更新'));
  const panel = doc.createElement('section');
  panel.className = 'sand-settings-panel';
  const body = doc.createElement('div');
  body.className = 'sand-settings-panel__body';
  const pane = doc.createElement('div');
  pane.className = 'sand-settings-pane';
  const general = doc.createElement('div');
  general.className = 'sand-settings-general';
  for (const [id, heading] of [['sand-setting-theme', '外观'], ['sand-setting-notification', '通知'], ['sand-setting-model', '模型']]) {
    const sec = doc.createElement('section');
    sec.setAttribute('id', id);
    const h3 = doc.createElement('h3');
    h3.textContent = heading;
    sec.appendChild(h3);
    general.appendChild(sec);
  }
  const migrate = doc.createElement('section');
  migrate.setAttribute('data-rokbot-migrate-settings', '1');
  pane.append(general, migrate);
  body.appendChild(pane);
  panel.appendChild(body);
  layout.append(nav, panel);
  doc.body.appendChild(layout);
  return layout;
}

test('settings-nav-loader + settings-nav do not enter a MutationObserver feedback loop on open or close', () => {
  const { doc, MutationObserver: FakeMO, flushMutations, observers } = createWhatwgMutationEnv();
  const fakeElectron = {
    ipcRenderer: { sendSync: () => 'zh-CN', on: () => {} },
  };
  const origLoad = Module._load;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevMO = globalThis.MutationObserver;
  const prevElement = globalThis.Element;
  const loaderPath = require.resolve(path.join(DESKTOP, 'settings-nav-loader.cjs'));
  delete require.cache[loaderPath];

  globalThis.document = doc;
  globalThis.window = { top: null, addEventListener() {} };
  globalThis.window.top = globalThis.window;
  globalThis.MutationObserver = FakeMO;
  globalThis.Element = doc.documentElement.constructor;

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    require(loaderPath);
    const layout = mountSettingsLayout(doc);
    const openResult = flushMutations(50);
    assert.equal(openResult.runaway, false, `opening Settings triggered runaway MutationObserver loop (${openResult.callbacks} callbacks)`);
    assert.ok(openResult.callbacks <= 5, `expected <= 5 observer callbacks on open, got ${openResult.callbacks}`);

    layout.remove();
    const closeResult = flushMutations(50);
    assert.equal(closeResult.runaway, false, `closing Settings triggered runaway MutationObserver loop (${closeResult.callbacks} callbacks)`);
    assert.ok(closeResult.callbacks <= 5, `expected <= 5 observer callbacks on close, got ${closeResult.callbacks}`);
  } finally {
    for (const entry of observers) entry.observer.disconnect();
    Module._load = origLoad;
    delete require.cache[loaderPath];
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevMO === undefined) delete globalThis.MutationObserver; else globalThis.MutationObserver = prevMO;
    if (prevElement === undefined) delete globalThis.Element; else globalThis.Element = prevElement;
  }
});

test('settings-nav sync() is idempotent and does not rebuild when nav contains FOREIGN or duplicate items', () => {
  const settingsNav = require(path.join(DESKTOP, 'settings-nav.cjs'));
  const { doc, MutationObserver: FakeMO, flushMutations } = createWhatwgMutationEnv();
  const layout = mountSettingsLayout(doc);
  const nav = layout.querySelector('.sand-settings-nav');
  const foreign = doc.createElement('button');
  foreign.className = 'sand-settings-nav__item';
  foreign.textContent = '设置';
  const dup = doc.createElement('button');
  dup.className = 'sand-settings-nav__item';
  dup.textContent = '通用';
  nav.append(foreign, dup);

  const ui = settingsNav.installSettingsNav({ document: doc, locale: 'zh-CN' });
  ui.sync();
  const firstHostChild = nav.querySelector('.rokbot-settings-nav-list');
  assert.ok(firstHostChild, 'grouped nav list rendered');

  const records = [];
  const probe = new FakeMO(ms => records.push(...ms));
  probe.observe(doc.documentElement, { childList: true, subtree: true, attributes: true });
  ui.sync();
  flushMutations(20);
  probe.disconnect();

  assert.equal(records.length, 0, `expected 0 DOM mutations on steady-state sync(), got ${records.length}: ${records.map(r => `${r.type}:${r.attributeName}@${r.target.tagName}.${r.target.className}`).join(', ')}`);
  assert.equal(nav.querySelector('.rokbot-settings-nav-list'), firstHostChild, 'steady-state sync() did not rebuild the nav list');
  ui.destroy();
});

test('web/client/bridge.js guards navObserver against self-triggered class mutations', () => {
  const bridge = readFileSync(path.resolve(HERE, '../../web/client/bridge.js'), 'utf8');
  const start = bridge.indexOf('const settingsNavUi =');
  assert.ok(start > 0, 'settingsNavUi block present in web/client/bridge.js');
  const block = bridge.slice(start, start + 900);
  assert.match(block, /takeRecords/, 'web/client/bridge.js drains MutationObserver records around sync()');
  assert.match(block, /documentElement/, 'web/client/bridge.js ignores self-mutations on documentElement');
});
