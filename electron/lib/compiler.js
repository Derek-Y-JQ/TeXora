'use strict';
/**
 * LaTeX build pipeline: multi-engine recipes, bibliography passes,
 * log parsing, PDF preview rasterization, SyncTeX queries and
 * isolated snippet compilation (math / TikZ / tables).
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { run, killTree, tmpFile } = require('./run');
const { rasterPdf, rasterIdentity } = require('./pdf-raster');
const {
  codeEnvironment,
  mintedEnabled,
  shellEscapeEnabled,
  detectSpecialPackages
} = require('./code-tools');
const { replaceFile } = require('./atomic-file');
const { detectAndDecode, readTextFile, readTextFileSync } = require('./encoding');
const { parseMagicComments, resolveMagicRootChain } = require('./magic-comments');
const { IGNORED_DIRS, stripLatexComments } = require('./fsops');
const { INSTALLABLE_TEX_FILE_RE } = require('./texenv');

const AUX_EXT = new Set([
  '.aux', '.log', '.out', '.toc', '.lof', '.lot', '.synctex.gz', '.synctex', '.bbl', '.blg',
  '.fls', '.fdb_latexmk', '.xdv', '.dvi', '.ps', '.bcf', '.run.xml', '.nav', '.snm', '.vrb',
  '.idx', '.ind', '.ilg', '.nlo', '.nls', '.nlg', '.glo', '.gls', '.glg', '.glsdefs',
  '.slg', '.syg', '.syi', '.tdo', '.auxlock',
  '.loa', '.lol', '.thm', '.brf', '.spl', '.acn', '.acr', '.alg', '.fmt', '.sig'
]);

const PERL_MISSING_RE = /script engine could not be found|perl(?:\.exe)?\b[^\r\n]*(?:not found|not recognized|cannot find|no such file)|requires perl|can't locate\s+\S+\.pm|failed to find perl/i;
const SHELL_ESCAPE_LOG_RE = /You must invoke LaTeX with (?:the )?--?(?:shell-escape|enable-write18)|(?:["']?shell[- ]escape["']?(?:\s*\(or\s*["']?\\?write\s*18["']?\))?|["']?\\?write\s*18["']?)\s+(?:feature\s+)?is\s+(?:not\s+enabled|disabled)|shell[- ]escape\s+not\s+enabled|didn't\s+enable\s+["']?shell[- ]escape["']?|(?:Package|Class)\s+[a-zA-Z0-9_-]+\s+Error\s*:[\s\S]{0,240}?(?:shell[- ]escape|enable-write18|write\s*18)|must be run with --?(?:shell-escape|enable-write18)/i;
const LATEXMK_UP_TO_DATE_RE = /Latexmk:\s*(?:All targets\b[^\r\n]*\bare up-to-date\b|Nothing to do\b)/i;
const BIBTEX_FATAL_OUTPUT_RE = /I couldn't open (?:file name|database file|style file)|Not writing to\b.*openout_any|Need exactly one file argument|Sorry---you've exceeded/i;
const FMT_INCOMPATIBLE_RE = /\\(?:usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(?:minted|fontspec|xeCJK|ctex|svg|pythontex|gnuplottex|asymptote|sagetex|auto-pst-pdf)\b|documentclass(?:\s*\[[^\]]*\])?\s*\{ctex|write18\b|dump\b|endofdump\b|tikzexternalize\b|usetikzlibrary\s*\{[^}]*\bexternal\b)/;

/** Extract a safe preamble eligible for TeX -ini .fmt precompilation, or null if unsuitable. */
function extractPrecompilablePreamble(sourceText) {
  const text = String(sourceText || '');
  if (!text) return null;
  const docMatch = /^[^%\r\n]*\\begin\s*\{document\}/m.exec(text);
  if (!docMatch) return null;
  const preamble = text.slice(0, docMatch.index);
  const stripped = preamble.replace(/(^|[^\\])%[^\r\n]*/g, '$1').trim();
  if (!/^\\documentclass\b/.test(stripped)) return null;
  if (/\\(?:usepackage(?:\[[^\]]*\])?\{[^}]*\bminted\b|write18\b|dump\b|endofdump\b)/.test(stripped)) return null;
  // Require at least one package/command so tiny 3-line files don't pay -ini overhead needlessly
  if (!/\\(?:usepackage|RequirePackage|newcommand|Declare|ctexset|setCJK|setmainfont)\b/.test(stripped)) return null;
  return preamble;
}

const PDF_RENDER_DPI = 128;

function splitArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str || ''))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInsidePath(target, parent) {
  if (!target || !parent) return false;
  const absParent = path.resolve(parent);
  const absTarget = path.resolve(target);
  const rel = path.relative(absParent, absTarget);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isValidPdf(file) {
  if (!file) return false;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 5) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(5);
      const n = fs.readSync(fd, buf, 0, 5, 0);
      return n === 5 && buf.toString('ascii') === '%PDF-';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function statStamp(file) {
  if (!file) return { exists: false, mtimeMs: 0, size: 0, ctimeMs: 0 };
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { exists: false, mtimeMs: 0, size: 0, ctimeMs: 0 };
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, ctimeMs: 0 };
  }
}

async function resolveSyncTeXInput(rootDir, input, logFile) {
  const file = path.resolve(rootDir, input.trim());
  if (!input.includes('\uFFFD') && statStamp(file).exists) return file;
  if (!logFile) return '';

  // run() streams UTF-8. Recover the original Input bytes if a character
  // crossed a chunk boundary or Windows TeX wrote the path in CP936.
  // Latin-1 maps bytes 1:1 so other fields can use a different encoding.
  const raw = await fsp.readFile(logFile, 'latin1').catch(() => '');
  const field = /^Input:([^\r\n]+)/m.exec(raw)?.[1];
  if (!field) return '';
  const bytes = Buffer.from(field, 'latin1');
  const encodings = process.platform === 'win32' ? ['utf-8', 'gb18030'] : ['utf-8'];
  for (const encoding of encodings) {
    try {
      const name = new TextDecoder(encoding, { fatal: true }).decode(bytes).trim();
      const candidate = path.resolve(rootDir, name);
      if (statStamp(candidate).exists) return candidate;
    } catch { /* Invalid byte sequence for this encoding. */ }
  }
  return '';
}

function mergeSearchEnvVar(existingVal, extraDirs = []) {
  const delim = path.delimiter;
  const isWin = process.platform === 'win32';
  const parts = [];
  const seen = new Set();
  const push = (d) => {
    const v = String(d || '').trim();
    if (!v) return;
    const key = isWin ? v.toLowerCase() : v;
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(v);
  };
  for (const d of extraDirs) push(d);
  for (const d of String(existingVal || '').split(delim)) push(d);
  return parts.length ? parts.join(delim) + delim : '';
}

function dedupeArgs(list) {
  const out = [];
  const seenSingletons = new Set();
  const SINGLETON_FLAGS = new Set([
    '-shell-escape', '--shell-escape', '-no-shell-escape', '--no-shell-escape',
    '-enable-write18', '--enable-write18',
    '-file-line-error', '-halt-on-error', '-recorder'
  ]);
  for (const raw of list || []) {
    const a = String(raw || '').trim();
    if (!a) continue;
    const low = a.toLowerCase();
    if (SINGLETON_FLAGS.has(low)) {
      if (seenSingletons.has(low)) continue;
      seenSingletons.add(low);
    }
    out.push(a);
  }
  return out;
}

function hasFlagPrefix(args, re) {
  return (args || []).some((a) => re.test(a));
}

function isExistingTexFile(filePath) {
  if (!filePath || typeof filePath !== 'string' || !/\.(?:tex|ltx)$/i.test(filePath)) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isStandaloneLatexText(text) {
  if (!text) return false;
  const stripped = stripLatexComments(text);
  if (!/\\documentclass\b/.test(stripped)) return false;
  if (/\\documentclass(?:\s*\[[^\]]*\])?\s*\{subfiles\}/.test(stripped)) return false;
  return true;
}

function stripPerlComments(text) {
  return String(text || '').split(/\r?\n/).map((line) => {
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\' && quote === '"') { i++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '#') return line.slice(0, i);
    }
    return line;
  }).join('\n');
}

function parseLatexmkrcText(text) {
  const cleaned = stripPerlComments(text);
  const lastInt = (re) => {
    let val = null;
    let m;
    while ((m = re.exec(cleaned))) val = Number(m[1]);
    return val;
  };
  const lastStaticStr = (re) => {
    let val = '';
    let m;
    while ((m = re.exec(cleaned))) {
      const quote = m[1];
      const raw = m[2].trim();
      if (!raw || raw.includes('\0')) continue;
      // Reject dynamic Perl interpolations inside double quotes (e.g. "$ENV{OUT}")
      if (quote === '"' && /[\$@\\]/.test(raw)) continue;
      val = raw;
    }
    return val;
  };

  const pdfMode = lastInt(/(?:^|[;{])\s*(?:our\s+|my\s+)?\$pdf_mode\s*=\s*(\d+)\s*;?/gm);
  const dviMode = lastInt(/(?:^|[;{])\s*(?:our\s+|my\s+)?\$dvi_mode\s*=\s*(\d+)\s*;?/gm);
  const psMode = lastInt(/(?:^|[;{])\s*(?:our\s+|my\s+)?\$postscript_mode\s*=\s*(\d+)\s*;?/gm);
  const outDir = lastStaticStr(/(?:^|[;{])\s*(?:our\s+|my\s+)?\$out_dir\s*(?:=|\|\|=|\/\/=)\s*(['"])([^'"\r\n]+)\1\s*;?/gm);
  const auxDir = lastStaticStr(/(?:^|[;{])\s*(?:our\s+|my\s+)?\$aux_dir\s*(?:=|\|\|=|\/\/=)\s*(['"])([^'"\r\n]+)\1\s*;?/gm);
  const setsOutDir = /(?:^|[;{])\s*(?:our\s+|my\s+)?\$out_dir\s*(?:=|\|\|=|\/\/=)/m.test(cleaned);
  return {
    pdfMode,
    dviMode,
    psMode,
    setsMode: pdfMode !== null || dviMode !== null || psMode !== null,
    setsOutDir,
    outDir,
    auxDir
  };
}

function extractLatexmkTargetPdfs(output, baseDir) {
  const text = String(output || '');
  if (!text || !baseDir) return [];
  const out = [];
  const push = (raw) => {
    const trimmed = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
    if (!trimmed || trimmed.includes('\0') || !/\.pdf$/i.test(trimmed)) return;
    const resolved = path.resolve(baseDir, trimmed);
    if (!out.some((p) => samePath(p, resolved))) out.push(resolved);
  };
  for (const m of text.matchAll(/Latexmk:\s*All targets\s*\(([^)\r\n]+)\)\s*are up-to-date/gi)) {
    const inner = m[1].trim();
    push(inner);
    for (const token of inner.matchAll(/[^\s()"']+\.pdf/gi)) push(token[0]);
  }
  for (const m of text.matchAll(/Output written on\s+([^\r\n(]+\.pdf)\s*\(/gi)) {
    push(m[1]);
  }
  return out;
}

function engineForPdfMode(pdfMode, fallback = 'xelatex') {
  if (pdfMode === 1) return 'pdflatex';
  if (pdfMode === 2) return 'latex-dvips';
  if (pdfMode === 3) return 'latex-dvipdfmx';
  if (pdfMode === 4) return 'lualatex';
  if (pdfMode === 5) return 'xelatex';
  return fallback && fallback !== 'latexmk' ? fallback : 'xelatex';
}

function isOutputDirPathError(output, cache, _stepLabel = '') {
  const text = String(output || '');
  if (!text) return false;
  // 1. Always trigger on TeX Live putenv(TEXMF_OUTPUT_DIRECTORY=...) failure
  if (/putenv\(\s*TEXMF_OUTPUT_DIRECTORY\s*=/i.test(text)) return true;

  // 2. Broadened triggers ONLY when cache contains non-ASCII chars or spaces
  if (!cache || !/[^\x21-\x7e]/.test(cache)) return false;

  // 3. Strictly reject ordinary TeX syntax/macro/package errors and binary/arch errors
  if (/lipo failed|Bad CPU type|Exec format error/i.test(text)) return false;
  const isWriteError = /I can't write on file/i.test(text);
  if (!isWriteError && /^!\s*(?:Undefined control sequence|Missing |Extra |LaTeX Error:|Package |Class |Runaway argument|Too many |Illegal |Paragraph ended)/m.test(text)) {
    return false;
  }

  // 4. Known path/encoding/output-dir failures across TeX Live, MiKTeX, Biber, BibTeX, latexmk, dvips
  return (
    isWriteError ||
    /Cannot find [^\r\n]*\.bcf/i.test(text) ||
    /Cannot open (?:output directory|file|[^\r\n]*(?:\.aux|\.log|\.bcf|\.dvi|\.ps|\.pdf))/i.test(text) ||
    /The system cannot find the path specified|cannot create directory|failed to create directory/i.test(text) ||
    /Invalid argument|invalid multibyte|Wide character in|Couldn't find input|non-ascii path|unsupported space|space in path/i.test(text) ||
    /Unable to open [^\r\n]*(?:\.aux|\.log|\.bcf|\.dvi|\.ps|\.pdf)|failed to open [^\r\n]*(?:\.aux|\.log|\.bcf|\.dvi|\.ps|\.pdf)/i.test(text) ||
    /(?:MiKTeX|Sorry,\s*but\s+\S+)\b[^\r\n]*(?:internal error|did not succeed|cannot open|failed to create)/i.test(text) ||
    /not writing to [^\r\n]*openout_any/i.test(text) ||
    /latexmk:[^\r\n]*(?:could not|failed to|cannot)\s+(?:open|create|find|change)/i.test(text) ||
    /dvips:[^\r\n]*(?:cannot open|couldn't open|can't be opened|cannot find)/i.test(text)
  );
}

function rewriteArgsForCache(args, oldCache, newCache, baseCwd = '') {
  const normOld = path.resolve(oldCache);
  const normOldSlash = normOld.replace(/\\/g, '/');
  const normNew = path.resolve(newCache);
  const isWin = process.platform === 'win32';
  const matchOld = (val) => {
    const v = isWin ? val.toLowerCase() : val;
    const o1 = isWin ? normOld.toLowerCase() : normOld;
    const o2 = isWin ? normOldSlash.toLowerCase() : normOldSlash;
    const rawO = isWin ? String(oldCache).toLowerCase() : String(oldCache);
    if (v === o1 || v === o2 || v === rawO) return { hit: true, rest: '' };
    for (const pfx of [o1 + path.sep, o2 + '/', rawO + path.sep, rawO + '/']) {
      if (v.startsWith(pfx)) return { hit: true, rest: val.slice(pfx.length - 1) };
    }
    return { hit: false, rest: '' };
  };
  return (args || []).map((arg) => {
    if (typeof arg !== 'string') return arg;
    const fm = arg.match(/^(--?output-directory=|--?outdir=|-sOutputFile=)(.*)$/i);
    if (fm) {
      const prefix = fm[1];
      const val = fm[2];
      if (/^--?out(?:put-)?dir(?:ectory)?=$/i.test(prefix)) return prefix + normNew;
      const m = matchOld(val);
      return m.hit ? prefix + normNew + m.rest : arg;
    }
    const m = matchOld(arg);
    if (m.hit) return normNew + m.rest;
    if (baseCwd && arg && !arg.startsWith('-') && !path.isAbsolute(arg)) {
      const resolved = path.resolve(baseCwd, arg);
      if (samePath(resolved, normOld)) return normNew;
      if (isInsidePath(resolved, normOld)) {
        return path.join(normNew, path.relative(normOld, resolved));
      }
    }
    return arg;
  });
}

function rewriteEnvForCache(stepEnv, oldCache, newCache) {
  if (!stepEnv || typeof stepEnv !== 'object') return stepEnv;
  const out = { ...stepEnv };
  for (const key of ['TEXINPUTS', 'BIBINPUTS', 'BSTINPUTS', 'TEXFORMATS', 'INDEXSTYLE']) {
    if (typeof out[key] === 'string' && out[key].includes(oldCache)) {
      out[key] = out[key].split(oldCache).join(newCache);
    }
  }
  return out;
}

function extractMissingInfo(msg) {
  const text = String(msg || '');
  let missingFile = '';
  const fm = text.match(/(?:File|Can't find file|I can't find file)\s+[`']([^'`]+)'(?:\s+not found)?/i);
  if (fm) {
    const raw = fm[1].trim();
    if (raw && !/[\\/]/.test(raw) && !raw.includes('..') && INSTALLABLE_TEX_FILE_RE.test(raw)) {
      missingFile = raw;
    }
    return { rawMissing: raw, missingFile, missingFont: '' };
  }
  const tfm = text.match(/Font\s+[^=]+=([a-zA-Z0-9@_\-.]+)(?:\s+at\b|\s+not\s+loadable).*Metric\s*\(TFM\)\s*file\s+not\s+found/i);
  if (tfm) {
    const candidate = tfm[1].endsWith('.tfm') ? tfm[1] : `${tfm[1]}.tfm`;
    if (INSTALLABLE_TEX_FILE_RE.test(candidate)) {
      return { rawMissing: candidate, missingFile: candidate, missingFont: '' };
    }
  }
  const fontMatch = text.match(/Package\s+fontspec\s+Error:\s*The\s+font\s+"([^"]+)"\s+cannot\s+be\s+found/i);
  if (fontMatch) {
    return { rawMissing: '', missingFile: '', missingFont: fontMatch[1].trim() };
  }
  return { rawMissing: '', missingFile: '', missingFont: '' };
}

function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (buf.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
}

function countPagesFromPngs(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => /^page-\d+\.png$/.test(f)).length;
  } catch {
    return 0;
  }
}

/** Parse a LaTeX log / transcript into structured problems. */
function parseLatexLog(text, opts = {}) {
  const rootFile = opts.rootFile || '';
  const problems = [];
  if (!text) return problems;
  const lines = text.replace(/\r/g, '').split('\n');
  const push = (p) => {
    if (!p.message) return;
    const key = `${p.severity}|${p.file || ''}|${p.line || 0}|${p.message}`;
    if (problems.some((x) => x._key === key)) return;
    p._key = key;
    problems.push(p);
  };
  let pendingPackage = '';
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trimEnd();

    // file:line: message   (with -file-line-error)
    let m = line.match(/^(.+?\.(?:tex|sty|cls|def|bib|ltx|clo|cfg|aux|bbl)):(\d+):\s*(.+)$/);
    if (m && !/^(Package|LaTeX|Overfull|Underfull|Class)\b/.test(line)) {
      const msg = m[3].trim();
      const file = m[1];
      const lineno = Number(m[2]);
      if (/^(?:See the LaTeX manual|Type\s+H\s+<return>|Try typing)/i.test(msg)) continue;
      if (/^(?:(?:Package|Class)\s+\S+\s+Info|LaTeX(?:\s+Font)?\s+Info|fontspec\s+Info)\s*:/i.test(msg)) {
        push({ severity: 'info', file, line: lineno, message: msg, raw: line, source: 'latex' });
        continue;
      }
      if (/^(Overfull|Underfull)\s+\\[hv]box\b/.test(msg)) {
        push({ severity: 'warning', file, line: lineno, message: msg, raw: line, source: 'latex', kind: 'badbox' });
        continue;
      }
      if (/^(?:Warning\b|(?:LaTeX(?:\s+Font)?|Package\s+\S+|Class\s+\S+|pdfTeX|XeTeX|LuaTeX|BibTeX|Biber)\s+Warning\b)/i.test(msg)) {
        const sev = /Please \(re\)run|Rerun to get|rerunfilecheck/i.test(msg) ? 'info' : 'warning';
        push({ severity: sev, file, line: lineno, message: msg, raw: line, source: 'latex' });
        continue;
      }
      let info = extractMissingInfo(msg);
      if (!info.rawMissing && !info.missingFont && i + 1 < lines.length && /(?:File\s+[`']|fontspec\s+Error|not\s+loadable)/i.test(msg)) {
        const nxt = lines[i + 1].trim();
        if (nxt && !/^[!(]/.test(nxt)) info = extractMissingInfo(`${msg} ${nxt}`);
      }
      if (info.rawMissing) {
        push({
          severity: 'error',
          file,
          line: lineno,
          message: `缺少宏包或文件：${info.rawMissing}`,
          detail: msg,
          ...(info.missingFile ? { missingFile: info.missingFile } : {}),
          raw: line,
          source: 'latex'
        });
        continue;
      }
      push({
        severity: 'error',
        file,
        line: lineno,
        message: msg,
        ...(info.missingFont ? { missingFont: info.missingFont } : {}),
        raw: line,
        source: 'latex'
      });
      continue;
    }

    if (/^!{1,2}\s*Run number|^Rerun to get cross-references/.test(line)) {
      push({ severity: 'info', file: rootFile, line: 0, message: '需要再次编译以更新交叉引用', source: 'latex' });
      continue;
    }

    m = line.match(/^!\s+(.+)$/);
    if (m) {
      const msg = m[1].trim();
      const file = rootFile;
      let lineno = 0;
      // LaTeX reports "! LaTeX Error: File `x.sty' not found." plus the next help lines
      for (let j = i + 1; j < Math.min(i + 30, lines.length); j++) {
        const nxt = lines[j];
        const lm = nxt.match(/^l\.(\d+)\s?(.*)$/);
        if (lm) {
          lineno = Number(lm[1]);
          break;
        }
        const fm = nxt.match(/^\\\.\.\.|\s*$/);
        if (fm) continue;
        if (/^\(\/|^l\./.test(nxt)) break;
      }
      let info = extractMissingInfo(msg);
      if (!info.rawMissing && !info.missingFont && i + 1 < lines.length && /(?:File\s+[`']|fontspec\s+Error|not\s+loadable)/i.test(msg)) {
        const nxt = lines[i + 1].trim();
        if (nxt && !/^[!(]/.test(nxt)) info = extractMissingInfo(`${msg} ${nxt}`);
      }
      if (info.rawMissing) {
        push({
          severity: 'error',
          file,
          line: lineno,
          message: `缺少宏包或文件：${info.rawMissing}`,
          detail: msg,
          ...(info.missingFile ? { missingFile: info.missingFile } : {}),
          source: 'latex'
        });
        continue;
      }
      if (/^Undefined control sequence/.test(msg)) {
        const ctx = lines[i + 1] && lines[i + 1].trim().startsWith('l.') ? lines[i + 1].trim() : '';
        push({ severity: 'error', file, line: lineno, message: msg + (ctx ? ` (${ctx})` : ''), source: 'latex' });
        continue;
      }
      push({
        severity: 'error',
        file,
        line: lineno,
        message: msg,
        ...(info.missingFont ? { missingFont: info.missingFont } : {}),
        source: 'latex'
      });
      continue;
    }

    // Overfull / Underfull boxes
    m = line.match(/^(Overfull|Underfull) \\([hv])box \(([\d.]+)pt too (?:wide|high|short)\)/);
    if (m) {
      const pt = m[3];
      const lm = line.match(/(?:at lines?|detected at line|lines?)\s+(\d+)(?:--(\d+))?/);
      const ln = Number(lm?.[1] || 0);
      push({
        severity: 'warning',
        file: rootFile,
        line: ln,
        message: `${m[1]} \\${m[2]}box（约 ${pt}pt）`,
        detail: line,
        source: 'latex',
        kind: 'badbox'
      });
      continue;
    }
    m = line.match(/^(Overfull|Underfull) \\([hv])box\b/);
    if (m) {
      const lm = line.match(/(?:at lines?|detected at line|lines?)\s+(\d+)(?:--(\d+))?/);
      const ln = Number(lm?.[1] || 0);
      if (ln || /badness \d+/i.test(line)) {
        push({
          severity: 'warning',
          file: rootFile,
          line: ln,
          message: `${m[1]} \\${m[2]}box`,
          detail: line,
          source: 'latex',
          kind: 'badbox'
        });
        continue;
      }
    }

    if (/^LaTeX Warning:\s+/.test(line)) {
      let msg = line.replace(/^LaTeX Warning:\s+/, '');
      let ln = 0;
      const lm = line.match(/on input line (\d+)/);
      if (lm) ln = Number(lm[1]);
      // continuation lines belong to the warning
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        if (/^\(|^\s*$|^!{1}|^LaTeX Warning|^Package/.test(lines[j])) break;
        msg += ' ' + lines[j].trim();
      }
      push({ severity: 'warning', file: rootFile, line: ln, message: msg, source: 'latex' });
      continue;
    }

    m = line.match(/^Package ([^\s]+) Warning:\s+(.+)$/);
    if (m) {
      pendingPackage = m[1];
      let msg = m[2];
      const lm = line.match(/on input line (\d+)/);
      let ln = lm ? Number(lm[1]) : 0;
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const nxt = lines[j];
        if (/^[A-Z(]|^\s*$|^!{1}/.test(nxt)) break;
        msg += ' ' + nxt.trim();
        const l2 = nxt.match(/on input line (\d+)/);
        if (l2) ln = Number(l2[1]);
      }
      if (/Please \(re\)run|Rerun to get|rerunfilecheck/i.test(msg)) {
        push({ severity: 'info', file: rootFile, line: ln, message: `${m[1]}: ${msg}`, source: 'latex' });
      } else {
        push({ severity: 'warning', file: rootFile, line: ln, message: `${m[1]}: ${msg}`, source: 'latex' });
      }
      continue;
    }

    if (/^Class ([^\s]+) Warning:/.test(line)) {
      push({ severity: 'warning', file: rootFile, line: 0, message: line, source: 'latex' });
      continue;
    }
  }
  return problems.map(({ _key, ...p }) => p);
}

class Compiler {
  constructor({ store, project, tex, history, send, fallbackCacheRoot, livePdfs = null, execute = run }) {
    this.execute = execute;
    this.livePdfs = livePdfs;
    this.store = store;
    this.project = project;
    this.tex = tex;
    this.history = history;
    this.send = send || (() => {});
    this.fallbackCacheRoot = fallbackCacheRoot || require('node:os').tmpdir();
    this.activeCache = '';
    this.running = false;
    this.childPid = 0;
    this.lastResult = null;
    this._queue = [];
    this.startedAt = 0;
    this.logFile = '';
  }

  get root() {
    return this.project.root;
  }

  isInplaceConfigured() {
    const mode = this.store?.get?.('build.outputMode', 'auto') || 'auto';
    const raw = this.store?.get?.('build.cacheDir', '.latex_cache');
    const trimmed = typeof raw === 'string' ? raw.trim() : '.latex_cache';
    return mode === 'inplace' || (mode !== 'cache' && (trimmed === '' || trimmed === '.' || trimmed === './'));
  }

  cacheDir() {
    if (this.activeCache && this.activeCacheRoot === this.root) return this.activeCache;
    if (this.isInplaceConfigured()) {
      return this.project?.rootFile ? path.dirname(this.project.rootFile) : this.root;
    }
    const raw = this.store?.get?.('build.cacheDir', '.latex_cache');
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const name = trimmed && trimmed !== '.' && trimmed !== './' ? trimmed : '.latex_cache';
    return path.isAbsolute(name) ? path.normalize(name) : path.join(this.root, name);
  }

  /**
   * Use <project>/.latex_cache when it is writable; otherwise fall back to the
   * user data directory (e.g. when the project lives inside a read-only
   * installation folder such as Program Files).
   */
  async resolveCacheDir(root = this.root) {
    const raw = this.store?.get?.('build.cacheDir', '.latex_cache');
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const name = trimmed && trimmed !== '.' && trimmed !== './' ? trimmed : '.latex_cache';
    const primary = path.isAbsolute(name) ? path.normalize(name) : path.join(root, name);
    if (this._asciiProjects?.has(root) && !path.isAbsolute(name)) return this.resolveAsciiCacheDir(root);
    const probe = async (dir) => {
      try {
        await fsp.mkdir(dir, { recursive: true });
        // Inline previews run concurrently. A shared probe name caused another
        // task's unlink to masquerade as a permissions failure and switch caches.
        const test = path.join(dir, '.texora-write-test-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'));
        await fsp.writeFile(test, 'ok');
        await fsp.unlink(test);
        return true;
      } catch {
        return false;
      }
    };
    let target = primary;
    if (!(await probe(primary))) {
      const hash = crypto.createHash('sha1').update(root || '').digest('hex').slice(0, 12);
      target = path.join(this.fallbackCacheRoot, 'build-cache', hash);
      await fsp.mkdir(target, { recursive: true }).catch(() => {});
      this.send('build:log', { chunk: `\n[cache] 项目目录不可写，改用用户缓存：${target}\n` });
    }
    if (this.root === root) { this.activeCache = target; this.activeCacheRoot = root; }
    return target;
  }

  asciiCacheCandidates(root = this.root) {
    const hash = crypto.createHash('sha1').update(root || '').digest('hex').slice(0, 12);
    const platform = this.tex?._platform || process.platform;
    const raw = [this.fallbackCacheRoot, os.tmpdir()];
    if (platform === 'win32') {
      const env = process.env;
      if (env.ProgramData) raw.push(path.join(env.ProgramData, 'TeXora'));
      if (env.PUBLIC) raw.push(path.join(env.PUBLIC, 'TeXora'));
      if (env.TEMP) raw.push(env.TEMP);
      if (env.TMP) raw.push(env.TMP);
      const sysDrive = (/^([A-Za-z]):/.exec(env.SystemDrive || '')?.[1] || 'C').toUpperCase();
      raw.push(`${sysDrive}:\\TeXoraCache`);
    } else {
      raw.push('/tmp/texora-cache');
    }
    const unique = [...new Set(raw.filter(Boolean))];
    const ascii = unique.filter((dir) => /^[\x20-\x7e]+$/.test(dir));
    // Prefer spaceless pure ASCII before ASCII paths containing spaces
    const spaceless = ascii.filter((dir) => /^[\x21-\x7e]+$/.test(dir));
    const withSpaces = ascii.filter((dir) => /\s/.test(dir));
    return [...spaceless, ...withSpaces].map((dir) => path.join(dir, 'build-cache', hash));
  }

  async resolveAsciiCacheDir(root = this.root) {
    for (const dir of this.asciiCacheCandidates(root)) {
      try {
        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
        const probe = path.join(dir, '.probe-' + crypto.randomBytes(8).toString('hex'));
        await fsp.writeFile(probe, 'ok');
        await fsp.unlink(probe);
        if (this.root === root) { this.activeCache = dir; this.activeCacheRoot = root; }
        return dir;
      } catch {}
    }
    throw Error('无法创建纯英文编译缓存目录，请在编译设置中指定可写的英文绝对路径。');
  }

  _defaultLocale() {
    const raw = this.store?.get?.('general.language', 'zh-CN');
    return typeof raw === 'string' && raw.trim() ? raw : 'zh-CN';
  }

  async _readSourceFile(filePath, maxBytes = 0) {
    if (!filePath) return { text: '', encoding: 'utf-8', bom: false, eol: 'LF' };
    try {
      const opts = { defaultLocale: this._defaultLocale() };
      if (maxBytes > 0) opts.maxBytes = maxBytes;
      return await readTextFile(filePath, opts);
    } catch {
      return { text: '', encoding: 'utf-8', bom: false, eol: 'LF' };
    }
  }

  async _readSourceText(filePath, maxBytes = 0) {
    const res = await this._readSourceFile(filePath, maxBytes);
    return res?.text || '';
  }

  _readSourceTextSync(filePath, maxBytes = 0) {
    if (!filePath) return '';
    try {
      const opts = { defaultLocale: this._defaultLocale() };
      if (maxBytes > 0) opts.maxBytes = maxBytes;
      const res = readTextFileSync(filePath, opts);
      return res?.text || '';
    } catch {
      return '';
    }
  }

  latexmkRunnable() {
    if (!this.tex?.get?.('latexmk')) return false;
    const platform = this.tex?._platform || process.platform;
    if (platform === 'win32' && this.tex?.distro === 'miktex') {
      return Boolean(this.tex.get('perl'));
    }
    return true;
  }

  _resolveDviPipeline(engineName, sourceText = '') {
    if (engineName === 'latex-dvips') return { texBin: 'latex', dviConverter: 'dvips' };
    if (engineName === 'latex-dvipdfmx') return { texBin: 'latex', dviConverter: 'dvipdfmx' };
    if (engineName === 'platex' || engineName === 'uplatex') return { texBin: engineName, dviConverter: 'dvipdfmx' };
    if (engineName === 'latex') {
      const stripped = stripLatexComments(sourceText);
      const wantsPs = /\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(?:pstricks|pst-[a-z0-9-]+|psfrag|auto-pst-pdf)\b/i.test(stripped);
      const wantsDvipdfmx = /\\(?:documentclass|usepackage)\s*\[[^\]]*\bdvipdfmx\b[^\]]*\]/i.test(stripped);
      if (wantsPs && !wantsDvipdfmx) {
        return { texBin: 'latex', dviConverter: this.tex?.get?.('dvips') ? 'dvips' : 'dvipdfmx' };
      }
      if (wantsDvipdfmx) {
        return { texBin: 'latex', dviConverter: 'dvipdfmx' };
      }
      return {
        texBin: 'latex',
        dviConverter: this.tex?.get?.('dvipdfmx') ? 'dvipdfmx' : (this.tex?.get?.('dvips') ? 'dvips' : 'dvipdfmx')
      };
    }
    return { texBin: engineName, dviConverter: '' };
  }

  _parseLatexmkOutDir(rootDir, projectRoot) {
    const findRc = (dir) => {
      if (!dir) return '';
      for (const name of ['.latexmkrc', 'latexmkrc']) {
        const candidate = path.join(dir, name);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {}
      }
      return '';
    };
    const rcFile = findRc(rootDir) || (projectRoot && !samePath(rootDir, projectRoot) ? findRc(projectRoot) : '');
    if (!rcFile) return '';
    const text = this._readSourceTextSync(rcFile, 65536);
    const info = parseLatexmkrcText(text);
    if (!info.outDir) return '';
    return path.resolve(rootDir || projectRoot, info.outDir);
  }

  async _ensureCacheSubdirs(rootDir, cache, rootFile, sourceText = '') {
    if (!rootDir || !cache || samePath(rootDir, cache)) return;
    const absRoot = path.resolve(rootDir);
    const absCache = path.resolve(cache);
    const MAX_DEPTH = 6;
    const MAX_DIRS = 400;
    const visitedRealDirs = new Set();
    let dirCount = 0;
    const relDirs = new Set();

    const walk = async (dir, depth) => {
      if (depth > MAX_DEPTH || dirCount >= MAX_DIRS) return false;
      let realDir = dir;
      try { realDir = fs.realpathSync(dir); } catch {}
      const key = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
      if (visitedRealDirs.has(key)) return false;
      visitedRealDirs.add(key);

      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return false; }
      let hasTex = false;
      for (const e of entries) {
        if (e.name.startsWith('.') || IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (samePath(full, absCache)) continue;
        if (e.isFile() && /\.(?:tex|ltx)$/i.test(e.name)) {
          hasTex = true;
        } else {
          let isDir = e.isDirectory();
          if (!isDir && e.isSymbolicLink()) {
            try { isDir = fs.statSync(full).isDirectory(); } catch {}
          }
          if (isDir) {
            dirCount++;
            if (dirCount >= MAX_DIRS) continue;
            if (await walk(full, depth + 1)) hasTex = true;
          }
        }
      }
      if (hasTex && depth > 0) {
        const rel = path.relative(absRoot, dir);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relDirs.add(rel);
      }
      return hasTex;
    };

    await walk(absRoot, 0);

    const addSafeRelDir = (rawDir) => {
      const cleaned = String(rawDir || '').trim().replace(/^['"]|['"]$/g, '');
      if (!cleaned || cleaned === '.' || cleaned.includes('\0') || path.isAbsolute(cleaned)) return;
      const dest = path.resolve(absCache, cleaned);
      if (!isInsidePath(dest, absCache)) return;
      const rel = path.relative(absCache, dest);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relDirs.add(rel);
    };

    const visitedFiles = new Set();
    let scannedFiles = 0;
    const scanText = async (text, baseDir, depth) => {
      if (!text || depth > 2 || scannedFiles >= 25) return;
      const stripped = stripLatexComments(text);
      for (const m of stripped.matchAll(/\\include\s*\{([^}\r\n]+)\}/g)) {
        const target = m[1].trim();
        if (!target) continue;
        const dir = path.dirname(target);
        if (dir && dir !== '.') addSafeRelDir(dir);
      }
      for (const m of stripped.matchAll(/\\includeonly\s*\{([^}\r\n]+)\}/g)) {
        for (const item of m[1].split(',')) {
          const t = item.trim();
          if (!t) continue;
          const dir = path.dirname(t);
          if (dir && dir !== '.') addSafeRelDir(dir);
        }
      }
      for (const m of stripped.matchAll(/\\tikzexternalize\s*\[([^\]]*)\]/g)) {
        const pm = m[1].match(/prefix\s*=\s*(?:"([^"]+)"|'([^']+)'|\{([^}]+)\}|([^,\]\r\n]+))/);
        const rawPrefix = (pm?.[1] || pm?.[2] || pm?.[3] || pm?.[4] || '').trim();
        if (!rawPrefix) continue;
        const dir = /[\\/]$/.test(rawPrefix) ? rawPrefix.replace(/[\\/]+$/, '') : path.dirname(rawPrefix);
        if (dir && dir !== '.') addSafeRelDir(dir);
      }
      if (depth >= 2) return;
      for (const m of stripped.matchAll(/\\input\s*\{([^}\r\n]+)\}/g)) {
        if (scannedFiles >= 25) break;
        const raw = m[1].trim();
        if (!raw || path.isAbsolute(raw)) continue;
        const cands = /\.(?:tex|ltx)$/i.test(raw) ? [raw] : [raw + '.tex', raw + '.ltx', raw];
        for (const c of cands) {
          const full = path.resolve(baseDir, c);
          if (!isInsidePath(full, absRoot) && !samePath(full, absRoot)) continue;
          let real = full;
          try {
            if (!fs.statSync(full).isFile()) continue;
            real = fs.realpathSync(full);
          } catch { continue; }
          if (!isInsidePath(real, absRoot)) continue;
          const fk = process.platform === 'win32' ? real.toLowerCase() : real;
          if (visitedFiles.has(fk)) break;
          visitedFiles.add(fk);
          scannedFiles++;
          const subText = await this._readSourceText(real, 131072);
          await scanText(subText, path.dirname(real), depth + 1);
          break;
        }
      }
    };

    const initialText = sourceText || (rootFile ? await this._readSourceText(rootFile, 262144) : '');
    if (rootFile) {
      try {
        const real = fs.realpathSync(rootFile);
        visitedFiles.add(process.platform === 'win32' ? real.toLowerCase() : real);
      } catch {}
    }
    await scanText(initialText, absRoot, 0);

    for (const rel of relDirs) {
      const dest = path.resolve(absCache, rel);
      if (!isInsidePath(dest, absCache)) continue;
      await fsp.mkdir(dest, { recursive: true }).catch(() => {});
    }
  }

  async _migrateCacheArtifacts(oldCache, newCache) {
    if (!oldCache || !newCache || samePath(oldCache, newCache)) return;
    const absOld = path.resolve(oldCache);
    const absNew = path.resolve(newCache);
    const isMigratable = (name) => {
      const ext = path.extname(name).toLowerCase();
      return ext === '.pdf' || AUX_EXT.has(ext) || /\.(?:synctex\.gz|run\.xml)$/i.test(name);
    };
    const walk = async (dir, depth) => {
      if (depth > 6) return;
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink() || e.name.startsWith('.')) continue;
        if (depth === 0 && (e.name === 'preview' || e.name === 'snippets')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        } else if (e.isFile() && isMigratable(e.name)) {
          const rel = path.relative(absOld, full);
          const dest = path.resolve(absNew, rel);
          if (!isInsidePath(dest, absNew)) continue;
          try {
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.copyFile(full, dest);
          } catch {}
        }
      }
    };
    await walk(absOld, 0);
  }

  async _discoverBibAuxFiles(cache, jobname, { isInplace = false, minMtimeMs = 0 } = {}) {
    const absCache = path.resolve(cache);
    const normKey = (p) => {
      const r = path.resolve(p);
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const mainAux = path.join(absCache, jobname + '.aux');
    const referencedSubAux = new Set();
    const visitedInputAux = new Set();

    const scanInputAux = async (auxFile, depth) => {
      if (depth > 3) return;
      const key = normKey(auxFile);
      if (visitedInputAux.has(key)) return;
      visitedInputAux.add(key);
      const text = await this._readSourceText(auxFile);
      if (!text) return;
      for (const m of text.matchAll(/\\@input\s*\{([^}\r\n]+)\}/g)) {
        const rel = m[1].trim();
        if (!rel || path.isAbsolute(rel)) continue;
        const sub = path.resolve(absCache, rel);
        if (!isInsidePath(sub, absCache) && !samePath(sub, absCache)) continue;
        referencedSubAux.add(normKey(sub));
        await scanInputAux(sub, depth + 1);
      }
    };
    if (fs.existsSync(mainAux)) await scanInputAux(mainAux, 0);

    const found = [];
    const seen = new Set();
    const skipDirs = new Set(['.git', '.svn', '.hg', 'node_modules', 'dist', 'release', 'preview', 'snippets']);

    const walk = async (dir, depth) => {
      if (depth > 4) return;
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name.startsWith('.') || skipDirs.has(e.name)) continue;
          await walk(full, depth + 1);
        } else if (e.isFile() && /\.aux$/i.test(e.name)) {
          const key = normKey(full);
          if (seen.has(key)) continue;
          const isMain = samePath(full, mainAux);
          const isRef = referencedSubAux.has(key);
          const st = statStamp(full);
          if (!st.exists || st.size === 0) continue;
          if (!isMain && !isRef) {
            if (minMtimeMs && st.mtimeMs < minMtimeMs) continue;
            if (isInplace) {
              const stem = e.name.replace(/\.aux$/i, '');
              if (stem !== jobname && (fs.existsSync(path.join(dir, stem + '.tex')) || fs.existsSync(path.join(dir, stem + '.ltx')))) {
                continue;
              }
            }
          }
          const auxText = await this._readSourceText(full);
          if (!/\\bibdata\b/.test(auxText)) continue;
          seen.add(key);
          found.push({
            auxFile: path.resolve(full),
            auxText,
            bblFile: path.resolve(full).replace(/\.aux$/i, '.bbl'),
            sigFile: path.resolve(full).replace(/\.aux$/i, '.texora-bib.sig'),
            isMain
          });
        }
      }
    };
    await walk(absCache, 0);

    found.sort((a, b) => {
      if (a.isMain && !b.isMain) return -1;
      if (!a.isMain && b.isMain) return 1;
      return path.relative(absCache, a.auxFile).localeCompare(path.relative(absCache, b.auxFile));
    });
    return found;
  }

  jobnameFor(rootFile) {
    return path.basename(rootFile || 'main.tex', path.extname(rootFile || 'main.tex'));
  }

  resolveRootFile(file, opts = {}) {
    const preferred = isExistingTexFile(file) ? path.resolve(file) : '';
    const projectRootFile = isExistingTexFile(this.project?.rootFile) ? path.resolve(this.project.rootFile) : '';
    const ignoreMagic = Boolean(opts.ignoreMagic);
    const forceFile = Boolean(opts.forceFile);
    const compileTarget = opts.compileTarget || this.store?.get?.('build.compileTarget', 'auto') || 'auto';
    const followMagic = (start) => {
      if (ignoreMagic || !start) return '';
      const resolved = resolveMagicRootChain(start, (f) => this._readSourceTextSync(f, 16384), 5);
      return typeof resolved === 'string' && isExistingTexFile(resolved) ? path.resolve(resolved) : '';
    };

    // 1. Explicit forceFile always compiles the requested file
    if (forceFile && preferred) return preferred;

    // 2. Follow % !TeX root chain from preferred file
    if (preferred && !ignoreMagic) {
      const magicRoot = followMagic(preferred);
      if (magicRoot) return magicRoot;
    }

    // 3. Honor compileTarget ('active' / 'auto') for standalone preferred files
    if (preferred) {
      if (compileTarget === 'active') {
        if (isStandaloneLatexText(this._readSourceTextSync(preferred, 65536)) || !projectRootFile) {
          return preferred;
        }
      } else if (compileTarget === 'auto') {
        if (!projectRootFile) return preferred;
        if (!samePath(preferred, projectRootFile) && isStandaloneLatexText(this._readSourceTextSync(preferred, 65536))) {
          return preferred;
        }
      }
    }

    // 4. Project rootFile (following its % !TeX root if any)
    if (projectRootFile) {
      const rootMagic = followMagic(projectRootFile);
      if (rootMagic) return rootMagic;
      return projectRootFile;
    }

    // 5. Fallback
    return preferred || this.project?.rootFile || '';
  }

  async build(options = {}) {
    if (this.running) {
      this._queue.push(options);
      return { ok: false, queued: true };
    }
    if (!this.root) return { ok: false, error: '尚未打开项目' };

    // Acquire lock and cancellation token synchronously before any await so
    // concurrent build() calls cannot race past the running check.
    this.running = true;
    const token = { cancelled: false };
    this._buildToken = token;

    let currentOptions = options;
    let sentRunningStatus = false;
    let lastSend = null;
    try {
      while (true) {
        const outcome = await this._buildOnce(currentOptions, token, (fn) => {
          sentRunningStatus = true;
          lastSend = fn;
        });
        if (outcome && outcome._retryOptions) {
          if (token.cancelled) return { ok: false, cancelled: true };
          currentOptions = outcome._retryOptions;
          continue;
        }
        return outcome;
      }
    } finally {
      this.running = false;
      if (sentRunningStatus && lastSend) {
        lastSend('build:status', { state: 'idle' });
      }
      if (this._queue.length) {
        const next = this._queue.shift();
        setTimeout(() => {
          this.build(next).catch((err) => {
            console.warn('[compiler] queued build failed:', err?.message || err);
          });
        }, 40);
      }
    }
  }

  async _buildOnce(options = {}, token = { cancelled: false }, onRunning = null) {
    if (!this.root) return { ok: false, error: '尚未打开项目' };
    const rootFile = this.resolveRootFile(options.file, {
      forceFile: options.forceFile,
      ignoreMagic: options.ignoreMagic,
      compileTarget: options.compileTarget
    });
    if (!rootFile || !fs.existsSync(rootFile)) return { ok: false, error: '未找到主文档（含 \\documentclass 的 .tex 文件）' };
    const projectRoot = this.root;
    const revision = this.project.revision;
    const rootDir = path.dirname(rootFile);

    // Read root document using encoding-aware reader upfront for magic comments, package detection, and DVI/fmt planning
    const sourceRead = await this._readSourceFile(rootFile);
    const sourceText = sourceRead.text || '';
    const sourceEncoding = sourceRead.encoding || 'utf-8';
    if (token.cancelled || this.root !== projectRoot || this.project.revision !== revision) return { ok: false, cancelled: true };

    // Magic comments (honoring options.ignoreMagic)
    let rootMagic = { root: '', program: '', bibProgram: '', encoding: '', spellcheck: '', raw: {} };
    let fileMagic = { root: '', program: '', bibProgram: '', encoding: '', spellcheck: '', raw: {} };
    if (!options.ignoreMagic) {
      rootMagic = parseMagicComments(sourceText);
      if (options.file && isExistingTexFile(options.file) && !samePath(options.file, rootFile)) {
        const fileHead = await this._readSourceText(options.file, 16384);
        fileMagic = parseMagicComments(fileHead);
      }
    }
    const magicProgram = rootMagic.program || fileMagic.program || '';
    const magicBib = rootMagic.bibProgram || fileMagic.bibProgram || '';
    let magicSource = '';
    if (rootMagic.program || rootMagic.bibProgram) magicSource = rootFile;
    else if (fileMagic.program || fileMagic.bibProgram) magicSource = path.resolve(options.file);
    else if (!options.ignoreMagic && options.file && isExistingTexFile(options.file) && !samePath(options.file, rootFile) && fileMagic.root) {
      magicSource = path.resolve(options.file);
    }

    // Engine & recipe precedence:
    // options.engine > magic.program (when recipe is 'auto'/'single') > explicit fixed recipe > build.engine
    const configuredEngine = this.store.get('build.engine', 'xelatex') || 'xelatex';
    const recipe = this.store.get('build.recipe', 'auto') || 'auto';
    const hasFixedRecipe = Boolean(recipe && recipe !== 'auto' && recipe !== 'single');
    let effectiveEngine = options.engine
      || (magicProgram && !hasFixedRecipe ? magicProgram : '')
      || (hasFixedRecipe ? recipe : configuredEngine);

    const configuredBib = this.store.get('build.bibliography', 'auto') || 'auto';
    const requestedBib = options.bibliography || magicBib || configuredBib || 'auto';
    let effectiveBib = requestedBib;

    const findRc = (dir) => ['.latexmkrc', 'latexmkrc'].map((name) => path.join(dir, name))
      .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
    const localRc = findRc(rootDir);
    const parentRc = !samePath(rootDir, projectRoot) && !localRc && findRc(projectRoot);
    const projectRc = localRc || parentRc || '';
    const rcInfo = projectRc ? parseLatexmkrcText(await this._readSourceText(projectRc, 65536)) : {
      pdfMode: null, dviMode: null, psMode: null, setsMode: false, setsOutDir: false, outDir: '', auxDir: ''
    };

    const latexmk = this.tex?.get?.('latexmk') || '';
    const canRunLatexmk = this.latexmkRunnable();
    const useProjectRc = Boolean(
      !options.ignoreProjectRc &&
      recipe === 'auto' &&
      !options.engine &&
      (!magicProgram || magicProgram === 'latexmk') &&
      configuredEngine !== 'latexmk' &&
      projectRc &&
      canRunLatexmk
    );

    // If projectRc exists on Windows MiKTeX without Perl, honor static $pdf_mode directly without calling latexmk
    let perlBypassNotice = '';
    if (
      !options.ignoreProjectRc &&
      recipe === 'auto' &&
      !options.engine &&
      !magicProgram &&
      configuredEngine !== 'latexmk' &&
      projectRc &&
      latexmk &&
      !canRunLatexmk
    ) {
      if (rcInfo.pdfMode !== null && rcInfo.pdfMode >= 1 && rcInfo.pdfMode <= 5) {
        effectiveEngine = engineForPdfMode(rcInfo.pdfMode, configuredEngine);
        perlBypassNotice = `\n[latexmk] 当前环境缺少 Perl，已按 .latexmkrc 中的 $pdf_mode=${rcInfo.pdfMode} 自动切换至 ${effectiveEngine} 直编译\n`;
      } else {
        perlBypassNotice = `\n[latexmk] 当前环境缺少 Perl，已跳过 .latexmkrc 并使用 ${effectiveEngine} 直编译\n`;
      }
    }

    let actualRecipe = (effectiveEngine === 'latexmk' || useProjectRc) ? 'latexmk' : effectiveEngine;
    // Also handle explicit latexmk request when Win32 MiKTeX lacks Perl
    if (actualRecipe === 'latexmk' && latexmk && !canRunLatexmk) {
      const mapped = engineForPdfMode(rcInfo.pdfMode, configuredEngine !== 'latexmk' ? configuredEngine : 'xelatex');
      effectiveEngine = mapped;
      actualRecipe = mapped;
      perlBypassNotice = `\n[latexmk] 当前环境缺少 Perl，无法运行 latexmk，已自动回退至多遍直编译（${mapped}）\n`;
    }

    const background = options.background || options.live;
    if (useProjectRc) {
      const content = crypto.createHash('sha256').update(await fsp.readFile(projectRc)).digest('hex');
      const projectBuild = JSON.stringify([projectRoot, revision, projectRc, content]);
      if (token.cancelled || this.root !== projectRoot || this.project.revision !== revision) return { ok: false, cancelled: true };
      if (background && this._approvedProjectBuild !== projectBuild) return { ok: false, needsProjectBuild: true };
      if (!background) this._approvedProjectBuild = projectBuild;
    }

    this._artifactGeneration = (this._artifactGeneration || 0) + 1;
    const send = (event, payload) => { if (this.root === projectRoot && this.project.revision === revision) this.send(event, { ...payload, projectRoot, revision }); };
    const checkCancelled = () => {
      if (token.cancelled || this.root !== projectRoot || this.project.revision !== revision) throw Object.assign(new Error('编译已停止'), { code: 'TEXORA_CANCELLED' });
    };
    this._preCache = null;
    this._snippetTier = null;

    // Special packages & output mode (F2.5)
    const specialPkgs = detectSpecialPackages(sourceText, rootDir);
    const rawCacheDir = this.store.get('build.cacheDir', '.latex_cache');
    const trimmedCacheDir = typeof rawCacheDir === 'string' ? rawCacheDir.trim() : '.latex_cache';
    const dotOrEmptyCacheDir = trimmedCacheDir === '' || trimmedCacheDir === '.' || trimmedCacheDir === './';
    const outputMode = this.store.get('build.outputMode', 'auto') || 'auto';
    const autoInPlace = outputMode === 'auto' && !dotOrEmptyCacheDir && specialPkgs.outputDirSensitive.length > 0;
    const inPlace = outputMode === 'inplace' || (dotOrEmptyCacheDir && outputMode !== 'cache') || autoInPlace;

    // TeX must run from the directory that contains the root document so that
    // \input{sections/...}, \includegraphics{figures/...} and relative .bib
    // paths resolve exactly as they do on the command line.
    const docArg = path.basename(rootFile);
    const runCwd = rootDir;
    const jobname = this.jobnameFor(rootFile);

    let cache;
    let previewDir;
    if (inPlace) {
      cache = runCwd;
      const previewHash = crypto.createHash('sha1').update(projectRoot || '').digest('hex').slice(0, 12);
      previewDir = path.join(this.fallbackCacheRoot, 'build-cache', previewHash, 'preview');
      await fsp.mkdir(previewDir, { recursive: true });
    } else {
      cache = await this.resolveCacheDir();
      await fsp.mkdir(cache, { recursive: true });
      await this._ensureCacheSubdirs(runCwd, cache, rootFile, sourceText);
      previewDir = path.join(cache, 'preview');
      await fsp.mkdir(previewDir, { recursive: true });
    }

    let logDir = cache;
    let pdfPath = path.join(cache, jobname + '.pdf');
    const prePdfCache = path.resolve(cache);
    const prePdfStat = statStamp(pdfPath);
    const started = Date.now();
    if (token.cancelled || this.root !== projectRoot || this.project.revision !== revision) return { ok: false, cancelled: true };
    this.startedAt = started;

    const statusEngine = actualRecipe === 'latexmk' ? 'latexmk' : effectiveEngine;
    if (onRunning) onRunning(send);
    send('build:status', { state: 'running', engine: statusEngine, rootFile, jobname, pass: 0 });
    send('build:log', { chunk: `\n€ TeXora 编译开始 · ${statusEngine} · ${path.basename(rootFile)}\n`, reset: true });
    if (magicProgram || magicBib) {
      const parts = [];
      if (magicProgram) parts.push(`program=${magicProgram}`);
      if (magicBib) parts.push(`bib=${magicBib}`);
      send('build:log', { chunk: `[magic] 检测到魔术注释：${parts.join(', ')} (${path.basename(magicSource || rootFile)})\n` });
    }
    if (perlBypassNotice) send('build:log', { chunk: perlBypassNotice });
    if (autoInPlace) {
      send('build:log', { chunk: `[output] 检测到 ${specialPkgs.outputDirSensitive.join(', ')} 对 -output-directory 敏感，已自动切换同目录编译\n` });
    }

    const env = codeEnvironment(this.store, this.tex?.env || {});
    if (this.store.get('build.autoInstallMissing', 'ask') === 'auto') env.MIKTEX_AUTOINSTALL = '1';
    const extra = splitArgs(this.store.get('build.extraArgs', ''));
    const shellEscapePolicy = this.store.get('build.shellEscape', 'ask') || 'ask';
    const userPassedShellEscape = extra.some((a) => /^--?(?:shell-escape|enable-write18)$/i.test(a));
    const storeAllowsShellEscape = shellEscapeEnabled(this.store, projectRoot);
    const shellEscapeActive = storeAllowsShellEscape || userPassedShellEscape;
    if (storeAllowsShellEscape && !userPassedShellEscape) {
      extra.push('-shell-escape');
    }
    const dedupedExtra = dedupeArgs(extra);

    const maxAllowedRuns = Math.min(Math.max(1, Number(this.store.get('build.maxRuns', 5)) || 5), 8);
    const timeout = Math.max(20, Number(this.store.get('build.timeout', 180)) || 180) * 1000;
    const results = [];
    const extraProblems = [];
    let code = 0;
    let timedOut = false;
    let transcript = '';
    let cacheRetried = false;

    const exec = async (exe, args, cwd = this.root, passLabel = '', stepEnv = env, stepKind = 'tex') => {
      checkCancelled();
      if (!inPlace) {
        args = args.map((arg) => (/^--?out(?:put-)?dir(?:ectory)?=/i.test(arg) ? arg.slice(0, arg.indexOf('=') + 1) + cache : arg));
      }
      const stepOutFile = tmpFile('compile');
      let res;
      try {
        res = await this.execute(exe, args, {
          cwd,
          env: stepEnv,
          timeout,
          outFile: stepOutFile,
          onSpawn: (child) => { this.childPid = child.pid; },
          onChunk: (chunk) => send('build:log', { chunk })
        });
      } finally {
        this.childPid = 0;
        try { fs.rmSync(stepOutFile, { force: true }); } catch {}
        if (res?.file && !samePath(res.file, stepOutFile)) {
          try { fs.rmSync(res.file, { force: true }); } catch {}
        }
      }
      transcript += res.output || '';
      code = res.code;
      timedOut = Boolean(res.timedOut);
      const step = {
        exe: path.basename(exe),
        args,
        code: res.code,
        timedOut: Boolean(res.timedOut),
        detail: (res.output || '').trim().slice(-6000),
        pass: passLabel,
        kind: stepKind
      };
      results.push(step);
      checkCancelled();
      if (!inPlace && !cacheRetried && isOutputDirPathError(res.output, cache, passLabel)) {
        cacheRetried = true;
        const oldCache = cache;
        const next = await this.resolveAsciiCacheDir(projectRoot);
        if (samePath(next, oldCache)) throw Error('TeX 引擎在英文缓存目录仍发生输出目录路径错误，请检查 TeX 发行版。');
        this._asciiProjects ||= new Set();
        this._asciiProjects.add(projectRoot);
        cache = next;
        logDir = cache;
        pdfPath = path.join(cache, jobname + '.pdf');
        previewDir = path.join(cache, 'preview');
        await fsp.mkdir(previewDir, { recursive: true });
        await this._ensureCacheSubdirs(runCwd, cache, rootFile, sourceText);
        if (passLabel !== 'pass1' && passLabel !== 'latexmk') {
          await this._migrateCacheArtifacts(oldCache, cache);
        }
        send('build:log', { chunk: `\n[cache] 检测到输出目录路径错误，已切换到英文缓存目录重试：${cache}\n` });
        const retryArgs = rewriteArgsForCache(args, oldCache, cache, cwd);
        const retryCwd = samePath(cwd, oldCache) ? cache : cwd;
        const retryEnv = rewriteEnvForCache(stepEnv, oldCache, cache);
        const retry = await exec(exe, retryArgs, retryCwd, passLabel + ':ascii-retry', retryEnv, stepKind);
        if (retry.code === 0 && !retry.timedOut) step.recovered = true;
        return retry;
      }
      return res;
    };

    const runDirectPipeline = async (targetEngine) => {
      const normalizedTarget = targetEngine === 'latexmk' ? 'xelatex' : targetEngine;
      const { texBin, dviConverter } = this._resolveDviPipeline(normalizedTarget, sourceText);
      if (normalizedTarget === 'latex' && dviConverter) {
        effectiveEngine = dviConverter === 'dvips' ? 'latex-dvips' : 'latex-dvipdfmx';
      } else {
        effectiveEngine = normalizedTarget;
      }
      const exe = dviConverter
        ? this.tex.get(texBin)
        : (this.tex.get(texBin) || this.tex.get('xelatex') || this.tex.get('pdflatex'));
      if (!exe) {
        throw new Error(dviConverter
          ? `未找到 ${texBin} 引擎，请在设置中配置 TeX 发行版路径`
          : '未找到可用的 LaTeX 引擎，请在设置中配置 TeX 发行版路径');
      }

      const useOutDirFlag = !inPlace && !hasFlagPrefix(dedupedExtra, /^--?output-directory=/i);
      const baseArgs = [
        ...(hasFlagPrefix(dedupedExtra, /^-synctex=/i) ? [] : ['-synctex=1']),
        ...(hasFlagPrefix(dedupedExtra, /^-interaction=/i) ? [] : ['-interaction=nonstopmode']),
        ...(hasFlagPrefix(dedupedExtra, /^-file-line-error$/i) ? [] : ['-file-line-error']),
        ...(useOutDirFlag ? [`-output-directory=${cache}`] : []),
        ...dedupedExtra,
        docArg
      ];

      let fmtInfo = null;
      let fmtPlan = null;
      if (!dviConverter) {
        fmtPlan = this._computePreambleFormatPlan({
          engineName: texBin,
          exe,
          sourceText,
          rootDir,
          projectRoot,
          cache,
          inPlace,
          shellEscapeActive,
          specialPkgs,
          sourceEncoding
        });
        if (fmtPlan && !this._warmingFmtHashes?.has(fmtPlan.hash) && fs.existsSync(fmtPlan.fmtPath)) {
          fmtInfo = fmtPlan;
        }
      }

      const needsRerun = /\\(ref|eqref|pageref|autoref|cref|Cref|cite[a-zA-Z]*|tableofcontents|listoffigures|listoftables|bibliography|addbibresource|printbibliography|footnote|makeindex|printindex|makenomenclature|printnomenclature|makeglossaries|printglossary|printglossaries|printacronyms)\b/.test(sourceText);
      const smartIncremental = Boolean(options.fastIncremental || options.live);
      let plannedRuns = needsRerun ? maxAllowedRuns : Math.min(maxAllowedRuns, 2);

      let prePass1Cache = path.resolve(cache);
      let preBcf = statStamp(path.join(cache, jobname + '.bcf'));
      let pass1Start = Date.now();
      let bibFatal = false;

      const relTarget = (file) => {
        const rel = path.relative(runCwd, file);
        return rel && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file;
      };

      const runMakeindexWithFallback = async (miExe, argsRel, argsBasename, label, stepKind, indexEnv) => {
        let miRes = await exec(miExe, argsRel, runCwd, label, indexEnv, stepKind);
        if (
          !miRes.timedOut &&
          miRes.code !== 0 &&
          /Not writing to\b|openout_any|Can't create output/i.test(miRes.output || '') &&
          !samePath(cache, runCwd)
        ) {
          const prev = results[results.length - 1];
          if (prev) prev.recovered = true;
          miRes = await exec(miExe, argsBasename, cache, `${label}:cwd-fallback`, indexEnv, stepKind);
        }
        return miRes;
      };

      for (let pass = 1; pass <= plannedRuns; pass++) {
        if (pass === 1) {
          prePass1Cache = path.resolve(cache);
          preBcf = statStamp(path.join(cache, jobname + '.bcf'));
          pass1Start = Date.now();
        }
        send('build:status', { state: 'running', engine: texBin, rootFile, jobname, pass, total: plannedRuns, runs: plannedRuns });
        const beforeAuxSig = await this._readAuxSignature(cache, jobname);
        const useFmt = Boolean(fmtInfo?.fmtArg);
        const passArgs = useFmt ? [fmtInfo.fmtArg, ...baseArgs] : baseArgs;
        const passEnv = useFmt ? { ...env, TEXFORMATS: mergeSearchEnvVar(env.TEXFORMATS, [cache]) } : env;
        send('build:log', { chunk: `\n— 第 ${pass}/${plannedRuns} 遍（${texBin}${useFmt ? ' · 导言区加速' : ''}）—\n` });
        let passResult = await exec(exe, passArgs, runCwd, `pass${pass}`, passEnv, 'tex');
        if (useFmt && (passResult.code !== 0 || passResult.timedOut) && !isOutputDirPathError(passResult.output, cache, `pass${pass}`)) {
          this._failedFmtHashes ||= new Set();
          this._failedFmtHashes.add(fmtInfo.hash);
          try { fs.rmSync(fmtInfo.fmtPath, { force: true }); } catch {}
          const lastRec = results[results.length - 1];
          if (lastRec) lastRec.recovered = true;
          fmtInfo = null;
          fmtPlan = null;
          send('build:log', { chunk: `\n— 导言区加速不兼容，已自动回退常规 ${texBin} 编译 —\n` });
          passResult = await exec(exe, baseArgs, runCwd, `pass${pass}`, env, 'tex');
        }
        if (/putenv\(\s*TEXMF_OUTPUT_DIRECTORY\s*=/i.test(passResult.output || '')) break;
        if (cacheRetried && passResult.code !== 0 && isOutputDirPathError(passResult.output, cache, `pass${pass}`)) break;
        if (smartIncremental && (passResult.code !== 0 || passResult.timedOut)) break;

        let bibRan = false;
        let indexRan = false;
        let nomenclRan = false;
        let glossRan = false;

        const passNonFatal = !passResult.timedOut && (
          passResult.code === 0 ||
          (!smartIncremental && !/Emergency stop|Fatal error occurred/i.test(passResult.output || ''))
        );

        if (pass === 1 && passNonFatal) {
          if (
            pass < plannedRuns &&
            typeof options.onEarlyPdf === 'function' &&
            !dviConverter &&
            passResult.code === 0 &&
            fs.existsSync(pdfPath)
          ) {
            try {
              const st = fs.statSync(pdfPath);
              if (st.size > 0 && st.mtimeMs >= Math.min(started, pass1Start) - 1500) {
                const earlyPreview = await this.snapshotPdf(pdfPath);
                options.onEarlyPdf({ previewPdf: earlyPreview, pdf: pdfPath, at: Date.now() });
              }
            } catch {}
          }
          const minFreshMs = Math.min(started, pass1Start) - 1500;
          const auxPath = path.join(cache, jobname + '.aux');
          const auxText = await this._readSourceText(auxPath);

          // --- Bibliography (F2.7) ---
          if (requestedBib !== 'none') {
            const bcfPath = path.join(cache, jobname + '.bcf');
            const postBcf = statStamp(bcfPath);
            const sameCacheAsPre = samePath(cache, prePass1Cache);
            const bcfModified = !sameCacheAsPre || !preBcf.exists ||
              postBcf.mtimeMs > preBcf.mtimeMs ||
              postBcf.size !== preBcf.size ||
              postBcf.ctimeMs > preBcf.ctimeMs;
            const bcfFresh = Boolean(
              postBcf.exists &&
              postBcf.size > 0 &&
              postBcf.mtimeMs >= minFreshMs &&
              (bcfModified || !/\\bibdata\b/.test(auxText))
            );
            const wantsBiber = (requestedBib === 'auto' && bcfFresh)
              || (requestedBib === 'biber' && (bcfFresh || (postBcf.exists && postBcf.size > 0)));

            if (wantsBiber) {
              const bblPath = path.join(cache, jobname + '.bbl');
              const bibSigPath = path.join(cache, jobname + '.texora-bib.sig');
              const bblExists = fs.existsSync(bblPath) && (fs.statSync(bblPath).size > 0);
              const savedBibSig = bblExists ? await fsp.readFile(bibSigPath, 'utf8').catch(() => '') : '';
              const bibSig = await this._computeBibSignature('biber', { bcfPath, rootDir, projectRoot });
              if (!bblExists || !savedBibSig || savedBibSig !== bibSig) {
                const biber = this.tex.get('biber');
                if (!biber) throw Error('未找到 Biber，无法生成参考文献');
                const cachedThinBiber = this._lookupCachedMacThinBiber(biber);
                const biberExe = cachedThinBiber || biber;
                send('build:log', { chunk: `\n— 参考文献（Biber${cachedThinBiber ? ' · macOS 单架构兼容模式' : ''}）—\n` });
                const biberEnv = {
                  ...env,
                  BIBINPUTS: mergeSearchEnvVar(env.BIBINPUTS, [rootDir, projectRoot, cache]),
                  BSTINPUTS: mergeSearchEnvVar(env.BSTINPUTS, [rootDir, projectRoot, cache]),
                  TEXINPUTS: mergeSearchEnvVar(env.TEXINPUTS, [rootDir, projectRoot, cache])
                };
                let bib = await exec(
                  biberExe,
                  ['--input-directory', rootDir, '--output-directory', cache, jobname],
                  runCwd,
                  'Biber',
                  biberEnv,
                  'bib'
                );
                if (
                  !cachedThinBiber &&
                  !bib.timedOut &&
                  bib.code !== 0 &&
                  /usage:\s*lipo\b|extracting\s+\w+\s+binary\s+with\s+lipo\s+failed/i.test(bib.output || '')
                ) {
                  const thinBiber = await this._resolveMacThinBiber(biber);
                  if (thinBiber) {
                    const prevStep = results[results.length - 1];
                    if (prevStep) prevStep.recovered = true;
                    send('build:log', { chunk: '\n— 检测到 macOS Xcode/lipo 与旧版 MacTeX Biber 兼容冲突，已自动提取单架构 Biber 重试 —\n' });
                    bib = await exec(
                      thinBiber,
                      ['--input-directory', rootDir, '--output-directory', cache, jobname],
                      runCwd,
                      'Biber',
                      biberEnv,
                      'bib'
                    );
                  }
                }
                effectiveBib = 'biber';
                bibRan = true;
                if (bib.code !== 0 || bib.timedOut) {
                  bibFatal = true;
                } else {
                  const curSigPath = path.join(cache, jobname + '.texora-bib.sig');
                  await fsp.writeFile(curSigPath, bibSig, 'utf8').catch(() => {});
                }
              } else {
                effectiveBib = 'biber';
                send('build:log', { chunk: '\n— 参考文献未变化，跳过 Biber —\n' });
              }
            } else if (requestedBib === 'auto' || ['bibtex', 'bibtex8', 'bibtexu', 'upbibtex', 'pbibtex'].includes(requestedBib)) {
              const bibAuxList = await this._discoverBibAuxFiles(cache, jobname, {
                isInplace: inPlace,
                minMtimeMs: minFreshMs
              });
              if (bibAuxList.length > 0) {
                let bibToolName = requestedBib;
                let bibExe = '';
                if (requestedBib === 'auto') {
                  if (texBin === 'uplatex') {
                    bibToolName = this.tex.get('upbibtex') ? 'upbibtex' : (this.tex.get('pbibtex') ? 'pbibtex' : 'bibtex');
                  } else if (texBin === 'platex') {
                    bibToolName = this.tex.get('pbibtex') ? 'pbibtex' : (this.tex.get('upbibtex') ? 'upbibtex' : 'bibtex');
                  } else {
                    bibToolName = 'bibtex';
                  }
                  bibExe = this.tex.get(bibToolName);
                } else {
                  bibExe = this.tex.get(bibToolName);
                  if (!bibExe && bibToolName === 'bibtexu') {
                    bibToolName = this.tex.get('bibtex8') ? 'bibtex8' : 'bibtex';
                    bibExe = this.tex.get(bibToolName);
                  } else if (!bibExe && ['bibtex8', 'upbibtex', 'pbibtex'].includes(bibToolName)) {
                    const fallbackBib = this.tex.get('bibtex');
                    if (fallbackBib) {
                      send('build:log', { chunk: `\n[bib] 未找到 ${bibToolName}，已回退至 bibtex\n` });
                      bibToolName = 'bibtex';
                      bibExe = fallbackBib;
                    }
                  }
                }
                if (!bibExe) throw Error(`未找到 ${bibToolName}，无法生成参考文献`);

                const bibEnv = {
                  ...env,
                  openout_any: 'a',
                  BIBINPUTS: mergeSearchEnvVar(env.BIBINPUTS, [rootDir, projectRoot, cache]),
                  BSTINPUTS: mergeSearchEnvVar(env.BSTINPUTS, [rootDir, projectRoot, cache]),
                  TEXINPUTS: mergeSearchEnvVar(env.TEXINPUTS, [rootDir, projectRoot, cache])
                };

                for (const item of bibAuxList) {
                  const bibSig = await this._computeBibSignature(bibToolName, {
                    auxText: item.auxText,
                    rootDir,
                    projectRoot
                  });
                  const bblExists = fs.existsSync(item.bblFile) && (fs.statSync(item.bblFile).size > 0);
                  const savedBibSig = bblExists ? await fsp.readFile(item.sigFile, 'utf8').catch(() => '') : '';
                  if (bblExists && savedBibSig && savedBibSig === bibSig) {
                    effectiveBib = bibToolName;
                    send('build:log', { chunk: `\n— 参考文献未变化，跳过 ${bibToolName}（${path.basename(item.auxFile)}）—\n` });
                    continue;
                  }
                  const auxNoExt = item.auxFile.replace(/\.aux$/i, '');
                  const targetArg = relTarget(auxNoExt);
                  const label = bibToolName === 'bibtex' ? 'BibTeX' : bibToolName;
                  send('build:log', { chunk: `\n— 参考文献（${label}${item.isMain ? '' : ` · ${path.basename(item.auxFile)}`}）—\n` });
                  const preItemCache = path.resolve(cache);
                  let bib = await exec(bibExe, [targetArg], runCwd, label, bibEnv, 'bib');
                  if (
                    !bib.timedOut &&
                    bib.code !== 0 &&
                    /Not writing to\b|openout_any|I couldn't open file name/i.test(bib.output || '') &&
                    !samePath(path.dirname(item.auxFile), runCwd)
                  ) {
                    const prev = results[results.length - 1];
                    if (prev) prev.recovered = true;
                    const liveAuxDir = samePath(cache, preItemCache)
                      ? path.dirname(item.auxFile)
                      : path.dirname(path.join(cache, path.relative(preItemCache, item.auxFile)));
                    bib = await exec(bibExe, [path.basename(auxNoExt)], liveAuxDir, `${label}:cwd-fallback`, bibEnv, 'bib');
                  }
                  effectiveBib = bibToolName;
                  const lastStep = results[results.length - 1];
                  // Refresh bbl & sig paths in case ASCII cache switch migrated artifacts
                  const relFromPre = isInsidePath(item.bblFile, preItemCache) ? path.relative(preItemCache, item.bblFile) : path.basename(item.bblFile);
                  const liveBbl = samePath(cache, preItemCache) ? item.bblFile : path.join(cache, relFromPre);
                  const liveSigFile = samePath(cache, preItemCache)
                    ? item.sigFile
                    : path.join(cache, isInsidePath(item.sigFile, preItemCache) ? path.relative(preItemCache, item.sigFile) : path.basename(item.sigFile));
                  if (bib.timedOut || bib.code < 0 || bib.code >= 3) {
                    bibFatal = true;
                    break;
                  }
                  if (bib.code === 0) {
                    bibRan = true;
                    await fsp.writeFile(liveSigFile, bibSig, 'utf8').catch(() => {});
                  } else if (bib.code === 1) {
                    if (lastStep) lastStep.recovered = true;
                    bibRan = true;
                    extraProblems.push({
                      severity: 'warning',
                      file: rootFile,
                      line: 0,
                      message: `${label} 产生警告（退出码 1）`,
                      detail: (bib.output || '').trim().slice(-2000),
                      source: 'bibtex'
                    });
                    await fsp.writeFile(liveSigFile, bibSig, 'utf8').catch(() => {});
                  } else if (bib.code === 2) {
                    if (!BIBTEX_FATAL_OUTPUT_RE.test(bib.output || '') && fs.existsSync(liveBbl)) {
                      if (lastStep) lastStep.recovered = true;
                      bibRan = true;
                      extraProblems.push({
                        severity: 'warning',
                        file: rootFile,
                        line: 0,
                        message: `${label} 存在非致命告警（退出码 2，已生成 .bbl）`,
                        detail: (bib.output || '').trim().slice(-2000),
                        source: 'bibtex'
                      });
                      await fsp.writeFile(liveSigFile, bibSig, 'utf8').catch(() => {});
                    } else {
                      bibFatal = true;
                      break;
                    }
                  }
                }
              }
            }
          }

          // --- Auxiliary tools: makeindex / nomencl / makeglossaries (F2.9) ---
          if (!timedOut && !bibFatal) {
            const indexEnv = {
              ...env,
              openout_any: 'a',
              INDEXSTYLE: mergeSearchEnvVar(env.INDEXSTYLE, [rootDir, projectRoot, cache])
            };

            // Tool A: makeindex (.idx -> .ind)
            const idxPath = path.join(cache, jobname + '.idx');
            const idxSt = statStamp(idxPath);
            if (idxSt.exists && idxSt.size > 0 && idxSt.mtimeMs >= minFreshMs) {
              const indPath = path.join(cache, jobname + '.ind');
              const ilgPath = path.join(cache, jobname + '.ilg');
              const idxSigPath = path.join(cache, jobname + '.texora-idx.sig');
              const idxBuf = await fsp.readFile(idxPath).catch(() => null);
              const idxSig = idxBuf ? crypto.createHash('sha1').update(idxBuf).digest('hex') : '';
              const indExists = fs.existsSync(indPath) && (fs.statSync(indPath).size > 0);
              const savedIdxSig = indExists ? await fsp.readFile(idxSigPath, 'utf8').catch(() => '') : '';
              if (!indExists || !savedIdxSig || savedIdxSig !== idxSig) {
                const mi = this.tex.get('makeindex');
                if (!mi) {
                  send('build:log', { chunk: '\n[index] 未找到 makeindex，已跳过索引生成\n' });
                } else {
                  send('build:log', { chunk: '\n— 索引（makeindex）—\n' });
                  const res = await runMakeindexWithFallback(
                    mi,
                    ['-o', relTarget(indPath), '-t', relTarget(ilgPath), relTarget(idxPath)],
                    ['-o', `${jobname}.ind`, '-t', `${jobname}.ilg`, `${jobname}.idx`],
                    'makeindex',
                    'index',
                    indexEnv
                  );
                  if (res.code === 0 && !res.timedOut) {
                    indexRan = true;
                    await fsp.writeFile(idxSigPath, idxSig, 'utf8').catch(() => {});
                  } else if (!res.timedOut && fs.existsSync(path.join(cache, jobname + '.ind'))) {
                    const lastStep = results[results.length - 1];
                    if (lastStep) lastStep.recovered = true;
                    indexRan = true;
                  }
                }
              }
            }

            // Tool B: nomencl (.nlo -> .nls)
            const nloPath = path.join(cache, jobname + '.nlo');
            const nloSt = statStamp(nloPath);
            if (!timedOut && nloSt.exists && nloSt.size > 0 && nloSt.mtimeMs >= minFreshMs) {
              const nlsPath = path.join(cache, jobname + '.nls');
              const nlgPath = path.join(cache, jobname + '.nlg');
              const nloSigPath = path.join(cache, jobname + '.texora-nlo.sig');
              const nloBuf = await fsp.readFile(nloPath).catch(() => null);
              const nloSig = nloBuf ? crypto.createHash('sha1').update(nloBuf).digest('hex') : '';
              const nlsExists = fs.existsSync(nlsPath) && (fs.statSync(nlsPath).size > 0);
              const savedNloSig = nlsExists ? await fsp.readFile(nloSigPath, 'utf8').catch(() => '') : '';
              if (!nlsExists || !savedNloSig || savedNloSig !== nloSig) {
                const mi = this.tex.get('makeindex');
                if (!mi) {
                  send('build:log', { chunk: '\n[nomencl] 未找到 makeindex，已跳过符号表生成\n' });
                } else {
                  send('build:log', { chunk: '\n— 符号表（nomencl）—\n' });
                  const res = await runMakeindexWithFallback(
                    mi,
                    [relTarget(nloPath), '-s', 'nomencl.ist', '-o', relTarget(nlsPath), '-t', relTarget(nlgPath)],
                    [`${jobname}.nlo`, '-s', 'nomencl.ist', '-o', `${jobname}.nls`, '-t', `${jobname}.nlg`],
                    'makeindex(nomencl)',
                    'index',
                    indexEnv
                  );
                  if (res.code === 0 && !res.timedOut) {
                    nomenclRan = true;
                    await fsp.writeFile(nloSigPath, nloSig, 'utf8').catch(() => {});
                  } else if (!res.timedOut && fs.existsSync(path.join(cache, jobname + '.nls'))) {
                    const lastStep = results[results.length - 1];
                    if (lastStep) lastStep.recovered = true;
                    nomenclRan = true;
                  }
                }
              }
            }

            // Tool C: makeglossaries -> makeglossaries-lite -> makeindex (\@newglossary)
            if (!timedOut) {
              const glossEntries = [];
              const seenGloss = new Set();
              for (const gm of auxText.matchAll(/\\@newglossary\{([^}]+)\}\{([^}]+)\}\{([^}]+)\}\{([^}]+)\}/g)) {
                const name = gm[1].trim();
                const logExt = gm[2].trim();
                // glossaries.sty writes \@newglossary{name}{log-ext}{tex-out-ext}{tex-in-ext}:
                // #3 (e.g. glo/acn) is written by LaTeX (input to makeindex/makeglossaries),
                // #4 (e.g. gls/acr) is produced by makeindex/makeglossaries (read back by LaTeX).
                const inExt = gm[3].trim();
                const outExt = gm[4].trim();
                const k = `${name}|${inExt}|${outExt}`;
                if (name && inExt && outExt && !seenGloss.has(k)) {
                  seenGloss.add(k);
                  glossEntries.push({ name, logExt: logExt || 'glg', outExt, inExt });
                }
              }
              if (glossEntries.length === 0) {
                for (const def of [
                  { name: 'main', logExt: 'glg', outExt: 'gls', inExt: 'glo' },
                  { name: 'acronym', logExt: 'alg', outExt: 'acr', inExt: 'acn' }
                ]) {
                  const st = statStamp(path.join(cache, `${jobname}.${def.inExt}`));
                  if (st.exists && st.size > 0 && st.mtimeMs >= minFreshMs) glossEntries.push(def);
                }
              }
              const activeGloss = glossEntries.filter((g) => {
                const st = statStamp(path.join(cache, `${jobname}.${g.inExt}`));
                return st.exists && st.size > 0 && st.mtimeMs >= minFreshMs;
              });
              if (activeGloss.length > 0) {
                const sigParts = [];
                for (const g of activeGloss) {
                  const b = await fsp.readFile(path.join(cache, `${jobname}.${g.inExt}`)).catch(() => Buffer.alloc(0));
                  sigParts.push(`${g.name}:${g.inExt}:${crypto.createHash('sha1').update(b).digest('hex')}`);
                }
                const istPath = path.join(cache, `${jobname}.ist`);
                if (fs.existsSync(istPath)) {
                  const ib = await fsp.readFile(istPath).catch(() => Buffer.alloc(0));
                  sigParts.push(`ist:${crypto.createHash('sha1').update(ib).digest('hex')}`);
                }
                const gloSig = crypto.createHash('sha1').update(sigParts.join('|')).digest('hex');
                const gloSigPath = path.join(cache, jobname + '.texora-glo.sig');
                const allOutsExist = activeGloss.every((g) => {
                  const st = statStamp(path.join(cache, `${jobname}.${g.outExt}`));
                  return st.exists && st.size > 0;
                });
                const savedGloSig = allOutsExist ? await fsp.readFile(gloSigPath, 'utf8').catch(() => '') : '';
                if (!allOutsExist || !savedGloSig || savedGloSig !== gloSig) {
                  let doneGloss = false;
                  const platform = this.tex?._platform || process.platform;
                  const skipPerlGloss = platform === 'win32' && this.tex?.distro === 'miktex' && !this.tex.get('perl');
                  const mg = this.tex.get('makeglossaries');
                  const mgl = this.tex.get('makeglossaries-lite');
                  const mi = this.tex.get('makeindex');
                  const glossArgs = samePath(cache, runCwd) ? [jobname] : ['-d', cache, jobname];

                  if (mg && !skipPerlGloss) {
                    send('build:log', { chunk: '\n— 术语表（makeglossaries）—\n' });
                    const res = await exec(mg, glossArgs, runCwd, 'makeglossaries', indexEnv, 'gloss');
                    if (res.code === 0 && !res.timedOut) {
                      doneGloss = true;
                    } else if (!res.timedOut && (PERL_MISSING_RE.test(res.output || '') || /perl/i.test(res.output || '')) && (mgl || mi)) {
                      const prev = results[results.length - 1];
                      if (prev) prev.recovered = true;
                      send('build:log', { chunk: '\n[glossaries] makeglossaries 缺少 Perl，尝试回退方案\n' });
                    }
                  }
                  if (!doneGloss && !timedOut && mgl) {
                    send('build:log', { chunk: '\n— 术语表（makeglossaries-lite）—\n' });
                    const res = await exec(mgl, glossArgs, runCwd, 'makeglossaries-lite', indexEnv, 'gloss');
                    if (res.code === 0 && !res.timedOut) {
                      doneGloss = true;
                    } else if (!res.timedOut && mi) {
                      const prev = results[results.length - 1];
                      if (prev) prev.recovered = true;
                    }
                  }
                  if (!doneGloss && !timedOut && mi) {
                    let allOk = true;
                    const istExists = fs.existsSync(path.join(cache, `${jobname}.ist`));
                    const istRel = relTarget(path.join(cache, `${jobname}.ist`));
                    for (const g of activeGloss) {
                      const inFile = path.join(cache, `${jobname}.${g.inExt}`);
                      const outFile = path.join(cache, `${jobname}.${g.outExt}`);
                      const logFile = path.join(cache, `${jobname}.${g.logExt}`);
                      send('build:log', { chunk: `\n— 术语表（makeindex · ${g.name}）—\n` });
                      const argsRel = [
                        ...(istExists ? ['-s', istRel] : []),
                        '-t', relTarget(logFile),
                        '-o', relTarget(outFile),
                        relTarget(inFile)
                      ];
                      const argsBase = [
                        ...(istExists ? ['-s', `${jobname}.ist`] : []),
                        '-t', `${jobname}.${g.logExt}`,
                        '-o', `${jobname}.${g.outExt}`,
                        `${jobname}.${g.inExt}`
                      ];
                      const res = await runMakeindexWithFallback(mi, argsRel, argsBase, `makeindex(${g.name})`, 'gloss', indexEnv);
                      if (res.code !== 0 || res.timedOut) {
                        allOk = false;
                        break;
                      }
                    }
                    if (allOk) doneGloss = true;
                  }
                  if (doneGloss) {
                    glossRan = true;
                    await fsp.writeFile(gloSigPath, gloSig, 'utf8').catch(() => {});
                  }
                }
              }
            }
          }
        }

        const auxToolRan = bibRan || indexRan || nomenclRan || glossRan;
        if (timedOut || bibFatal) break;

        const afterAuxSig = await this._readAuxSignature(cache, jobname);
        const passLog = await this._readSourceText(path.join(cache, jobname + '.log')) || passResult.output || '';
        const wantsRerun = /Rerun to get|Please rerun LaTeX|Please \(re\)run|Label\(s\) may have changed|Citation .* undefined|Reference .* undefined|There were undefined references|Table widths have changed|Longtable|No file .*\.(?:toc|lof|lot|ind|gls|acr|nls|bbl)/i.test(passLog);

        // Dynamically expand pass budget (up to maxAllowedRuns) if aux tools ran or LaTeX requests rerun / aux changed
        if (auxToolRan) {
          plannedRuns = Math.max(plannedRuns, Math.min(maxAllowedRuns, pass + 2));
        } else if (passResult.code === 0 && (wantsRerun || (afterAuxSig !== beforeAuxSig && afterAuxSig !== ''))) {
          plannedRuns = Math.max(plannedRuns, Math.min(maxAllowedRuns, pass + 1));
        }

        // Convergence early-exit (preserves test-200.cjs 2-pass invariant & test-asset-and-subfile.mjs fastIncremental)
        if (pass < plannedRuns && !auxToolRan) {
          if (smartIncremental && passResult.code === 0) {
            if (!wantsRerun && afterAuxSig === beforeAuxSig && (beforeAuxSig !== '' || !needsRerun)) {
              send('build:log', { chunk: `\n— 引用与目录已收敛，提前结束（共 ${pass} 遍）—\n` });
              break;
            }
          } else if (!smartIncremental && pass >= 2) {
            if (passResult.code === 0 && !wantsRerun && afterAuxSig === beforeAuxSig) {
              send('build:log', { chunk: `\n— 引用与目录已收敛，提前结束（共 ${pass} 遍）—\n` });
              break;
            }
            if (passResult.code !== 0 && !wantsRerun && afterAuxSig === beforeAuxSig) {
              break;
            }
          }
        }
      }

      // --- DVI -> PDF conversion (F2.3) ---
      if (dviConverter && !timedOut && !bibFatal) {
        let dviPath = path.join(cache, jobname + '.dvi');
        pdfPath = path.join(cache, jobname + '.pdf');
        if (fs.existsSync(dviPath)) {
          if (dviConverter === 'dvipdfmx') {
            const dvipdfmx = this.tex.get('dvipdfmx');
            if (!dvipdfmx) throw new Error('未找到 dvipdfmx，无法将 DVI 转为 PDF');
            send('build:log', { chunk: '\n— DVI → PDF（dvipdfmx）—\n' });
            await exec(dvipdfmx, ['-o', pdfPath, dviPath], runCwd, 'dvipdfmx', env, 'dvi');
            pdfPath = path.join(cache, jobname + '.pdf');
          } else if (dviConverter === 'dvips') {
            const dvips = this.tex.get('dvips');
            if (!dvips) throw new Error('未找到 dvips，无法将 DVI 转为 PostScript');
            let psPath = path.join(cache, jobname + '.ps');
            send('build:log', { chunk: '\n— DVI → PS（dvips）—\n' });
            const dvipsRes = await exec(dvips, ['-o', psPath, dviPath], runCwd, 'dvips', env, 'dvi');
            psPath = path.join(cache, jobname + '.ps');
            pdfPath = path.join(cache, jobname + '.pdf');
            if (dvipsRes.code === 0 && !dvipsRes.timedOut && fs.existsSync(psPath)) {
              const ps2pdf = this.tex.get('ps2pdf');
              const mgs = this.tex.get('mgs');
              send('build:log', { chunk: '\n— PS → PDF（ps2pdf）—\n' });
              if (ps2pdf) {
                await exec(ps2pdf, [psPath, pdfPath], runCwd, 'ps2pdf', env, 'dvi');
              } else if (mgs) {
                await exec(
                  mgs,
                  ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', `-sOutputFile=${pdfPath}`, psPath],
                  runCwd,
                  'ps2pdf',
                  env,
                  'dvi'
                );
              } else {
                throw new Error('未找到 ps2pdf 或 Ghostscript（mgs），无法将 PostScript 转为 PDF');
              }
              pdfPath = path.join(cache, jobname + '.pdf');
            }
          }
        }
      }

      if (fmtPlan) {
        const liveFmtPath = path.join(cache, `${fmtPlan.fmtName}.fmt`);
        const livePlan = { ...fmtPlan, fmtPath: liveFmtPath };
        if (!this._warmingFmtHashes?.has(livePlan.hash) && !fs.existsSync(livePlan.fmtPath)) {
          this._pendingFmtWarm = { plan: livePlan, exe, rootDir, cache, env };
        }
      }
    };

    try {
      if (actualRecipe === 'latexmk') {
        if (!latexmk) throw Error('未找到 latexmk，请安装或在设置中选择固定 LaTeX 引擎');
        let modeFlags = [];
        if (!rcInfo.setsMode) {
          if (effectiveEngine === 'pdflatex') modeFlags = ['-pdf'];
          else if (effectiveEngine === 'lualatex') modeFlags = ['-lualatex'];
          else if (effectiveEngine === 'latex-dvips') modeFlags = ['-pdfps'];
          else if (effectiveEngine === 'latex-dvipdfmx') {
            modeFlags = ['-pdfdvi', ...(this.tex.get('dvipdfmx') ? ['-e', '$dvipdf = "dvipdfmx %O -o %D %S";'] : [])];
          } else if (effectiveEngine === 'platex' || effectiveEngine === 'uplatex') {
            modeFlags = [
              '-pdfdvi',
              '-e', `$latex = "${effectiveEngine} %O %S";`,
              ...(this.tex.get('dvipdfmx') ? ['-e', '$dvipdf = "dvipdfmx %O -o %D %S";'] : [])
            ];
          } else if (effectiveEngine === 'latex') {
            const { dviConverter } = this._resolveDviPipeline('latex', sourceText);
            if (dviConverter === 'dvips') modeFlags = ['-pdfps'];
            else modeFlags = ['-pdfdvi', ...(this.tex.get('dvipdfmx') ? ['-e', '$dvipdf = "dvipdfmx %O -o %D %S";'] : [])];
          } else {
            modeFlags = ['-xelatex'];
          }
        }

        const hasExtraOutDir = hasFlagPrefix(dedupedExtra, /^--?out(?:put-)?dir(?:ectory)?=/i);
        const rcOutDirAbs = !hasExtraOutDir && rcInfo.outDir ? path.resolve(runCwd, rcInfo.outDir) : '';
        const rcAuxDirAbs = !hasExtraOutDir && rcInfo.auxDir ? path.resolve(runCwd, rcInfo.auxDir) : '';
        const isConfinedDir = (dir) => Boolean(
          dir && (
            samePath(dir, projectRoot) || isInsidePath(dir, projectRoot) ||
            samePath(dir, runCwd) || isInsidePath(dir, runCwd)
          )
        );
        if (rcOutDirAbs && isConfinedDir(rcOutDirAbs)) {
          await fsp.mkdir(rcOutDirAbs, { recursive: true }).catch(() => {});
        }
        const useOutDirFlag = !inPlace && !rcOutDirAbs && !rcInfo.setsOutDir && !hasExtraOutDir;
        const args = [
          ...modeFlags,
          ...(hasFlagPrefix(dedupedExtra, /^-synctex=/i) ? [] : ['-synctex=1']),
          ...(hasFlagPrefix(dedupedExtra, /^-interaction=/i) ? [] : ['-interaction=nonstopmode']),
          ...(hasFlagPrefix(dedupedExtra, /^-file-line-error$/i) ? [] : ['-file-line-error']),
          ...(parentRc ? ['-r', parentRc] : []),
          ...(useOutDirFlag ? [`-outdir=${cache}`] : []),
          ...dedupedExtra,
          docArg
        ];
        if (projectRc) send('build:log', { chunk: `\n— latexmk · ${projectRc} —\n` });
        let mkRes = await exec(latexmk, args, runCwd, 'latexmk', env, 'latexmk');

        if (mkRes.code !== 0 && !mkRes.timedOut && PERL_MISSING_RE.test(mkRes.output || '')) {
          const mkStep = results[results.length - 1];
          if (mkStep) mkStep.recovered = true;
          const fallbackEngine = engineForPdfMode(
            rcInfo.pdfMode,
            effectiveEngine !== 'latexmk' ? effectiveEngine : (configuredEngine !== 'latexmk' ? configuredEngine : 'xelatex')
          );
          effectiveEngine = fallbackEngine;
          actualRecipe = fallbackEngine;
          send('build:log', { chunk: `\n[latexmk] 检测到当前环境缺少 Perl，无法运行 latexmk，已自动回退至多遍直编译（${fallbackEngine}）\n` });
          pdfPath = path.join(cache, jobname + '.pdf');
          logDir = cache;
          if (!inPlace) await this._ensureCacheSubdirs(runCwd, cache, rootFile, sourceText);
          await runDirectPipeline(fallbackEngine);
        } else {
          const resolveLatexmkOutputs = (mkOutput) => {
            const reportedPdfs = extractLatexmkTargetPdfs(mkOutput, runCwd).filter(
              (p) => isConfinedDir(path.dirname(p)) || samePath(path.dirname(p), cache) || isInsidePath(p, cache)
            );
            const candidates = [
              ...(cacheRetried ? [path.join(cache, jobname + '.pdf')] : []),
              rcOutDirAbs ? path.join(rcOutDirAbs, jobname + '.pdf') : '',
              ...reportedPdfs,
              useOutDirFlag ? path.join(cache, jobname + '.pdf') : '',
              path.join(runCwd, jobname + '.pdf')
            ].filter(Boolean);
            const found = candidates.find((p) => fs.existsSync(p));
            if (found) {
              pdfPath = found;
              logDir = path.dirname(found);
            } else if (!cacheRetried && rcOutDirAbs) {
              pdfPath = path.join(rcOutDirAbs, jobname + '.pdf');
              logDir = rcOutDirAbs;
            }
            if (!fs.existsSync(path.join(logDir, jobname + '.log')) && rcAuxDirAbs && fs.existsSync(path.join(rcAuxDirAbs, jobname + '.log'))) {
              logDir = rcAuxDirAbs;
            }
          };
          resolveLatexmkOutputs(mkRes.output);
          if (mkRes.code === 0 && !mkRes.timedOut && /Latexmk:\s*Nothing to do\b/i.test(mkRes.output || '') && !isValidPdf(pdfPath)) {
            const prevMk = results[results.length - 1];
            if (prevMk) prevMk.recovered = true;
            mkRes = await exec(latexmk, ['-g', ...args], runCwd, 'latexmk:force', env, 'latexmk');
            resolveLatexmkOutputs(mkRes.output);
          }
        }
      } else {
        await runDirectPipeline(actualRecipe);
      }

      // Earlier-pass recovery: if the final TeX pass succeeded cleanly, mark earlier failing TeX passes recovered
      const texSteps = results.filter((s) => s.kind === 'tex' || s.kind === 'latexmk');
      const lastTexStep = texSteps.at(-1) || null;
      if (lastTexStep && lastTexStep.code === 0 && !lastTexStep.timedOut) {
        for (const step of texSteps) {
          if (step !== lastTexStep && step.code !== 0 && !step.timedOut) {
            step.recovered = true;
          }
        }
      }

      const pdfStat = statStamp(pdfPath);
      const pdfUnchangedFromPre = samePath(path.dirname(pdfPath), prePdfCache) && prePdfStat.exists &&
        pdfStat.exists &&
        pdfStat.mtimeMs === prePdfStat.mtimeMs &&
        pdfStat.size === prePdfStat.size &&
        pdfStat.ctimeMs === prePdfStat.ctimeMs;
      const latexmkUpToDate = Boolean(
        lastTexStep &&
        lastTexStep.kind === 'latexmk' &&
        lastTexStep.code === 0 &&
        !lastTexStep.timedOut &&
        LATEXMK_UP_TO_DATE_RE.test(lastTexStep.detail || transcript)
      );
      const pdfFresh = Boolean(pdfStat.exists && (pdfStat.mtimeMs >= started - 1500 || latexmkUpToDate));
      const pdfValid = Boolean(pdfFresh && isValidPdf(pdfPath));

      let logText = '';
      const logPath = path.join(logDir, jobname + '.log');
      if (fs.existsSync(logPath)) logText = await this._readSourceText(logPath);
      if (!logText || logText.trim().length < 20) logText = transcript;
      const problems = parseLatexLog(logText, { rootFile });
      if (extraProblems.length) problems.push(...extraProblems);

      if (!/Output written on/.test(transcript) && !/Output written on/.test(logText) && /I can't find file|not found\.|Emergency stop/.test(transcript) && /main\.tex|\.tex/.test(transcript)) {
        problems.unshift({
          severity: 'error',
          file: rootFile,
          line: 0,
          message: `无法启动排版：TeX 找不到主文档 ${path.basename(rootFile)}。请打开直接包含该文件的文件夹，或在状态栏切换主文档。`,
          detail: transcript.slice(-800),
          source: 'texora'
        });
      }

      const failedStep = results.find((step) => (step.code !== 0 || step.timedOut) && !step.recovered);
      const failedLabel = failedStep && (/^pass/.test(failedStep.pass) ? failedStep.exe : failedStep.pass.split(':')[0]);
      const hasFatalAuxOrConverterFailure = results.some(
        (step) => (step.code !== 0 || step.timedOut) && !step.recovered && step.kind !== 'tex' && step.kind !== 'latexmk'
      );
      const finalOutput = logText || lastTexStep?.detail || transcript;
      const hasOutputWritten = /Output written on\s+/i.test(finalOutput) || /Output written on\s+/i.test(lastTexStep?.detail || '');
      const hasFatalTexStop = /Emergency stop|Fatal error occurred,\s*no output PDF file produced/i.test(finalOutput);
      const finalTexOk = lastTexStep ? (lastTexStep.code === 0 && !lastTexStep.timedOut) : (code === 0 && !timedOut);

      const ok = Boolean(pdfValid && !timedOut && !failedStep && finalTexOk);
      const partialOk = Boolean(
        !ok &&
        pdfValid &&
        !timedOut &&
        !hasFatalAuxOrConverterFailure &&
        !hasFatalTexStop &&
        hasOutputWritten &&
        !(pdfUnchangedFromPre && !/Output written on\s+/i.test(lastTexStep?.detail || ''))
      );
      const deliverPdf = ok || partialOk;

      let failedProblem = null;
      const preErrors = problems.filter((p) => p.severity === 'error');
      if (failedStep && (!partialOk || preErrors.length === 0)) {
        const isMacBiberLipo = failedLabel === 'Biber' && /usage:\s*lipo\b|extracting\s+\w+\s+binary\s+with\s+lipo\s+failed/i.test(failedStep.detail || '');
        failedProblem = {
          severity: 'error',
          file: rootFile,
          line: 0,
          source: 'texora',
          message: failedStep.timedOut ? `${failedLabel} 编译超时` : `${failedLabel} 退出（${failedStep.code}）`,
          detail: [
            failedStep.detail,
            isMacBiberLipo
              ? '检测到 macOS Xcode 工具链与旧版 MacTeX Biber 存在 lipo 参数兼容冲突：请在终端执行 sudo tlmgr update --self && sudo tlmgr update biber（或用 TeX Live Utility 更新 biber）；若刚升级 Xcode，请先执行 sudo xcodebuild -license accept。'
              : '',
            failedLabel === 'Biber' && projectRc && !latexmk
              ? '未检测到 latexmk。安装后，自动编译可读取项目的 latexmkrc。'
              : ''
          ].filter(Boolean).join('\n')
        };
        problems.unshift(failedProblem);
      }

      // Shell-escape requirement detection (F2.5)
      let needsShellEscape = false;
      let shellEscapePackages;
      if (!shellEscapeActive) {
        const shellEscapeLogHit = SHELL_ESCAPE_LOG_RE.test(logText) || SHELL_ESCAPE_LOG_RE.test(transcript);
        const strictShellPkgs = specialPkgs.shellEscape.filter((p) => p !== 'epstopdf');
        if ((!ok && (shellEscapeLogHit || strictShellPkgs.length > 0)) || (shellEscapeLogHit && strictShellPkgs.length > 0)) {
          let pkgs = (strictShellPkgs.length ? strictShellPkgs : specialPkgs.shellEscape).slice();
          if (!pkgs.length) {
            const pm = (logText || transcript).match(/(?:Package|Class)\s+([a-zA-Z0-9_-]+)\s+(?:Error|Warning)[\s\S]{0,240}?(?:shell[- ]escape|enable-write18|write\s*18)/i);
            pkgs = pm ? [pm[1].toLowerCase()] : ['shell-escape'];
          }
          needsShellEscape = true;
          shellEscapePackages = pkgs;
          if (shellEscapePolicy === 'never') {
            problems.push({
              severity: 'warning',
              file: rootFile,
              line: 0,
              source: 'texora',
              message: `当前设置禁止 -shell-escape，检测到宏包 ${pkgs.join(', ')} 需要外部命令权限，请在编译设置中修改。`
            });
          }
        }
      }

      const errors = problems.filter((p) => p.severity === 'error');
      if (!ok && !partialOk && !errors.length) {
        const problem = {
          severity: 'error',
          file: rootFile,
          line: 0,
          source: 'texora',
          message: '编译未生成新的有效 PDF',
          detail: (transcript || logText || '排版程序未返回日志，请检查引擎路径与文件写入权限。').slice(-6000)
        };
        problems.push(problem);
        errors.push(problem);
      }

      // Copy PDF next to sources (with in-place self-copy guard)
      let rootPdf = '';
      if (deliverPdf && !options.skipRootPdfCopy && this.store.get('build.pdfInRoot', true) && pdfStat.exists) {
        rootPdf = path.join(rootDir, jobname + '.pdf');
        if (!samePath(pdfPath, rootPdf)) {
          try { await fsp.copyFile(pdfPath, rootPdf); } catch (err) { console.warn('copy pdf failed', err.message); }
        }
      }

      // Auto-install missing TeX file (F2.13, broad allowlist + retry cap)
      const attempts = Number(options._autoInstallAttempts) || 0;
      const triedFiles = new Set(Array.isArray(options._autoInstalledFiles) ? options._autoInstalledFiles : []);
      const missing = errors.find(
        (p) => p.missingFile && !/[\\/]/.test(p.missingFile) && INSTALLABLE_TEX_FILE_RE.test(p.missingFile) && !triedFiles.has(p.missingFile)
      );
      let autoInstalled = null;
      if (!ok && missing && attempts < 3 && this.store.get('build.autoInstallMissing', 'ask') === 'auto' && typeof this.tex?.installPackage === 'function') {
        send('build:log', { chunk: `\n— 自动安装缺失宏包/文件 ${missing.missingFile} —\n` });
        autoInstalled = await this.tex.installPackage(missing.missingFile);
        if (autoInstalled?.ok) {
          const nextTried = [...triedFiles, missing.missingFile];
          return {
            _retryOptions: {
              ...options,
              retried: true,
              _autoInstallAttempts: attempts + 1,
              _autoInstalledFiles: nextTried
            }
          };
        }
      }

      const previewPdf = deliverPdf ? await this.snapshotPdf(pdfPath) : '';
      const pages = [];
      checkCancelled();
      const duration = Date.now() - started;
      const result = {
        ok,
        partialOk,
        live: Boolean(options.live),
        background: Boolean(options.background),
        engine: actualRecipe === 'latexmk' ? 'latexmk' : effectiveEngine,
        effectiveEngine,
        effectiveBib,
        magicSource,
        needsShellEscape,
        ...(shellEscapePackages ? { shellEscapePackages } : {}),
        code: failedStep?.code ?? code,
        timedOut: !!(failedStep?.timedOut || timedOut),
        failedStep: failedStep ? { name: failedLabel, code: failedStep.code, detail: failedStep.detail } : undefined,
        duration,
        rootFile,
        projectRoot,
        revision,
        jobname,
        pdf: deliverPdf ? pdfPath : '',
        rootPdf,
        previewPdf,
        at: Date.now(),
        pages,
        problems,
        errorCount: errors.length,
        warningCount: problems.filter((p) => p.severity === 'warning').length,
        transcriptTail: failedProblem
          ? [failedProblem.message, failedProblem.detail].filter(Boolean).join('\n')
          : (transcript || logText).slice(-6000),
        autoInstalled,
        cacheDirectory: logDir,
        cacheFallback: cacheRetried
      };
      checkCancelled();
      this.lastResult = result;
      if (ok && this.history && this.store.get('files.historyEnabled', true) && this.store.get('files.snapshotOnBuild', true)) {
        this.history.snapshot(rootFile, sourceText, 'build');
      }
      if (ok && this._pendingFmtWarm) {
        const warm = this._pendingFmtWarm;
        this._pendingFmtWarm = null;
        void this._warmPreambleFormatBg(warm);
      } else {
        this._pendingFmtWarm = null;
      }
      checkCancelled();
      send('build:done', result);
      return result;
    } catch (err) {
      if (token.cancelled || this.root !== projectRoot || this.project.revision !== revision || err.code === 'TEXORA_CANCELLED') return { ok: false, cancelled: true };
      const result = {
        ok: false,
        partialOk: false,
        live: Boolean(options.live),
        background: Boolean(options.background),
        engine: actualRecipe === 'latexmk' ? 'latexmk' : effectiveEngine,
        effectiveEngine,
        effectiveBib,
        magicSource,
        error: err.message,
        projectRoot,
        revision,
        duration: Date.now() - started,
        rootFile,
        pages: await this.readExistingPages(previewDir),
        problems: [{ severity: 'error', file: rootFile, line: 0, message: err.message, source: 'texora' }],
        errorCount: 1,
        warningCount: 0,
        transcriptTail: transcript.slice(-4000)
      };
      this.lastResult = result;
      send('build:done', result);
      return result;
    }
  }

  /** Extract clickable link rectangles (internal page jumps + external URLs). */
  async extractLinks(pdfPath, pageCount) {
    const exe = this.tex.get('pdftohtml');
    if (!exe || !pageCount) return {};
    const dir = path.dirname(pdfPath);
    const outBase = 'links';
    await run(exe, ['-xml', '-i', '-q', '-f', '1', '-l', String(pageCount), path.basename(pdfPath), outBase], {
      cwd: dir,
      env: this.tex.env,
      timeout: 120000
    });
    let xml = '';
    try {
      xml = await fsp.readFile(path.join(dir, outBase + '.xml'), 'utf8');
    } catch {
      return {};
    }
    const map = {};
    for (const block of xml.split(/<page /).slice(1)) {
      const num = Number((block.match(/number="(\d+)"/) || [])[1] || 0);
      const pw = Number((block.match(/width="([\d.]+)"/) || [])[1] || 0);
      const ph = Number((block.match(/height="([\d.]+)"/) || [])[1] || 0);
      if (!num || !pw || !ph) continue;
      const links = [];
      const re = /<text\s+([^>]*)>([\s\S]*?)<\/text>/g;
      let m;
      while ((m = re.exec(block))) {
        const attrs = m[1];
        const content = m[2];
        const href = (content.match(/<a\s+href="([^"]+)"/) || [])[1];
        if (!href) continue;
        const top = Number((attrs.match(/top="(-?[\d.]+)"/) || [])[1] || 0);
        const left = Number((attrs.match(/left="(-?[\d.]+)"/) || [])[1] || 0);
        const width = Number((attrs.match(/width="([\d.]+)"/) || [])[1] || 0);
        const height = Number((attrs.match(/height="([\d.]+)"/) || [])[1] || 0);
        let page = 0;
        let url = '';
        const pm = href.match(/#(\d+)$/);
        if (pm) page = Number(pm[1]);
        else if (/^(https?:|mailto:)/i.test(href)) url = href;
        if (!page && !url) continue;
        links.push({ x: left / pw, y: top / ph, w: width / pw, h: height / ph, page, url });
      }
      if (links.length) map[num] = links;
    }
    return map;
  }

  /** Load an existing PDF (last build) without invoking TeX. */
  async loadExisting() {
    const projectRoot = this.root;
    const revision = this.project.revision;
    const rootFile = this.resolveRootFile();
    const artifactGeneration = this._artifactGeneration;
    const current = () => this._artifactGeneration === artifactGeneration && !this.running && this.root === projectRoot && this.project.rootFile === rootFile && this.project.revision === revision;
    if (!projectRoot || !rootFile) return { ok: false, noPdf: true };
    const jobname = this.jobnameFor(rootFile);
    const rootDir = path.dirname(rootFile);
    const rawCacheDir = this.store.get('build.cacheDir', '.latex_cache');
    const trimmedCacheDir = typeof rawCacheDir === 'string' ? rawCacheDir.trim() : '';
    const configured = trimmedCacheDir && trimmedCacheDir !== '.' && trimmedCacheDir !== './' ? trimmedCacheDir : '.latex_cache';
    const primary = this.isInplaceConfigured()
      ? rootDir
      : (path.isAbsolute(configured) ? path.normalize(configured) : path.join(projectRoot, configured));
    const rcOutDir = this._parseLatexmkOutDir(rootDir, projectRoot);
    const fallback = path.join(this.fallbackCacheRoot, 'build-cache', crypto.createHash('sha1').update(projectRoot).digest('hex').slice(0, 12));
    const dirs = [...new Set([primary, rcOutDir, fallback, ...this.asciiCacheCandidates(projectRoot), rootDir, projectRoot, path.join(rootDir, 'build'), path.join(rootDir, 'out')].filter(Boolean))];
    const candidates = await Promise.all(dirs.map(async (dir) => {
      const file = path.join(dir, jobname + '.pdf');
      const stat = await fsp.stat(file).catch(() => null);
      return stat?.isFile() && stat.size ? { file, stat } : null;
    }));
    const found = candidates.filter(Boolean).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    if (!current()) return { ok: false, cancelled: true };
    if (!found.length) return { ok: false, noPdf: true, projectRoot, rootFile };
    let { file: pdfPath, stat } = found[0];
    // Root copies and cache output may have different mtimes. Bind SyncTeX only
    // to the displayed bytes, never to an unrelated older build with the same name.
    const hasTrace = (file) => fs.existsSync(file.replace(/\.pdf$/i, '.synctex.gz')) || fs.existsSync(file.replace(/\.pdf$/i, '.synctex'));
    let tracePdf = hasTrace(pdfPath) ? pdfPath : '';
    if (!tracePdf) {
      let digest;
      for (const candidate of found) {
        if (!hasTrace(candidate.file) || candidate.stat.size !== stat.size) continue;
        digest ||= crypto.createHash('sha256').update(await fsp.readFile(pdfPath)).digest('hex');
        if (crypto.createHash('sha256').update(await fsp.readFile(candidate.file)).digest('hex') === digest) { tracePdf = candidate.file; break; }
      }
    }
    if (tracePdf && tracePdf !== pdfPath) { pdfPath = tracePdf; stat = await fsp.stat(pdfPath); }
    if (tracePdf && !samePath(path.dirname(tracePdf), rootDir) && !samePath(path.dirname(tracePdf), projectRoot)) {
      this.activeCache = path.dirname(tracePdf);
      this.activeCacheRoot = projectRoot;
      if (this.asciiCacheCandidates(projectRoot).some((c) => samePath(c, this.activeCache)) && !samePath(this.activeCache, primary)) {
        this._asciiProjects ||= new Set();
        this._asciiProjects.add(projectRoot);
      }
    }
    const previewPdf = await this.snapshotPdf(pdfPath);
    const pages = [];
    if (!current()) return { ok: false, cancelled: true };
    const result = {
      ok: true,
      cached: true,
      projectRoot,
      revision,
      rootFile,
      pdf: pdfPath,
      cachedPdf: pdfPath,
      synctexPdf: tracePdf,
      rootPdf: path.join(rootDir, jobname + '.pdf'),
      previewPdf,
      pages,
      problems: [],
      errorCount: 0,
      warningCount: 0,
      duration: 0,
      at: stat.mtimeMs
    };
    this.lastResult = result;
    return result;
  }

  async renderPages(pdfPath, previewDir) {
    const stat = await fsp.stat(pdfPath);
    const signature = JSON.stringify([path.resolve(pdfPath), stat.size, stat.mtimeMs, PDF_RENDER_DPI, rasterIdentity(this.tex)]);
    const key = crypto.createHash('sha256').update(signature).digest('hex').slice(0, 24);
    // Immutable per-PDF directories prevent concurrent projects/builds from
    // deleting pages that a currently displayed preview is still reading.
    previewDir = path.join(previewDir, key);
    const manifest = path.join(previewDir, 'manifest.json');
    const saved = await fsp.readFile(manifest, 'utf8').then(JSON.parse).catch(() => null);
    if (saved?.signature === signature && saved.pages?.length && saved.pages.every(p => fs.existsSync(p.file))) return saved.pages;
    this._renderJobs ||= new Map();
    if (this._renderJobs.has(manifest)) return this._renderJobs.get(manifest);
    const job = this.renderUncached(pdfPath, previewDir, signature);
    this._renderJobs.set(manifest, job);
    try { return await job; } finally { this._renderJobs.delete(manifest); }
  }

  async snapshotPdf(pdfPath){
    const bytes=await fsp.readFile(pdfPath);
    const hash=crypto.createHash('sha256').update(bytes).digest('hex');
    const dir=path.join(this.fallbackCacheRoot,'pdf-documents');await fsp.mkdir(dir,{recursive:true});
    const file=path.join(dir,hash+'.pdf');
    try{await fsp.writeFile(file,bytes,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;await fsp.utimes(file,new Date(),new Date()).catch(()=>{});}
    await this.prunePdfs(dir).catch(()=>{});
    return file;
  }

  /** Every build adds a snapshot: keep the newest ones and those a window may still read. */
  async prunePdfs(dir, keep = 20) {
    if (!this.livePdfs) return;
    const names = (await fsp.readdir(dir)).filter((name) => /^[0-9a-f]{64}\.pdf$/.test(name));
    if (names.length <= keep) return;
    const files = await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      return { file, at: (await fsp.stat(file).catch(() => null))?.mtimeMs || 0 };
    }));
    files.sort((a, b) => b.at - a.at);
    const live = new Set(this.livePdfs().map((file) => path.resolve(file)));
    // On Windows a file that is still open cannot be deleted; the next build tries again.
    for (const { file } of files.slice(keep)) if (!live.has(path.resolve(file))) await fsp.rm(file, { force: true }).catch(() => {});
  }

  async renderUncached(pdfPath, previewDir, signature) {
    const out = [];
    if (!this.tex.get('pdftoppm') && !this.tex.get('pdftocairo') && !this.tex.get('mgs')) { try { this.tex.detect(); } catch {} }
    if (!this.tex.get('pdftoppm') && !this.tex.get('pdftocairo') && !this.tex.get('mgs')) return out;
    await fsp.mkdir(previewDir, { recursive: true });
    // Poppler on Windows needs ASCII relative arguments even for Unicode projects.
    await fsp.copyFile(pdfPath, path.join(previewDir, 'document.pdf'));
    const rendered = await rasterPdf({ tex: this.tex, cwd: previewDir, input: 'document.pdf', dpi: PDF_RENDER_DPI });
    if (rendered.diagnostics.length) this.send('build:log', { chunk: '\n[PDF 预览] ' + rendered.diagnostics.join('\n') + '\n' });
    if (!rendered.ok) { this.send('build:log', { chunk: rendered.error + '\n' }); return out; }
    for (let i = 0; i < rendered.files.length; i++) {
      const full = rendered.files[i];
      const size = pngSize(full);
      if (!size) continue;
      out.push({
        index: i + 1,
        file: full,
        width: size.width,
        height: size.height,
        widthPt: (size.width / PDF_RENDER_DPI) * 72,
        heightPt: (size.height / PDF_RENDER_DPI) * 72,
        dpi: PDF_RENDER_DPI
      });
    }
    if (out.length) {
      try {
        const links = await this.extractLinks(path.join(previewDir, 'document.pdf'), out.length);
        for (const page of out) page.links = links[page.index] || [];
      } catch {}
      await fsp.writeFile(path.join(previewDir, 'manifest.json'), JSON.stringify({ signature, pages: out }));
    }
    return out;
  }

  async readExistingPages(previewDir) {
    const out = [];
    try {
      const files = (await fsp.readdir(previewDir)).filter((f) => /^page-\d+\.png$/.test(f));
      files.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
      for (const f of files) {
        const full = path.join(previewDir, f);
        const size = pngSize(full);
        if (!size) continue;
        out.push({
          index: Number(f.match(/\d+/)[0]),
          file: full,
          width: size.width,
          height: size.height,
          widthPt: (size.width / PDF_RENDER_DPI) * 72,
          heightPt: (size.height / PDF_RENDER_DPI) * 72,
          dpi: PDF_RENDER_DPI
        });
      }
    } catch {}
    return out;
  }

  stop() {
    if (this._buildToken) this._buildToken.cancelled = true;
    this._queue.length = 0;
    if (this.childPid) {
      killTree(this.childPid);
      this.childPid = 0;
      this.send('build:log', { chunk: '\n■ 已停止编译\n' });
    }
    // Keep the job busy until its child exits and build() reaches finally.
  }

  cleanPlan(includePdf = false) {
    const cache = path.resolve(this.cacheDir());
    const root = this.root ? path.resolve(this.root) : '';
    const rootDir = this.project?.rootFile ? path.resolve(path.dirname(this.project.rootFile)) : root;
    if (!cache || cache === path.parse(cache).root) throw Error('清理目录为系统根目录，已停止。');
    if (root && root === path.parse(root).root) throw Error('项目目录为系统根目录，已停止。');
    const isInplace = Boolean((root && samePath(cache, root)) || (rootDir && samePath(cache, rootDir)));
    const files = [];
    const seen = new Set();
    const isAuxName = (name) => AUX_EXT.has(path.extname(name).toLowerCase()) || /\.(synctex\.gz|synctex\(busy\)|run\.xml)$/i.test(name);
    const size = (file) => {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) return 0;
        if (stat.isDirectory()) return fs.readdirSync(file).reduce((n, name) => n + size(path.join(file, name)), 0);
        return stat.size;
      } catch {
        return 0;
      }
    };
    const addFile = (file) => {
      const resolved = path.resolve(file);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) return;
      seen.add(key);
      files.push({ file: resolved, bytes: size(resolved) });
    };

    // 1. Dedicated cache directory (recursive walk for mirrored subdirs)
    if (!isInplace && fs.existsSync(cache)) {
      const walkCache = (dir, depth) => {
        if (depth > 6) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (depth === 0 && (e.name === 'preview' || e.name === 'snippets')) {
            if (includePdf) addFile(full);
            continue;
          }
          if (e.isDirectory()) {
            walkCache(full, depth + 1);
          } else if (e.isFile()) {
            if (isAuxName(e.name) || /^texora-fmt-.*\.(?:tex|fmt|log)$/i.test(e.name) || includePdf) {
              addFile(full);
            }
          }
        }
      };
      walkCache(cache, 0);
    }

    // 2. Stray auxiliary files in the project tree (safe in both cache and inplace modes: ONLY isAuxName regular files)
    const skipDirs = new Set(['.git', '.svn', '.hg', 'node_modules', 'dist', 'release']);
    const walkAux = (dir, depth) => {
      if (!dir || depth > 4) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (!isInplace && samePath(full, cache)) continue;
        if (e.isDirectory()) {
          if (skipDirs.has(e.name) || e.name.startsWith('.')) continue;
          walkAux(full, depth + 1);
        } else if (e.isFile() && isAuxName(e.name)) {
          addFile(full);
        }
      }
    };
    if (root) walkAux(root, 0);
    if (rootDir && (!root || (!samePath(rootDir, root) && !isInsidePath(rootDir, root)))) {
      walkAux(rootDir, 0);
    }

    if (includePdf && this.project?.rootFile) {
      const file = path.join(path.dirname(this.project.rootFile), this.jobnameFor(this.project.rootFile) + '.pdf');
      try {
        const st = fs.lstatSync(file);
        if (st.isFile() && !st.isSymbolicLink()) addFile(file);
      } catch {}
    }
    return { ok: true, files, bytes: files.reduce((n, f) => n + f.bytes, 0) };
  }

  clean(includePdf = false) {
    if (this.running) return { ok: false, error: '编译进行中，不能清理正在使用的文件' };
    let plan;
    try { plan = this.cleanPlan(includePdf); } catch (error) { return { ok: false, error: error.message }; }
    const cache = path.resolve(this.cacheDir());
    const root = this.root ? path.resolve(this.root) : '';
    const rootDir = this.project?.rootFile ? path.resolve(path.dirname(this.project.rootFile)) : root;
    const isInplace = Boolean((root && samePath(cache, root)) || (rootDir && samePath(cache, rootDir)));
    let removed = 0;
    try {
      for (const item of plan.files) {
        try {
          fs.rmSync(item.file, { recursive: true, force: true });
          removed++;
        } catch {}
      }
      if (!isInplace) {
        const previewDir = path.join(cache, 'preview');
        if (includePdf && fs.existsSync(previewDir)) {
          fs.rmSync(previewDir, { recursive: true, force: true });
          removed++;
        }
        // Best-effort prune empty mirrored subdirectories inside dedicated cache (does not alter removed count)
        const pruneEmpty = (dir, depth) => {
          if (depth > 6 || !fs.existsSync(dir)) return;
          let entries = [];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (!e.isDirectory() || e.isSymbolicLink()) continue;
            if (depth === 0 && (e.name === 'preview' || e.name === 'snippets')) continue;
            const sub = path.join(dir, e.name);
            pruneEmpty(sub, depth + 1);
            try {
              if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
            } catch {}
          }
        };
        pruneEmpty(cache, 0);
      }
    } catch (err) {
      return { ok: false, error: err.message, removed };
    }
    return { ok: true, removed };
  }

  _synctexTargetRoot() {
    if (this.lastResult?.projectRoot === this.root && this.lastResult?.rootFile && fs.existsSync(this.lastResult.rootFile)) {
      return this.lastResult.rootFile;
    }
    return this.project?.rootFile || '';
  }

  async synctexForward(file, line, column = 0) {
    const synctex = this.tex.get('synctex');
    const targetRoot = this._synctexTargetRoot();
    if (!synctex || !targetRoot) return { ok: false, error: 'SyncTeX 不可用' };
    const jobname = this.jobnameFor(targetRoot);
    const pdf = this.synctexPdf(jobname, targetRoot);
    if (!pdf || !fs.existsSync(pdf)) return { ok: false, error: '尚未生成 PDF' };
    const rootDir = path.dirname(targetRoot);
    let res = await run(synctex, ['view', '-i', `${line}:${column}:${path.resolve(file)}`, '-o', pdf], {
      cwd: rootDir, env: this.tex.env, timeout: 20000
    });
    let text = res.output || '';
    if (!/Page:\s*\d+/.test(text)) {
      const rel = path.relative(rootDir, file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const alt = await run(synctex, ['view', '-i', `${line}:${column}:${rel.split(path.sep).join('/')}`, '-o', pdf], {
          cwd: rootDir, env: this.tex.env, timeout: 20000
        });
        if (/Page:\s*\d+/.test(alt.output || '')) { res = alt; text = alt.output; }
      }
    }
    const page = Number((text.match(/Page:\s*(\d+)/) || [])[1] || 0);
    const x = Number((text.match(/x:\s*([\d.]+)/) || [])[1] || 0);
    const y = Number((text.match(/y:\s*([\d.]+)/) || [])[1] || 0);
    const h = Number((text.match(/^H:\s*([\d.]+)/m) || [])[1] || 0);
    const w = Number((text.match(/^W:\s*([\d.]+)/m) || [])[1] || 0);
    if (!page) return { ok: false, error: text.slice(0, 400) || '未找到对应位置' };
    return { ok: true, page, x, y, height: h, width: w };
  }

  async synctexInverse(page, x, y) {
    const synctex = this.tex.get('synctex');
    const targetRoot = this._synctexTargetRoot();
    if (!synctex || !targetRoot) return { ok: false, error: 'SyncTeX 不可用' };
    const jobname = this.jobnameFor(targetRoot);
    const pdf = this.synctexPdf(jobname, targetRoot);
    if (!pdf || !fs.existsSync(pdf)) return { ok: false, error: '尚未生成 PDF' };
    const rootDir = path.dirname(targetRoot);
    const res = await run(synctex, ['edit', '-o', `${page}:${x}:${y}:${pdf}`], {
      cwd: rootDir, env: this.tex.env, timeout: 20000
    });
    const text = res.output || '';
    const input = (text.match(/^Input:(.+)/m) || [])[1];
    const line = Number((text.match(/Line:(\d+)/) || [])[1] || 0);
    const column = Number((text.match(/Column:(-?\d+)/) || [])[1] || 0);
    if (!input || !line) return { ok: false, error: text.slice(0, 400) || '未找到对应源码位置' };
    const file = await resolveSyncTeXInput(rootDir, input, res.file);
    if (!file) return { ok: false, error: '找不到 SyncTeX 对应的源文件，请检查路径并重新编译。' };
    return { ok: true, file, line, column };
  }

  /** Locate the best PDF+SyncTeX pair for a compiled job. */
  synctexPdf(jobname, rootFile = this.project?.rootFile) {
    if (this.lastResult?.rootFile === rootFile && Object.hasOwn(this.lastResult, 'synctexPdf')) return this.lastResult.synctexPdf || '';
    const last = this.lastResult?.rootFile === rootFile ? this.lastResult.pdf : '';
    const rootDir = rootFile ? path.dirname(rootFile) : this.root;
    const rawCache = this.store?.get?.('build.cacheDir', '.latex_cache');
    const trimmedCache = typeof rawCache === 'string' ? rawCache.trim() : '';
    const configured = trimmedCache && trimmedCache !== '.' && trimmedCache !== './' ? trimmedCache : '.latex_cache';
    const primaryDir = this.isInplaceConfigured()
      ? rootDir
      : (path.isAbsolute(configured) ? path.normalize(configured) : path.join(this.root || rootDir, configured));
    const rcOutDir = this._parseLatexmkOutDir(rootDir, this.root);
    const asciiPdfs = this.asciiCacheCandidates(this.root).map((d) => path.join(d, jobname + '.pdf'));
    const candidates = [...new Set([
      last,
      path.join(this.cacheDir(), jobname + '.pdf'),
      primaryDir ? path.join(primaryDir, jobname + '.pdf') : '',
      rcOutDir ? path.join(rcOutDir, jobname + '.pdf') : '',
      rootDir ? path.join(rootDir, jobname + '.pdf') : '',
      ...asciiPdfs
    ].filter(Boolean))];
    return candidates.find((file) => fs.existsSync(file) && (fs.existsSync(file.replace(/\.pdf$/i, '.synctex.gz')) || fs.existsSync(file.replace(/\.pdf$/i, '.synctex'))))
      || candidates.find((file) => fs.existsSync(file))
      || candidates[0] || '';
  }

  async extractPreamble(rootText, rootFile = this.project.rootFile) {
    if (!rootFile) return { preamble: '', safePreamble: '', engine: this.store.get('build.engine', 'xelatex'), packages: [], usesCJK: false };
    const now = Date.now();
    const text = typeof rootText === 'string' ? rootText : await this._readSourceText(rootFile);
    const beginIdx = text.indexOf('\\begin{document}');
    let pre = beginIdx > 0 ? text.slice(0, beginIdx) : text.slice(0, 6000);
    const originalPreamble = pre;
    const rootDir = path.dirname(rootFile);
    const seenInputs = new Set();
    const expandInputs = async (source, depth = 0) => {
      if (depth > 4) return source;
      const re = /\\(?:input|include)\{([^}]+)\}/g;
      let out = '';
      let last = 0;
      let m;
      while ((m = re.exec(source))) {
        out += source.slice(last, m.index);
        let rel = m[1].trim();
        if (!/\.(?:tex|ltx)$/i.test(rel)) rel += '.tex';
        const full = path.resolve(rootDir, rel);
        if (seenInputs.has(full)) { last = re.lastIndex; continue; }
        seenInputs.add(full);
        const body = await this._readSourceText(full);
        out += body ? await expandInputs(body, depth + 1) : m[0];
        last = re.lastIndex;
      }
      out += source.slice(last);
      return out;
    };
    pre = await expandInputs(pre);
    const dependencies = [pre];
    for (const match of pre.matchAll(/\\(documentclass|usepackage|RequirePackage)(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
      for (const name of match[2].split(',')) {
        const file = path.resolve(rootDir, name.trim() + (match[1] === 'documentclass' ? '.cls' : '.sty'));
        const content = await this._readSourceText(file);
        if (content) dependencies.push(file, content);
      }
    }
    const dependencyPreamble = dependencies.join('\n');

    const braceBalance = (line) => {
      const plain = String(line).replace(/(?<!\\)(?:\\\\)*%.*/, '').replace(/\\[{}]/g, '');
      return (plain.match(/{/g) || []).length - (plain.match(/}/g) || []).length;
    };
    const collect = (source, re) => {
      const src = String(source).split(/\r?\n/);
      const out = [];
      let depth = 0;
      for (let i = 0; i < src.length; i++) {
        if (depth > 0 || !re.test(src[i])) { depth = Math.max(0, depth + braceBalance(src[i])); continue; }
        const block = [src[i]];
        let balance = braceBalance(src[i]);
        while (balance > 0 && i + 1 < src.length && block.length < 60) {
          i++;
          block.push(src[i]);
          balance += braceBalance(src[i]);
        }
        if (balance === 0) out.push(block.join('\n'));
      }
      return out;
    };

    const blockRe = /^\s*\\(usepackage|RequirePackage|usetikzlibrary|usepgfplotslibrary|graphicspath|linespread|setlength|setcounter|captionsetup|sisetup|lstset|setlist|newcommand|renewcommand|providecommand|DeclareMathOperator|DeclarePairedDelimiter|NewDocumentCommand|DeclareDocumentCommand|definecolor|colorlet|tikzset|pgfplotsset|newcolumntype|newenvironment|newtheorem|def)\b/;
    let blocks = collect(pre, blockRe);
    blocks = blocks.filter((l) => !/^\s*\\(usepackage\s*(\[[^\]]*\])?\{\s*(geometry|hyperref|ctex|xeCJK|fontspec|CJKutf8|luatexja)\s*\}|geometry\s*\{|hypersetup\s*\{)/.test(l));
    blocks = blocks.filter((l) => !/^\s*\\(setCJKmainfont|setCJKsansfont|setCJKmonofont|setCJKfamilyfont|setmainfont|setsansfont|setmonofont|setmathfont|newfontfamily|fontsize|selectfont|defaultfontfeatures|setmathrm|setmathsf|setmathtt)\b/.test(l));
    blocks = blocks.filter((l) => !/^\s*\\def\\.*@/.test(l));

    // Class/package internals must be loaded by TeX, never copied into another class.
    const styleDefs = [];
    const isPkg = (l) => /^\s*\\(usepackage|RequirePackage|usetikzlibrary|usepgfplotslibrary|graphicspath)\b/.test(l);
    const pkgs = blocks.filter(isPkg);
    const safePkgs = pkgs;
    const safeDefs = blocks.filter((l) => {
      if (/^\s*\\newtheorem\b/.test(l)) return false;
      if (/^\s*\\renewcommand\s*\{\\the/.test(l)) return false;
      if (/^\s*\\renewcommand\s*\{\\(chaptermark|sectionmark|subsectionmark|headrule|headrulewidth|chapter|section)\b/.test(l)) return false;
      if (/^\s*\\renewcommand\s*\{\\[a-zA-Z@]+mark\}/.test(l)) return false;
      return true;
    });
    const safeSet = new Set(safeDefs);
    const safeBlocks = blocks.filter((l) => isPkg(l) ? safePkgs.includes(l) : safeSet.has(l));

    const preamble = blocks.join('\n').trim();
    const safePreamble = [...safePkgs, ...styleDefs, ...safeBlocks.filter((l) => !isPkg(l))].join('\n').trim();
    const unicodeMath = /\\usepackage(?:\[[^\]]*\])?\{unicode-math\}/.test(pre) ? '\\usepackage{unicode-math}' : '';
    const essentialDefs = collect(pre, /^\s*\\(definecolor|colorlet|newcommand|providecommand|DeclareMathOperator|DeclarePairedDelimiter|NewDocumentCommand|DeclareDocumentCommand)\b/);
    const containerDefs = collect(pre, /^\s*\\(usetikzlibrary|usepgfplotslibrary|tikzset|pgfplotsset|newcolumntype)\b/);
    const mathBase = [unicodeMath, ...essentialDefs, ...styleDefs].filter(Boolean);
    const essentialMathPreamble = mathBase.join('\n').trim();
    const essentialTablePreamble = [...mathBase, ...collect(pre, /^\s*\\newcolumntype\b/)].filter(Boolean).join('\n').trim();
    const tikzBase = [];
    if (/\\usepackage(?:\[[^\]]*\])?\{pgfplots\}/.test(pre) || /\\pgfplotsset/.test(pre)) tikzBase.push('\\usepackage{pgfplots}');
    const essentialTikzPreamble = [...mathBase, ...tikzBase, ...containerDefs.filter((l) => !/^\s*\\newcolumntype\b/.test(l))].filter(Boolean).join('\n').trim();
    const essentialPreamble = essentialTikzPreamble;
    const packages = [];
    for (const l of pkgs) {
      const m = l.match(/\\usepackage\s*(?:\[[^\]]*\])?\{([^}]+)\}/);
      if (m) m[1].split(',').forEach((p) => { if (p.trim() && !packages.includes(p.trim())) packages.push(p.trim()); });
    }
    const usesCJK = /ctexart|ctex|xeCJK|CJKutf8|luatexja/.test(pre);
    const value = { originalPreamble, dependencyPreamble, preamble, safePreamble, essentialPreamble, essentialMathPreamble, essentialTablePreamble, essentialTikzPreamble, engine: usesCJK ? 'xelatex' : this.store.get('build.engine', 'xelatex'), packages, usesCJK, rootDir };
    this._preCache = { root: rootFile, at: now, value };
    return value;
  }

  /** Compile an isolated snippet and rasterize it (math / tikz / table previews). */
  async snippet({ code, kind = 'math', scale = 2, displayMode = false, rootText, rootFile: expectedRoot }) {
    const projectRoot=this.root, rootFile=this.project.rootFile;
    if(expectedRoot && expectedRoot!==rootFile)return {ok:false,cancelled:true,error:'项目已切换'};
    const configuredEngine = this.store.get('build.engine', 'xelatex');
    const engineName = ['pdflatex', 'xelatex', 'lualatex'].includes(configuredEngine) ? configuredEngine : 'xelatex';
    const exe = this.tex.get(engineName) || this.tex.get('xelatex') || this.tex.get('pdflatex');
    if (!exe) return { ok: false, error: '未检测到 LaTeX 引擎，无法渲染预览' };
    if (!this.tex.get('pdftoppm') && !this.tex.get('pdftocairo') && !this.tex.get('mgs')) return { ok: false, error: '未检测到 PDF 渲染工具（Poppler / Ghostscript），无法渲染预览' };
    const body = String(code || '').trim().replace(/\\qedhere\b/g, '');
    if (!body) return { ok: false, error: '空内容' };
    const { originalPreamble, dependencyPreamble, preamble, safePreamble, essentialMathPreamble, essentialTablePreamble, essentialTikzPreamble } = await this.extractPreamble(rootText, rootFile);
    const hash = crypto.createHash('sha1').update(rasterIdentity(this.tex) + '|' + engineName + '|' + kind + '|' + body + '|' + originalPreamble + '|' + dependencyPreamble + '|' + scale + '|' + displayMode).digest('hex').slice(0, 16);
    const outDir = path.join(await this.resolveCacheDir(projectRoot), 'snippets');
    await fsp.mkdir(outDir, { recursive: true });
    const png = path.join(outDir, hash + '.png');
    if (fs.existsSync(png) && Date.now() - fs.statSync(png).mtimeMs < 1000 * 60 * 60 * 24 && !this.store.get('build.previewNoCache')) {
      const size = pngSize(png);
      return { ok: true, png, width: size?.width || 0, height: size?.height || 0, cached: true, dpi: 288 * scale };
    }
    const hasCJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]/.test(body);
    const docClass = hasCJK ? '\\documentclass[border=2pt]{standalone}\n\\usepackage{ctex}\n' : '\\documentclass[border=2pt]{standalone}\n';
    const needsTikz = kind === 'tikz' || /\\(?:begin\{tikzpicture\}|tikzset|pgfplotsset|begin\{axis\})/.test(body);
    const tikzPkg = needsTikz ? '\\usepackage{tikz}\n' : '';
    const base = '\\usepackage{amsmath,amssymb,amsthm,mathtools}\n\\usepackage{xcolor}\n\\usepackage{graphicx}\n\\usepackage{array}\n' + tikzPkg;
    const resolveGraphicsDirs = (src, docDir, projectDir) => {
      const dirs = [];
      const push = (d) => {
        if (!d) return;
        const norm = String(d).replace(/\\/g, '/').replace(/\/+$/, '') + '/';
        if (!dirs.includes(norm)) dirs.push(norm);
      };
      const cleaned = String(src || '').replace(/(^|[^\\])%[^\r\n]*/g, '$1');
      const re = /\\graphicspath\s*\{/g;
      let m;
      while ((m = re.exec(cleaned))) {
        let depth = 0, i = m.index + m[0].length - 1, end = -1;
        for (; i < cleaned.length; i++) {
          if (cleaned[i] === '\\') { i++; continue; }
          if (cleaned[i] === '{') depth++;
          else if (cleaned[i] === '}' && --depth === 0) { end = i; break; }
        }
        if (end < 0) break;
        const inner = cleaned.slice(m.index + m[0].length, end);
        for (const gm of inner.matchAll(/\{([^{}]+)\}/g)) {
          const raw = gm[1].trim();
          if (!raw) continue;
          if (path.isAbsolute(raw)) push(raw);
          else {
            if (docDir) push(path.resolve(docDir, raw));
            if (projectDir && projectDir !== docDir) push(path.resolve(projectDir, raw));
          }
        }
        re.lastIndex = end + 1;
      }
      if (docDir) push(docDir);
      if (projectDir) push(projectDir);
      return dirs;
    };
    const build = (pre, faithful = false) => {
      const docDir = path.dirname(rootFile || '').replace(/\\/g, '/');
      const projectDir = String(projectRoot || '').replace(/\\/g, '/');
      const gDirs = resolveGraphicsDirs(originalPreamble + '\n' + pre, docDir, projectDir);
      const graphics = '\\graphicspath{' + gDirs.map((d) => '{' + d + '}').join('') + '}\n';
      const head = docClass + base + (kind === 'table' ? '\\usepackage{booktabs}\n\\usepackage{array}\n' : '');
      let bodyBlock;
      if (kind === 'math') bodyBlock = `\\ensuremath{${displayMode ? '\\displaystyle ' : ''}${body}}`;
      else if (kind === 'displayblock') bodyBlock = `\\[\n${body}\n\\]`;
      else bodyBlock = body;
      if (faithful && /\\documentclass\b/.test(pre)) {
        return `${pre}\n${graphics}\\usepackage[active,tightpage]{preview}\n\\setlength{\\PreviewBorder}{2pt}\n\\begin{document}\n\\begin{preview}\n${bodyBlock}\n\\end{preview}\n\\end{document}\n`;
      }
      return `${head}\\makeatletter\n${pre}\n\\makeatother\n${graphics}\\begin{document}\n${bodyBlock}\n\\end{document}\n`;
    };
    const workDir = path.join(outDir, hash);
    await fsp.mkdir(workDir, { recursive: true });
    const texFile = path.join(workDir, 'snippet.tex');
    const pdf = path.join(workDir, 'snippet.pdf');

    const compileSnippet = async (source, first = false) => {
      await fsp.writeFile(texFile, source, 'utf8');
      // Auxiliary files from another class/fallback cannot be reused safely.
      for (const ext of ['pdf', 'aux', 'out', 'toc', 'lof', 'lot']) {
        try { await fsp.rm(path.join(workDir, 'snippet.' + ext), { force: true }); } catch {}
      }
      const snippetEnv = codeEnvironment(this.store, this.tex.env);
      const inherited = snippetEnv.TEXINPUTS ? String(snippetEnv.TEXINPUTS).split(path.delimiter) : [];
      snippetEnv.TEXINPUTS = [path.dirname(rootFile || ''), projectRoot, ...inherited, ''].filter((v, i, a) => v !== undefined && a.indexOf(v) === i).join(path.delimiter);
      const res = await run(exe, ['-interaction=nonstopmode', '-halt-on-error', ...(shellEscapeEnabled(this.store, projectRoot) ? ['-shell-escape'] : []), '-output-directory=' + workDir, 'snippet.tex'], {
        cwd: workDir, env: snippetEnv, timeout: kind === 'tikz' ? 120000 : 60000
      });
      const ok = res.code === 0 && fs.existsSync(pdf);
      if (!ok && first) {
        try { await fsp.copyFile(texFile, path.join(workDir, 'snippet-first.tex')); } catch {}
        try { await fsp.copyFile(path.join(workDir, 'snippet.log'), path.join(workDir, 'snippet-first.log')); } catch {}
      }
      return { res, ok };
    };

    const tiers = [
      { name: 'project', pre: originalPreamble, faithful: true },
      { name: 'full', pre: preamble },
      { name: 'safe', pre: safePreamble },
      { name: 'essential', pre: kind === 'tikz' ? essentialTikzPreamble : kind === 'table' ? essentialTablePreamble : essentialMathPreamble },
      { name: 'minimal', pre: '' }
    ].filter((t) => t.pre !== undefined);
    // Always try the real project first; a math fallback must not downgrade later TikZ/table previews.
    const order = tiers;
    let res = null;
    let usedTier = '';
    for (const tier of order) {
      const source = build(tier.pre || '', tier.faithful);
      if (tier.name === 'essential') {
        try { await fsp.writeFile(path.join(workDir, 'snippet-essential.tex'), source, 'utf8'); } catch {}
      }
      res = await compileSnippet(source, tier.name === 'project');
      if (res.ok) { usedTier = tier.name; break; }
    }
    if (res && res.ok) this._snippetTier = usedTier;
    if (!res.ok) return { ok: false, error: res.res.output.slice(-1200) || '编译失败' };
    const render = await rasterPdf({ tex: this.tex, cwd: workDir, input: 'snippet.pdf', dpi: 288 * scale, single: true, timeout: 30000 });
    if (!render.ok) return { ok: false, error: render.error + '\n' + render.diagnostics.join('\n').slice(-1000) };
    await fsp.copyFile(render.files[0], png);
    const size = pngSize(png);
    return { ok: true, png, width: size?.width || 0, height: size?.height || 0, dpi: 288 * scale };
  }

  /** Run ChkTeX over a file and map findings into problems. */
  async lint(file) {
    const chktex = this.tex.get('chktex');
    if (!chktex) return { ok: false, error: '未安装 ChkTeX' };
    const target = file || this.project.rootFile;
    if (!target) return { ok: false, error: '没有可检查的文件' };
    const res = await run(chktex, ['-wall', '-n1', '-q', '-I0', '-f', '%f:%l:%c:%m', target], {
      cwd: this.root, env: this.tex.env, timeout: 60000
    });
    const problems = [];
    for (const line of (res.output || '').split(/\r?\n/)) {
      const m = line.match(/^(.+?):(\d+):(\d+):(.*)$/);
      if (!m) continue;
      problems.push({
        severity: /warning/i.test(m[4]) ? 'warning' : 'info',
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        message: m[4].replace(/\s*\(Warning.*\)$/, '').trim(),
        source: 'chktex'
      });
    }
    return { ok: true, problems };
  }

  /** latexdiff between two files or snapshots → diff PDF. */
  async latexdiff(fileA, fileB, outName) {
    const latexdiff = this.tex.get('latexdiff');
    const latexmk = this.tex.get('latexmk');
    if (!latexdiff) return { ok: false, error: '未安装 latexdiff（MiKTeX 中为 latexdiff.exe）' };
    const cache = this.cacheDir();
    await fsp.mkdir(cache, { recursive: true });
    const diffTex = path.join(cache, (outName || 'diff') + '.tex');
    const res = await run(latexdiff, ['--flatten', fileA, fileB], {
      cwd: this.root, env: this.tex.env, timeout: 120000
    });
    // latexdiff writes to stdout, which our runner captured in its log file
    if (res.code !== 0 || !res.output.trim()) return { ok: false, error: res.output.slice(-1500) || 'latexdiff 执行失败' };
    await fsp.writeFile(diffTex, res.output, 'utf8');
    const engineName = this.store.get('build.engine', 'xelatex') === 'pdflatex' ? 'pdflatex' : this.store.get('build.engine', 'xelatex');
    const exe = this.tex.get(engineName) || this.tex.get('xelatex');
    const built = await run(exe, ['-interaction=nonstopmode', '-output-directory=' + cache, path.basename(diffTex)], {
      cwd: this.root, env: this.tex.env, timeout: 180000
    });
    const pdf = diffTex.replace(/\.tex$/, '.pdf');
    if (!fs.existsSync(pdf)) return { ok: false, error: built.output.slice(-1500) };
    return { ok: true, pdf, tex: diffTex };
  }

  async _readAuxSignature(cache, jobname) {
    const absCache = path.resolve(cache);
    const exts = ['.aux', '.toc', '.lof', '.lot', '.out', '.nav', '.ind', '.gls', '.acr', '.nls'];
    const parts = [];
    for (const ext of exts) {
      const p = path.join(absCache, jobname + ext);
      try {
        const buf = await fsp.readFile(p);
        parts.push(ext + ':' + crypto.createHash('sha1').update(buf).digest('hex'));
      } catch {}
    }

    // Recursively include confined \@input{...} sub-.aux files
    const mainAux = path.join(absCache, jobname + '.aux');
    const seen = new Set();
    const subParts = [];
    const scanSubAux = async (auxFile, depth) => {
      if (depth > 3) return;
      const text = await this._readSourceText(auxFile);
      if (!text) return;
      for (const m of text.matchAll(/\\@input\s*\{([^}\r\n]+)\}/g)) {
        const rel = m[1].trim();
        if (!rel || path.isAbsolute(rel)) continue;
        const sub = path.resolve(absCache, rel);
        if (!isInsidePath(sub, absCache)) continue;
        const key = process.platform === 'win32' ? sub.toLowerCase() : sub;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const buf = await fsp.readFile(sub);
          const normRel = path.relative(absCache, sub).replace(/\\/g, '/');
          subParts.push(`subaux:${normRel}:${crypto.createHash('sha1').update(buf).digest('hex')}`);
          await scanSubAux(sub, depth + 1);
        } catch {}
      }
    };
    if (fs.existsSync(mainAux)) await scanSubAux(mainAux, 0);
    if (subParts.length) {
      subParts.sort();
      parts.push(...subParts);
    }
    return parts.length ? parts.join('|') : '';
  }

  async _computeBibSignature(kind, { auxText = '', bcfPath = '', rootDir = '', projectRoot = '' } = {}) {
    const parts = [kind];
    const bibNames = new Set();
    if (kind === 'biber' && bcfPath) {
      const bcfBuf = await fsp.readFile(bcfPath).catch(() => Buffer.alloc(0));
      parts.push(crypto.createHash('sha1').update(bcfBuf).digest('hex'));
      const bcf = bcfBuf.length ? detectAndDecode(bcfBuf, { defaultLocale: this._defaultLocale() }).text : '';
      for (const m of bcf.matchAll(/<bcf:datasource[^>]*>([^<]+)<\/bcf:datasource>/gi)) {
        const name = String(m[1] || '').trim();
        if (name) bibNames.add(name);
      }
    } else {
      const lines = String(auxText || '').split(/\r?\n/).filter((l) => /^\\(?:citation|bibdata|bibstyle)\{/.test(l.trim()));
      parts.push(crypto.createHash('sha1').update(lines.join('\n')).digest('hex'));
      for (const l of lines) {
        const m = l.match(/\\bibdata\{([^}]+)\}/);
        if (!m) continue;
        for (const item of m[1].split(',')) {
          const name = item.trim();
          if (name) bibNames.add(name.endsWith('.bib') ? name : name + '.bib');
        }
      }
    }
    for (const name of [...bibNames].sort()) {
      const candidates = [path.resolve(rootDir, name), projectRoot ? path.resolve(projectRoot, name) : ''].filter(Boolean);
      for (const full of candidates) {
        try {
          const st = fs.statSync(full);
          if (st.size <= 10 * 1024 * 1024) {
            const buf = await fsp.readFile(full);
            parts.push(`${name}:${st.size}:${crypto.createHash('sha1').update(buf).digest('hex')}`);
          } else {
            parts.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
          }
          break;
        } catch {}
      }
    }
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  }

  _macThinBiberTarget(biberExe, opts = {}) {
    const platform = opts.platform || process.platform;
    if (platform !== 'darwin' || !biberExe) return null;
    try {
      if (!fs.existsSync(biberExe)) return null;
      const realBiber = fs.realpathSync(biberExe);
      const st = fs.statSync(realBiber);
      if (!st.isFile() || st.size === 0) return null;
      const arch = (opts.arch || process.arch) === 'arm64' ? 'arm64' : 'x86_64';
      const hash = crypto.createHash('sha1').update(`${realBiber}|${st.size}|${Math.trunc(st.mtimeMs)}`).digest('hex').slice(0, 12);
      const base = this.fallbackCacheRoot || os.tmpdir();
      return {
        realBiber,
        arch,
        dir: path.join(base, 'biber-thin'),
        target: path.join(base, 'biber-thin', `biber-${arch}-${hash}`)
      };
    } catch {
      return null;
    }
  }

  _lookupCachedMacThinBiber(biberExe, opts = {}) {
    const info = this._macThinBiberTarget(biberExe, opts);
    if (!info) return '';
    try {
      const st = fs.statSync(info.target);
      if (st.isFile() && st.size > 0) return info.target;
    } catch {}
    return '';
  }

  async _resolveMacThinBiber(biberExe, opts = {}) {
    const info = this._macThinBiberTarget(biberExe, opts);
    if (!info) return '';
    try {
      const st = fs.statSync(info.target);
      if (st.isFile() && st.size > 0) return info.target;
    } catch {}
    const lipoExe = opts.lipoExe || (fs.existsSync('/usr/bin/lipo') ? '/usr/bin/lipo' : 'lipo');
    const tmp = `${info.target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsp.mkdir(info.dir, { recursive: true });
      const res = await this.execute(lipoExe, [info.realBiber, '-thin', info.arch, '-output', tmp], {
        cwd: info.dir,
        env: this.tex?.env || {},
        timeout: 20000
      });
      if (res.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
        await fsp.chmod(tmp, 0o755);
        await fsp.rename(tmp, info.target);
        return info.target;
      }
    } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return '';
  }

  _collectPreambleDeps(preamble, rootDir, projectRoot) {
    const MAX_DEPTH = 6;
    const MAX_FILES = 64;
    const MAX_BYTES = 1024 * 1024;
    let realRootDir = '';
    let realProjectRoot = '';
    try { realRootDir = rootDir ? fs.realpathSync(rootDir) : ''; } catch { realRootDir = rootDir ? path.resolve(rootDir) : ''; }
    try { realProjectRoot = projectRoot ? fs.realpathSync(projectRoot) : ''; } catch { realProjectRoot = projectRoot ? path.resolve(projectRoot) : ''; }

    const isConfined = (realPath) => Boolean(
      (realRootDir && isInsidePath(realPath, realRootDir)) ||
      (realProjectRoot && isInsidePath(realPath, realProjectRoot))
    );

    const visited = new Set();
    const stamps = [];
    let fileCount = 0;
    let totalBytes = 0;
    let incompatible = false;

    const resolveLocalFile = (baseDir, rels) => {
      const searchBases = [baseDir, rootDir, projectRoot].filter(Boolean);
      for (const base of searchBases) {
        for (const rel of rels) {
          if (!rel || rel.includes('\0') || path.isAbsolute(rel)) continue;
          const cand = path.resolve(base, rel);
          try {
            const st = fs.statSync(cand);
            if (!st.isFile()) continue;
            const real = fs.realpathSync(cand);
            if (!isConfined(real)) continue;
            return real;
          } catch {}
        }
      }
      return '';
    };

    const inspectText = (text, baseDir, depth) => {
      if (incompatible || !text || depth > MAX_DEPTH) return;
      const stripped = stripLatexComments(text);
      if (FMT_INCOMPATIBLE_RE.test(stripped)) {
        incompatible = true;
        return;
      }

      const candidates = [];
      for (const m of stripped.matchAll(/\\(?:documentclass|LoadClass)(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
        for (const item of m[1].split(',')) {
          const name = item.trim();
          if (name) candidates.push([name.endsWith('.cls') ? name : `${name}.cls`]);
        }
      }
      for (const m of stripped.matchAll(/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
        for (const item of m[1].split(',')) {
          const name = item.trim();
          if (name) candidates.push([name.endsWith('.sty') ? name : `${name}.sty`]);
        }
      }
      for (const m of stripped.matchAll(/\\(?:input|include|InputIfFileExists)\s*\{([^}\r\n]+)\}/g)) {
        const name = m[1].trim();
        if (!name) continue;
        if (/\.(?:tex|ltx|sty|cls|def|cfg|clo)$/i.test(name)) candidates.push([name]);
        else candidates.push([`${name}.tex`, `${name}.ltx`, name]);
      }

      for (const relList of candidates) {
        if (incompatible || fileCount >= MAX_FILES || totalBytes >= MAX_BYTES) break;
        const real = resolveLocalFile(baseDir, relList);
        if (!real) continue;
        const key = process.platform === 'win32' ? real.toLowerCase() : real;
        if (visited.has(key)) continue;
        visited.add(key);
        try {
          const buf = fs.readFileSync(real);
          if (totalBytes + buf.length > MAX_BYTES) continue;
          fileCount++;
          totalBytes += buf.length;
          const digest = crypto.createHash('sha1').update(buf).digest('hex');
          stamps.push(`${real}:${digest}`);
          const decoded = detectAndDecode(buf, { defaultLocale: this._defaultLocale() }).text;
          inspectText(decoded, path.dirname(real), depth + 1);
        } catch {}
      }
    };

    inspectText(preamble, rootDir, 0);
    stamps.sort();
    return { incompatible, stamps };
  }

  _computePreambleFormatPlan({
    engineName,
    exe,
    sourceText,
    rootDir,
    projectRoot = this.root,
    cache,
    inPlace = false,
    shellEscapeActive = false,
    specialPkgs = null,
    sourceEncoding = 'utf-8'
  }) {
    if (!this.store?.get?.('build.precompilePreamble', true)) return null;
    if (engineName !== 'pdflatex' || this.tex?.distro === 'miktex') return null;
    if (inPlace || shellEscapeActive) return null;
    if (specialPkgs?.shellEscape?.length > 0 || specialPkgs?.outputDirSensitive?.length > 0) return null;
    if (sourceEncoding && sourceEncoding !== 'utf-8') return null;

    const preamble = extractPrecompilablePreamble(sourceText);
    if (!preamble) return null;
    const strippedPreamble = stripLatexComments(preamble);
    if (FMT_INCOMPATIBLE_RE.test(strippedPreamble)) return null;

    this._failedFmtHashes ||= new Set();
    const deps = this._collectPreambleDeps(preamble, rootDir, projectRoot);
    if (deps.incompatible) return null;

    const hash = crypto.createHash('sha1').update([engineName, exe, preamble, ...deps.stamps].join('|')).digest('hex').slice(0, 14);
    if (this._failedFmtHashes.has(hash)) return null;
    const fmtName = `texora-fmt-${engineName}-${hash}`;
    const fmtPath = path.join(cache, `${fmtName}.fmt`);
    return { hash, engineName, preamble, fmtName, fmtPath, fmtArg: `-fmt=${fmtName}` };
  }

  async _warmPreambleFormatBg({ plan, exe, rootDir, cache, env }) {
    if (!plan || fs.existsSync(plan.fmtPath)) return;
    this._warmingFmtHashes ||= new Set();
    if (this._warmingFmtHashes.has(plan.hash)) return;
    this._warmingFmtHashes.add(plan.hash);
    const tmpJob = `${plan.fmtName}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpTexPath = path.join(cache, `${tmpJob}.tex`);
    const tmpFmtPath = path.join(cache, `${tmpJob}.fmt`);
    const tmpLogPath = path.join(cache, `${tmpJob}.log`);
    const tmpConsolePath = tmpFile('fmt');
    const fmtSource = `${plan.preamble}\n\\makeatletter\n\\gdef\\texora@skippreamble#1\\begin#2{%\n  \\def\\texora@env{#2}%\n  \\def\\texora@doc{document}%\n  \\ifx\\texora@env\\texora@doc\n    \\expandafter\\document\n  \\else\n    \\expandafter\\texora@skippreamble\n  \\fi\n}\n\\let\\texora@orig@documentclass\\documentclass\n\\gdef\\documentclass{\\texora@skippreamble}\n\\makeatother\n\\dump\n`;
    let res = null;
    try {
      await fsp.mkdir(cache, { recursive: true });
      await fsp.writeFile(tmpTexPath, fmtSource, 'utf8');
      res = await this.execute(exe, [
        '-ini',
        '-interaction=nonstopmode',
        '-halt-on-error',
        `-output-directory=${cache}`,
        `-jobname=${tmpJob}`,
        `&${plan.engineName}`,
        tmpTexPath
      ], { cwd: rootDir, env, timeout: 45000, outFile: tmpConsolePath });
      const st = statStamp(tmpFmtPath);
      if (res.code === 0 && !res.timedOut && st.exists && st.size > 0) {
        await replaceFile(tmpFmtPath, plan.fmtPath);
      } else {
        this._failedFmtHashes ||= new Set();
        this._failedFmtHashes.add(plan.hash);
      }
    } catch {
      this._failedFmtHashes ||= new Set();
      this._failedFmtHashes.add(plan.hash);
    } finally {
      for (const f of [tmpTexPath, tmpFmtPath, tmpLogPath, tmpConsolePath]) {
        try { fs.rmSync(f, { force: true }); } catch {}
      }
      if (res?.file && !samePath(res.file, tmpConsolePath)) {
        try { fs.rmSync(res.file, { force: true }); } catch {}
      }
      this._warmingFmtHashes.delete(plan.hash);
    }
  }
}

module.exports = {
  Compiler,
  parseLatexLog,
  splitArgs,
  extractPrecompilablePreamble,
  parseLatexmkrcText,
  extractLatexmkTargetPdfs,
  isOutputDirPathError,
  SHELL_ESCAPE_LOG_RE,
  LATEXMK_UP_TO_DATE_RE
};
