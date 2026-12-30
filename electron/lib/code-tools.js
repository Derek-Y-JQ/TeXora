'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { run } = require('./run');
const { readTextFileSync } = require('./encoding');
const projectKey = root => (root ? path.resolve(root).replace(/\\/g, '/').toLowerCase() : '');
function codeEnvironment(store, env = {}) {
  const scripts = store.get('code.runtimeScripts', '');
  return scripts && fs.existsSync(scripts) ? { ...env, PATH: scripts + path.delimiter + (env.PATH || process.env.PATH || '') } : { ...env };
}
function mintedEnabled(store, root) {
  if (!store || typeof store.get !== 'function' || !root) return false;
  const map = store.get('code.mintedProjects', {});
  return Boolean(map && typeof map === 'object' && map[projectKey(root)]);
}

function shellEscapeEnabled(store, root) {
  if (!store || typeof store.get !== 'function') return false;
  const policy = store.get('build.shellEscape', 'ask') || 'ask';
  if (policy === 'never') return false;
  if (policy === 'always') return true;
  if (!root) return false;
  if (mintedEnabled(store, root)) return true;
  const trusted = store.get('build.shellEscapeProjects', {});
  return Boolean(trusted && typeof trusted === 'object' && trusted[projectKey(root)]);
}

function trustShellEscape(store, root) {
  if (!store || typeof store.set !== 'function' || !root) return false;
  const key = projectKey(root);
  const existing = store.get('build.shellEscapeProjects', {});
  const next = { ...(existing && typeof existing === 'object' ? existing : {}), [key]: true };
  store.set('build.shellEscapeProjects', next);
  return true;
}

const SHELL_ESCAPE_PACKAGES = new Set([
  'minted',
  'svg',
  'epstopdf',
  'gnuplottex',
  'pythontex',
  'asymptote',
  'sagetex',
  'auto-pst-pdf',
  'graphviz',
  'dot2texi',
  'plantuml'
]);

const OUTPUT_DIR_SENSITIVE_PACKAGES = new Set([
  'minted',
  'svg',
  'gnuplottex',
  'pythontex',
  'asymptote',
  'sagetex',
  'auto-pst-pdf'
]);

const PKG_RE = /\\(?:usepackage|RequirePackage)(?:\s*\[((?:[^\[\]{}]|\{[^{}]*\})*)\])?\s*\{([^}]+)\}/g;
const TIKZ_LIB_RE = /\\usetikzlibrary\s*\{([^}]+)\}/g;
const TIKZ_EXT_RE = /\\tikzexternalize\b/;
const INPUT_RE = /\\(?:input|include)\s*\{([^}\r\n]+)\}/g;
const MARKDOWN_SHELL_OPT_RE = /(?:^|,)\s*shellEscape(?:\s*=\s*true)?\s*(?:,|$)/i;

const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'comment', 'lstlisting', 'Verbatim']);

function stripLatexComments(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const len = src.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = src[i];

    // 1. Line comment: unescaped '%' (preceded by an even number of backslashes)
    if (ch === '%') {
      let bs = 0;
      for (let j = i - 1; j >= 0 && src[j] === '\\'; j--) bs++;
      if (bs % 2 === 0) {
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    // 2. Backslash sequences: verbatim environments & inline \verb*?<delim>...<delim>
    if (ch === '\\') {
      let bsEnd = i;
      while (bsEnd < len && src[bsEnd] === '\\') bsEnd++;
      const bsCount = bsEnd - i;
      if (bsCount % 2 === 0) {
        out += src.slice(i, bsEnd);
        i = bsEnd;
        continue;
      }
      if (bsCount > 1) {
        out += src.slice(i, bsEnd - 1);
        i = bsEnd - 1;
      }

      // 2a. Verbatim-like environments (\begin{verbatim}...\end{verbatim}, etc.)
      if (src.startsWith('\\begin', i)) {
        let p = i + 6;
        while (p < len && (src[p] === ' ' || src[p] === '\t')) p++;
        if (p < len && src[p] === '{') {
          const closeBrace = src.indexOf('}', p + 1);
          if (closeBrace > p) {
            const envName = src.slice(p + 1, closeBrace).trim();
            if (VERBATIM_ENVS.has(envName)) {
              const endTag = `\\end{${envName}}`;
              const endIdx = src.indexOf(endTag, closeBrace + 1);
              i = endIdx >= 0 ? endIdx + endTag.length : len;
              continue;
            }
          }
        }
      }

      // 2b. Inline \verb<delim>...<delim> and \verb*<delim>...<delim>
      if (src.startsWith('\\verb', i)) {
        let p = i + 5;
        const isStar = p < len && src[p] === '*';
        if (isStar) p++;
        const validVerb = p < len && src[p] !== '\n' && (isStar || !/[a-zA-Z]/.test(src[p]));
        if (validVerb) {
          const delim = src[p];
          p++;
          while (p < len && src[p] !== delim && src[p] !== '\n') p++;
          if (p < len && src[p] === delim) p++;
          i = p;
          continue;
        }
      }

      out += '\\';
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function detectSpecialPackages(sourceText, rootDir = '') {
  const shellEscape = new Set();
  const outputDirSensitive = new Set();
  const absRoot = rootDir ? path.resolve(rootDir) : '';
  const realRoot = absRoot ? (() => { try { return fs.realpathSync(absRoot); } catch { return absRoot; } })() : '';
  const visited = new Set();
  const maxDepth = 3;
  const maxFiles = 20;
  const maxBytes = 512 * 1024;
  let filesScanned = 0;

  const isContainedRel = (rel) => rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));

  const isInside = (file) => {
    if (!absRoot) return false;
    const rel = path.relative(absRoot, path.resolve(file));
    if (!isContainedRel(rel)) return false;
    try {
      const realFile = fs.realpathSync(file);
      const realRel = path.relative(realRoot, realFile);
      return isContainedRel(realRel);
    } catch {
      return false;
    }
  };

  const resolveInputFile = (target, currentDir) => {
    if (!absRoot || !target || /[\\#]/.test(target)) return '';
    const cleaned = target.trim();
    if (!cleaned || cleaned.includes('\0')) return '';
    const bases = currentDir && currentDir !== absRoot ? [absRoot, currentDir] : [absRoot];
    for (const base of bases) {
      const exact = path.resolve(base, cleaned);
      const candidates = /\.(tex|ltx)$/i.test(exact) ? [exact] : [exact, `${exact}.tex`, `${exact}.ltx`];
      for (const cand of candidates) {
        if (!isInside(cand)) continue;
        try {
          const stat = fs.statSync(cand);
          if (stat.isFile() && stat.size <= maxBytes) return cand;
        } catch {}
      }
    }
    return '';
  };

  const scan = (rawText, currentDir, depth) => {
    const text = stripLatexComments(rawText);
    PKG_RE.lastIndex = 0;
    let m;
    while ((m = PKG_RE.exec(text))) {
      const opts = m[1] || '';
      const pkgs = m[2].split(',').map((s) => s.trim()).filter(Boolean);
      for (const pkg of pkgs) {
        if (SHELL_ESCAPE_PACKAGES.has(pkg)) shellEscape.add(pkg);
        if (OUTPUT_DIR_SENSITIVE_PACKAGES.has(pkg)) outputDirSensitive.add(pkg);
        if (pkg === 'markdown' && MARKDOWN_SHELL_OPT_RE.test(opts)) {
          shellEscape.add('markdown');
        }
      }
    }

    if (TIKZ_EXT_RE.test(text)) {
      shellEscape.add('tikzexternalize');
      outputDirSensitive.add('tikzexternalize');
    }
    TIKZ_LIB_RE.lastIndex = 0;
    while ((m = TIKZ_LIB_RE.exec(text))) {
      const libs = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      if (libs.includes('external')) {
        shellEscape.add('tikzexternalize');
        outputDirSensitive.add('tikzexternalize');
      }
    }

    if (!absRoot || depth >= maxDepth || filesScanned >= maxFiles) return;
    INPUT_RE.lastIndex = 0;
    const targets = [];
    while ((m = INPUT_RE.exec(text))) {
      targets.push(m[1]);
    }
    for (const target of targets) {
      if (filesScanned >= maxFiles) break;
      const cand = resolveInputFile(target, currentDir);
      if (!cand) continue;
      let realCand = cand;
      try { realCand = fs.realpathSync(cand); } catch {}
      const key = process.platform === 'win32' ? realCand.toLowerCase() : realCand;
      if (visited.has(key)) continue;
      visited.add(key);
      filesScanned++;
      try {
        const subText = readTextFileSync(cand).text;
        scan(subText, path.dirname(cand), depth + 1);
      } catch {}
    }
  };

  scan(sourceText, absRoot, 0);
  return {
    shellEscape: Array.from(shellEscape),
    outputDirSensitive: Array.from(outputDirSensitive)
  };
}
let runtimeSetup = null;
class CodeTools {
  constructor({ tex, store, userData, project }) { Object.assign(this, { tex, store, userData, project }); this.pending = null; }
  packages(kind, backend) { return kind === 'algorithm' ? ['algorithms', 'algorithmicx'] : [backend === 'minted' ? 'minted' : 'listings']; }
  files(kind, backend) { return kind === 'algorithm' ? ['algorithm.sty','algpseudocode.sty'] : [backend === 'minted' ? 'minted.sty' : 'listings.sty']; }
  async packageFile(name) {
    if (!this.tex.get('kpsewhich')) return '';
    const res = await run(this.tex.get('kpsewhich'), [name], { env: this.tex.env, timeout: 15000 });
    return res.code === 0 ? res.output.trim().split(/\r?\n/).at(-1) : '';
  }
  async executable(name, env = this.tex.env) {
    const result = await run(name, ['--version'], { env: codeEnvironment(this.store, env), timeout: 20000 });
    return result.code === 0;
  }
  async status({ kind = 'code', backend = 'listings' } = {}) {
    if (!['code','algorithm'].includes(kind) || !['listings','minted'].includes(backend)) throw Error('不支持的代码环境');
    const missing = [];
    for (const name of this.files(kind, backend)) if (!await this.packageFile(name)) missing.push(name);
    const runtime = kind !== 'code' || backend !== 'minted' || await this.executable('latexminted');
    return { ok: true, ready: !missing.length && runtime, missing, runtime, backend, kind, engine: !!(this.tex.get('xelatex') || this.tex.get('pdflatex')) };
  }
  async python() {
    for (const [exe,args] of (process.platform === 'win32' ? [['py',['-3']],['python',[]],['python3',[]]] : [['python3',[]]])) {
      const result = await run(exe, [...args,'-c','import sys; print(sys.executable)'], { timeout: 20000 });
      const file = result.output.trim().split(/\r?\n/).at(-1);
      if (result.code === 0 && fs.existsSync(file)) return file;
    }
    // Install for the current user; no arbitrary downloaded scripts are executed.
    if (process.platform !== 'win32') throw Error('请安装 Python 3.10 或更高版本后重试。');
    const installed = await run('winget', ['install','--id','Python.Python.3.12','--exact','--scope','user','--silent','--accept-package-agreements','--accept-source-agreements','--disable-interactivity'], { timeout: 600000 });
    const local = path.join(process.env.LOCALAPPDATA || '', 'Programs','Python','Python312','python.exe');
    if (installed.code === 0 && fs.existsSync(local)) return local;
    throw Error('无法自动安装 Python。请安装 Python 3.10 或更高版本后重试。' + installed.output.slice(-500));
  }
  // The runtime folder is shared by every window, so only one setup may run at a time.
  setupRuntime() {
    return runtimeSetup ||= this._setupRuntime().finally(() => { runtimeSetup = null; });
  }
  async _setupRuntime() {
    if (await this.executable('latexminted')) return;
    const folder = path.join(this.userData, 'code-runtime');
    const python = process.platform === 'win32' ? path.join(folder, 'Scripts', 'python.exe') : path.join(folder, 'bin', 'python');
    if (!fs.existsSync(python)) {
      const base = await this.python();
      const result = await run(base, ['-m','venv',folder], { timeout: 120000 });
      if (result.code !== 0) throw Error('创建代码高亮环境失败：' + result.output.slice(-700));
    }
    const result = await run(python, ['-m','pip','install','--disable-pip-version-check','--index-url','https://pypi.org/simple','latexminted>=0.6,<1','Pygments>=2.17,<3'], { timeout: 300000 });
    if (result.code !== 0) throw Error('安装 minted 高亮工具失败：' + result.output.slice(-700));
    this.store.set('code.runtimeScripts',path.dirname(python));
  }
  async prepare(options = {}) {
    if (this.pending) return { ok: false, error: '正在配置代码环境，请稍候' };
    this.pending = this._prepare(options);
    try { return await this.pending; } catch(error) { return { ok:false, error:error.message }; } finally { this.pending = null; }
  }
  async _prepare({ kind = 'code', backend = 'listings' } = {}) {
    const root = this.project.root;
    if (!root) throw Error('请先打开项目');
    let status = await this.status({ kind, backend });
    if (!status.engine) throw Error('未找到 TeX 引擎，请先安装或配置 MiKTeX / TeX Live');
    const files = this.files(kind,backend), packages = this.packages(kind,backend);
    for (let i=0;i<files.length;i++) if (!await this.packageFile(files[i])) {
      const result = await this.tex.installPackage(packages[i]);
      if (!result.ok) throw Error('自动安装 ' + packages[i] + ' 失败：' + (result.error || result.output || '请检查网络与宏包安装设置'));
    }
    if (kind === 'code' && backend === 'minted') await this.setupRuntime();
    if (root !== this.project.root) throw Error('项目已切换，请在新项目中重试');
    const probes = path.join(this.userData,'code-probes');
    await fsp.mkdir(probes,{recursive:true});
    const probeDir = await fsp.mkdtemp(path.join(probes,'probe-'));
    const packagesText = kind === 'algorithm' ? '\\usepackage{algorithm,algpseudocode}' : `\\usepackage{${backend}}`;
    const body = kind === 'algorithm' ? '\\begin{algorithm}\\begin{algorithmic}[1]\\State $x=1$\\end{algorithmic}\\end{algorithm}' : backend === 'minted' ? '\\begin{minted}{python}\nprint(1)\n\\end{minted}' : '\\begin{lstlisting}[language=Python]\nprint(1)\n\\end{lstlisting}';
    await fsp.writeFile(path.join(probeDir,'probe.tex'),`\\documentclass{article}\n${packagesText}\n\\begin{document}\n${body}\n\\end{document}\n`);
    const exe = this.tex.get('pdflatex') || this.tex.get('xelatex');
    const result = await run(exe, ['-interaction=nonstopmode','-halt-on-error',...(kind === 'code' && backend === 'minted' ? ['-shell-escape'] : []),'probe.tex'], { cwd:probeDir, env:codeEnvironment(this.store,this.tex.env), timeout:90000 });
    if (result.code !== 0 || !fs.existsSync(path.join(probeDir,'probe.pdf'))) throw Error('环境试编译失败：' + result.output.slice(-1800));
    if (kind === 'code' && backend === 'minted') {
      this.store.set('code.mintedProjects',{...this.store.get('code.mintedProjects',{}),[projectKey(root)]:true});
    }
    return { ok:true, ready:true, verified:true, kind, backend };
  }
}
module.exports = {
  CodeTools,
  codeEnvironment,
  mintedEnabled,
  shellEscapeEnabled,
  trustShellEscape,
  detectSpecialPackages,
  projectKey
};
