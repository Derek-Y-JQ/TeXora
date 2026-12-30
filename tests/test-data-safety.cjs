'use strict';
// Regressions from the 2.3.7 review: overwritten external edits, lost collaborator text,
// startup without a readable API key, project mix-ups and unbounded caches.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Store } = require('../electron/lib/store');
const { ProjectService } = require('../electron/lib/fsops');
const { History } = require('../electron/lib/history');
const { Compiler } = require('../electron/lib/compiler');
const { OTClient, RendererLink, applyOp } = require('../electron/lib/overleaf-ot');
const { OverleafLiveManager } = require('../electron/lib/overleaf-live');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-safety-'));
const dir = (name) => { const full = path.join(tmp, name); fs.mkdirSync(full, { recursive: true }); return full; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (from, to) => {
  const a = main.indexOf(from), b = main.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `src/main.js no longer contains ${from} … ${to}`);
  return main.slice(a, b);
};

async function externalEditsSurvive() {
  const root = dir('external');
  const file = path.join(root, 'main.tex');
  fs.writeFileSync(file, 'original');
  const project = new ProjectService({ get: (_k, d) => d, set() {} }, dir('external-data'));
  await project.open(root);
  try {
    const read = await project.read(file);
    const saved = await project.write(file, 'mine', { expectedMtime: read.mtime });
    assert.ok(!saved.conflict);
    fs.writeFileSync(file, 'theirs');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const refused = await project.write(file, 'mine 2', { expectedMtime: saved.mtime });
    assert.equal(refused.conflict, true);
    assert.equal(refused.disk.text, 'theirs');
    assert.equal(fs.readFileSync(file, 'utf8'), 'theirs');
    assert.deepEqual(fs.readdirSync(root), ['main.tex'], 'no temporary file is left behind');
    // A deleted file is written again, and callers without an expectation are not affected.
    fs.rmSync(file);
    assert.ok(!(await project.write(file, 'mine 3', { expectedMtime: saved.mtime })).conflict);
    assert.ok(!(await project.write(file, 'mine 4')).conflict);

    // A failing watcher must not take the process down, and is started again.
    const watcher = project.watcher;
    watcher.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    assert.equal(project.watcher, null);
    await sleep(2200);
    assert.ok(project.watcher && project.watcher !== watcher);
  } finally { project.close(); }
}

async function editorKeepsBothVersions() {
  let disk = { text: 'v1', mtime: 1 }, clock = 1, value = 'v1';
  const doc = { path: 'main.tex', name: 'main.tex', mtime: 1, savedText: 'v1', dirty: false, model: { getValue: () => value } };
  const toasts = [];
  const conflicts = new Map();
  const sandbox = {
    ctx: { state: { docs: new Map([['main.tex', doc]]), settings: { files: {}, build: {} }, build: {} }, cmd() {} },
    api: { fs: { write: async (_p, text, opts) => {
      if (opts.expectedMtime !== disk.mtime) return { ok: false, conflict: true, disk };
      disk = { text, mtime: ++clock };
      return { ok: true, mtime: disk.mtime };
    } } },
    externalConflicts: conflicts, renderExternalConflictBanner() {}, renderTabs() {}, setBuildStatus() {}, openDocument() {},
    toast: (t) => toasts.push(t)
  };
  vm.createContext(sandbox);
  vm.runInContext(between('function saveDocument(', 'async function closeDocument('), sandbox);

  value = 'mine'; doc.dirty = true;
  disk = { text: 'theirs', mtime: ++clock };
  assert.equal(await sandbox.saveDocument('main.tex', { silent: true, auto: true }), false);
  assert.equal(disk.text, 'theirs');
  assert.equal(conflicts.get('main.tex').diskText, 'theirs');
  assert.equal(toasts.length, 0, 'autosave only shows the banner');
  assert.equal(await sandbox.saveDocument('main.tex'), false, 'Ctrl+S does not decide for the user either');
  assert.equal(toasts.length, 1);
  assert.equal(disk.text, 'theirs');
  // "Keep mine" accepts the version the user was shown, not one that arrived later.
  doc.mtime = conflicts.get('main.tex').diskMtime; doc.savedText = 'theirs'; conflicts.clear();
  assert.equal(await sandbox.saveDocument('main.tex', { silent: true }), true);
  assert.equal(disk.text, 'mine');
  // A new timestamp with the known text is not a conflict.
  value = 'mine 2'; doc.dirty = true; disk = { text: 'mine', mtime: ++clock };
  assert.equal(await sandbox.saveDocument('main.tex', { silent: true }), true);
  assert.equal(disk.text, 'mine 2');
}

async function editsDuringABuildAreCompiled() {
  const runs = [];
  let finish;
  const sandbox = { ctx: { state: { build: { running: false } } }, buildPreparing: false, pendingBuild: null, currentBuild: null, editRevision: 0, setTimeout };
  vm.createContext(sandbox);
  vm.runInContext(between('const isAutoBuild', 'async function runBuildNow('), sandbox);
  sandbox.runBuildNow = async (opts) => {
    runs.push(opts);
    sandbox.buildPreparing = true;
    await new Promise((r) => { finish = r; });
    sandbox.buildPreparing = false;
  };
  const settle = async () => { finish(); await sleep(10); };
  void sandbox.runBuild({ live: true });
  void sandbox.runBuild({ live: true });
  await settle();
  assert.equal(runs.length, 1, 'nothing changed: no second build');
  void sandbox.runBuild({ live: true });
  sandbox.editRevision++;
  void sandbox.runBuild({ live: true }); void sandbox.runBuild({ live: true });
  await settle();
  assert.equal(runs.length, 3, 'one more build covers all edits made meanwhile');
  void sandbox.runBuild({});
  await settle();
  assert.deepEqual({ ...runs[3] }, {}, 'a manual build asked for during a live build still runs');
  await settle();
  assert.equal(runs.length, 4);
}

function apiKeyProblemsDoNotStopTheApp() {
  const working = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => b.toString().slice(4) };
  const root = dir('store');
  const first = new Store(root);
  first.enableEncryption(working);
  first.set('ai.apiKey', 'k1');
  const cipher = JSON.parse(fs.readFileSync(first.file)).ai.apiKeyEncrypted;
  const broken = { ...working, decryptString: () => { throw new Error('decrypt'); } };
  for (const storage of [broken, { ...working, isEncryptionAvailable: () => false }]) {
    const locked = new Store(root);
    locked.enableEncryption(storage);
    assert.equal(locked.credentialIssue, 'locked');
    assert.equal(locked.get('ai.apiKey'), '');
    locked.set('ui.lastProject', '/x');
    assert.equal(JSON.parse(fs.readFileSync(locked.file)).ai.apiKeyEncrypted, cipher, 'the stored key survives other changes');
  }
  const again = new Store(root);
  again.enableEncryption(working);
  assert.equal(again.get('ai.apiKey'), 'k1', 'and works once the credential service is back');
  const replaced = new Store(root);
  replaced.enableEncryption(broken);
  replaced.set('ai.apiKey', 'k2');
  assert.equal(replaced.credentialIssue, '');
  const after = new Store(root);
  after.enableEncryption(working);
  assert.equal(after.get('ai.apiKey'), 'k2');

  // A legacy plaintext key on a system without encryption: usable now, never written back.
  const legacy = dir('store-legacy');
  fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ ai: { apiKey: 'plain-secret' } }));
  const session = new Store(legacy);
  session.enableEncryption({ isEncryptionAvailable: () => false });
  assert.equal(session.credentialIssue, 'session');
  assert.equal(session.get('ai.apiKey'), 'plain-secret');
  session.set('ui.lastProject', '/x');
  assert.ok(!fs.readFileSync(session.file, 'utf8').includes('plain-secret'));
}

function historyIsShared() {
  const history = new History('', dir('history'));
  history.setRoot('/p', 14, 8);
  history.snapshot('/p/other.tex', 'v1', 'save');
  for (let i = 0; i < 450; i++) history.snapshot('/p/main.tex', 'text ' + i, 'save');
  assert.ok(history.items.some((it) => it.file === 'other.tex'), 'a busy file does not evict the others');
  const count = history.items.filter((it) => it.file === 'main.tex').length;
  assert.ok(count >= 30 && count <= 33, `quick autosaves are thinned, got ${count}`);
  assert.equal(history.read(history.items[0].id).content, 'text 449');
  // Older snapshots stay one per interval, manual ones all stay, and removed ones leave the disk.
  const now = Date.now();
  const old = (at, reason, id) => ({ id, file: 'main.tex', abs: '/p/main.tex', reason, at, size: 1 });
  for (let i = 0; i < 100; i++) history.items.push(old(now - 3600000 - i * 60000, 'save', 'a' + i));
  for (let i = 0; i < 5; i++) history.items.push(old(now - 2 * 86400000 - i, 'manual', 'm' + i));
  history.prune();
  const kept = history.items.filter((it) => /^a/.test(it.id)).length;
  assert.ok(kept >= 12 && kept <= 14, `100 minutes at 8-minute intervals, got ${kept}`);
  assert.equal(history.items.filter((it) => it.reason === 'manual').length, 5);
  assert.equal(fs.readdirSync(history.dir).length, history.items.filter((it) => !/^[am]\d/.test(it.id)).length + 1);
}

async function previewPdfsArePruned() {
  const base = dir('pdfs');
  let live = [];
  const compiler = new Compiler({ store: { get: (_k, d) => d }, project: { root: base }, tex: {}, fallbackCacheRoot: base, livePdfs: () => live });
  const source = path.join(base, 'out.pdf');
  const snap = async (i) => { fs.writeFileSync(source, '%PDF ' + i); return compiler.snapshotPdf(source); };
  const shown = await snap('shown');
  fs.utimesSync(shown, new Date(0), new Date(0));
  live = [shown];
  let last;
  for (let i = 0; i < 30; i++) last = await snap(i);
  assert.ok(fs.existsSync(shown), 'a PDF still shown in a window stays');
  assert.ok(fs.existsSync(last));
  assert.equal(fs.readdirSync(path.join(base, 'pdf-documents')).length, 21);
}

/** The renderer side of src/main.js: it applies an op only if nothing crossed it. */
class Editor {
  constructor(text) { this.text = text; this.sentEdits = 0; this.seenOps = 0; }
  edit(change) {
    this.text = this.text.slice(0, change.rangeOffset) + change.text + this.text.slice(change.rangeOffset + change.rangeLength);
    return { changes: [change], finalText: this.text, sync: { seq: ++this.sentEdits, seen: this.seenOps } };
  }
  receive(ev) {
    if (ev.base !== this.sentEdits || ev.n !== this.seenOps + 1) return;
    this.seenOps = ev.n;
    this.text = applyOp(this.text, ev.op);
  }
}

function crossingEditsConverge() {
  // The reported case: the user types while a collaborator's words are on their way.
  const link = new RendererLink('hello world');
  const client = new OTClient({ docId: 'd', text: 'hello world', version: 1 });
  const editor = new Editor('hello world');
  const typed = editor.edit({ rangeOffset: 0, rangeLength: 0, text: 'X' });
  link.send(client.receiveServerUpdate({ v: 1, op: [{ p: 5, i: ' BIG' }] }).remoteOp);
  assert.deepEqual(client.applyLocal(link.receive(typed.changes, typed.finalText, typed.sync)).op, [{ p: 0, i: 'X' }], "the collaborator's text is not deleted");

  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const start = 'abcdefghij'.repeat(1 + rnd(3));
    const ot = new OTClient({ docId: 'd', text: start, version: 1 });
    const pipe = new RendererLink(start);
    const ed = new Editor(start);
    let server = start, inFlight = null, version = 1;
    const toMain = [], toEditor = [];
    const push = () => { for (const { n, op } of pipe.queue) toEditor.push({ n, op: structuredClone(op), base: pipe.received }); };
    const fromEditor = () => {
      const m = toMain.shift();
      const pkt = ot.applyLocal(pipe.receive(m.changes, m.finalText, m.sync));
      if (pkt) inFlight = pkt;
      push();
    };
    // OTClient keeps its in-flight op transformed exactly as the server does before applying it.
    const ack = () => {
      server = applyOp(server, ot.inFlight); version++;
      inFlight = ot.receiveServerUpdate({ v: version }).nextPacket || null;
    };
    const remote = () => {
      if (inFlight && rnd(2)) return ack();
      const p = rnd(server.length + 1);
      const op = rnd(2) || p === server.length ? [{ p, i: 'R' + rnd(100) }] : [{ p, d: server.slice(p, p + 1 + rnd(4)) }];
      server = applyOp(server, op); version++;
      const item = pipe.send(ot.receiveServerUpdate({ v: version, op }).remoteOp);
      toEditor.push({ ...structuredClone(item), base: pipe.received });
    };
    for (let step = 0; step < 40; step++) {
      const what = rnd(4);
      if (what === 0) {
        const at = rnd(ed.text.length + 1);
        toMain.push(ed.edit({ rangeOffset: at, rangeLength: Math.min(rnd(4), ed.text.length - at), text: rnd(3) ? 'L' + rnd(100) : '' }));
      } else if (what === 1) remote();
      else if (what === 2 && toMain.length) fromEditor();
      else if (toEditor.length) ed.receive(toEditor.shift());
    }
    while (toMain.length || toEditor.length || inFlight) {
      if (toMain.length) fromEditor();
      else if (toEditor.length) ed.receive(toEditor.shift());
      else ack();
    }
    assert.equal(ed.text, ot.text, `round ${round}: editor and main process differ`);
    assert.equal(ot.text, server, `round ${round}: main process and server differ`);
  }
}

const A = 'a'.repeat(24), B = 'b'.repeat(24);
const id = (project, n) => project.slice(0, 23) + n;
const overleafProject = (project) => ({
  _id: project, name: project[0], rootDoc_id: id(project, 1), compiler: 'pdflatex',
  rootFolder: [{ _id: id(project, 0), name: 'rootFolder', docs: [{ _id: id(project, 1), name: 'main.tex' }], fileRefs: [{ _id: id(project, 2), name: 'fig.png' }], folders: [] }]
});

async function liveManagerSwitchesCleanly() {
  const AdmZip = require('adm-zip');
  const mirror = dir('mirror');
  const zip = (text) => { const z = new AdmZip(); z.addFile('main.tex', Buffer.from(text)); z.addFile('fig.png', Buffer.from(text + '-fig')); return z.toBuffer(); };
  const events = [];
  const closed = [];
  let bridgeDelay = 0, onBridge;
  const manager = new OverleafLiveManager({
    session: {
      zip: async (route) => { const a = route.includes(A); await sleep(a ? 200 : 40); return zip(a ? 'PROJECT-A' : 'PROJECT-B'); },
      request: async () => { throw Error('offline'); }
    },
    cacheDir: path.join(mirror, 'c'), mirrorDir: mirror,
    emitToRenderer: (e) => events.push(e),
    bridgeFactory: async ({ projectId, onEvent }) => {
      const wait = projectId === A ? bridgeDelay : 0;
      await sleep(wait);
      onBridge = onEvent;
      setTimeout(() => onEvent('connected', { project: overleafProject(projectId), permissionsLevel: 'owner', csrf: 'x' }), 5);
      return {
        sendCmd: (msg) => { if (msg.type === 'joinDoc') setTimeout(() => onEvent('joinDocResponse', { requestId: msg.payload.requestId, docLines: ['hello world'], version: 1 }), 1);
          else if (msg.type === 'leaveDoc') setTimeout(() => onEvent('leaveDocResponse', { requestId: msg.payload.requestId }), 1);
        },
        close: () => closed.push(projectId)
      };
    }
  });
  await manager.connect(A);
  const stale = manager.syncMirror();
  stale.catch(() => {});
  await sleep(20);
  await manager.connect(B);
  await manager.syncMirror();
  await assert.rejects(stale, /已切换/);
  assert.equal(fs.readFileSync(path.join(mirror, B, 'main.tex'), 'utf8'), 'PROJECT-B');
  assert.equal(fs.readFileSync(path.join(mirror, B, 'fig.png'), 'utf8'), 'PROJECT-B-fig');
  assert.equal(fs.existsSync(path.join(mirror, A, 'main.tex')), false, 'a cancelled sync writes nothing more');

  // An edit that crosses a collaborator's op, through the manager's own messages.
  const doc = await manager.joinDoc(id(B, 1));
  const editor = new Editor(doc.text);
  const typed = editor.edit({ rangeOffset: 0, rangeLength: 0, text: 'X' });
  events.length = 0;
  onBridge('otUpdateApplied', { doc: doc.docId, v: 1, op: [{ p: 5, i: ' BIG' }] });
  manager.applyLocalChanges(doc.docId, typed.changes, typed.finalText, typed.sync);
  for (const e of events.filter((e) => e.type === 'remoteOp')) editor.receive(e);
  assert.equal(editor.text, 'Xhello BIG world');
  assert.equal(manager.docs.get(doc.docId).text, editor.text);
  // An op missed while the document was still opening is sent again.
  const late = new Editor('hello world');
  await manager.leaveDoc(doc.docId).catch(() => {});
  await manager.joinDoc(doc.docId);
  onBridge('otUpdateApplied', { doc: doc.docId, v: 1, op: [{ p: 0, i: 'NEW ' }] });
  events.length = 0;
  manager.resendRemoteOps(doc.docId, 0);
  for (const e of events) late.receive(e);
  assert.equal(late.text, 'NEW hello world');

  // A slow connection that was replaced must not tear down or take over the new one.
  bridgeDelay = 60;
  closed.length = 0;
  const slow = manager.connect(A);
  slow.catch(() => {});
  await sleep(10);
  await manager.connect(B);
  await assert.rejects(slow);
  assert.equal(manager.projectId, B);
  assert.equal(manager.active, true);
  assert.ok(closed.includes(A), 'the abandoned connection is closed');
  await manager.disconnect();
}

(async () => {
  try {
    apiKeyProblemsDoNotStopTheApp();
    historyIsShared();
    crossingEditsConverge();
    await editorKeepsBothVersions();
    await Promise.all([externalEditsSurvive(), editsDuringABuildAreCompiled(), previewPdfsArePruned(), liveManagerSwitchesCleanly()]);
    console.log('PASS data safety: external edits, crossing Overleaf edits, API key recovery, rebuilds, project switches, history and PDF cleanup.');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exit(1); });
