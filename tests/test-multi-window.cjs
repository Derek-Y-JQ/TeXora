'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../electron/lib/store');
const { ProjectService } = require('../electron/lib/fsops');
const { Compiler } = require('../electron/lib/compiler');
const { Overleaf } = require('../electron/lib/overleaf');
const { WindowStore, projectKey, findOwner, chooseWindow, assignCacheNamespace } = require('../electron/lib/window-scope');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-windows-'));
const mkProject = (name) => {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}x\\end{document}');
  return root;
};
const mkWindow = (base) => {
  const store = new WindowStore(base);
  return { store, project: new ProjectService(store, tmp), overleafLive: { projectId: '' }, claim: '' };
};

(async () => {
  const A = mkProject('A'), B = mkProject('B');
  const base = new Store(path.join(tmp, 'profile'));

  // Per-window settings: detecting pdfLaTeX for one project must not change the other window's engine.
  const a = mkWindow(base), b = mkWindow(base);
  a.store.set('build.engine', 'lualatex');
  assert.equal(b.store.get('build.engine'), 'xelatex');
  b.store.set('build.engine', 'pdflatex');
  assert.equal(a.store.get('build.engine'), 'lualatex');
  assert.equal(a.store.all().build.engine, 'lualatex');
  assert.equal(new WindowStore(base).get('build.engine'), 'pdflatex', 'new windows start from the last choice');
  // A "change" listener, which broadcasts settings, already sees the new per-window value.
  let seen = '';
  base.once('change', () => { seen = a.store.all().ui.sidebarWidth; });
  a.store.set({ ui: { sidebarWidth: 333 } });
  assert.equal(seen, 333);
  assert.notEqual(b.store.all().ui.sidebarWidth, 333);
  // Everything else stays shared.
  a.store.set('appearance.theme', 'dark');
  assert.equal(b.store.all().appearance.theme, 'dark');
  a.store.reset('build');
  assert.equal(a.store.get('build.engine'), 'xelatex');
  assert.equal(b.store.get('build.engine'), 'pdflatex');
  // A failed save leaves the window's value untouched.
  const save = base._save;
  base._save = () => { throw Error('disk full'); };
  assert.throws(() => a.store.set('build.engine', 'pdflatex'), /disk full/);
  base._save = save;
  assert.equal(a.store.get('build.engine'), 'xelatex');

  // Routing: files go to the window that has their project, then an empty window, then a new one.
  const windows = new Set([a, b]);
  await a.project.open(A);
  const source = (root, file) => ({ kind: 'source', root, file });
  assert.equal(findOwner(windows, A), a);
  assert.equal(findOwner(windows, path.join(A, 'sections', '..')), a);
  assert.equal(findOwner(windows, A, a), null, 'a window never blocks itself');
  assert.equal(chooseWindow(windows, source(path.join(A, 'sections'), path.join(A, 'sections', 's.tex')), b), a);
  assert.equal(chooseWindow(windows, source(B, path.join(B, 'main.tex')), a), b, 'an empty window is reused');
  await b.project.open(B);
  const C = mkProject('C');
  assert.equal(chooseWindow(windows, source(C, path.join(C, 'main.tex')), a), null, 'otherwise a new window');
  assert.equal(chooseWindow(windows, { kind: 'pdf', file: path.join(C, 'x.pdf') }, b), b);
  b.project.close();
  b.overleafLive.projectId = 'f'.repeat(24);
  assert.equal(chooseWindow(windows, source(C, ''), a), null, 'a live Overleaf window is not empty');
  b.overleafLive.projectId = '';
  b.claim = projectKey(C);
  assert.equal(findOwner(windows, C), b, 'a window that is still opening a project already owns it');
  b.claim = '';
  if (process.platform !== 'win32') {
    fs.symlinkSync(A, path.join(tmp, 'link'));
    assert.equal(findOwner(windows, path.join(tmp, 'link')), a, 'a symlink is the same project');
  }
  assert.deepEqual(a.project.recent().map((r) => r.path), [B, A], 'recent projects are shared');

  // Two projects with an absolute cache folder must not write the same main.aux.
  await b.project.open(B);
  const shared = path.join(tmp, 'cache');
  base.set('build.cacheDir', shared);
  assignCacheNamespace(windows, a, A);
  assignCacheNamespace(windows, b, B);
  const cacheOf = (w) => new Compiler({ store: w.store, project: w.project, tex: {}, fallbackCacheRoot: tmp }).cacheDir();
  const dirs = [cacheOf(a), cacheOf(b)];
  assert.equal(new Set(dirs).size, 2);
  assert.ok(dirs.includes(shared), 'one window keeps the configured folder');
  assert.equal(b.store.all().build.cacheDir, shared, 'the setting itself is shown unchanged');
  base.set('build.cacheDir', '.latex_cache');
  assert.equal(cacheOf(b), path.join(B, '.latex_cache'));

  // Checking one Overleaf copy keeps the confirmation another window is waiting on.
  const overleaf = new Overleaf({ dir: path.join(tmp, 'ol'), transport: {} });
  const id = 'a'.repeat(24);
  overleaf.projects = async () => [{ id, name: 'p', access: 'owner' }];
  overleaf.remote = async () => new Map();
  await overleaf.save({ [A]: { id, name: 'A', base: {} }, [B]: { id, name: 'B', base: {} } });
  const first = await overleaf.plan(A);
  const second = await overleaf.plan(B);
  assert.ok(overleaf.plans.has(first.token) && overleaf.plans.has(second.token));
  await overleaf.plan(A);
  assert.ok(!overleaf.plans.has(first.token), 'a new check still replaces the old one for the same project');

  // Two live Overleaf windows: each hidden bridge keeps its own token, events and auto-compile guard.
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const { OverleafLiveManager } = require('../electron/lib/overleaf-live');
  const handlers = {}, ipcMain = Object.assign(new EventEmitter(), { handle: (name, fn) => { assert.ok(!handlers[name], name + ' registered twice'); handlers[name] = fn; } });
  let nextId = 1, guard = null;
  class FakeWindow extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = { id: nextId++, getURL: () => this.url, executeJavaScript: async () => {}, send() {} }; }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return Boolean(this.gone); }
    destroy() { this.gone = true; this.emit('closed'); }
  }
  const load = Module._load;
  Module._load = function (name, ...rest) { return name === 'electron' ? { BrowserWindow: FakeWindow, ipcMain } : load.call(this, name, ...rest); };
  try {
    const session = { session: { webRequest: { onBeforeRequest: (_filter, fn) => { guard = fn; } } } };
    const events = [];
    const live = ['1', '2'].map((n) => {
      const manager = new OverleafLiveManager({ session, parentWindow: () => 'window ' + n });
      manager.handleBridgeEvent = (type) => events.push(n + ':' + type);
      return manager;
    });
    const bridges = [await live[0]._createDefaultBridge(id, 't1'), await live[1]._createDefaultBridge('b'.repeat(24), 't2')];
    const sender = (n) => ({ sender: { id: bridges[n].win.webContents.id } });
    const cancelled = (webContentsId) => { let out; guard({ webContentsId }, (r) => { out = r.cancel; }); return out; };
    assert.deepEqual(bridges.map((x) => x.win.options.parent), ['window 1', 'window 2']);
    assert.deepEqual([0, 1].map((n) => handlers['overleaf-bridge:handshake'](sender(n))), ['t1', 't2']);
    ipcMain.emit('overleaf-bridge:event', sender(0), { token: 't1', type: 'x' });
    ipcMain.emit('overleaf-bridge:event', sender(1), { token: 't2', type: 'y' });
    ipcMain.emit('overleaf-bridge:event', sender(1), { token: 't1', type: 'forged' });
    assert.deepEqual(events, ['1:x', '2:y']);
    assert.ok(cancelled(sender(0).sender.id) && cancelled(sender(1).sender.id) && !cancelled(undefined));
    bridges[0].close();
    assert.equal(handlers['overleaf-bridge:handshake'](sender(1)), 't2', 'closing one connection leaves the other working');
    assert.equal(handlers['overleaf-bridge:handshake'](sender(0)), '');
    assert.ok(cancelled(sender(1).sender.id));
  } finally { Module._load = load; }

  // Per-window services exist only on a window context; a bare name in an IPC handler is a ReferenceError.
  const mainJs = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8');
  const bare = /(?:\.\.\.|[^\w$.'"\/:-])(?:project|history|git|compiler|agentSession|codeTools|overleafLive|pdfPopoutWin|initialFile)(?=\??\.\w)/;
  assert.ok(bare.test('({ok:true,...overleafLive.state()})') && !bare.test('...ctx.overleafLive.state()'));
  mainJs.split('\n').forEach((line, i) => assert.ok(!bare.test(line), `electron/main.js:${i + 1} uses a per-window service without ctx: ${line.trim()}`));

  a.project.close(); b.project.close();
  console.log('PASS multi-window: per-window settings, project ownership, routing, cache isolation, parallel Overleaf bridges.');
})().finally(() => fs.rmSync(tmp, { recursive: true, force: true })).catch((err) => { console.error(err); process.exitCode = 1; });
