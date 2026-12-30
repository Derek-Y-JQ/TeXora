'use strict';
/**
 * Pure helpers for running several project windows in one process:
 * per-window settings and the rules that decide which window owns a project.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_SETTINGS } = require('./store');

// The engine is auto-detected per project and pane layout depends on the window size.
// Each window keeps its own value; the last one written is what new windows start from.
const WINDOW_KEYS = ['build.engine', 'ui.sidebarWidth', 'ui.previewWidth', 'ui.showSidebar', 'ui.showPreview', 'ui.sidebarTab'];

/** The shared settings store as seen by one window. */
class WindowStore {
  constructor(base) {
    this.base = base;
    this.cacheNamespace = '';
    this.own = new Map(WINDOW_KEYS.map((key) => [key, base.get(key)]));
  }

  get(key, fallback) {
    if (this.own.has(key)) return this.own.get(key) ?? fallback;
    const value = this.base.get(key, fallback);
    // Two projects sharing one absolute cache folder would overwrite each other's main.aux.
    if (key === 'build.cacheDir' && this.cacheNamespace && typeof value === 'string' && path.isAbsolute(value.trim())) {
      const dir = path.resolve(value.trim());
      return dir === path.parse(dir).root ? path.join(dir, 'texora-' + this.cacheNamespace) : dir + '-' + this.cacheNamespace;
    }
    return value;
  }

  all() {
    const data = this.base.all();
    for (const [key, value] of this.own) {
      const [section, name] = key.split('.');
      if (data[section]) data[section][name] = value;
    }
    return data;
  }

  // The base store emits "change" synchronously, so own values must be current first.
  _update(next, write) {
    const before = new Map(this.own);
    for (const [key, value] of next) this.own.set(key, value);
    try { write(); } catch (err) { this.own = before; throw err; }
    return this.all();
  }

  set(patchOrKey, value) {
    const next = [];
    if (typeof patchOrKey === 'string') {
      if (this.own.has(patchOrKey)) next.push([patchOrKey, value]);
    } else {
      for (const key of this.own.keys()) {
        const [section, name] = key.split('.');
        const patch = patchOrKey?.[section];
        if (patch && typeof patch === 'object' && patch[name] !== undefined) next.push([key, patch[name]]);
      }
    }
    return this._update(next, () => this.base.set(patchOrKey, value));
  }

  reset(section) {
    const next = [];
    for (const key of this.own.keys()) {
      const [head, name] = key.split('.');
      if (!section || section === head) next.push([key, DEFAULT_SETTINGS[head][name]]);
    }
    return this._update(next, () => this.base.reset(section));
  }
}

/** Identity of a project folder: symlinks and letter case do not make it a different project. */
function projectKey(root) {
  if (!root) return '';
  let full = path.resolve(root);
  // A path that does not exist yet is resolved through its nearest existing parent.
  for (let dir = full; ; dir = path.dirname(dir)) {
    try { full = path.join(fs.realpathSync.native(dir), path.relative(dir, full)); break; } catch {}
    if (path.dirname(dir) === dir) break;
  }
  return process.platform === 'linux' ? full : full.toLowerCase();
}

function containsPath(rootKey, fileKey) {
  if (!rootKey || !fileKey) return false;
  const rel = path.relative(rootKey, fileKey);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

const keyOf = (ctx) => ctx.claim || projectKey(ctx.project.root);

/** The window that has this project open, or is about to. */
function findOwner(contexts, root, except = null) {
  const key = projectKey(root);
  if (!key) return null;
  return [...contexts].find((ctx) => ctx !== except && keyOf(ctx) === key) || null;
}

/** Where a file or folder handed over by the system should go; null means a new window. */
function chooseWindow(contexts, target, current = null) {
  const list = [...contexts];
  if (target.kind === 'pdf') return current || list[0] || null;
  const owner = findOwner(list, target.root);
  if (owner) return owner;
  if (target.file) {
    const file = projectKey(target.file);
    const holders = list.filter((ctx) => containsPath(keyOf(ctx), file)).sort((a, b) => keyOf(b).length - keyOf(a).length);
    if (holders.length) return holders[0];
  }
  const idle = (ctx) => !keyOf(ctx) && !ctx.overleafLive?.projectId;
  return current && idle(current) ? current : list.find(idle) || null;
}

/** Only the first window uses a shared absolute cache folder directly; others get a suffix. */
function assignCacheNamespace(contexts, ctx, identity) {
  const shared = [...contexts].some((other) => other !== ctx && (other.project.root || other.overleafLive?.projectId) && !other.store.cacheNamespace);
  ctx.store.cacheNamespace = shared ? crypto.createHash('sha1').update(String(identity)).digest('hex').slice(0, 8) : '';
}

module.exports = { WindowStore, WINDOW_KEYS, projectKey, findOwner, chooseWindow, assignCacheNamespace };
