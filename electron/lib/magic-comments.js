'use strict';
/**
 * TeXstudio / TeXShop / TeXworks magic comments parser and cycle-safe root resolver.
 * Strictly allowlists engine and bibliography program tokens (never arbitrary binaries or flags).
 */
const fs = require('node:fs');
const path = require('node:path');
const { normalizeEncoding, readTextFileSync } = require('./encoding');

const ALLOWED_PROGRAMS = Object.freeze([
  'pdflatex',
  'xelatex',
  'lualatex',
  'latexmk',
  'latex',
  'latex-dvips',
  'latex-dvipdfmx',
  'platex',
  'uplatex'
]);

const PROGRAM_ALIASES = Object.freeze({
  'pdflatex': 'pdflatex',
  'pdftex': 'pdflatex',
  'pdflatex-dev': 'pdflatex',
  'xelatex': 'xelatex',
  'xetex': 'xelatex',
  'xelatex-dev': 'xelatex',
  'lualatex': 'lualatex',
  'luatex': 'lualatex',
  'lualatex-dev': 'lualatex',
  'latexmk': 'latexmk',
  'latex': 'latex',
  'latex-dev': 'latex',
  'latex-dvips': 'latex-dvips',
  'latex+dvips+ps2pdf': 'latex-dvips',
  'dvips': 'latex-dvips',
  'ps2pdf': 'latex-dvips',
  'dvi-ps-pdf-chain': 'latex-dvips',
  'latex-dvipdfmx': 'latex-dvipdfmx',
  'latex+dvipdfmx': 'latex-dvipdfmx',
  'dvipdfmx': 'latex-dvipdfmx',
  'dvipdfm': 'latex-dvipdfmx',
  'dvi-pdf-chain': 'latex-dvipdfmx',
  'platex': 'platex',
  'platex-dev': 'platex',
  'uplatex': 'uplatex',
  'uplatex-dev': 'uplatex'
});

const ALLOWED_BIB_PROGRAMS = Object.freeze([
  'biber',
  'bibtex',
  'bibtex8',
  'bibtexu',
  'upbibtex',
  'pbibtex',
  'none'
]);

const BIB_ALIASES = Object.freeze({
  'biber': 'biber',
  'bibtex': 'bibtex',
  'bibtex8': 'bibtex8',
  'bibtexu': 'bibtexu',
  'upbibtex': 'upbibtex',
  'pbibtex': 'pbibtex',
  'none': 'none'
});

function stripInlineComment(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s[0] === '"' || s[0] === "'") {
    const closeIdx = s.indexOf(s[0], 1);
    if (closeIdx > 0) {
      const rest = s.slice(closeIdx + 1);
      if (/^\s*(?:%.*)?$/.test(rest)) {
        return s.slice(0, closeIdx + 1).trim();
      }
      const cleanedRest = rest.replace(/\s+%.*$/, '');
      return (s.slice(0, closeIdx + 1) + cleanedRest).trim();
    }
  }
  const idx = s.search(/\s+%/);
  return idx >= 0 ? s.slice(0, idx).trim() : s;
}

function stripQuotes(val) {
  let s = String(val || '').trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function cleanToolToken(val) {
  let v = stripQuotes(val).toLowerCase();
  v = v.replace(/^txs:\/\/\//, '');
  v = v.replace(/\.exe$/, '');
  return v;
}

function normalizeProgram(val) {
  const token = cleanToolToken(val);
  return Object.hasOwn(PROGRAM_ALIASES, token) ? PROGRAM_ALIASES[token] : '';
}

function normalizeBibProgram(val) {
  const token = cleanToolToken(val);
  return Object.hasOwn(BIB_ALIASES, token) ? BIB_ALIASES[token] : '';
}

function parseMagicComments(text, { maxLines = 40 } = {}) {
  const result = {
    root: '',
    program: '',
    bibProgram: '',
    encoding: '',
    spellcheck: '',
    raw: Object.create(null)
  };
  if (typeof text !== 'string' || !text) return result;
  const cleanedText = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const lines = cleanedText.split(/\r?\n/);
  const limit = Math.min(lines.length, Math.max(1, Number(maxLines) || 40));

  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Stop at first non-blank, non-% content line so body/verbatim examples are never parsed
    if (!trimmed.startsWith('%')) break;

    const bibMatch = trimmed.match(/^%\s*!\s*BIB\s+(?:TS-)?program\s*=\s*(.+?)\s*$/i);
    if (bibMatch) {
      const val = stripQuotes(stripInlineComment(bibMatch[1]));
      if (!val) continue;
      result.raw['bib program'] = val;
      const norm = normalizeBibProgram(val);
      if (norm && !result.bibProgram) result.bibProgram = norm;
      continue;
    }

    const texMatch = trimmed.match(/^%\s*!\s*TeX\s+([a-zA-Z0-9_:-]+)\s*=\s*(.+?)\s*$/i);
    if (texMatch) {
      const key = texMatch[1].toLowerCase();
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const val = stripQuotes(stripInlineComment(texMatch[2]));
      if (!val) continue;
      result.raw[key] = val;
      if (key === 'root' || key === 'ts-root') {
        if (!result.root) result.root = val;
      } else if (key === 'program' || key === 'ts-program' || key === 'txs-program:compile') {
        const norm = normalizeProgram(val);
        if (norm && !result.program) result.program = norm;
      } else if (key === 'bib' || key === 'txs-program:bibliography') {
        const norm = normalizeBibProgram(val);
        if (norm && !result.bibProgram) result.bibProgram = norm;
      } else if (key === 'encoding') {
        const norm = normalizeEncoding(val);
        if (norm && !result.encoding) result.encoding = norm;
      } else if (key === 'spellcheck') {
        if (!result.spellcheck) result.spellcheck = val;
      }
    }
  }

  return result;
}

function resolveMagicRoot(filePath, magicRoot) {
  if (!filePath || !magicRoot || typeof magicRoot !== 'string') return '';
  const cleaned = stripQuotes(stripInlineComment(magicRoot));
  if (!cleaned || cleaned.includes('\0')) return '';
  const baseDir = path.dirname(path.resolve(filePath));
  const exact = path.resolve(baseDir, cleaned);
  // Strictly resolve only TeX source files (.tex/.ltx) — never arbitrary non-TeX files
  const candidates = /\.(tex|ltx)$/i.test(exact) ? [exact] : [`${exact}.tex`, `${exact}.ltx`];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) {
        const real = fs.realpathSync(cand);
        if (/\.(tex|ltx)$/i.test(real)) return cand;
      }
    } catch {}
  }
  return '';
}

function normPathKey(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function defaultReadHeadSync(file) {
  try {
    return readTextFileSync(file, { maxBytes: 8192 }).text;
  } catch {
    return '';
  }
}

function resolveMagicRootChain(startFile, readHeadFn = defaultReadHeadSync, maxDepth = 5) {
  if (!startFile || typeof startFile !== 'string') return '';
  const reader = typeof readHeadFn === 'function' ? readHeadFn : defaultReadHeadSync;
  const limit = Math.max(1, Number(maxDepth) || 5);
  let current = path.resolve(startFile);
  const visited = new Set([normPathKey(current)]);
  let found = '';

  const stepFromHead = (head, depth) => {
    if (typeof head !== 'string' || !head) return { done: true, result: found };
    const { root } = parseMagicComments(head);
    if (!root) return { done: true, result: found };
    const next = resolveMagicRoot(current, root);
    if (!next) return { done: true, result: found };
    const key = normPathKey(next);
    if (visited.has(key)) {
      return { done: true, result: found || current };
    }
    visited.add(key);
    found = next;
    current = next;
    if (depth + 1 >= limit) return { done: true, result: found };
    return { done: false };
  };

  const continueAsync = async (firstPromise, startDepth) => {
    let head;
    try {
      head = await firstPromise;
    } catch {
      return found;
    }
    let state = stepFromHead(head, startDepth);
    if (state.done) return state.result;
    for (let depth = startDepth + 1; depth < limit; depth++) {
      try {
        head = await reader(current);
      } catch {
        return found;
      }
      state = stepFromHead(head, depth);
      if (state.done) return state.result;
    }
    return found;
  };

  for (let depth = 0; depth < limit; depth++) {
    let head;
    try {
      head = reader(current);
    } catch {
      return found;
    }
    if (head && typeof head.then === 'function') {
      return continueAsync(head, depth);
    }
    const state = stepFromHead(head, depth);
    if (state.done) return state.result;
  }
  return found;
}

module.exports = {
  ALLOWED_PROGRAMS,
  ALLOWED_BIB_PROGRAMS,
  parseMagicComments,
  resolveMagicRoot,
  resolveMagicRootChain
};
