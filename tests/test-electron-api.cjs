'use strict';
// Behaviour TeXora has to provide itself since Electron 43 (dialog folder) and 44 (clipboard image).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../electron/lib/store');
const { withLastFolder } = require('../electron/lib/dialog-folder');
const { readClipboardImage } = require('../electron/lib/clipboard-image');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-electron-api-'));
  const papers = path.join(tmp, 'papers');
  fs.mkdirSync(path.join(papers, 'thesis'), { recursive: true });
  const store = new Store(path.join(tmp, 'profile'));
  const calls = [];
  let answer;
  const electronDialog = {
    showOpenDialog: async (...args) => { calls.push(args); return answer; },
    showSaveDialog: async (...args) => { calls.push(args); return answer; },
    showMessageBoxSync: () => 7
  };
  const dialog = withLastFolder(electronDialog, store);
  const win = {};

  answer = { canceled: true, filePaths: [] };
  await dialog.showOpenDialog(win, { title: 'a' });
  assert.equal(calls.at(-1)[0], win);
  assert.equal('defaultPath' in calls.at(-1)[1], false, 'the first dialog uses the system default');
  assert.equal(store.get('ui.lastDialogDir', ''), '', 'cancelling remembers nothing');

  answer = { canceled: false, filePaths: [path.join(papers, 'thesis')] };
  await dialog.showOpenDialog({ title: 'without a parent window' });
  answer = { canceled: true, filePaths: [] };
  await withLastFolder(electronDialog, new Store(path.join(tmp, 'profile'))).showOpenDialog(win, {});
  assert.equal(calls.at(-1)[1].defaultPath, papers, 'the folder is remembered after a restart');

  await dialog.showSaveDialog(win, { defaultPath: path.join(tmp, 'x.tex') });
  assert.equal(calls.at(-1)[1].defaultPath, path.join(tmp, 'x.tex'), 'an explicit path wins');
  answer = { canceled: false, filePath: path.join(tmp, 'x.tex') };
  await dialog.showSaveDialog(win, { defaultPath: undefined });
  assert.equal(calls.at(-1)[1].defaultPath, papers);
  assert.equal(store.get('ui.lastDialogDir'), tmp);

  store.set('ui.lastDialogDir', path.join(tmp, 'deleted'));
  await dialog.showOpenDialog(win, {}).catch(() => {});
  assert.equal('defaultPath' in calls.at(-1)[1], false, 'a deleted folder is ignored');

  answer = { canceled: false, filePaths: [path.join(papers, 'main.tex')] };
  const locked = { get: (key, fallback) => fallback, set: () => { throw Error('locked'); } };
  const warn = console.warn;
  console.warn = () => {};
  assert.deepEqual(await withLastFolder(electronDialog, locked).showOpenDialog(win, {}), answer, 'a settings error keeps the choice');
  console.warn = warn;
  assert.equal(dialog.showMessageBoxSync(), 7, 'other dialogs pass through');

  const nativeImage = { createFromBuffer: (buffer) => ({ isEmpty: () => !buffer.length, buffer }) };
  const item = (parts) => ({ types: Object.keys(parts), getType: async (type) => new Blob([parts[type]]) });
  const read = (...items) => readClipboardImage({ read: async () => items }, nativeImage);
  assert.equal(await read(), null);
  assert.equal(await read(item({ 'text/plain': 'x' })), null);
  assert.equal(String((await read(item({ 'image/jpeg': 'jpg', 'image/png': 'png' }))).buffer), 'png');
  assert.equal(String((await read(item({ 'text/html': 'x' }), item({ 'image/jpeg': 'jpg' }))).buffer), 'jpg');
  assert.equal(await read(item({ 'image/png': '' })), null);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('PASS dialog folder memory and clipboard image reading');
})().catch((err) => { console.error(err); process.exitCode = 1; });
