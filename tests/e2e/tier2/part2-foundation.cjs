'use strict';
/**
 * TeXora E2E Suite — Tier 2 (Boundary, Edge & Negative): Part 2 Foundation Services
 *
 * Covers 33 boundary/edge/negative tests across 6 foundation features:
 * - F2.1  (5 tests): Comment/escaped-%, verbatim/lstlisting/minted, \ifLuaTeX/\ifXeTeX guards, cyclic \input & unreferenced sibling, unsafe magic + assets() edge + tex:envDefs/refreshEnvDefs
 * - F2.2  (6 tests): Shell-escape & command injection rejection, unknown allowlist rejection, content-line boundary, maxLines boundary, cyclic root chains & depth cap, non-existent/dir targets
 * - F2.11 (7 tests): isBinaryBuffer UTF-16 vs PNG/PDF/ELF, empty/ASCII, unencodable count, GB18030 4-byte supplementary plane, corrupt bytes + unknown label, mixed EOL, large >64KB file with trailing GBK
 * - F2.12 (5 tests): GBK root detection, autoDetectRoot=false, subfiles-only/empty project, stale persisted root, open-target decoy commented \documentclass & escaped \%
 * - F2.13 (5 tests): Lowercase stem fallback on search failure, path traversal/flag/shell injection rejection, autoInstallMissing="never" block, distro isolation invariant, INSTALLABLE_TEX_FILE_RE coverage
 * - F2.14 (5 tests): Empty search paths do not pollute env, recursive // + trailing delimiter normalization, multi-entry extraPath with spaces/nonexistent dirs, latexmk-only canCompile=false invariant, distro switch cache invalidation
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { createFakeToolchain } = require('../harness/toolchain');
const {
  REPO_ROOT,
  createTestWorkspace,
  loadModule,
  loadOptionalModule,
  runEngineDetect,
  withTempDir
} = require('../harness/workspace');
const { findInvocations } = require('../harness/assertions');

const { Store } = loadModule('electron/lib/store.js');
const { ProjectService, projectRootKey } = loadModule('electron/lib/fsops.js');
const { resolveOpenTarget } = loadModule('electron/lib/open-target.js');
const { TexEnv, INSTALLABLE_TEX_FILE_RE } = loadModule('electron/lib/texenv.js');

const ENV_KEYS = ['PATH', 'TEXINPUTS', 'BIBINPUTS', 'BSTINPUTS', 'TEXMFHOME', 'TEXMFVAR', 'TEXMFCONFIG', 'MIKTEX_AUTOINSTALL'];

function saveEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return () => {
    for (const k of ENV_KEYS) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  };
}

const BINARY_PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000', 'hex');
const BINARY_PDF = Buffer.from('255044462d312e340a25e2e3cfd30a00000000', 'hex');
const BINARY_ELF = Buffer.from('7f454c46020101000000000000000000', 'hex');
const UTF16LE_BOM = Buffer.from('fffe5c0064006f00630020002d4e8765', 'hex');
const UTF16BE_BOM = Buffer.from('feff005c0064006f006300204e2d6587', 'hex');
const GB18030_EXT = Buffer.from('c9fac6a7d7d695328236a2e3', 'hex'); // 生僻字𠀀€

const tests = [
  // =========================================================================
  // F2.1 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.1-T2-01',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Chinese text & luacode inside % comments are ignored, while escaped \\% followed by real Chinese selects xelatex',
    run: async () => {
      const wsComment = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n% 中文注释 \\usepackage{ctex} \\usepackage{luacode}\n\\begin{document}\nHello English.\n\\end{document}\n'
        }
      });
      const wsEscaped = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nGrowth reached 100\\% 中文正文。\n\\end{document}\n'
        }
      });
      try {
        assert.equal(await runEngineDetect(wsComment.projectDir, 'main.tex'), 'pdflatex');
        assert.equal(await runEngineDetect(wsEscaped.projectDir, 'main.tex'), 'xelatex');
      } finally {
        await wsComment.dispose();
        await wsEscaped.dispose();
      }
    }
  },
  {
    id: 'F2.1-T2-02',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Engine packages and CJK text inside verbatim / lstlisting / minted environments are ignored',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            '\\begin{verbatim}',
            '\\usepackage{luacode}',
            '中文示例代码',
            '\\end{verbatim}',
            '\\begin{lstlisting}',
            '\\usepackage{xeCJK}',
            '\\end{lstlisting}',
            '\\begin{minted}{tex}',
            '\\directlua{tex.print(1)}',
            '\\end{minted}',
            'Plain English body.',
            '\\end{document}'
          ].join('\n')
        }
      });
      try {
        assert.equal(await runEngineDetect(ws.projectDir, 'main.tex'), 'pdflatex');
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T2-03',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Cross-engine conditional guards (\\ifLuaTeX, \\ifXeTeX, \\ifdefined\\directlua) in .tex are ignored',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\ifLuaTeX',
            '  \\usepackage{luatexbase}',
            '  \\usepackage{luacode}',
            '\\fi',
            '\\ifXeTeX',
            '  \\usepackage{fontspec}',
            '  \\usepackage{xeCJK}',
            '\\fi',
            '\\ifdefined\\directlua',
            '  \\directlua{print("hi")}',
            '\\fi',
            '\\begin{document}',
            'Standard portable English paper.',
            '\\end{document}'
          ].join('\n')
        }
      });
      try {
        assert.equal(await runEngineDetect(ws.projectDir, 'main.tex'), 'pdflatex');
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T2-04',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Cyclic \\input graph terminates cleanly and unreferenced sibling Chinese .tex does not pollute English root',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\n\\input{a}\n\\end{document}\n',
          'a.tex': 'Part A \\input{b}\n',
          'b.tex': 'Part B \\input{a}\n',
          'notes_cn.tex': '\\documentclass{ctexart}\n\\begin{document}未被引用的中文笔记\\end{document}\n'
        }
      });
      try {
        const engine = await runEngineDetect(ws.projectDir, 'main.tex');
        assert.equal(engine, 'pdflatex', 'Cyclic English graph with unreferenced Chinese sibling must stay pdflatex');
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T2-05',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Closed ProjectService.assets() returns empty buckets, ignores IGNORED_DIRS, and tex:envDefs/refreshEnvDefs handle .cls & assets.styles',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n',
          '.latex_cache/gen.tex': '% generated\n',
          'node_modules/pkg.sty': '% ignored\n'
        }
      });
      let project = null;
      try {
        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        // Closed / uninitialized project
        assert.deepEqual(await project.assets(), { tex: [], styles: [], images: [], bib: [], all: [] });

        // Open project excludes IGNORED_DIRS
        await project.open(ws.projectDir);
        const assets = await project.assets();
        assert.deepEqual(assets.tex, ['main.tex']);
        assert.deepEqual(assets.styles, []);

        // Verify M4 fixes for refreshEnvDefs (includes assets.styles) & tex:envDefs (.cls resolves .cls not .sty)
        const rendererMain = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.js'), 'utf8');
        const refreshIdx = rendererMain.indexOf('async function refreshEnvDefs');
        const refreshSlice = refreshIdx >= 0 ? rendererMain.slice(refreshIdx, refreshIdx + 900) : '';
        assert.ok(
          refreshSlice.includes('assets?.styles') || refreshSlice.includes('assets.styles'),
          'src/main.js refreshEnvDefs() must also scan assets.styles now that .sty/.cls moved out of assets.tex'
        );

        const electronMain = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
        const envDefsIdx = electronMain.indexOf("'tex:envDefs'");
        const envDefsSlice = envDefsIdx >= 0 ? electronMain.slice(envDefsIdx, envDefsIdx + 900) : '';
        assert.ok(
          !/const names = \[payload\.cls,\s*\.\.\.\(payload\.packages \|\| \[\]\)\][\s\S]{0,200}name \+ '\.sty'/.test(envDefsSlice),
          'electron/main.js tex:envDefs must resolve payload.cls with .cls extension instead of unconditionally appending .sty'
        );
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // F2.2 — Boundary / Edge / Negative (6 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.2-T2-01',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments rejects shell-escape flags and command injection in program & bibProgram',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const maliciousPrograms = [
        '% !TeX program = pdflatex -shell-escape',
        '% !TeX program = xelatex --shell-escape',
        '% !TeX program = pdflatex; rm -rf /',
        '% !TeX program = $(whoami)',
        '% !TeX program = `id`',
        '% !TeX program = pdflatex && echo pwned',
        '% !TeX program = /bin/sh',
        '% !TeX program = cmd.exe'
      ];
      for (const line of maliciousPrograms) {
        const res = parseMagicComments(line);
        assert.equal(res.program, '', `Malicious magic program must be rejected: "${line}" -> "${res.program}"`);
      }
      const maliciousBibs = [
        '% !BIB program = biber --shell-escape',
        '% !BIB program = biber --output_safechars; evil',
        '% !BIB program = sh -c evil'
      ];
      for (const line of maliciousBibs) {
        const res = parseMagicComments(line);
        assert.equal(res.bibProgram, '', `Malicious magic bibProgram must be rejected: "${line}" -> "${res.bibProgram}"`);
      }
    }
  },
  {
    id: 'F2.2-T2-02',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments rejects unknown engine names and non-allowlisted bibliography tools',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      assert.equal(parseMagicComments('% !TeX program = unknownengine\n').program, '');
      assert.equal(parseMagicComments('% !TeX program = python3\n').program, '');
      assert.equal(parseMagicComments('% !BIB program = makeindex\n').bibProgram, '');
      assert.equal(parseMagicComments('% !BIB program = pdflatex\n').bibProgram, '');
    }
  },
  {
    id: 'F2.2-T2-03',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments stops at first non-blank non-% content line while tolerating leading BOM, blanks, and regular comments',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const afterDoc = '\\documentclass{article}\n% !TeX program = lualatex\n% !BIB program = biber\n';
      const rAfter = parseMagicComments(afterDoc);
      assert.equal(rAfter.program, '');
      assert.equal(rAfter.bibProgram, '');

      const withBomAndComments = '\uFEFF\n% regular file header comment\n\n% !TeX program = xelatex\n\\documentclass{article}\n';
      const rBefore = parseMagicComments(withBomAndComments);
      assert.equal(rBefore.program, 'xelatex');
    }
  },
  {
    id: 'F2.2-T2-04',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments enforces maxLines boundary (line 41 ignored under default maxLines=40, parsed under maxLines=45)',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const header40 = Array.from({ length: 40 }, (_, i) => `% comment line ${i + 1}`).join('\n');
      const src = `${header40}\n% !TeX program = lualatex\n\\documentclass{article}\n`;

      assert.equal(parseMagicComments(src).program, '', 'Line 41 must be ignored under default maxLines=40');
      assert.equal(parseMagicComments(src, { maxLines: 45 }).program, 'lualatex', 'Line 41 must parse when maxLines=45');
    }
  },
  {
    id: 'F2.2-T2-05',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'resolveMagicRootChain handles self-cycle, 2-cycle, 3-cycle, and 7-hop depth cap without hanging',
    run: async () => {
      const { resolveMagicRootChain } = loadOptionalModule('electron/lib/magic-comments.js');
      await withTempDir('texora-e2e-f22-cycle-', async (dir) => {
        // Self-cycle
        const selfFile = path.join(dir, 'self.tex');
        await fsp.writeFile(selfFile, '% !TeX root = self.tex\n');
        const rSelf = await resolveMagicRootChain(selfFile, async (f) => fsp.readFile(f, 'utf8'), 5);
        assert.equal(typeof rSelf, 'string');

        // 2-cycle: a -> b -> a
        const a = path.join(dir, 'a.tex');
        const b = path.join(dir, 'b.tex');
        await fsp.writeFile(a, '% !TeX root = b.tex\n');
        await fsp.writeFile(b, '% !TeX root = a.tex\n');
        const r2 = await resolveMagicRootChain(a, async (f) => fsp.readFile(f, 'utf8'), 5);
        assert.ok(r2 === b || r2 === a, `2-cycle should terminate cleanly, got ${r2}`);

        // 3-cycle: c1 -> c2 -> c3 -> c1
        const c1 = path.join(dir, 'c1.tex');
        const c2 = path.join(dir, 'c2.tex');
        const c3 = path.join(dir, 'c3.tex');
        await fsp.writeFile(c1, '% !TeX root = c2.tex\n');
        await fsp.writeFile(c2, '% !TeX root = c3.tex\n');
        await fsp.writeFile(c3, '% !TeX root = c1.tex\n');
        const r3 = await resolveMagicRootChain(c1, async (f) => fsp.readFile(f, 'utf8'), 5);
        assert.ok([c1, c2, c3].includes(r3), `3-cycle should terminate cleanly, got ${r3}`);

        // 7-hop linear chain capped at maxDepth = 5
        for (let i = 1; i <= 7; i++) {
          const content = i < 7 ? `% !TeX root = f${i + 1}.tex\n` : '\\documentclass{article}\n';
          await fsp.writeFile(path.join(dir, `f${i}.tex`), content);
        }
        const rCap = await resolveMagicRootChain(path.join(dir, 'f1.tex'), async (f) => fsp.readFile(f, 'utf8'), 5);
        assert.equal(rCap, path.join(dir, 'f6.tex'), 'maxDepth=5 from f1 should stop after 5 hops at f6.tex');
      });
    }
  },
  {
    id: 'F2.2-T2-06',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'resolveMagicRoot returns "" for non-existent file or directory target and resolveOpenTarget falls back gracefully',
    run: async () => {
      const { resolveMagicRoot } = loadOptionalModule('electron/lib/magic-comments.js');
      await withTempDir('texora-e2e-f22-badtarget-', async (dir) => {
        const subDir = path.join(dir, 'chapters');
        const ch = path.join(subDir, 'ch1.tex');
        await fsp.mkdir(subDir, { recursive: true });
        await fsp.writeFile(ch, '% !TeX root = ../does-not-exist.tex\n\\section{Orphan}\n');

        assert.equal(resolveMagicRoot(ch, '../does-not-exist.tex'), '');
        assert.equal(resolveMagicRoot(ch, '.'), '');
        assert.equal(resolveMagicRoot(ch, '../chapters'), '');

        const opened = await resolveOpenTarget(ch);
        assert.equal(opened.kind, 'source');
        assert.equal(opened.file, ch);
        assert.ok(!opened.rootFile || !fs.statSync(opened.rootFile).isDirectory(), 'rootFile must never be a directory');
      });
    }
  },

  // =========================================================================
  // F2.11 — Boundary / Edge / Negative (7 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.11-T2-01',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'isBinaryBuffer distinguishes UTF-16LE/BE (false despite NULs) from real PNG/PDF/ELF binaries (true)',
    run: async () => {
      const { isBinaryBuffer } = loadOptionalModule('electron/lib/encoding.js');
      assert.equal(isBinaryBuffer(UTF16LE_BOM, 'doc.tex'), false, 'UTF-16LE with BOM must NOT be treated as binary');
      assert.equal(isBinaryBuffer(UTF16BE_BOM, 'doc.tex'), false, 'UTF-16BE with BOM must NOT be treated as binary');
      assert.equal(isBinaryBuffer(BINARY_PNG, 'fig.png'), true, 'PNG buffer must be detected as binary');
      assert.equal(isBinaryBuffer(BINARY_PDF, 'out.pdf'), true, 'PDF buffer must be detected as binary');
      assert.equal(isBinaryBuffer(BINARY_ELF, 'a.bin'), true, 'ELF buffer with NULs must be detected as binary');

      const ws = await createTestWorkspace({
        files: {
          'fig.png': BINARY_PNG,
          'u16.tex': UTF16LE_BOM
        }
      });
      let project = null;
      try {
        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        await project.open(ws.projectDir);
        const pngRes = await project.read('fig.png');
        assert.equal(pngRes.binary, true);
        assert.equal(pngRes.size, BINARY_PNG.length);
        const u16Res = await project.read('u16.tex');
        assert.ok(!u16Res.binary);
        assert.equal(u16Res.encoding, 'utf-16le');
        assert.equal(u16Res.text, '\\doc 中文');
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.11-T2-02',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Empty 0-byte buffer and pure ASCII file decode cleanly to utf-8 without throwing',
    run: async () => {
      const { detectAndDecode, isBinaryBuffer } = loadOptionalModule('electron/lib/encoding.js');
      assert.equal(isBinaryBuffer(Buffer.alloc(0), 'empty.tex'), false);
      const empty = detectAndDecode(Buffer.alloc(0));
      assert.equal(empty.text, '');
      assert.equal(empty.encoding, 'utf-8');
      assert.equal(empty.bom, false);

      const ascii = detectAndDecode(Buffer.from('\\documentclass{article}\n', 'ascii'));
      assert.equal(ascii.encoding, 'utf-8');
      assert.equal(ascii.text, '\\documentclass{article}\n');
    }
  },
  {
    id: 'F2.11-T2-03',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'encodeText reports unencodableCount >= 3 when encoding emoji and CJK to windows-1252 without crashing',
    run: async () => {
      const { encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const res = encodeText('hello 🚀 你好', 'windows-1252');
      assert.equal(res.encoding, 'windows-1252');
      assert.ok(Buffer.isBuffer(res.buffer));
      assert.ok(res.unencodableCount >= 3, `Expected unencodableCount >= 3, got ${res.unencodableCount}`);
    }
  },
  {
    id: 'F2.11-T2-04',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'GB18030 4-byte supplementary plane character (U+20000) decodes accurately and BMP GB18030 round-trips losslessly',
    run: async () => {
      const { detectAndDecode, encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const dec = detectAndDecode(GB18030_EXT, { hintEncoding: 'gb18030' });
      assert.equal(dec.encoding, 'gb18030');
      assert.equal(dec.text, '生僻字𠀀€');

      const bmp = encodeText('生僻字€', 'gb18030');
      assert.equal(bmp.unencodableCount, 0);
      assert.equal(detectAndDecode(bmp.buffer, { hintEncoding: 'gb18030' }).text, '生僻字€');

      // Re-encoding supplementary-plane char must never crash and must preserve surrounding characters
      const extRe = encodeText('生僻字𠀀€', 'gb18030');
      const extDec = detectAndDecode(extRe.buffer, { hintEncoding: 'gb18030' }).text;
      assert.ok(extDec.startsWith('生僻字') && extDec.endsWith('€'), `Surrounding GB18030 chars must survive: ${extDec}`);
    }
  },
  {
    id: 'F2.11-T2-05',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Corrupt byte sequences with explicit hintEncoding and unknown normalizeEncoding labels degrade gracefully',
    run: async () => {
      const { detectAndDecode, normalizeEncoding } = loadOptionalModule('electron/lib/encoding.js');
      assert.equal(normalizeEncoding('nonsense-charset-999'), '');
      assert.equal(normalizeEncoding(''), '');
      assert.equal(normalizeEncoding(null), '');

      const corrupt = Buffer.from([0x80, 0x81, 0x82, 0xfe, 0xff]);
      const res = detectAndDecode(corrupt, { hintEncoding: 'utf-8' });
      assert.equal(typeof res.text, 'string');
      assert.equal(res.encoding, 'utf-8');
    }
  },
  {
    id: 'F2.11-T2-06',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Mixed CRLF/LF and single-line files report accurate eol without crashing',
    run: async () => {
      const { detectAndDecode } = loadOptionalModule('electron/lib/encoding.js');
      assert.equal(detectAndDecode(Buffer.from('a\r\nb\r\nc\n', 'utf8')).eol, 'CRLF');
      assert.equal(detectAndDecode(Buffer.from('a\nb\nc\r\n', 'utf8')).eol, 'LF');
      assert.equal(detectAndDecode(Buffer.from('single line no newline', 'utf8')).eol, 'LF');
    }
  },
  {
    id: 'F2.11-T2-07',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Large >80KB file with ASCII prefix and GBK Chinese near offset 80,000 is detected as gb18030 and decoded completely',
    run: async () => {
      const { detectAndDecode, encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const asciiPrefix = ('% ' + 'x'.repeat(77) + '\n').repeat(1020); // ~81.6 KB ASCII
      const tailZh = '这是位于文件末尾八万字节之后的中文内容测试。\n';
      const fullBuf = Buffer.concat([
        Buffer.from(asciiPrefix, 'ascii'),
        encodeText(tailZh, 'gb18030').buffer
      ]);
      assert.ok(fullBuf.length > 80000, 'Fixture must exceed 80KB');

      const dec = detectAndDecode(fullBuf, { defaultLocale: 'zh-CN' });
      assert.equal(dec.encoding, 'gb18030');
      assert.ok(dec.text.endsWith(tailZh), 'Decoded large GBK file must preserve Chinese text past 80KB offset');
    }
  },

  // =========================================================================
  // F2.12 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.12-T2-01',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'detectRootFile decodes GBK-encoded % !TeX root to non-ASCII Chinese root filename over a decoy documentclass',
    run: async () => {
      const { encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const gbkRoot = encodeText(
        '% 中文博士论文主文件，采用 GBK 编码保存。\n\\documentclass{ctexbook}\n\\begin{document}\n第一章 引言与背景介绍\n\\end{document}\n',
        'gb18030'
      ).buffer;
      const gbkChapter = encodeText(
        '% !TeX root = ../中文论文.tex\n% 第一章正文内容，使用简体中文 GBK 编码\n\\chapter{绪论}\n本文研究排版系统的兼容性问题。\n',
        'gb18030'
      ).buffer;
      const ws = await createTestWorkspace({
        files: {
          // Decoy wins under naive UTF-8 decoding (which corrupts GBK bytes in % !TeX root
          // to U+FFFD and breaks resolution to ../中文论文.tex).
          'a-notes.tex': '\\documentclass{article}\n\\begin{document}\\input{chapters/ch1}\\end{document}\n',
          '中文论文.tex': gbkRoot,
          'chapters/ch1.tex': gbkChapter
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        const project = new ProjectService(store, ws.userDataDir);
        const detected = await project.detectRootFile(ws.projectDir);
        assert.equal(path.basename(detected), '中文论文.tex');
        assert.equal(detected, path.join(ws.projectDir, '中文论文.tex'));
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T2-02',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'build.autoDetectRoot === false prevents scanning and returns existing rootFile or ""',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n'
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        store.set('build.autoDetectRoot', false);
        const project = new ProjectService(store, ws.userDataDir);
        assert.equal(await project.detectRootFile(ws.projectDir), '');
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T2-03',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'Projects with ONLY subfiles or zero .tex files degrade deterministically without crashing',
    run: async () => {
      const wsSubOnly = await createTestWorkspace({
        files: {
          'only_sub.tex': '\\documentclass[../missing.tex]{subfiles}\n\\begin{document}Sub\\end{document}\n'
        }
      });
      const wsEmpty = await createTestWorkspace({
        files: {
          'README.md': '# No tex files here\n'
        }
      });
      try {
        const p1 = new ProjectService(new Store(wsSubOnly.userDataDir), wsSubOnly.userDataDir);
        assert.equal(await p1.detectRootFile(wsSubOnly.projectDir), path.join(wsSubOnly.projectDir, 'only_sub.tex'));

        const p2 = new ProjectService(new Store(wsEmpty.userDataDir), wsEmpty.userDataDir);
        assert.equal(await p2.detectRootFile(wsEmpty.projectDir), '');
      } finally {
        await wsSubOnly.dispose();
        await wsEmpty.dispose();
      }
    }
  },
  {
    id: 'F2.12-T2-04',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'Stale/deleted persisted root in project.rootFiles is ignored and real root is re-detected',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'actual.tex': '\\documentclass{article}\n\\begin{document}Real\\end{document}\n'
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        const key = projectRootKey(ws.projectDir);
        store.set(`project.rootFiles.${key}`, path.join(ws.projectDir, 'deleted-old-root.tex'));

        const project = new ProjectService(store, ws.userDataDir);
        const detected = await project.detectRootFile(ws.projectDir);
        assert.equal(detected, path.join(ws.projectDir, 'actual.tex'));
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T2-05',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'resolveOpenTarget ignores decoy main.tex with commented \\documentclass and resolves real parent via \\include/subfiles',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '% \\documentclass{article}\n% decoy commented out\n',
          'dissertation.tex': '\\documentclass{book}\n% 100\\% real root\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{Intro}\n',
          'chapters/ch2.tex': '\\documentclass[../dissertation.tex]{subfiles}\n\\begin{document}Ch2\\end{document}\n'
        }
      });
      try {
        const diss = path.join(ws.projectDir, 'dissertation.tex');
        const r1 = await resolveOpenTarget(path.join(ws.projectDir, 'chapters', 'ch1.tex'));
        assert.equal(r1.rootFile, diss);
        const r2 = await resolveOpenTarget(path.join(ws.projectDir, 'chapters', 'ch2.tex'));
        assert.equal(r2.rootFile, diss);
      } finally {
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // F2.13 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.13-T2-01',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'resolvePackageForFile falls back to lowercase stem when tlmgr search fails or returns empty',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { searchFail: true, packageMap: {} }
      });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();

        const resolved = await tex.resolvePackageForFile('MyPkg.sty');
        assert.equal(resolved, 'mypkg');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T2-02',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'resolvePackageForFile and installPackage reject path traversal, CLI flags, and shell metacharacters with ZERO spawns',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        store.set('build.autoInstallMissing', 'auto');
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        tc.clearTrace();

        const badInputs = ['../evil.sty', 'a/b.sty', 'a\\b.sty', 'foo;rm -rf /', '--help', '-v', '', 'pkg..name.sty'];
        for (const bad of badInputs) {
          assert.equal(await tex.resolvePackageForFile(bad), '', `resolvePackageForFile must reject "${bad}"`);
          const res = await tex.installPackage(bad);
          assert.equal(res.ok, false, `installPackage must reject "${bad}"`);
        }
        assert.equal(tc.readTrace().length, 0, 'Rejected inputs must NEVER spawn tlmgr/mpm');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T2-03',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'build.autoInstallMissing === "never" blocks installPackage without spawning tlmgr/mpm',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        store.set('build.autoInstallMissing', 'never');
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        tc.clearTrace();

        const res = await tex.installPackage('geometry.sty');
        assert.equal(res.ok, false);
        assert.equal(tc.readTrace().length, 0, 'installPackage must not spawn tlmgr when autoInstallMissing === "never"');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T2-04',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'Distro isolation invariant: TeX Live never borrows rogue mpm from PATH and MiKTeX never borrows rogue tlmgr',
    run: async () => {
      const restore = saveEnv();
      const tlNoMgr = createFakeToolchain({
        preset: 'texlive-full',
        exclude: ['tlmgr']
      });
      const rogueMpm = createFakeToolchain({
        tools: ['mpm'],
        dirName: 'rogue-mpm'
      });
      const mikNoMgr = createFakeToolchain({
        preset: 'miktex-full',
        exclude: ['mpm']
      });
      const rogueTlmgr = createFakeToolchain({
        tools: ['tlmgr'],
        dirName: 'rogue-tlmgr'
      });
      const ws1 = await createTestWorkspace();
      const ws2 = await createTestWorkspace();
      try {
        // TeX Live without tlmgr, with rogue mpm on PATH
        process.env.PATH = rogueMpm.binDir;
        const s1 = new Store(ws1.userDataDir);
        s1.set('tex.binPath', tlNoMgr.binDir);
        s1.set('build.autoInstallMissing', 'auto');
        const t1 = new TexEnv(s1, ws1.userDataDir);
        t1.detect();
        assert.equal(t1.distro, 'texlive');
        assert.equal(t1.packageManager(), null, 'TeX Live must NEVER borrow rogue mpm from PATH');
        const r1 = await t1.installPackage('foo.sty');
        assert.equal(r1.ok, false);
        assert.equal(rogueMpm.readTrace().length, 0);

        // MiKTeX without mpm, with rogue tlmgr on PATH
        process.env.PATH = rogueTlmgr.binDir;
        const s2 = new Store(ws2.userDataDir);
        s2.set('tex.binPath', mikNoMgr.binDir);
        s2.set('build.autoInstallMissing', 'auto');
        const t2 = new TexEnv(s2, ws2.userDataDir);
        t2.detect();
        assert.equal(t2.distro, 'miktex');
        assert.equal(t2.packageManager(), null, 'MiKTeX must NEVER borrow rogue tlmgr from PATH');
        const r2 = await t2.installPackage('foo.sty');
        assert.equal(r2.ok, false);
        assert.equal(rogueTlmgr.readTrace().length, 0);
      } finally {
        tlNoMgr.dispose();
        rogueMpm.dispose();
        mikNoMgr.dispose();
        rogueTlmgr.dispose();
        await ws1.dispose();
        await ws2.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T2-05',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'INSTALLABLE_TEX_FILE_RE matches all 22 supported TeX file extensions and rejects non-TeX files',
    run: async () => {
      assert.ok(INSTALLABLE_TEX_FILE_RE instanceof RegExp, 'texenv.js must export INSTALLABLE_TEX_FILE_RE');
      const allowedExts = [
        '.sty', '.cls', '.def', '.cfg', '.fd', '.bbx', '.cbx', '.lbx', '.dbx', '.bst',
        '.clo', '.lco', '.dfu', '.enc', '.map', '.tfm', '.vf', '.pfb', '.pfa', '.mf', '.ist', '.lua'
      ];
      for (const ext of allowedExts) {
        assert.ok(INSTALLABLE_TEX_FILE_RE.test(`sample${ext}`), `Must match sample${ext}`);
        assert.ok(INSTALLABLE_TEX_FILE_RE.test(`SAMPLE${ext.toUpperCase()}`), `Must match uppercase ${ext}`);
      }
      const rejected = ['image.png', 'photo.jpg', 'out.pdf', 'main.tex', 'run.exe', 'script.sh', 'notes.txt', ''];
      for (const bad of rejected) {
        assert.ok(!INSTALLABLE_TEX_FILE_RE.test(bad), `Must NOT match non-installable file "${bad}"`);
      }
    }
  },

  // =========================================================================
  // F2.14 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F2.14-T2-01',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Empty tex.texinputs / bibinputs / bstinputs / extraPath (with unset env) do NOT pollute tex.env',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        delete process.env.TEXINPUTS;
        delete process.env.BIBINPUTS;
        delete process.env.BSTINPUTS;

        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();

        assert.equal(tex.env.TEXINPUTS, undefined, 'Empty tex.texinputs must leave TEXINPUTS undefined');
        assert.equal(tex.env.BIBINPUTS, undefined, 'Empty tex.bibinputs must leave BIBINPUTS undefined');
        assert.equal(tex.env.BSTINPUTS, undefined, 'Empty tex.bstinputs must leave BSTINPUTS undefined');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T2-02',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'User tex.texinputs with recursive // suffix and trailing delimiter normalizes cleanly without double delimiters',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        delete process.env.TEXINPUTS;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        store.set('tex.texinputs', `/custom/styles//${path.delimiter}`);

        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.equal(tex.env.TEXINPUTS, `/custom/styles//${path.delimiter}`);
        assert.ok(!tex.env.TEXINPUTS.endsWith(path.delimiter + path.delimiter), 'Must not double-append trailing delimiter');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T2-03',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Multi-entry tex.extraPath with non-existent directories and a valid spaced directory discovers tools without crashing',
    run: async () => {
      const restore = saveEnv();
      const mainTc = createFakeToolchain({ preset: 'texlive-full', exclude: ['perl'] });
      const spacedTc = createFakeToolchain({ tools: ['perl'], dirName: 'my extra bin' });
      const ws = await createTestWorkspace();
      try {
        process.env.PATH = mainTc.binDir;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', mainTc.binDir);
        store.set('tex.extraPath', `/nonexistent/dir/xyz${path.delimiter}${spacedTc.binDir}`);

        const tex = new TexEnv(store, ws.userDataDir);
        const info = tex.detect();
        assert.equal(info.tools.perl, path.join(spacedTc.binDir, 'perl'));
      } finally {
        mainTc.dispose();
        spacedTc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T2-04',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Invariant (test-143-diagnostics): latexmk-only bin directory yields texHealth(tex.info()).canCompile === false',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'latexmk-only' });
      const ws = await createTestWorkspace();
      try {
        process.env.PATH = tc.binDir;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir, { candidateDirs: () => [] });
        const info = tex.detect();

        const { texHealth } = await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'js', 'tex-health.js')).href);
        const health = texHealth(info);
        assert.equal(info.engines.latexmk, true);
        assert.equal(health.canCompile, false, 'latexmk alone without any TeX engine MUST yield canCompile === false');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T2-05',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Switching tex.binPath across distros (texlive -> miktex) updates distro, env.PATH, and invalidates stale package cache',
    run: async () => {
      const restore = saveEnv();
      const tl = createFakeToolchain({
        preset: 'texlive-full',
        config: { installedPackages: ['stale-tl-pkg'] }
      });
      const mik = createFakeToolchain({
        preset: 'miktex-full',
        config: { installedPackages: ['fresh-mik-pkg'] }
      });
      const ws = await createTestWorkspace();
      try {
        process.env.PATH = tl.binDir;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tl.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        const info1 = tex.detect();
        assert.equal(info1.distro, 'texlive');
        assert.equal(tex.packageManager()?.name, 'tlmgr');

        // Populate TeX Live package cache via public API and confirm warm cache hit
        const tlPkgs = await tex.packages();
        assert.ok(tlPkgs.includes('stale-tl-pkg'), `Expected TeX Live packages to contain stale-tl-pkg, got ${JSON.stringify(tlPkgs)}`);
        assert.ok(!tlPkgs.includes('fresh-mik-pkg'), 'TeX Live packages must not contain MiKTeX-only package');
        assert.equal(
          findInvocations(tl.readTrace(), 'tlmgr').filter((c) => c.argv[0] === 'info').length,
          1,
          'Initial tex.packages() on TeX Live should query tlmgr info once'
        );
        const tlPkgsCached = await tex.packages();
        assert.deepEqual(tlPkgsCached, tlPkgs);
        assert.equal(
          findInvocations(tl.readTrace(), 'tlmgr').filter((c) => c.argv[0] === 'info').length,
          1,
          'Repeated tex.packages() before distro switch should hit cache'
        );
        const ver1 = await tex.version();
        assert.match(ver1, /TeX Live/i, `Expected TeX Live version before switch, got ${JSON.stringify(ver1)}`);

        // Switch to MiKTeX
        store.set('tex.binPath', mik.binDir);
        process.env.PATH = mik.binDir;
        const info2 = tex.detect();
        assert.equal(info2.distro, 'miktex');
        assert.equal(info2.binDir, mik.binDir);
        assert.equal(info2.version, '', 'info().version must be empty after distro switch');
        assert.ok(tex.env.PATH.startsWith(mik.binDir), 'tex.env.PATH must update to new MiKTeX binDir');
        assert.equal(tex.packageManager()?.name, 'mpm', 'packageManager() must switch to mpm for MiKTeX');

        // Public tex.packages() must invalidate stale TeX Live cache and query mpm --list
        const mikPkgs = await tex.packages();
        assert.ok(mikPkgs.includes('fresh-mik-pkg'), `Expected refreshed MiKTeX packages to include fresh-mik-pkg, got ${JSON.stringify(mikPkgs)}`);
        assert.ok(!mikPkgs.includes('stale-tl-pkg'), `Stale TeX Live package leaked across distro switch: ${JSON.stringify(mikPkgs)}`);
        const mpmListCalls = findInvocations(mik.readTrace(), 'mpm').filter((c) => c.argv.includes('--list'));
        assert.equal(mpmListCalls.length, 1, 'Distro switch must invalidate cache and trigger mpm --list');

        const ver2 = await tex.version();
        assert.match(ver2, /MiKTeX/i, `Expected MiKTeX version after switch, got ${JSON.stringify(ver2)}`);

        // Verify persisted on-disk cache was updated (fresh TexEnv instance sees MiKTeX cache, not stale TeX Live cache)
        const texReloaded = new TexEnv(store, ws.userDataDir);
        const infoReloaded = texReloaded.detect();
        assert.equal(infoReloaded.distro, 'miktex');
        const reloadedPkgs = await texReloaded.packages();
        assert.deepEqual(reloadedPkgs, mikPkgs, 'Reloaded TexEnv must serve freshly persisted MiKTeX cache');
        assert.equal(
          findInvocations(mik.readTrace(), 'mpm').filter((c) => c.argv.includes('--list')).length,
          1,
          'Reloaded TexEnv should reuse freshly persisted MiKTeX cache without re-spawning mpm'
        );
      } finally {
        tl.dispose();
        mik.dispose();
        await ws.dispose();
        restore();
      }
    }
  }
];

module.exports = {
  tier: 2,
  suite: 'part2-foundation',
  tests
};
