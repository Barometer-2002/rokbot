// Loaded by the desktop preload (macOS, Windows, Linux). Installs the grouped settings navigation
// (settings-nav.cjs) on the official renderer. The groups are a pure DOM layout of the official
// settings dialog, so no Host requests are involved; only the UI language comes from main.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  const nav = require('./settings-nav.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}

  const start = () => {
    const settingsNav = nav.installSettingsNav({ document, locale });

    // Any change of the dialog (a section opened by React, our own group list) is re-synced; our
    // own mutations are skipped and queued self-records are drained so sync() cannot loop on itself.
    let syncing = false;
    const isOwnMutation = m => {
      const target = m.target;
      if (!target) return false;
      if (target === document.documentElement && m.type === 'attributes' && m.attributeName === 'class') return true;
      return typeof target.closest === 'function'
        && Boolean(target.closest('.rokbot-settings-nav-host') || target.closest('[data-rokbot-settings-pane]'));
    };
    let observer = null;
    const runSync = () => {
      if (syncing) return;
      syncing = true;
      try { settingsNav.sync(); } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    };
    observer = new MutationObserver(mutations => {
      if (mutations.every(isOwnMutation)) return;
      runSync();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'data-active', 'class'] });
    runSync();

    // The official renderer can switch language without a reload.
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => { if (typeof next === 'string') settingsNav.setLocale(next); });
  };

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
