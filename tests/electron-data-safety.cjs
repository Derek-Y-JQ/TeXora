'use strict';
// The renderer half of the data-safety fixes, in a real window and over real IPC.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const base = path.resolve('.tmp/data-safety');
fs.rmSync(base, { recursive: true, force: true });
const root = path.join(base, 'Project'), profile = path.join(base, 'profile');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
const file = path.join(root, 'main.tex');
fs.writeFileSync(file, '\\documentclass{article}\n\\begin{document}\nstart\n\\end{document}\n');
// A key that this machine cannot decrypt used to leave the app without a window.
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  migrations: { welcomeOnLaunch202: true },
  ai: { apiKeyEncrypted: Buffer.from('v10 not decryptable here').toString('base64') },
  build: { buildOnSave: false, livePreview: false, overleafCompileMode: 'cloud' },
  editor: { autosave: true, autosaveDelay: 300 }
}));
process.env.TEXORA_USER_DATA = profile;
// Electron would otherwise show a dialog and wait for a click.
process.on('uncaughtException', (err) => { console.error(err); app.exit(1); });

// A stand-in for overleaf.com: one document, one collaborator, and a server that applies ops in order.
const { OverleafLiveManager } = require('../electron/lib/overleaf-live');
const { applyOp } = require('../electron/lib/overleaf-ot');
const projectId = 'c'.repeat(24), docId = 'd'.repeat(24);
const server = { text: 'hello world', version: 1, refuse: true, manager: null, onEvent: null };
OverleafLiveManager.prototype._createDefaultBridge = async function (id, _token, onEvent) {
  if (server.refuse) throw Error('offline');
  server.manager = this;
  server.onEvent = onEvent;
  setTimeout(() => onEvent('connected', {
    csrf: 'x', permissionsLevel: 'owner',
    project: { _id: id, name: 'Live', compiler: 'pdflatex', rootDoc_id: docId, rootFolder: [{ _id: 'e'.repeat(24), name: 'rootFolder', docs: [{ _id: docId, name: 'main.tex' }], fileRefs: [], folders: [] }] }
  }), 5);
  return {
    close() {},
    sendCmd({ type, payload }) {
      if (type === 'joinDoc') setTimeout(() => onEvent('joinDocResponse', { requestId: payload.requestId, docLines: server.text.split('\n'), version: server.version }), 1);
      else if (type === 'getConnectedUsers') setTimeout(() => onEvent('connectedUsersResponse', { requestId: payload.requestId, users: [] }), 1);
      // The client keeps its in-flight op transformed as the server would, so it is read back on ack.
      else if (type === 'applyOtUpdate') setTimeout(() => {
        const op = server.manager.docs.get(docId).inFlight;
        server.text = applyOp(server.text, op);
        onEvent('otUpdateApplied', { doc: docId, v: server.version++ });
      }, 3);
    }
  };
};
OverleafLiveManager.prototype.compile = async () => ({ ok: true, problems: [], pages: [], duration: 1 });
require('../electron/main');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn) {
  for (let i = 0; i < 150; i++) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(80);
  }
  throw Error('Timed out: ' + label);
}

app.whenReady().then(async () => {
  const win = await until('a window opens although the API key cannot be read', () => BrowserWindow.getAllWindows()[0]);
  const js = (code) => win.webContents.executeJavaScript(code, true);
  await until('window loads', () => js('!!window.__texora?.editor?.editor && document.body.classList.contains("ready")'));
  assert.equal(await js('window.texora.info().then(i => i.credentialIssue)'), 'locked');
  const insert = (line, text) => js(`{const m=window.__texora.editor.model;m.applyEdits([{range:{startLineNumber:${line},startColumn:1,endLineNumber:${line},endColumn:1},text:${JSON.stringify(text)}}]);}`);
  const banner = () => js(`!document.querySelector('#externalConflictBar').classList.contains('hidden')`);
  const disk = () => fs.readFileSync(file, 'utf8');

  // Someone else saves the file while an edit is waiting for autosave.
  await js(`window.__texora.app.openProject(${JSON.stringify(root)})`);
  await until('document opens', () => js('!!window.__texora.state.activePath'));
  await sleep(300);
  await insert(3, 'MINE ');
  fs.writeFileSync(file, disk().replace('start', 'THEIRS'));
  await until('conflict banner', banner);
  await sleep(1200);
  assert.match(disk(), /THEIRS/, 'autosave leaves the other version alone');
  assert.equal(await js('window.__texora.app.saveDocument()'), false);
  assert.match(disk(), /THEIRS/);
  await js(`document.querySelector('#extConflictKeep').click()`);
  await until('kept version is saved', () => /MINE start/.test(disk()));
  assert.equal(await banner(), false);
  assert.ok(await js(`window.texora.history.list().then(async r => { for (const i of r.items) if ((await window.texora.history.read(i.id)).content.includes('THEIRS')) return true; return false; })`), 'the replaced version is in the history');
  // Without local edits an external change is simply loaded, and later saves work.
  fs.writeFileSync(file, disk().replace('MINE start', 'RELOADED'));
  await until('external change is loaded', () => js(`window.__texora.editor.model.getValue().includes('RELOADED')`));
  await insert(3, 'AGAIN ');
  await until('autosave continues', () => /AGAIN RELOADED/.test(disk()));

  // A failed connection leaves the open project usable.
  await js(`window.__texora.app.openOverleafLive(${JSON.stringify(projectId)}, 'Live')`);
  assert.equal(await js('window.__texora.state.project.root'), root);
  assert.equal(await js('window.__texora.state.build.running'), false);

  // Both sides type at once; nobody's text may disappear.
  server.refuse = false;
  await js(`window.__texora.app.openOverleafLive(${JSON.stringify(projectId)}, 'Live')`);
  await until('live document opens', () => js(`window.__texora.state.activePath.startsWith('overleaf://') && window.__texora.editor.model.getValue() === 'hello world'`));
  const typing = js(`(async()=>{const m=window.__texora.editor.model;for(let i=0;i<120;i++){m.applyEdits([{range:{startLineNumber:1,startColumn:1,endLineNumber:1,endColumn:1},text:'a'}]);if(i%3)await new Promise(r=>setTimeout(r,i%5));}})()`);
  for (let i = 0; i < 120; i++) {
    const op = [{ p: server.text.length, i: 'b' }];
    server.text = applyOp(server.text, op);
    server.onEvent('otUpdateApplied', { doc: docId, v: server.version++, op });
    await sleep(i % 4);
  }
  await typing;
  const editor = () => js('window.__texora.editor.model.getValue()');
  const expected = 'a'.repeat(120) + 'hello world' + 'b'.repeat(120);
  await until('editor, main process and server agree', async () => await editor() === server.text && server.manager.docs.get(docId).text === server.text && !server.manager.docs.get(docId).pending)
    .catch(async (err) => { console.error({ server: server.text, editor: await editor() }); throw err; });
  assert.equal(server.text, expected);

  fs.writeFileSync('.tmp/electron-data-safety-result.json', JSON.stringify({ ok: true }));
  console.log('PASS data safety (Electron): unreadable API key, external edits, failed connection, simultaneous Overleaf typing.');
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
