'use strict';
/**
 * TeX installation discovery: distributions, engines, helper tools,
 * installed packages (for auto-completion), local fonts, and package install.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run, capture } = require('./run');

const windows = process.platform === 'win32';
const ENGINE_BINARIES = {
  // Core TeX engines
  xelatex: 'xelatex.exe',
  pdflatex: 'pdflatex.exe',
  lualatex: 'lualatex.exe',
  latex: 'latex.exe',
  platex: 'platex.exe',
  uplatex: 'uplatex.exe',
  tectonic: 'tectonic.exe',
  // Build wrappers & bibliography
  latexmk: 'latexmk.exe',
  bibtex: 'bibtex.exe',
  bibtex8: 'bibtex8.exe',
  upbibtex: 'upbibtex.exe',
  pbibtex: 'pbibtex.exe',
  biber: 'biber.exe',
  // DVI / PS / Index / Glossaries
  dvips: 'dvips.exe',
  ps2pdf: 'ps2pdf.exe',
  dvipdfmx: 'dvipdfmx.exe',
  makeindex: 'makeindex.exe',
  makeglossaries: 'makeglossaries.exe',
  'makeglossaries-lite': 'makeglossaries-lite.exe',
  xindy: 'xindy.exe',
  // Scripting & TeX helpers
  perl: 'perl.exe',
  synctex: 'synctex.exe',
  chktex: 'chktex.exe',
  latexdiff: 'latexdiff.exe',
  kpsewhich: 'kpsewhich.exe',
  mpm: 'mpm.exe',
  tlmgr: 'tlmgr.bat',
  // PDF / Ghostscript tools
  pdftocairo: 'pdftocairo.exe',
  pdftoppm: 'pdftoppm.exe',
  pdftohtml: 'pdftohtml.exe',
  pdftotext: 'pdftotext.exe',
  pdfinfo: 'pdfinfo.exe',
  mgs: 'mgs.exe'
};

const EXTERNAL_TOOLS = new Set([
  'pdftocairo', 'pdftoppm', 'pdftohtml', 'pdftotext', 'pdfinfo',
  'mgs', 'latexdiff', 'chktex',
  'perl', 'ps2pdf', 'tectonic'
]);

const INSTALLABLE_TEX_FILE_RE = /\.(?:sty|cls|def|cfg|fd|bbx|cbx|lbx|dbx|bst|clo|lco|dfu|enc|map|tfm|vf|pfb|pfa|mf|ist|lua)$/i;
const SAFE_PKG_OR_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9@_\-.]*$/;
const LOGIN_SHELL_ENV_KEYS = ['PATH', 'TEXINPUTS', 'BIBINPUTS', 'BSTINPUTS', 'TEXMFHOME', 'TEXMFVAR', 'TEXMFCONFIG'];

function isSafePackageOrFile(input) {
  if (typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.includes('..')) return false;
  if (!SAFE_PKG_OR_FILE_RE.test(trimmed)) return false;
  if (trimmed in Object.prototype || trimmed === 'prototype' || trimmed === '__proto__') return false;
  return true;
}

function candidateDirs({
  platform = process.platform,
  env = process.env,
  fsImpl = fs,
  homedir = os.homedir()
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const dirs = [];
  const seen = new Set();
  const push = (dir) => {
    if (!dir) return;
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };
  const dirExists = (dir) => {
    try { return Boolean(dir) && fsImpl.existsSync(dir); } catch { return false; }
  };
  const listYearsDesc = (baseDir) => {
    try {
      return fsImpl.readdirSync(baseDir)
        .filter((n) => /^\d{4}$/.test(String(n)))
        .sort((a, b) => Number(b) - Number(a));
    } catch {
      return [];
    }
  };

  if (isWin) {
    const sysDrive = (/^([A-Za-z]):/.exec(env.SystemDrive || '')?.[1] || 'C').toUpperCase();
    const allDrives = [sysDrive, ...'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter((d) => d !== sysDrive)];
    const drives = allDrives.filter((d) => dirExists(`${d}:\\`));
    const local = env.LOCALAPPDATA || '';
    const appdata = env.APPDATA || '';
    const userProfile = env.USERPROFILE || homedir || '';
    const pf = env.ProgramFiles || `${sysDrive}:\\Program Files`;
    const pf86 = env['ProgramFiles(x86)'] || `${sysDrive}:\\Program Files (x86)`;
    const programData = env.ProgramData || `${sysDrive}:\\ProgramData`;
    const scoopRoot = env.SCOOP || (userProfile ? p.join(userProfile, 'scoop') : '');

    // 1. TeX Live (dynamic years descending, both bin\windows and bin\win32)
    for (const d of drives) {
      for (const year of listYearsDesc(`${d}:\\texlive`)) {
        push(`${d}:\\texlive\\${year}\\bin\\windows`);
        push(`${d}:\\texlive\\${year}\\bin\\win32`);
      }
      for (const year of listYearsDesc(`${d}:\\Program Files\\texlive`)) {
        push(`${d}:\\Program Files\\texlive\\${year}\\bin\\windows`);
        push(`${d}:\\Program Files\\texlive\\${year}\\bin\\win32`);
      }
    }
    const pfTexlive = p.join(pf, 'texlive');
    for (const year of listYearsDesc(pfTexlive)) {
      push(p.join(pfTexlive, year, 'bin', 'windows'));
      push(p.join(pfTexlive, year, 'bin', 'win32'));
    }

    // 2. MiKTeX (standard, 2.9, per-drive portable, CTeX)
    if (local) {
      push(p.join(local, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'));
      push(p.join(local, 'Programs', 'MiKTeX', 'miktex', 'bin'));
      push(p.join(local, 'Programs', 'MiKTeX 2.9', 'miktex', 'bin', 'x64'));
    }
    push(p.join(pf, 'MiKTeX', 'miktex', 'bin', 'x64'));
    push(p.join(pf, 'MiKTeX', 'miktex', 'bin'));
    push(p.join(pf, 'MiKTeX 2.9', 'miktex', 'bin', 'x64'));
    push(p.join(pf, 'MiKTeX 2.9', 'miktex', 'bin'));
    push(p.join(pf86, 'MiKTeX', 'miktex', 'bin'));
    push(p.join(pf86, 'MiKTeX 2.9', 'miktex', 'bin'));
    if (appdata) push(p.join(appdata, 'MiKTeX', 'miktex', 'bin', 'x64'));
    for (const d of drives) {
      push(`${d}:\\MiKTeX\\miktex\\bin\\x64`);
      push(`${d}:\\MiKTeX\\miktex\\bin`);
      push(`${d}:\\MiKTeX\\texmfs\\install\\miktex\\bin\\x64`);
      push(`${d}:\\MiKTeX\\texmfs\\install\\miktex\\bin`);
      push(`${d}:\\miktex-portable\\texmfs\\install\\miktex\\bin\\x64`);
      push(`${d}:\\CTeX\\MiKTeX\\miktex\\bin`);
      push(`${d}:\\CTeX\\MiKTeX\\miktex\\bin\\x64`);
    }

    // 3. TinyTeX (windows & win32)
    if (appdata) {
      push(p.join(appdata, 'TinyTeX', 'bin', 'windows'));
      push(p.join(appdata, 'TinyTeX', 'bin', 'win32'));
    }
    if (local) {
      push(p.join(local, 'Programs', 'TinyTeX', 'bin', 'windows'));
      push(p.join(local, 'Programs', 'TinyTeX', 'bin', 'win32'));
      push(p.join(local, 'TinyTeX', 'bin', 'windows'));
      push(p.join(local, 'TinyTeX', 'bin', 'win32'));
    }

    // 4. Scoop / Chocolatey / WinGet
    if (scoopRoot) {
      push(p.join(scoopRoot, 'shims'));
      push(p.join(scoopRoot, 'apps', 'miktex', 'current', 'texmfs', 'install', 'miktex', 'bin', 'x64'));
      push(p.join(scoopRoot, 'apps', 'texlive', 'current', 'bin', 'windows'));
      push(p.join(scoopRoot, 'apps', 'texlive', 'current', 'bin', 'win32'));
      push(p.join(scoopRoot, 'apps', 'tectonic', 'current'));
    }
    push(p.join(programData, 'chocolatey', 'bin'));
    if (local) push(p.join(local, 'Microsoft', 'WinGet', 'Links'));

    // 5. Strawberry Perl (per existing drive)
    for (const d of drives) {
      push(`${d}:\\Strawberry\\perl\\bin`);
      push(`${d}:\\Strawberry\\c\\bin`);
    }
    return dirs;
  }

  if (platform === 'darwin') {
    push('/Library/TeX/texbin');
    for (const year of listYearsDesc('/usr/local/texlive')) {
      push(`/usr/local/texlive/${year}/bin/universal-darwin`);
      push(`/usr/local/texlive/${year}/bin/x86_64-darwin`);
    }
    if (homedir) {
      push(p.join(homedir, 'Library', 'TinyTeX', 'bin', 'universal-darwin'));
      push(p.join(homedir, 'Library', 'TinyTeX', 'bin', 'x86_64-darwin'));
    }
    push('/opt/homebrew/bin');
    push('/usr/local/bin');
    push('/opt/local/bin');
    if (homedir) push(p.join(homedir, '.nix-profile', 'bin'));
    push('/nix/var/nix/profiles/default/bin');
    if (homedir) push(p.join(homedir, '.local', 'bin'));
    return dirs;
  }

  // Linux / other POSIX
  for (const year of listYearsDesc('/usr/local/texlive')) {
    push(`/usr/local/texlive/${year}/bin/x86_64-linux`);
    push(`/usr/local/texlive/${year}/bin/aarch64-linux`);
  }
  if (homedir) {
    push(p.join(homedir, '.TinyTeX', 'bin', 'x86_64-linux'));
    push(p.join(homedir, '.TinyTeX', 'bin', 'aarch64-linux'));
  }
  push('/usr/local/bin');
  push('/usr/bin');
  if (homedir) push(p.join(homedir, '.local', 'bin'));
  return dirs;
}

const CANDIDATE_DIRS = () => candidateDirs();

function captureLoginShellEnv({
  platform = process.platform,
  shell = process.env.SHELL,
  timeout = 2500,
  execFileSyncImpl = execFileSync
} = {}) {
  if (platform === 'win32') return {};
  const sh = String(shell || '').trim() || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const START = '__TEXORA_ENV_START__';
  const END = '__TEXORA_ENV_END__';
  const isFish = /(?:^|\/)fish$/i.test(sh);
  const script = isFish
    ? `printf '${START}\\0'; for k in ${LOGIN_SHELL_ENV_KEYS.join(' ')}; if set -q $k; printf '%s=%s\\0' $k (string join ':' $$k); end; end; printf '${END}\\0'`
    : `printf '${START}\\0'; ${LOGIN_SHELL_ENV_KEYS.map((k) => `printf '${k}=%s\\0' "\${${k}-}"`).join('; ')}; printf '${END}\\0'`;
  let out = '';
  try {
    out = String(execFileSyncImpl(sh, ['-lc', script], {
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }) || '');
  } catch {
    return {};
  }
  const startMarker = `${START}\0`;
  const startIdx = out.indexOf(startMarker);
  if (startIdx < 0) return {};
  const bodyStart = startIdx + startMarker.length;
  const endIdx = out.indexOf(END, bodyStart);
  if (endIdx < 0) return {};
  const result = {};
  const allowed = new Set(LOGIN_SHELL_ENV_KEYS);
  for (const entry of out.slice(bodyStart, endIdx).split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const val = entry.slice(eq + 1);
    if (allowed.has(key) && val !== '') result[key] = val;
  }
  return result;
}

function splitSearchPaths(raw, platform = process.platform) {
  const str = String(raw || '');
  if (!str.trim()) return [];
  const isWin = platform === 'win32';
  // On Windows, never split on ':' because drive letters like C:\foo contain ':'.
  const sepRe = isWin ? /[\r\n;]+/ : /[\r\n:;]+/;
  const out = [];
  const seen = new Set();
  for (let part of str.split(sepRe)) {
    part = part.trim();
    if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
      part = part.slice(1, -1).trim();
    }
    if (!part) continue;
    const key = isWin ? part.toLowerCase() : part;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

function mergeKpathseaVar(configuredRaw, inheritedRaw, platform = process.platform) {
  const isWin = platform === 'win32';
  const delim = isWin ? ';' : ':';
  const configured = splitSearchPaths(configuredRaw, platform);
  const inherited = String(inheritedRaw || '').trim();
  if (!configured.length) {
    if (!inherited) return undefined;
    return inherited.endsWith(delim) ? inherited : inherited + delim;
  }
  const inheritedParts = inherited
    ? inherited.split(delim).map((s) => s.trim()).filter(Boolean)
    : [];
  const merged = [];
  const seen = new Set();
  for (const item of [...configured, ...inheritedParts]) {
    const key = isWin ? item.toLowerCase() : item;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  // Trailing delimiter is mandatory in kpathsea so default TeX trees remain searched.
  return merged.join(delim) + delim;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function findInDir(dir, name, isWin = windows) {
  if (!dir || !name) return '';
  let candidates;
  if (isWin) {
    if (/\.exe$/i.test(name)) {
      candidates = [name, name.replace(/\.exe$/i, '.bat'), name.replace(/\.exe$/i, '.cmd')];
    } else if (/\.bat$/i.test(name)) {
      candidates = [name, name.replace(/\.bat$/i, '.exe'), name.replace(/\.bat$/i, '.cmd')];
    } else {
      candidates = [name, `${name}.exe`, `${name}.bat`, `${name}.cmd`];
    }
  } else {
    candidates = [name];
  }
  for (const cand of candidates) {
    const full = path.join(dir, cand);
    if (isFile(full)) return full;
  }
  return '';
}

function findInPath(bin, opts = {}) {
  const isWin = opts.isWin !== undefined ? Boolean(opts.isWin) : windows;
  const extraDirs = Array.isArray(opts.extraDirs) ? opts.extraDirs : [];
  const fallbackDirs = Array.isArray(opts.fallbackDirs) ? opts.fallbackDirs : [];
  const envPath = opts.envPath !== undefined ? opts.envPath : (process.env.PATH || '');
  const delim = isWin ? ';' : ':';
  const rawDirs = [...extraDirs, ...String(envPath).split(delim).filter(Boolean), ...fallbackDirs];
  const seen = new Set();
  for (const dir of rawDirs) {
    if (!dir) continue;
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = findInDir(dir, bin, isWin);
    if (hit) return hit;
  }
  return '';
}

function parseMpmList(text){
  const names=[];
  for(const line of text.split(/\r?\n/).map(value=>value.trim())){
    const row=line.match(/^(true|false|i|u|-)\s+\d+\s+\d+\s+([a-zA-Z0-9@_.-]+)$/i);
    if(row){if(/^(true|i)$/i.test(row[1]))names.push(row[2]);continue;}
    if(/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(line)&&!/^(true|false|listing|packages?|mpm|usage|warning|error)$/i.test(line))names.push(line);
  }
  return names;
}

function parseMpmFindPackage(text, filename = '') {
  const stem = String(filename || '').replace(INSTALLABLE_TEX_FILE_RE, '').toLowerCase();
  const candidates = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:mpm|miktex|sorry|warning|error|usage|the|no|cannot|failed)\b/i.test(line)) continue;
    if (isSafePackageOrFile(line) && !/^(?:true|false|none)$/i.test(line)) {
      candidates.push(line);
    }
  }
  if (!candidates.length) return '';
  if (stem) {
    const exact = candidates.find((c) => c.toLowerCase() === stem);
    if (exact) return exact;
  }
  return candidates[0];
}

function parseTlmgrFileSearch(text, filename = '') {
  const targetSuffix = filename ? '/' + String(filename).toLowerCase() : '';
  const stem = String(filename || '').replace(INSTALLABLE_TEX_FILE_RE, '').toLowerCase();
  const entries = [];
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!/^\s/.test(rawLine)) {
      const m = trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9@_\-.]*):$/);
      if (m && isSafePackageOrFile(m[1]) && !/^(?:tlmgr|warning|error|http|https)$/i.test(m[1])) {
        current = { pkg: m[1], paths: [] };
        entries.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (current) current.paths.push(trimmed);
  }
  if (!entries.length) return '';
  const isMeta = (pkg) => /^(?:collection|scheme)-/i.test(pkg);
  const isRuntimeHit = (e) => e.paths.some((p) => {
    const low = p.replace(/\\/g, '/').toLowerCase();
    return (!targetSuffix || low.endsWith(targetSuffix)) && !/(?:^|\/)(?:doc|source)\//.test(low);
  });
  const runtimeHits = entries.filter((e) => !isMeta(e.pkg) && isRuntimeHit(e));
  if (runtimeHits.length) {
    const exact = stem && runtimeHits.find((e) => e.pkg.toLowerCase() === stem);
    return (exact || runtimeHits[0]).pkg;
  }
  const nonMeta = entries.filter((e) => !isMeta(e.pkg));
  if (nonMeta.length) {
    const exact = stem && nonMeta.find((e) => e.pkg.toLowerCase() === stem);
    return (exact || nonMeta[0]).pkg;
  }
  return entries[0].pkg;
}

class TexEnv {
  constructor(store, userDataDir, opts = {}) {
    this.store = store;
    this.cacheFile = path.join(userDataDir, 'tex-cache.json');
    this.cache = this._readCache();
    this.binDir = '';
    this.tools = {};
    this.distro = '';
    this.env = null;
    this._platform = opts.platform || process.platform;
    this._envOverride = opts.env || null;
    this._candidateDirsOverride = typeof opts.candidateDirs === 'function' ? opts.candidateDirs : null;
  }

  _readCache() {
    try {
      return JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
    } catch {
      return {};
    }
  }

  _writeCache() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 2));
    } catch {}
  }

  _binDirFrom(exePath) {
    return exePath ? path.dirname(exePath) : '';
  }

  detect() {
    const isWin = this._platform === 'win32';
    const baseEnv = this._envOverride || process.env;
    const configured = (this.store.get('tex.binPath', '') || '').trim();
    const extraDirs = splitSearchPaths(this.store.get('tex.extraPath', ''), this._platform);
    const envPath = baseEnv.PATH || '';
    const pathDirs = envPath.split(isWin ? ';' : ':').filter(Boolean);
    const candDirs = this._candidateDirsOverride
      ? this._candidateDirsOverride()
      : candidateDirs({ platform: this._platform, env: baseEnv });
    const found = {};
    const binaryName = (key) => (isWin ? ENGINE_BINARIES[key] : key === 'mgs' ? 'gs' : key);
    const engineKeys = ['xelatex', 'pdflatex', 'lualatex', 'latex'];
    const dirs = [configured, ...extraDirs, ...pathDirs, ...candDirs].filter(Boolean);
    const binDir = dirs.find((dir) => engineKeys.some((k) => Boolean(findInDir(dir, binaryName(k), isWin)))) || '';

    for (const key of Object.keys(ENGINE_BINARIES)) {
      const name = binaryName(key);
      const local = binDir ? findInDir(binDir, name, isWin) : '';
      if (local) {
        found[key] = local;
      } else if (key === 'perl' && isWin && binDir) {
        // Prefer TeX Live's bundled tlperl before external PATH / fallback candidateDirs
        const tlperl = path.resolve(binDir, '..', '..', 'tlpkg', 'tlperl', 'bin', 'perl.exe');
        found.perl = isFile(tlperl)
          ? tlperl
          : findInPath(name, { isWin, extraDirs, envPath, fallbackDirs: candDirs });
      } else if (EXTERNAL_TOOLS.has(key)) {
        found[key] = findInPath(name, { isWin, extraDirs, envPath, fallbackDirs: candDirs });
      } else if (!binDir) {
        found[key] = findInPath(name, { isWin, extraDirs, envPath });
      } else {
        found[key] = '';
      }
    }
    if (isWin && !found.mgs) {
      found.mgs = findInPath('gswin64c.exe', { isWin, extraDirs, envPath, fallbackDirs: candDirs })
        || findInPath('gswin32c.exe', { isWin, extraDirs, envPath, fallbackDirs: candDirs });
    }
    this.binDir = binDir;
    this.tools = found;
    this.distro = this._detectDistro(binDir);
    const installation = path.resolve(binDir || '.').toLowerCase() + '|' + this.distro;
    if (this.cache.installation !== installation) {
      for (const key of ['packages', 'packagesAt', 'sty', 'styAt', 'version']) delete this.cache[key];
      this.cache.installation = installation;
      this._writeCache();
    }
    this.refreshEnv();
    return this.info();
  }

  _detectDistro(binDir) {
    if (!binDir) return 'none';
    const isWin = this._platform === 'win32';
    const lower = binDir.toLowerCase();
    if (lower.includes('tinytex')) return 'tinytex';
    if (lower.includes('texlive')) return 'texlive';
    if (lower.includes('miktex') || exists(path.join(binDir, isWin ? 'mpm.exe' : 'mpm')) || exists(path.join(binDir, 'miktex-console.exe'))) {
      return 'miktex';
    }
    if (exists(path.join(binDir, 'tlmgr')) || exists(path.join(binDir, 'tlmgr.bat')) || exists(path.join(binDir, 'tlmgr.exe')) || lower.includes('texlive')) {
      return 'texlive';
    }
    return 'unknown';
  }

  refreshEnv() {
    this.env = this._buildEnv();
    return this.env;
  }

  _buildEnv() {
    const isWin = this._platform === 'win32';
    const delim = isWin ? ';' : ':';
    const baseEnv = this._envOverride || process.env;
    const env = {};

    // 1. Merge PATH: binDir > configured tex.binPath > tex.extraPath > inherited PATH
    const configuredBin = (this.store.get('tex.binPath', '') || '').trim();
    const extraPath = splitSearchPaths(this.store.get('tex.extraPath', ''), this._platform);
    const existingPath = String(baseEnv.PATH || '').split(delim).map((s) => s.trim()).filter(Boolean);
    const pathList = [];
    const seenPath = new Set();
    for (const dir of [this.binDir, configuredBin, ...extraPath, ...existingPath]) {
      if (!dir) continue;
      const key = isWin ? dir.toLowerCase() : dir;
      if (seenPath.has(key)) continue;
      seenPath.add(key);
      pathList.push(dir);
    }
    if (pathList.length) env.PATH = pathList.join(delim);

    // 2. Kpathsea search paths (TEXINPUTS / BIBINPUTS / BSTINPUTS)
    const texinputs = mergeKpathseaVar(this.store.get('tex.texinputs', ''), baseEnv.TEXINPUTS, this._platform);
    const bibinputs = mergeKpathseaVar(this.store.get('tex.bibinputs', ''), baseEnv.BIBINPUTS, this._platform);
    const bstinputs = mergeKpathseaVar(this.store.get('tex.bstinputs', ''), baseEnv.BSTINPUTS, this._platform);
    if (texinputs) env.TEXINPUTS = texinputs;
    if (bibinputs) env.BIBINPUTS = bibinputs;
    if (bstinputs) env.BSTINPUTS = bstinputs;

    // 3. Inherited TEXMF* variables
    if (baseEnv.TEXMFHOME) env.TEXMFHOME = baseEnv.TEXMFHOME;
    if (baseEnv.TEXMFVAR) env.TEXMFVAR = baseEnv.TEXMFVAR;
    if (baseEnv.TEXMFCONFIG) env.TEXMFCONFIG = baseEnv.TEXMFCONFIG;

    // 4. MiKTeX auto-install policy ('always' | 'follow' | 'never', default 'always', never '2')
    const miktexPolicy = this.store.get('build.miktexAutoInstall', 'always') || 'always';
    const autoInstallPolicy = this.store.get('build.autoInstallMissing', 'ask') || 'ask';
    if (miktexPolicy === 'never') {
      env.MIKTEX_AUTOINSTALL = '0';
    } else if (miktexPolicy === 'follow') {
      env.MIKTEX_AUTOINSTALL = autoInstallPolicy === 'auto' ? '1' : '0';
    } else {
      env.MIKTEX_AUTOINSTALL = '1';
    }

    return env;
  }

  get(name) {
    return this.tools[name] || '';
  }

  packageManager(){
    const name=this.distro==='miktex'?'mpm':['texlive','tinytex'].includes(this.distro)?'tlmgr':'';
    return name&&this.tools[name]?{name,exe:this.tools[name]}:null;
  }

  info() {
    const tools = this.tools;
    return {
      distro: this.distro,
      binDir: this.binDir,
      engines: {
        xelatex: !!tools.xelatex,
        pdflatex: !!tools.pdflatex,
        lualatex: !!tools.lualatex,
        latex: !!tools.latex,
        latexmk: !!tools.latexmk,
        bibtex: !!tools.bibtex,
        biber: !!tools.biber
      },
      tools: {
        synctex: tools.synctex,
        chktex: tools.chktex,
        latexdiff: tools.latexdiff,
        pdftocairo: tools.pdftocairo,
        pdftoppm: tools.pdftoppm,
        mgs: tools.mgs,
        pdftohtml: tools.pdftohtml,
        pdfinfo: tools.pdfinfo,
        pdftotext: tools.pdftotext,
        kpsewhich: tools.kpsewhich,
        mpm: tools.mpm,
        tlmgr: tools.tlmgr,
        dvips: tools.dvips,
        ps2pdf: tools.ps2pdf,
        dvipdfmx: tools.dvipdfmx,
        makeindex: tools.makeindex,
        makeglossaries: tools.makeglossaries,
        makeglossariesLite: tools['makeglossaries-lite'],
        xindy: tools.xindy,
        perl: tools.perl,
        bibtex8: tools.bibtex8,
        platex: tools.platex,
        uplatex: tools.uplatex,
        upbibtex: tools.upbibtex,
        pbibtex: tools.pbibtex,
        tectonic: tools.tectonic
      },
      version: this.cache.version || ''
    };
  }

  async version() {
    const installation=this.cache.installation;
    const exe = this.tools.xelatex || this.tools.pdflatex || this.tools.lualatex || this.tools.latex;
    if (!exe) return '';
    const out = await capture(exe, ['--version'], { timeout: 15000, env: this.env });
    const first = out.split(/\r?\n/).find((l) => /TeX|version/i.test(l)) || out.split(/\r?\n/)[0] || '';
    return installation===this.cache.installation?first.trim().slice(0, 120):'';
  }

  /** Installed LaTeX packages, cached for a day. */
  async packages(force = false) {
    const now = Date.now();
    if (!force && this.cache.packages && now - (this.cache.packagesAt || 0) < 86400000) {
      return this.cache.packages;
    }
    let names = [];
    const installation=this.cache.installation;
    const manager=this.packageManager();
    if(!manager)return [];
    try {
      if (manager.name==='mpm') {
        const result=await run(manager.exe,['--list'],{timeout:60000,env:this.env});
        if(result.code!==0)throw Error(result.output||'mpm 查询失败');
        const out=result.file?await fsp.readFile(result.file,'utf8'):result.output;
        names = parseMpmList(out);
      } else {
        const result = await run(manager.exe, ['info', '--only-installed', '--data', 'name'], {
          timeout: 90000,
          env: this.env
        });
        if(result.code!==0)throw Error(result.output||'tlmgr 查询失败');
        const out=result.file?await fsp.readFile(result.file,'utf8'):result.output;
        names = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[a-zA-Z0-9@_\-.]+$/.test(l));
      }
    } catch (err) {
      console.warn('[tex] package list failed', err.message);
      return installation===this.cache.installation?(this.cache.packages||[]):[];
    }
    if(installation!==this.cache.installation)return [];
    names = Array.from(new Set(names)).sort();
    this.cache.packages = names;
    this.cache.packagesAt = now;
    this._writeCache();
    return names;
  }

  /** Public per-package metadata, used by the Packages settings panel. */
  async searchPackages(query = '', limit = 200) {
    const list = await this.packages();
    const q = query.toLowerCase();
    const hits = q ? list.filter((n) => n.toLowerCase().includes(q)) : list;
    return { total: list.length, items: hits.slice(0, limit) };
  }

  async resolvePackageForFile(filename) {
    if (!isSafePackageOrFile(filename)) return '';
    const raw = filename.trim();
    if (!INSTALLABLE_TEX_FILE_RE.test(raw)) return raw;
    const stem = raw.replace(INSTALLABLE_TEX_FILE_RE, '').toLowerCase();
    const fallback = isSafePackageOrFile(stem) ? stem : '';
    const manager = this.packageManager();
    if (!manager) return fallback;
    try {
      if (manager.name === 'mpm') {
        const res = await run(manager.exe, [`--find-package=${raw}`], { timeout: 60000, env: this.env });
        if (res.code === 0) {
          const found = parseMpmFindPackage(res.output, raw);
          if (found && isSafePackageOrFile(found)) return found;
        }
      } else {
        const res = await run(manager.exe, ['search', '--global', '--file', `/${raw}`], { timeout: 60000, env: this.env });
        if (res.code === 0) {
          const found = parseTlmgrFileSearch(res.output, raw);
          if (found && isSafePackageOrFile(found)) return found;
        }
      }
    } catch {}
    return fallback;
  }

  async installPackage(nameOrFile, opts) {
    const policy = this.store.get('build.autoInstallMissing', 'ask');
    const mirrorOverride = typeof opts === 'string' ? opts : (opts && typeof opts === 'object' ? opts.mirror : '');
    const mirror = mirrorOverride || this.store.get('build.mirror', '');
    if (!isSafePackageOrFile(nameOrFile)) {
      return { ok: false, error: '非法宏包名' };
    }
    const raw = nameOrFile.trim();
    if (policy === 'never') return { ok: false, error: '当前设置为“仅提示不安装”' };
    const manager = this.packageManager();
    if (!manager) {
      return { ok: false, error: '未找到当前 TeX 发行版的宏包管理器（TeX Live / TinyTeX：tlmgr；MiKTeX：mpm）' };
    }
    let pkg = raw;
    if (INSTALLABLE_TEX_FILE_RE.test(raw)) {
      pkg = await this.resolvePackageForFile(raw);
      if (!isSafePackageOrFile(pkg)) {
        return { ok: false, error: '无法解析宏包名' };
      }
    }
    let args;
    const exe = manager.exe;
    if (manager.name === 'mpm') {
      args = ['--install', pkg];
      // A CTAN root is not an MPM package repository. Keep MiKTeX's own mirror in that case.
      if (mirror && /miktex\/tm\/packages/i.test(mirror)) args.push('--repository', mirror);
    } else {
      args = ['install', pkg];
    }
    const res = await run(exe, args, { timeout: 300000, env: this.env });
    const ok = res.code === 0;
    if (ok) {
      delete this.cache.packages;
      delete this.cache.packagesAt;
      delete this.cache.sty;
      delete this.cache.styAt;
      this._writeCache();
    }
    return {
      ok,
      package: pkg,
      code: res.code,
      output: res.output.slice(-8000),
      error: ok ? '' : res.output.split(/\r?\n/).slice(-6).join('\n')
    };
  }

  /** Windows fonts via registry (avoids spawning PowerShell). */
  async fonts(force = false) {
    const now = Date.now();
    if (!force && this.cache.fonts && now - (this.cache.fontsAt || 0) < 86400000) return this.cache.fonts;
    const names = new Set();
    if (process.platform === 'darwin') {
      // Core Text is available on a clean Mac, including without Homebrew.
      const families = await capture('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
        "ObjC.import('AppKit'); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies))"]);
      for (const name of JSON.parse(families.trim())) names.add(name);
    } else {
      const regQuery = async (key) => {
        const out = await capture('reg', ['query', key], { timeout: 15000 });
        return out;
      };
      const parse = (text) => {
        for (const line of text.split(/\r?\n/)) {
          const m = line.match(/^\s{4}(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/);
          if (!m) continue;
          let name = m[1];
          name = name.replace(/\s*\((TrueType|OpenType|Type 1|TrueType Collection)\)\s*$/i, '').trim();
          if (name) names.add(name);
        }
      };
      parse(await regQuery('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'));
      parse(await regQuery('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Fonts'));

    }
    const list = Array.from(names).sort((a, b) => a.localeCompare(b));
    const CJK = /(PingFang|Songti|Heiti|Kaiti|Hiragino|宋体|黑体|楷体|仿宋|微软雅黑|等线|新宋|幼圆|隶书|华文|方正|汉仪|思源|SimSun|SimHei|KaiTi|FangSong|YaHei|DengXian|NSimSun|STSong|STKaiti|STHeiti|STFangsong|STXihei|MingLiU|PMingLiU|JhengHei|Source Han|Noto (Sans|Serif) (CJK|SC|TC)|WenQuanYi|Hanzi|LXGW|Zhuque|Alibaba|HarmonyOS|MiSans|OPPO|SmileySans|DingTalk|Fandol)/i;
    const MONO = /(Mono|Consolas|Courier|Code|Cascadia|Fixed|Terminal|Console|Menlo|Inconsolata|Hack|Iosevka|Fira|JetBrains)/i;
    const result = list.map((name) => {
      let kind = 'latin';
      if (CJK.test(name)) kind = 'cjk';
      else if (MONO.test(name)) kind = 'mono';
      return { name, kind };
    });
    // Deduplicate and add well-known families in case the registry is sparse.
    const extra = [
      ['Microsoft YaHei', 'cjk'], ['SimSun', 'cjk'], ['SimHei', 'cjk'], ['KaiTi', 'cjk'],
      ['FangSong', 'cjk'], ['DengXian', 'cjk'], ['Source Han Sans SC', 'cjk'], ['Noto Sans SC', 'cjk'],
      ['Times New Roman', 'latin'], ['Arial', 'latin'], ['Georgia', 'latin'], ['Cambria', 'latin'],
      ['Palatino Linotype', 'latin'], ['Book Antiqua', 'latin'], ['Segoe UI', 'latin'],
      ['Consolas', 'mono'], ['Cascadia Code', 'mono'], ['Cascadia Mono', 'mono'],
      ['Courier New', 'mono'], ['JetBrains Mono', 'mono'], ['Fira Code', 'mono']
    ];
    const have = new Set(result.map((f) => f.name.toLowerCase()));
    for (const [name, kind] of (windows ? extra : [])) {
      if (!have.has(name.toLowerCase())) result.push({ name, kind });
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    this.cache.fonts = result;
    this.cache.fontsAt = now;
    this._writeCache();
    return result;
  }

  /** Local package database for completion of \usepackage{...} */
  async packageNames() {
    const list = await this.packages();
    return list;
  }

  /** Search .sty names actually present on the filesystem (fast fallback). */
  async styFiles(limit = 3000) {
    if (this.cache.sty && Date.now() - (this.cache.styAt || 0) < 86400000) return this.cache.sty;
    const installation=this.cache.installation;
    const out = [];
    const roots = [];
    if (this.tools.kpsewhich) {
      const val = await capture(this.tools.kpsewhich, ['-var-value', 'TEXMFDIST'], { timeout: 20000, env: this.env });
      const dist = val.trim().split(/\r?\n/).pop();
      if (dist && exists(dist)) roots.push(dist);
    }
    for (const root of roots) {
      const walk = async (dir, depth) => {
        if (depth > 5 || out.length > limit) return;
        let entries = [];
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (out.length > limit) return;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) await walk(full, depth + 1);
          else if (e.name.endsWith('.sty')) {
            const base = path.basename(e.name, '.sty');
            if (!out.includes(base)) out.push(base);
          }
        }
      };
      await walk(root, 0);
    }
    if(installation!==this.cache.installation)return [];
    this.cache.sty = out;
    this.cache.styAt = Date.now();
    this._writeCache();
    return out;
  }
}

module.exports = {
  TexEnv,
  ENGINE_BINARIES,
  EXTERNAL_TOOLS,
  INSTALLABLE_TEX_FILE_RE,
  LOGIN_SHELL_ENV_KEYS,
  candidateDirs,
  CANDIDATE_DIRS,
  captureLoginShellEnv,
  splitSearchPaths,
  mergeKpathseaVar,
  parseMpmList,
  parseMpmFindPackage,
  parseTlmgrFileSearch
};
