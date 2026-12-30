'use strict';
/**
 * Since Electron 43 file dialogs start in Downloads unless a defaultPath is given; before that the
 * system reopened the folder used last. Keep that behaviour by remembering the folder ourselves.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEY = 'ui.lastDialogDir';

function withLastFolder(dialog, store) {
  const start = () => {
    const dir = store.get(KEY, '');
    try { return dir && fs.statSync(dir).isDirectory() ? dir : ''; } catch { return ''; }
  };
  const remember = (file) => {
    if (!file) return;
    // A chosen folder counts like a chosen file: the next dialog shows it among its siblings.
    // Failing to save the hint must not fail the user's choice.
    try { store.set(KEY, path.dirname(file)); } catch (err) { console.warn('[dialog]', err.message); }
  };
  const show = (name, pick) => async (...args) => {
    const options = args.pop() || {};
    const defaultPath = options.defaultPath || start();
    const res = await dialog[name](...args, defaultPath ? { ...options, defaultPath } : options);
    if (!res.canceled) remember(pick(res));
    return res;
  };
  const own = {
    showOpenDialog: show('showOpenDialog', (res) => res.filePaths[0]),
    showSaveDialog: show('showSaveDialog', (res) => res.filePath)
  };
  return new Proxy(own, { get: (target, key) => (key in target ? target[key] : dialog[key]) });
}

module.exports = { withLastFolder };
