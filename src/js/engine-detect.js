/**
 * Sanitized, transitive project engine detection for TeXora.
 * - Honors TeXstudio/TeXShop magic comments (% !TeX program = ...)
 * - Follows only root + transitively referenced \input / \include / \subfile (.tex/.ltx)
 * - Ignores .sty/.cls files, unreferenced sibling .tex files, % comments, verbatim/code blocks,
 *   and cross-engine conditional guards (\ifLuaTeX, \ifXeTeX, \ifdefined\directlua, etc.)
 * - Zero Node-only imports so it works identically in Electron renderer (Vite) and Node ESM tests.
 */

const PROGRAM_ALIASES = Object.freeze({
  pdflatex: 'pdflatex',
  pdftex: 'pdflatex',
  'pdflatex-dev': 'pdflatex',
  xelatex: 'xelatex',
  xetex: 'xelatex',
  'xelatex-dev': 'xelatex',
  lualatex: 'lualatex',
  luatex: 'lualatex',
  'lualatex-dev': 'lualatex',
  latexmk: 'latexmk',
  latex: 'latex',
  'latex-dvips': 'latex-dvips',
  'latex+dvips+ps2pdf': 'latex-dvips',
  dvips: 'latex-dvips',
  ps2pdf: 'latex-dvips',
  'latex-dvipdfmx': 'latex-dvipdfmx',
  'latex+dvipdfmx': 'latex-dvipdfmx',
  dvipdfmx: 'latex-dvipdfmx',
  dvipdfm: 'latex-dvipdfmx',
  platex: 'platex',
  uplatex: 'uplatex'
});

function stripInlineComment(val) {
  let out = '';
  let quote = '';
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '%' && (i === 0 || /\s/.test(val[i - 1]))) break;
    out += ch;
  }
  return out.trim();
}

function stripMatchingQuotes(val) {
  const s = String(val || '').trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/** Parse leading % !TeX program / TS-program / txs-program:compile magic comment. */
export function parseMagicProgram(text, maxLines = 40) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const limit = Math.min(lines.length, maxLines);
  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('%')) break;
    const m = trimmed.match(/^%\s*!\s*TeX\s+(?:TS-program|program|txs-program:compile)\s*=\s*(.+)$/i);
    if (!m) continue;
    let raw = stripMatchingQuotes(stripInlineComment(m[1]));
    if (!raw || /\s/.test(raw)) continue;
    raw = raw.replace(/^txs:\/\/\//i, '').replace(/\.exe$/i, '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(PROGRAM_ALIASES, raw)) {
      return PROGRAM_ALIASES[raw];
    }
  }
  return '';
}

/** Strip verbatim/code-listing environments and inline \verb / \lstinline / \mintinline spans. */
export function stripVerbatimBlocks(text) {
  let s = String(text || '');
  // Block environments whose bodies are literal text or code (not active LaTeX)
  const blockEnvs = [
    'verbatim\\*?',
    'Verbatim\\*?',
    'BVerbatim\\*?',
    'LVerbatim\\*?',
    'lstlisting',
    'minted',
    'comment',
    'filecontents\\*?'
  ];
  for (const env of blockEnvs) {
    const re = new RegExp(
      `\\\\begin\\s*\\{(${env})\\}(?:\\s*\\[[^\\]]*\\])?(?:\\s*\\{[^}]*\\})?[\\s\\S]*?\\\\end\\s*\\{\\1\\}`,
      'g'
    );
    s = s.replace(re, ' ');
  }
  // Inline \verb*|<text>| and \lstinline|<text>| / \lstinline{<text>}
  s = s.replace(/\\verb\*?([^a-zA-Z0-9\s])[^\r\n]*?\1/g, ' ');
  s = s.replace(/\\lstinline(?:\s*\[[^\]]*\])?\s*\{[^}\r\n]*\}/g, ' ');
  s = s.replace(/\\lstinline(?:\s*\[[^\]]*\])?\s*([^a-zA-Z0-9\s{])[^\r\n]*?\1/g, ' ');
  s = s.replace(/\\mintinline(?:\s*\[[^\]]*\])?\s*\{[^}]*\}\s*([^a-zA-Z0-9\s])[^\r\n]*?\1/g, ' ');
  return s;
}

/** Strip % comments while properly honoring escaped \% and \\% (escaped backslash + real comment). */
export function stripLatexComments(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = new Array(lines.length);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let cut = line.length;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '%') {
        let bs = 0;
        for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
        if (bs % 2 === 0) {
          cut = i;
          break;
        }
      }
    }
    out[li] = cut === line.length ? line : line.slice(0, cut);
  }
  return out.join('\n');
}

function skipBalancedBraces(str, start) {
  let i = start;
  while (i < str.length && /\s/.test(str[i])) i++;
  if (str[i] !== '{') return start;
  let depth = 0;
  for (; i < str.length; i++) {
    if (str[i] === '\\') { i++; continue; }
    if (str[i] === '{') depth++;
    else if (str[i] === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return str.length;
}

/**
 * Strip cross-engine conditional guard blocks so boilerplate like
 * `\ifLuaTeX \usepackage{luatexbase} \fi`, `\ifdefined\directlua ... \fi`,
 * or `\IfLuaTeXTF{...}{...}` does not falsely switch the engine.
 */
export function stripEngineConditionals(text) {
  let s = String(text || '');

  // 1. LaTeX3 / iftex macro-argument conditionals: \IfLuaTeXTF{...}{...}, \sys_if_engine_luatex:T{...}, etc.
  const argGuardRe = /\\(?:(?:If(?:Lua|Xe|PDF|TU)TeX|ifluatex|ifxetex)(?:TF|T|F)|sys_if_engine_(?:luatex|xetex|pdftex):(?:TF|T|F))\b/gi;
  let out = '';
  let idx = 0;
  let m;
  while ((m = argGuardRe.exec(s))) {
    out += s.slice(idx, m.index);
    const name = m[0];
    const argCount = /TF$/i.test(name) ? 2 : 1;
    let end = m.index + name.length;
    for (let a = 0; a < argCount; a++) {
      end = skipBalancedBraces(s, end);
    }
    out += ' ';
    idx = end;
    argGuardRe.lastIndex = end;
  }
  out += s.slice(idx);
  s = out;

  // 2. Classic TeX \if...\else...\fi engine guards (balanced against nested \if...\fi)
  const startGuardRe = /\\(?:if(?:LuaTeX|luatex|XeTeX|xetex|PDFTeX|pdftex|pdf|TUTeX|tutex)|(?:ifdefined|ifx)\s*\\(?:directlua|luatexversion|XeTeXrevision|XeTeXversion|pdfoutput|pdftexversion)|ifcsname\s*(?:directlua|luatexversion|XeTeXrevision|XeTeXversion)\s*\\endcsname)\b/g;
  const tokenRe = /\\(?:if[a-zA-Z@]+|fi|else)\b/g;
  let res = '';
  let pos = 0;
  while (pos < s.length) {
    startGuardRe.lastIndex = pos;
    const sm = startGuardRe.exec(s);
    if (!sm) {
      res += s.slice(pos);
      break;
    }
    res += s.slice(pos, sm.index);
    tokenRe.lastIndex = sm.index + sm[0].length;
    let depth = 1;
    let endPos = s.length;
    let tm;
    while ((tm = tokenRe.exec(s))) {
      const tok = tm[0];
      if (tok === '\\fi') {
        depth--;
        if (depth === 0) {
          endPos = tm.index + tok.length;
          break;
        }
      } else if (tok === '\\else') {
        // stay at same depth; discard whole engine-guard block
      } else if (tok !== '\\if' || true) {
        // Ignore non-conditional \iff / \ifdef? Wait: \iff is math arrow, not a TeX conditional!
        if (tok === '\\iff') continue;
        depth++;
      }
    }
    res += ' ';
    pos = endPos;
  }
  return res;
}

/** Fully sanitize LaTeX source to active executable tokens only. */
export function sanitizeLatexForEngineDetect(text) {
  return stripEngineConditionals(stripLatexComments(stripVerbatimBlocks(text)));
}

function normalizeSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function dirNamePosix(p) {
  const s = normalizeSlash(p).replace(/\/+$/, '');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(0, idx) : '';
}

function resolvePosixPath(baseDir, relPath) {
  const r = normalizeSlash(relPath).trim();
  if (!r) return '';
  if (/^(?:[A-Za-z]:\/|\/)/.test(r)) return normalizePosixSegments(r);
  const base = normalizeSlash(baseDir).replace(/\/+$/, '');
  return normalizePosixSegments(base ? `${base}/${r}` : r);
}

function normalizePosixSegments(p) {
  const driveMatch = p.match(/^([A-Za-z]:)(\/.*)$/);
  const prefix = driveMatch ? driveMatch[1] : (p.startsWith('/') ? '/' : '');
  const body = driveMatch ? driveMatch[2] : (p.startsWith('/') ? p.slice(1) : p);
  const parts = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!prefix) parts.push('..');
    } else {
      parts.push(seg);
    }
  }
  if (driveMatch) return `${prefix}/${parts.join('/')}`;
  return prefix === '/' ? `/${parts.join('/')}` : parts.join('/');
}

/** Extract referenced .tex/.ltx paths from sanitized LaTeX text. */
export function extractTexIncludes(sanitizedText) {
  const refs = [];
  const s = String(sanitizedText || '');
  for (const m of s.matchAll(/\\(?:input|include|subfile)\s*\{([^}]+)\}/g)) {
    const raw = m[1].trim();
    if (!raw || /[\\$#%&]/.test(raw)) continue;
    refs.push(raw);
  }
  for (const m of s.matchAll(/\\(?:import|subimport|includefrom|inputfrom)\s*\{([^}]+)\}\s*\{([^}]+)\}/g)) {
    const d = m[1].trim();
    const f = m[2].trim();
    if (!f) continue;
    refs.push(d ? `${d.replace(/\/+$/, '')}/${f}` : f);
  }
  return refs;
}

/** Detect engine from already-sanitized active LaTeX text. */
export function detectEngineFromSanitizedText(sanitized) {
  const s = String(sanitized || '');

  // Check packages loaded via \usepackage / \RequirePackage
  const pkgs = new Set();
  for (const m of s.matchAll(/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    for (const item of m[1].split(',')) {
      const name = item.trim();
      if (name) pkgs.add(name);
    }
  }

  // Check documentclass
  const classes = new Set();
  for (const m of s.matchAll(/\\documentclass(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    const cls = m[1].trim();
    if (cls) classes.add(cls);
  }

  // 1. LuaLaTeX indicators
  const luaPkgs = ['luatexja', 'luatexja-fontspec', 'luatexja-preset', 'luacode', 'luatexbase', 'luamplib', 'luaotfload', 'luacolor'];
  const hasLuaPkg = luaPkgs.some((p) => pkgs.has(p));
  const hasLuaClass = [...classes].some((c) => /^ltjs/i.test(c));
  const hasLuaCmd = /\\(?:directlua|luaexec|luadirect)\b|\\begin\s*\{luacode\*?\}/.test(s);
  if (hasLuaPkg || hasLuaClass || hasLuaCmd) {
    return 'lualatex';
  }

  // 2. XeLaTeX indicators (active CJK text, ctex/xeCJK/fontspec/polyglossia)
  const xePkgs = ['ctex', 'xeCJK', 'fontspec', 'xunicode', 'xltxtra', 'polyglossia'];
  const hasXePkg = xePkgs.some((p) => pkgs.has(p));
  const hasXeClass = [...classes].some((c) => /^ctex(?:art|rep|book|beamer)$/i.test(c));
  const hasXeCmd = /\\(?:setCJKmainfont|setCJKsansfont|setCJKmonofont|setmainfont|setsansfont|setmonofont|ctexset)\b/.test(s);
  const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(s);
  if (hasXePkg || hasXeClass || hasXeCmd || hasCjk) {
    return 'xelatex';
  }

  // 3. Default English / standard LaTeX
  return 'pdflatex';
}

/**
 * Detect the recommended LaTeX engine for a project starting from `rootFile`.
 *
 * @param {object} opts
 * @param {string} opts.rootFile - Path to root .tex file
 * @param {string} [opts.root] - Optional project root directory
 * @param {function(string): Promise<string|{ok?:boolean,text?:string}>} opts.readFile - Async file reader
 * @param {number} [opts.maxFiles=40] - Maximum number of transitive .tex files to scan
 * @param {number} [opts.maxDepth=8] - Maximum include nesting depth
 * @returns {Promise<{ engine: string, source: 'magic'|'content'|'default', scannedFiles: string[] }>}
 */
export async function detectProjectEngine({ rootFile, root = '', readFile, maxFiles = 40, maxDepth = 8 } = {}) {
  if (!rootFile || typeof readFile !== 'function') {
    return { engine: 'pdflatex', source: 'default', scannedFiles: [] };
  }

  const readText = async (filePath) => {
    try {
      const res = await readFile(filePath);
      if (typeof res === 'string') return res;
      if (res && typeof res.text === 'string' && res.ok !== false) return res.text;
    } catch {}
    return null;
  };

  const rootNorm = normalizeSlash(rootFile);
  const rootDir = dirNamePosix(rootNorm);
  const rootText = await readText(rootFile);
  if (rootText === null) {
    return { engine: 'pdflatex', source: 'default', scannedFiles: [] };
  }

  // 1. Magic comment in rootFile takes absolute precedence
  const magic = parseMagicProgram(rootText);
  if (magic) {
    return { engine: magic, source: 'magic', scannedFiles: [rootFile] };
  }

  // 2. Transitive traversal of root + \input / \include / \subfile (.tex / .ltx only)
  const visited = new Set();
  const keyOf = (p) => normalizeSlash(p).toLowerCase();
  visited.add(keyOf(rootNorm));

  const queue = [{ file: rootFile, dir: rootDir, text: rootText, depth: 0 }];
  const scannedFiles = [rootFile];
  const combinedParts = [];

  while (queue.length > 0) {
    const current = queue.shift();
    const sanitized = sanitizeLatexForEngineDetect(current.text);
    combinedParts.push(sanitized);

    if (current.depth >= maxDepth || scannedFiles.length >= maxFiles) continue;
    const refs = extractTexIncludes(sanitized);
    for (const rawRef of refs) {
      if (scannedFiles.length >= maxFiles) break;
      // Never pull in .sty / .cls / .bib / .pdf / images
      const extMatch = rawRef.match(/\.([a-zA-Z0-9]+)$/);
      if (extMatch && !/^(?:tex|ltx)$/i.test(extMatch[1])) continue;
      const candidates = [];
      const addCand = (base, rel) => {
        if (!base) return;
        const withExt = extMatch ? rel : `${rel}.tex`;
        candidates.push(resolvePosixPath(base, withExt));
        if (!extMatch) candidates.push(resolvePosixPath(base, rel));
      };
      addCand(rootDir, rawRef);
      if (current.dir && current.dir !== rootDir) addCand(current.dir, rawRef);
      if (root && normalizeSlash(root) !== rootDir) addCand(root, rawRef);

      for (const cand of candidates) {
        if (!cand) continue;
        const k = keyOf(cand);
        if (visited.has(k)) break;
        const txt = await readText(cand);
        if (txt !== null) {
          visited.add(k);
          scannedFiles.push(cand);
          queue.push({ file: cand, dir: dirNamePosix(cand), text: txt, depth: current.depth + 1 });
          break;
        }
      }
    }
  }

  const engine = detectEngineFromSanitizedText(combinedParts.join('\n'));
  return { engine, source: 'content', scannedFiles };
}

export default detectProjectEngine;
