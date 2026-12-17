#!/usr/bin/env node
/**
 * Tab-switching races, driven through the real background worker.
 *
 *   - a tab activated in a BACKGROUND window used to take over tracking and be
 *     credited with time the user spent in the focused window;
 *   - a slow classification of the page being left used to hold the switch,
 *     so the new page's clock started late and its time was lost.
 *
 * Usage:  node test/verify-tab-switching.mjs
 */
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
function harness({ slowFor = new Set() } = {}) {
  let now = 1_700_000_000_000;
  const store = {}, session = {}, listeners = {};
  const on = (n) => (fn) => (listeners[n] ||= []).push(fn);
  const fire = (n, ...a) => Promise.all((listeners[n] || []).map(fn => fn(...a)));
  const tabs = { 1: { id: 1, windowId: 10, url: 'https://a-site.test/', title: 'A', active: true },
                 2: { id: 2, windowId: 20, url: 'https://b-site.test/', title: 'B', active: true } };
  let focusedWindow = 10;
  const pending = [];
  const ctx = createContext({
    console, JSON, Object, Array, String, Number, Boolean, Math, RegExp, Promise, Error, URL, Set, Map, isNaN, parseInt, parseFloat,
    Date: new Proxy(Date, { construct: (T, a) => (a.length ? new T(...a) : new T(now)), apply: () => new Date(now).toString(), get: (T, p, r) => (p === 'now' ? () => now : Reflect.get(T, p, r)) }),
    setTimeout: (fn) => fn(), importScripts: () => {},
    Logger: { init: async () => {}, info() {}, warn() {}, error() {}, debug() {} },
    isSafeHostKey: (h) => typeof h === 'string' && h.length > 0,
    categorizeUrlEnhanced: (url) => [...slowFor].some(h => url.includes(h))
      ? new Promise(r => pending.push(() => r({ name: 'Other', icon: '', color: '#7F8C8D' })))
      : Promise.resolve({ name: 'Technology', icon: '', color: '#2ECC71' }),
    getCFConfig: () => ({}),
    chrome: {
      runtime: { id: 't', lastError: null, onMessage: { addListener: on('msg') }, onInstalled: { addListener: on('i') }, onStartup: { addListener: on('s') }, setUninstallURL() {}, OnInstalledReason: { INSTALL: 'install' } },
      storage: { local: { get: (k, cb) => cb(k === null ? { ...store } : Object.fromEntries((Array.isArray(k) ? k : [k]).filter(x => x in store).map(x => [x, store[x]]))), set: (i, cb) => { Object.assign(store, i); cb && cb(); }, remove: (k, cb) => cb && cb() },
        session: { get: (k, cb) => cb({}), set: (i, cb) => cb && cb() }, onChanged: { addListener: on('st') } },
      tabs: { query: async () => [Object.values(tabs).find(t => t.windowId === focusedWindow)], get: async (id) => tabs[id], create() {},
        onActivated: { addListener: on('act') }, onUpdated: { addListener: on('upd') }, onRemoved: { addListener: on('rm') } },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: on('focus') } },
      idle: { setDetectionInterval() {}, onStateChanged: { addListener: on('idle') } },
      alarms: { get: (n, cb) => cb(null), create() {}, clear() {}, onAlarm: { addListener: on('alarm') } },
    },
  });
  runInContext(readFileSync('chrome/background/background.js', 'utf8'), ctx);
  const secs = (h) => { const k = Object.keys(store).find(k => k.startsWith('data_')); return k && store[k].domains[h] ? store[k].domains[h].seconds : 0; };
  return { tabs, fire, secs, pending, advance: (s) => { now += s * 1000; }, setTab: (id, p) => Object.assign(tabs[id], p) };
}
const failures = [];
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${JSON.stringify(got)})`);
  if (!ok) failures.push(`${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
const flush = () => new Promise(r => setImmediate(r));

console.log('--- a tab activated in a background window does not take over ---');
{
  const h = harness();
  await h.fire('focus', 10);
  await h.fire('act', { tabId: 1, windowId: 10 });
  h.advance(60);
  await h.fire('act', { tabId: 2, windowId: 20 });   // window 20 is not focused
  h.advance(120);
  await h.fire('alarm', { name: 'tick' });
  check('the focused window keeps all 180s', h.secs('a-site.test'), 180);
  check('the background window gets nothing', h.secs('b-site.test'), 0);
}

console.log('\n--- a slow classification does not hold the switch ---');
{
  const h = harness({ slowFor: new Set(['slow-site']) });
  h.setTab(1, { url: 'https://slow-site.test/', title: 'S' });
  await h.fire('act', { tabId: 1, windowId: 10 }); await flush();
  h.pending.splice(0).forEach(f => f()); await flush();
  h.advance(60);
  h.setTab(1, { url: 'https://a-site.test/', title: 'A' });
  const p = h.fire('upd', 1, { status: 'complete' }, h.tabs[1]);
  await flush();
  h.advance(30);                       // classifier for slow-site still pending
  h.pending.splice(0).forEach(f => f()); await p; await flush();
  h.advance(60); await h.fire('alarm', { name: 'tick' }); await flush();
  check('the page left keeps its 60s', h.secs('slow-site.test'), 60);
  check('the new page gets all 90s', h.secs('a-site.test'), 90);
}

if (failures.length) { console.log(`\n${failures.length} FAILURE(S)`); failures.forEach(f => console.log('  ' + f)); process.exit(1); }
console.log('\nALL CHECKS PASS');
