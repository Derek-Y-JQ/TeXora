'use strict';
/**
 * File system operations, project discovery and file watching.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { isBinaryBuffer, detectAndDecode, detectEol, encodeText, readTextFile, normalizeEncoding } = require('./encoding');
const { parseMagicComments, resolveMagicRoot, resolveMagicRootChain } = require('./magic-comments');
const { replaceFile } = require('./atomic-file');

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'release', '.latex_cache', '.build',
  '.texora', '.vscode', '.idea', '__pycache__', '.cache', '.tmp', 'out'
]);
const TEXT_EXT = new Set([
  '.tex', '.bib', '.sty', '.cls', '.bst', '.md', '.txt', '.latexmkrc', '.cfg', '.def',
  '.json', '.yaml', '.yml', '.toml', '.csv', '.sty', '.dtx', '.ins', '.Rnw', '.ltx',
  '.html', '.css', '.js', '.ts', '.sh', '.bat', '.gitignore', '.gitattributes', ''
]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.pdf', '.eps', '.svg', '.gif', '.webp', '.bmp']);

function isTextFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT.has(ext)) return true;
  const base = path.basename(file).toLowerCase();
  return ['latexmkrc', 'makefile', '.gitignore', '.gitattributes', '.latexmkrc'].includes(base);
}

function isImageFile(file) {
  return IMAGE_EXT.has(path.extname(file).toLowerCase());
}

function childPath(dir, name) {
  if (typeof name !== 'string' || !name.trim() || path.isAbsolute(name)) throw new Error('请输入有效的相对文件名');
  const full = path.resolve(dir, name);
  const rel = path.relative(path.resolve(dir), full);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('文件名不能超出目标目录');
  return full;
}

function projectRootKey(root) {
  const normalized = path.resolve(String(root || '')).replace(/[\\/]+$/, '');
  const canonical = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return crypto.createHash('sha1').update(canonical).digest('hex');
}

function stripLatexComments(text) {
  if (!text) return '';
  return String(text).split(/\r?\n/).map((line) => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== '%') continue;
      let bs = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) bs++;
      if (bs % 2 === 0) return line.slice(0, i);
    }
    return line;
  }).join('\n');
}

function normFileKey(file) {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDir(file, dir) {
  const absDir = path.resolve(dir);
  const absFile = path.resolve(file);
  const lexRel = path.relative(absDir, absFile);
  if (!lexRel || lexRel === '..' || lexRel.startsWith('..' + path.sep) || path.isAbsolute(lexRel)) {
    return false;
  }
  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {}
  let realFile = '';
  try {
    realFile = fs.realpathSync(absFile);
  } catch {
    try {
      if (fs.lstatSync(absFile).isSymbolicLink()) return false;
    } catch {}
    let cur = path.dirname(absFile);
    let tail = path.basename(absFile);
    while (cur && cur !== path.dirname(cur)) {
      try {
        realFile = path.join(fs.realpathSync(cur), tail);
        break;
      } catch {
        tail = path.join(path.basename(cur), tail);
        cur = path.dirname(cur);
      }
    }
    if (!realFile) realFile = absFile;
  }
  const realRel = path.relative(realDir, realFile);
  return Boolean(realRel && realRel !== '..' && !realRel.startsWith('..' + path.sep) && !path.isAbsolute(realRel));
}

function isValidProjectTexFile(file, dir) {
  if (!file || !dir || !isInsideDir(file, dir)) return false;
  try {
    if (!fs.statSync(file).isFile()) return false;
    const real = fs.realpathSync(file);
    return /\.(tex|ltx)$/i.test(real);
  } catch {
    return false;
  }
}

class ProjectService extends EventEmitter {
  constructor(store, appDir) {
    super();
    this.store = store;
    this.appDir = appDir;
    this.root = '';
    this.rootFile = '';
    this.watcher = null;
    this._pending = null;
    this.fileEncodings = new Map();
  }

  _defaultLocale() {
    const rawLang = this.store?.get?.('general.language', 'zh-CN');
    return typeof rawLang === 'string' && rawLang.trim() ? rawLang : 'zh-CN';
  }

  _transferEncodingKey(src, dst) {
    const srcKey = normFileKey(src);
    const dstKey = normFileKey(dst);
    if (srcKey === dstKey) return;
    if (this.fileEncodings.has(srcKey)) {
      this.fileEncodings.set(dstKey, this.fileEncodings.get(srcKey));
      this.fileEncodings.delete(srcKey);
    }
    const prefix = srcKey + path.sep;
    for (const [k, meta] of Array.from(this.fileEncodings.entries())) {
      if (k.startsWith(prefix)) {
        this.fileEncodings.delete(k);
        this.fileEncodings.set(dstKey + k.slice(srcKey.length), meta);
      }
    }
  }

  _removeEncodingKey(target) {
    const key = normFileKey(target);
    this.fileEncodings.delete(key);
    const prefix = key + path.sep;
    for (const k of Array.from(this.fileEncodings.keys())) {
      if (k.startsWith(prefix)) this.fileEncodings.delete(k);
    }
  }

  recent() {
    return this.store.get('ui.recent', []);
  }

  pushRecent(root) {
    const list = this.recent().filter((r) => r.path !== root);
    list.unshift({ path: root, name: path.basename(root), at: Date.now() });
    this.store.set('ui.recent', list.slice(0, this.store.get('general.recentLimit', 12)));
    this.store.set('ui.lastProject', root);
  }

  /** Forget one recent project. The folder itself is not touched. */
  removeRecent(root) {
    const list = this.recent().filter((r) => r.path !== root);
    this.store.set('ui.recent', list);
    if (this.store.get('ui.lastProject', '') === root) this.store.set('ui.lastProject', '');
    return list;
  }

  async open(rootPath) {
    const revision = this.revision = (this.revision || 0) + 1;
    rootPath = path.resolve(rootPath);
    const stat = await fsp.stat(rootPath).catch(() => null);
    if (!stat) throw new Error('目录不存在：' + rootPath);
    const root = stat.isDirectory() ? rootPath : path.dirname(rootPath);
    const rootFile = await this.detectRootFile(root);
    if (this.revision !== revision) return { cancelled: true };
    this.fileEncodings.clear();
    this.root = root;
    this.rootFile = rootFile;
    this.pushRecent(this.root);
    this.startWatch();
    this.emit('opened', { root: this.root, rootFile: this.rootFile });
    return this.info();
  }

  close() {
    this.revision = (this.revision || 0) + 1;
    this.stopWatch();
    this.fileEncodings.clear();
    this.root = '';
    this.rootFile = '';
  }

  info() {
    return {
      revision: this.revision,
      root: this.root,
      name: this.root ? path.basename(this.root) : '',
      rootFile: this.rootFile,
      recent: this.recent()
    };
  }

  async detectRootFile(root = this.root, opts = {}) {
    if (!root) return '';
    root = path.resolve(root);
    const defaultLocale = opts?.defaultLocale || this._defaultLocale();

    // 1. Persisted per-project root override (SHA-1 keyed)
    if (!opts?.ignorePersisted) {
      const key = projectRootKey(root);
      const rootMap = this.store?.get?.('project.rootFiles', null);
      let persisted = rootMap && typeof rootMap === 'object' ? rootMap[key] : '';
      if (typeof persisted !== 'string' || !persisted.trim()) {
        const direct = this.store?.get?.(`project.rootFiles.${key}`, '');
        persisted = typeof direct === 'string' ? direct : '';
      }
      if (typeof persisted === 'string' && persisted.trim()) {
        const cand = path.isAbsolute(persisted) ? path.resolve(persisted) : path.resolve(root, persisted);
        if (isValidProjectTexFile(cand, root)) {
          return cand;
        }
      }
    }

    if (this.store?.get?.('build.autoDetectRoot', true) === false) return root === this.root ? this.rootFile || '' : '';

    const inspectTex = async (file) => {
      try {
        const { text } = await readTextFile(file, { maxBytes: 65536, defaultLocale });
        const magic = parseMagicComments(text);
        const stripped = stripLatexComments(text);
        const isSubfiles = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{subfiles\}/.test(stripped);
        const hasDocClass = /\\documentclass\b/.test(stripped);
        const subMatch = stripped.match(/\\documentclass\s*\[([^\]]+)\]\s*\{subfiles\}/);
        const subfilesTarget = subMatch ? subMatch[1].trim() : '';
        const hasBeginDoc = /\\begin\s*\{document\}/.test(stripped);
        const includeCount = (stripped.match(/\\(?:input|include|subfile)\b/g) || []).length;
        return { file, magic, isSubfiles, hasDocClass, subfilesTarget, hasBeginDoc, includeCount };
      } catch {
        return null;
      }
    };

    const readMagicHead = async (f) => {
      if (!isValidProjectTexFile(f, root)) return '';
      try {
        return (await readTextFile(f, { maxBytes: 16384, defaultLocale })).text;
      } catch {
        return '';
      }
    };

    const PREFERRED = ['main.tex', 'root.tex', 'thesis.tex', 'paper.tex', 'document.tex', 'master.tex', 'book.tex'];
    for (const name of PREFERRED) {
      const file = path.join(root, name);
      if (!isValidProjectTexFile(file, root)) continue;
      const info = await inspectTex(file);
      if (info && info.hasDocClass && !info.isSubfiles) {
        if (info.magic.root) {
          const target = await resolveMagicRootChain(file, readMagicHead, 5);
          if (target && isValidProjectTexFile(target, root) && normFileKey(target) !== normFileKey(file)) {
            return target;
          }
        }
        return file;
      }
    }

    const candidates = [];
    async function walk(dir, depth) {
      if (depth > 4) return;
      let entries = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') && e.name !== '.') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORED_DIRS.has(e.name)) continue;
          await walk(full, depth + 1);
        } else if (/\.(tex|ltx)$/i.test(e.name)) {
          if (isValidProjectTexFile(full, root)) {
            candidates.push({ file: full, depth });
          }
        }
      }
    }
    await walk(root, 0);

    // Sort shallowest-first BEFORE slicing so deep subtrees never crowd out top-level files
    candidates.sort((a, b) => (a.depth - b.depth) || a.file.localeCompare(b.file));
    const sliced = candidates.slice(0, 120);

    const rootVotes = new Map();
    const addVote = (target) => {
      const k = normFileKey(target);
      const entry = rootVotes.get(k);
      if (entry) entry.count += 1;
      else rootVotes.set(k, { file: target, count: 1 });
    };
    const primaryRoots = [];
    const subfileEntries = [];
    const inspectedSet = new Set();

    for (const { file, depth } of sliced) {
      const info = await inspectTex(file);
      if (!info) continue;
      inspectedSet.add(normFileKey(file));

      if (info.magic.root) {
        const target = await resolveMagicRootChain(file, readMagicHead, 5);
        if (target && isValidProjectTexFile(target, root)) {
          addVote(target);
        }
      }
      if (info.subfilesTarget) {
        const target = resolveMagicRoot(file, info.subfilesTarget);
        if (target && isValidProjectTexFile(target, root)) {
          addVote(target);
        }
      }

      if (info.hasDocClass && !info.isSubfiles) {
        primaryRoots.push({ ...info, depth });
      } else if (info.isSubfiles) {
        subfileEntries.push({ ...info, depth });
      }
    }

    // Ensure any magic-root / subfile target outside the 120-file slice is still inspected
    for (const [k, { file: target }] of rootVotes.entries()) {
      if (inspectedSet.has(k)) continue;
      const info = await inspectTex(target);
      if (!info) continue;
      inspectedSet.add(k);
      const relParts = path.relative(root, path.resolve(target)).split(path.sep);
      const depth = Math.max(0, relParts.length - 1);
      if (info.hasDocClass && !info.isSubfiles) {
        primaryRoots.push({ ...info, depth });
      } else if (info.isSubfiles) {
        subfileEntries.push({ ...info, depth });
      }
    }

    if (primaryRoots.length > 0) {
      const score = (c) => {
        const votes = rootVotes.get(normFileKey(c.file))?.count || 0;
        const prefIdx = PREFERRED.indexOf(path.basename(c.file).toLowerCase());
        return votes * 60
          + (prefIdx >= 0 ? (25 - prefIdx) : 0)
          + (c.hasBeginDoc ? 20 : 0)
          + Math.min(c.includeCount, 20) * 2
          - c.depth * 40;
      };
      primaryRoots.sort((a, b) => (score(b) - score(a)) || (a.depth - b.depth) || a.file.localeCompare(b.file));
      return primaryRoots[0].file;
    }

    if (rootVotes.size > 0) {
      const topVoted = Array.from(rootVotes.values()).sort((a, b) => (b.count - a.count) || a.file.localeCompare(b.file));
      return topVoted[0].file;
    }
    if (subfileEntries.length > 0) return subfileEntries[0].file;
    return candidates[0]?.file || '';
  }

  startWatch(retries = 0) {
    this.stopWatch();
    if (!this.root) return;
    this._pendingFiles = new Set();
    try {
      const watcher = this.watcher = fs.watch(this.root, { recursive: true, persistent: false }, (_ev, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (/(^|[\\/])(\.git|node_modules|\.latex_cache|\.build|dist|release)([\\/]|$)|\.texora-tmp-/.test(name)) return;
        this._pendingFiles.add(path.join(this.root, name));
        clearTimeout(this._pending);
        this._pending = setTimeout(() => {
          const files = Array.from(this._pendingFiles || []);
          this._pendingFiles?.clear();
          if (!files.length) return;
          this.emit('changed', { file: files[files.length - 1], files });
        }, 260);
      });
      // Without a listener an unplugged drive or a deleted folder would crash the main process.
      watcher.on('error', (err) => {
        console.warn('[fs] watch failed', err.message);
        if (this.watcher !== watcher) return;
        this.stopWatch();
        if (retries >= 5) return;
        this._watchRetry = setTimeout(() => this.startWatch(retries + 1), 2000 * 2 ** retries);
        this._watchRetry.unref?.();
      });
    } catch (err) {
      console.warn('[fs] watch failed', err.message);
    }
  }

  stopWatch() {
    clearTimeout(this._watchRetry);
    clearTimeout(this._pending);
    this._pending = null;
    this._pendingFiles?.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
  }

  safePath(target) {
    if (!this.root) throw new Error('尚未打开项目');
    const resolved = path.resolve(this.root, target);
    const rel = path.relative(this.root, resolved);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('路径超出项目范围');
    return resolved;
  }

  async tree(dir = this.root, depth = 0, opts = {}) {
    if (!this.root) return [];
    const showHidden = Boolean(opts?.showHidden);
    const target = dir || this.root;
    let entries = [];
    try {
      entries = await fsp.readdir(target, { withFileTypes: true });
    } catch {
      return [];
    }
    const nodes = [];
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh');
    });
    for (const e of entries) {
      if (!showHidden && IGNORED_DIRS.has(e.name)) continue;
      if (showHidden && e.name === 'node_modules') continue;
      if (!showHidden && e.name.startsWith('.') && !['.latexmkrc', '.gitignore'].includes(e.name)) {
        if (e.isDirectory()) continue;
      }
      const full = path.join(target, e.name);
      if (e.isDirectory()) {
        const isHeavyHidden = e.name === '.git' || e.name === '.svn' || e.name === '.hg';
        const maxDepth = isHeavyHidden ? depth + 1 : 4;
        nodes.push({
          type: 'dir',
          name: e.name,
          path: full,
          hidden: e.name.startsWith('.'),
          expanded: depth < 1 && !e.name.startsWith('.'),
          children: depth < maxDepth ? await this.tree(full, depth + 1, opts) : []
        });
      } else {
        let size = 0;
        try {
          size = (await fsp.stat(full)).size;
        } catch {}
        nodes.push({ type: 'file', name: e.name, path: full, size, ext: path.extname(e.name).toLowerCase(), hidden: e.name.startsWith('.') });
      }
    }
    return nodes;
  }

  async read(file, opts = {}) {
    const full = path.isAbsolute(file) ? file : this.safePath(file);
    // Taken before reading: a write in between then shows up as a later change.
    const mtime = (await fsp.stat(full)).mtimeMs;
    const buf = await fsp.readFile(full);
    if (isBinaryBuffer(buf, full) && !isTextFile(full)) return { binary: true, size: buf.length, path: full };
    const decoded = detectAndDecode(buf, {
      hintEncoding: opts?.encoding || opts?.hintEncoding,
      defaultLocale: opts?.defaultLocale || this._defaultLocale()
    });
    this.fileEncodings.set(normFileKey(full), {
      encoding: decoded.encoding,
      bom: decoded.bom,
      eol: decoded.eol
    });
    const magic = /\.(tex|ltx)$/i.test(full) ? parseMagicComments(decoded.text) : null;
    return {
      text: decoded.text,
      path: full,
      mtime,
      encoding: decoded.encoding,
      bom: decoded.bom,
      eol: decoded.eol,
      magic
    };
  }

  /**
   * With `opts.expectedMtime`, a file that changed on disk since then is left alone and
   * `{ conflict: true, disk }` is returned. A file that no longer exists is written again.
   */
  async write(file, text, opts = {}) {
    const full = path.isAbsolute(file) ? file : this.safePath(file);
    const key = normFileKey(full);
    const prev = this.fileEncodings.get(key);
    const reqEnc = opts?.encoding ? normalizeEncoding(opts.encoding) : '';
    const encoding = reqEnc || prev?.encoding || 'utf-8';
    const supportsBom = (enc) => enc === 'utf-8' || enc === 'utf-16le' || enc === 'utf-16be';
    let bom;
    if (opts?.bom !== undefined) {
      bom = supportsBom(encoding) ? Boolean(opts.bom) : false;
    } else if (reqEnc && reqEnc !== prev?.encoding) {
      bom = reqEnc === 'utf-16le' || reqEnc === 'utf-16be';
    } else {
      bom = supportsBom(encoding) ? Boolean(prev?.bom) : false;
    }
    const content = String(text ?? '');
    const encoded = encodeText(content, encoding, { bom });
    const storedBom = supportsBom(encoded.encoding) ? bom : false;
    const eol = content.includes('\n') ? detectEol(content) : (prev?.eol || 'LF');
    const parentDir = path.dirname(full);
    await fsp.mkdir(parentDir, { recursive: true });
    let existingMode;
    try { existingMode = (await fsp.stat(full)).mode; } catch {}
    const tmp = path.join(parentDir, `.${path.basename(full)}.texora-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fsp.writeFile(tmp, encoded.buffer, existingMode ? { mode: existingMode } : undefined);
      if (Number.isFinite(opts?.expectedMtime)) {
        const current = await fsp.stat(full).catch(() => null);
        if (current && current.mtimeMs !== opts.expectedMtime) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return { conflict: true, disk: await this.read(full) };
        }
      }
      await replaceFile(tmp, full);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    this.fileEncodings.set(key, {
      encoding: encoded.encoding,
      bom: storedBom,
      eol
    });
    const res = { path: full, mtime: (await fsp.stat(full)).mtimeMs, encoding: encoded.encoding };
    if (encoded.unencodableCount) res.unencodableCount = encoded.unencodableCount;
    return res;
  }

  async createFile(targetDir, name, content = '') {
    const dir = path.isAbsolute(targetDir) ? targetDir : this.safePath(targetDir);
    let full = childPath(dir, name);
    const fullDir = path.dirname(full);
    const ext = path.extname(full);
    const base = path.basename(full, ext);
    let i = 1;
    while (fs.existsSync(full)) {
      full = path.join(fullDir, `${base}-${i++}${ext}`);
    }
    await fsp.mkdir(fullDir, { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
    return full;
  }

  async createDir(targetDir, name) {
    const dir = path.isAbsolute(targetDir) ? targetDir : this.safePath(targetDir);
    const full = childPath(dir, name);
    await fsp.mkdir(full, { recursive: true });
    return full;
  }

  async rename(from, to) {
    const src = path.isAbsolute(from) ? from : this.safePath(from);
    const dst = childPath(path.dirname(src), to);
    await fsp.rename(src, dst);
    this._transferEncodingKey(src, dst);
    return dst;
  }

  /** Move a file or folder into another directory (drag & drop). */
  async moveInto(from, targetDir) {
    const src = path.isAbsolute(from) ? from : this.safePath(from);
    const dir = path.isAbsolute(targetDir) ? targetDir : this.safePath(targetDir);
    const dst = path.join(dir, path.basename(src));
    if (path.resolve(dst) === path.resolve(src)) return src;
    const relToSrc = path.relative(path.resolve(src), path.resolve(dir));
    if (relToSrc === '' || (!relToSrc.startsWith('..' + path.sep) && relToSrc !== '..' && !path.isAbsolute(relToSrc))) {
      throw new Error('不能将文件夹移动到自身或其子目录中');
    }
    if (fs.existsSync(dst)) {
      throw new Error(`目标目录已存在同名项：${path.basename(src)}`);
    }
    await fsp.rename(src, dst);
    this._transferEncodingKey(src, dst);
    return dst;
  }

  async remove(target) {
    const full = path.isAbsolute(target) ? target : this.safePath(target);
    const stat = await fsp.stat(full);
    if (stat.isDirectory()) await fsp.rm(full, { recursive: true, force: true });
    else await fsp.unlink(full);
    this._removeEncodingKey(full);
    return true;
  }

  async saveImage(dir, filename, base64) {
    const full = path.isAbsolute(dir) ? dir : this.safePath(dir);
    await fsp.mkdir(full, { recursive: true });
    const data = Buffer.from(base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    let target = childPath(full, filename);
    const targetDir = path.dirname(target);
    const ext = path.extname(target);
    const base = path.basename(target, ext);
    let i = 1;
    while (fs.existsSync(target)) target = path.join(targetDir, `${base}-${i++}${ext}`);
    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.writeFile(target, data);
    return { path: target, size: data.length };
  }

  /** Recursively collect assets useful for completion / thumbnails. */
  async assets() {
    if (!this.root) return { tex: [], styles: [], images: [], bib: [], all: [] };
    const tex = [];
    const styles = [];
    const images = [];
    const bib = [];
    const all = [];
    const walk = async (dir, depth) => {
      if (depth > 5 || all.length > 4000) return;
      let entries = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full, depth + 1);
        else {
          const rel = path.relative(this.root, full).split(path.sep).join('/');
          all.push(rel);
          if (/\.(tex|ltx)$/i.test(e.name)) tex.push(rel);
          else if (/\.(sty|cls)$/i.test(e.name)) styles.push(rel);
          else if (isImageFile(full)) images.push(rel);
          else if (/\.bib$/i.test(e.name)) bib.push(rel);
        }
      }
    };
    await walk(this.root, 0);
    return { tex, styles, images, bib, all };
  }
}

module.exports = { ProjectService, isTextFile, isImageFile, IGNORED_DIRS, projectRootKey, stripLatexComments };
