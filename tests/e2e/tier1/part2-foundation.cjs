'use strict';
/**
 * TeXora E2E Suite — Tier 1 (Happy Path): Part 2 Foundation Services
 *
 * Covers 33 happy-path tests across 6 foundation features:
 * - F2.1  (5 tests): Fix autoSelectEngine false switches & assets.tex/assets.styles split
 * - F2.2  (6 tests): TeXstudio Magic Comments (magic-comments.js, open-target.js, fsops.js)
 * - F2.11 (7 tests): Non-UTF-8 file encoding support (encoding.js, fsops.js, search.js, history.js, open-target.js)
 * - F2.12 (5 tests): Root file detection & multi-standalone foundation (fsops.js, open-target.js, store.js)
 * - F2.13 (5 tests): MiKTeX auto-install policy & broad missing-file package resolution (texenv.js, store.js, fake tlmgr/mpm)
 * - F2.14 (5 tests): TeX distro discovery & environment variables (texenv.js, store.js, captureLoginShellEnv)
 *
 * Strictly opaque-box: public module APIs, real temp filesystems, real executable fake TeX shims.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const { createFakeToolchain } = require('../harness/toolchain');
const {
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
const { searchProject, replaceProject } = loadModule('electron/lib/search.js');
const { History } = loadModule('electron/lib/history.js');
const { TexEnv, captureLoginShellEnv } = loadModule('electron/lib/texenv.js');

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

// Verified byte fixtures (Node v22 WHATWG TextDecoder verified)
const BYTES = {
  UTF8_PLAIN: Buffer.from('5c646f63756d656e74636c6173737b61727469636c657d0ae4b8ade69687e6b58be8af950a', 'hex'),
  UTF8_BOM: Buffer.from('efbbbf5c646f63756d656e74636c6173737b61727469636c657d0ae4b8ade696870a', 'hex'),
  UTF16LE_BOM: Buffer.from('fffe5c0064006f00630020002d4e8765', 'hex'),
  UTF16BE_BOM: Buffer.from('feff005c0064006f006300204e2d6587', 'hex'),
  GBK_SHORT: Buffer.from('d6d0cec4b2e2cad4', 'hex'), // 中文测试
  BIG5_TC: Buffer.from('a4a4a4e5b4fab8d5c163c5e9', 'hex'), // 中文測試繁體
  SJIS_JA: Buffer.from('93fa967b8cea82cc95b68f918dec90ac', 'hex'), // 日本語の文書作成
  EUCJP_JA: Buffer.from('c6fccbdcb8eca4cecab8bdf1baeec0ae', 'hex'), // 日本語の文書作成
  EUCKR_KO: Buffer.from('c7d1b1dbb9aebcadc0dbbcba', 'hex'), // 한글문서작성
  CP1252_UNAMBIG: Buffer.from('636166e9206e61ef76652072e973756de9', 'hex'), // café naïve résumé
  CP1252_QUOTES: Buffer.from('802093636166e99420e4f6fcdf', 'hex') // € “café” äöüß
};

const tests = [
  // =========================================================================
  // F2.1 — Fix autoSelectEngine false switches (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.1-T1-01',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'ProjectService.assets() splits .tex/.ltx into assets.tex and .sty/.cls into assets.styles',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{custom}\n\\begin{document}Hi\\end{document}\n',
          'alt.ltx': '\\section{Alt}\n',
          'custom.cls': '\\ProvidesClass{custom}\n\\ifLuaTeX\\RequirePackage{luatexbase}\\fi\n',
          'macros.sty': '\\ProvidesPackage{macros}\n% 中文宏包注释\n',
          'refs.bib': '@article{k, title={T}}\n',
          'figures/fig.png': Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
        }
      });
      let project = null;
      try {
        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        await project.open(ws.projectDir);
        const assets = await project.assets();

        assert.ok(Array.isArray(assets.tex), 'assets.tex must be an array');
        assert.ok(Array.isArray(assets.styles), 'assets.styles must be an array');
        assert.deepEqual([...assets.tex].sort(), ['alt.ltx', 'main.tex']);
        assert.deepEqual([...assets.styles].sort(), ['custom.cls', 'macros.sty']);
        assert.ok(!assets.tex.includes('custom.cls') && !assets.tex.includes('macros.sty'), 'assets.tex must NOT contain .cls/.sty');
        assert.deepEqual(assets.bib, ['refs.bib']);
        assert.deepEqual(assets.images, ['figures/fig.png']);
        assert.equal(assets.all.length, 6, 'assets.all must include all 6 project files');
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T1-02',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Cross-engine .cls/.sty with \\ifLuaTeX and Chinese comments does NOT mis-switch an English paper away from pdflatex',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{mycls}\n\\usepackage{mystyle}\n\\begin{document}\nHello world in English.\n\\end{document}\n',
          'mycls.cls': '% 中文模板说明\n\\ifLuaTeX\n  \\RequirePackage{luatexbase}\n\\fi\n\\LoadClass{article}\n',
          'mystyle.sty': '% 包含 xeCJK 的注释和条件\n\\ifXeTeX\\RequirePackage{xeCJK}\\fi\n'
        }
      });
      try {
        const engine = await runEngineDetect(ws.projectDir, 'main.tex');
        assert.equal(engine, 'pdflatex', `English doc with cross-engine .cls/.sty must select pdflatex, got ${engine}`);
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T1-03',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Genuine CJK / ctex / fontspec in root or transitively \\input-ed chapter selects xelatex',
    run: async () => {
      const ws1 = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{ctex}\n\\begin{document}\n你好世界\n\\end{document}\n'
        }
      });
      const ws2 = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\n\\input{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\section{Intro}\n这是一段真实中文正文。\n'
        }
      });
      try {
        assert.equal(await runEngineDetect(ws1.projectDir, 'main.tex'), 'xelatex');
        assert.equal(await runEngineDetect(ws2.projectDir, 'main.tex'), 'xelatex');
      } finally {
        await ws1.dispose();
        await ws2.dispose();
      }
    }
  },
  {
    id: 'F2.1-T1-04',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Genuine active luacode / luatexja in .tex selects lualatex',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{luacode}\n\\begin{document}\n\\directlua{tex.print("ok")}\n\\end{document}\n'
        }
      });
      try {
        assert.equal(await runEngineDetect(ws.projectDir, 'main.tex'), 'lualatex');
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.1-T1-05',
    feature: 'F2.1',
    features: ['F2.1'],
    name: 'Magic comment % !TeX program overrides content-based engine heuristic',
    run: async () => {
      const ws1 = await createTestWorkspace({
        files: {
          'main.tex': '% !TeX program = pdflatex\n\\documentclass{article}\n\\begin{document}\n中文内容但用户指定 pdflatex\n\\end{document}\n'
        }
      });
      const ws2 = await createTestWorkspace({
        files: {
          'main.tex': '% !TeX TS-program = lualatex\n\\documentclass{article}\n\\begin{document}\nPlain English text.\n\\end{document}\n'
        }
      });
      try {
        assert.equal(await runEngineDetect(ws1.projectDir, 'main.tex'), 'pdflatex');
        assert.equal(await runEngineDetect(ws2.projectDir, 'main.tex'), 'lualatex');
      } finally {
        await ws1.dispose();
        await ws2.dispose();
      }
    }
  },

  // =========================================================================
  // F2.2 — TeXstudio Magic Comments (6 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.2-T1-01',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments parses core TeX & BIB keys case-insensitively',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const src = [
        '% !TEX program = XeLaTeX',
        '%!BIB program = bibtex',
        '%  !tex root = ../main.tex',
        '% !TeX encoding = GBK',
        '% !TeX spellcheck = en_US',
        '\\documentclass{article}'
      ].join('\n');
      const parsed = parseMagicComments(src);
      assert.equal(parsed.program, 'xelatex');
      assert.equal(parsed.bibProgram, 'bibtex');
      assert.equal(parsed.root, '../main.tex');
      assert.equal(parsed.encoding, 'gb18030');
      assert.equal(parsed.spellcheck, 'en_US');
      assert.ok(parsed.raw && typeof parsed.raw === 'object', 'raw map must be present');
    }
  },
  {
    id: 'F2.2-T1-02',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments recognizes TeXShop and TeXstudio key variants',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const p1 = parseMagicComments('% !TeX TS-program = lualatex\n% !BIB TS-program = biber\n% !TeX TS-root = master.tex\n');
      assert.equal(p1.program, 'lualatex');
      assert.equal(p1.bibProgram, 'biber');
      assert.equal(p1.root, 'master.tex');

      const p2 = parseMagicComments('% !TeX txs-program:compile = txs:///pdflatex\n% !TeX txs-program:bibliography = txs:///bibtex\n');
      assert.equal(p2.program, 'pdflatex');
      assert.equal(p2.bibProgram, 'bibtex');

      const p3 = parseMagicComments('% !TeX bib = bibtex8\n');
      assert.equal(p3.bibProgram, 'bibtex8');
    }
  },
  {
    id: 'F2.2-T1-03',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'parseMagicComments normalizes engine aliases, quotes, txs:/// prefix, and .exe suffix',
    run: async () => {
      const { parseMagicComments } = loadOptionalModule('electron/lib/magic-comments.js');
      const cases = [
        ['% !TeX program = pdftex', 'pdflatex'],
        ['% !TeX program = xetex', 'xelatex'],
        ['% !TeX program = luatex', 'lualatex'],
        ['% !TeX program = xelatex-dev', 'xelatex'],
        ['% !TeX program = "latex+dvips+ps2pdf"', 'latex-dvips'],
        ["% !TeX program = 'dvipdfmx'", 'latex-dvipdfmx'],
        ['% !TeX program = TXS:///XeLaTeX.EXE', 'xelatex'],
        ['% !TeX program = platex', 'platex'],
        ['% !TeX program = uplatex', 'uplatex']
      ];
      for (const [line, expected] of cases) {
        assert.equal(parseMagicComments(line).program, expected, `Failed alias mapping for "${line}"`);
      }
    }
  },
  {
    id: 'F2.2-T1-04',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'resolveMagicRoot handles exact paths, omitted .tex extension, and quoted paths with spaces',
    run: async () => {
      const { resolveMagicRoot } = loadOptionalModule('electron/lib/magic-comments.js');
      await withTempDir('texora-e2e-f22-', async (dir) => {
        const mainTex = path.join(dir, 'main.tex');
        const spacedTex = path.join(dir, 'My Paper', 'thesis.tex');
        const ch1 = path.join(dir, 'chapters', 'ch1.tex');
        await fsp.mkdir(path.dirname(spacedTex), { recursive: true });
        await fsp.mkdir(path.dirname(ch1), { recursive: true });
        await fsp.writeFile(mainTex, '\\documentclass{article}\n');
        await fsp.writeFile(spacedTex, '\\documentclass{book}\n');
        await fsp.writeFile(ch1, '\\section{1}\n');

        assert.equal(resolveMagicRoot(ch1, '../main'), mainTex);
        assert.equal(resolveMagicRoot(ch1, '"../main.tex"'), mainTex);
        assert.equal(resolveMagicRoot(ch1, '"../My Paper/thesis"'), spacedTex);
      });
    }
  },
  {
    id: 'F2.2-T1-05',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'resolveMagicRootChain resolves multi-hop root chains cleanly',
    run: async () => {
      const { resolveMagicRootChain } = loadOptionalModule('electron/lib/magic-comments.js');
      await withTempDir('texora-e2e-f22-chain-', async (dir) => {
        const mainTex = path.join(dir, 'main.tex');
        const ch1 = path.join(dir, 'chapters', 'ch1.tex');
        const sec1 = path.join(dir, 'chapters', 'parts', 'sec1.tex');
        await fsp.mkdir(path.dirname(sec1), { recursive: true });
        await fsp.writeFile(mainTex, '\\documentclass{book}\n\\begin{document}\\end{document}\n');
        await fsp.writeFile(ch1, '% !TeX root = ../main.tex\n\\chapter{One}\n');
        await fsp.writeFile(sec1, '% !TeX root = ../ch1\n\\section{Sub}\n');

        const resolved = await resolveMagicRootChain(sec1, async (f) => fsp.readFile(f, 'utf8'), 5);
        assert.equal(resolved, mainTex);
      });
    }
  },
  {
    id: 'F2.2-T1-06',
    feature: 'F2.2',
    features: ['F2.2'],
    name: 'resolveOpenTarget follows chained quoted % !TeX root and ProjectService.read returns parsed magic metadata',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '% !TeX program = xelatex\n% !BIB program = bibtex\n\\documentclass{article}\n\\begin{document}\\end{document}\n',
          'chapters/ch1.tex': '% !TeX root = "../main"\n\\chapter{One}\n',
          'chapters/parts/sec1.tex': '% !TeX root = "../ch1"\n\\section{A}\n'
        }
      });
      let project = null;
      try {
        const mainPath = path.join(ws.projectDir, 'main.tex');
        const sec1Path = path.join(ws.projectDir, 'chapters', 'parts', 'sec1.tex');
        const opened = await resolveOpenTarget(sec1Path);
        assert.equal(opened.kind, 'source');
        assert.equal(opened.root, ws.projectDir);
        assert.equal(opened.rootFile, mainPath);
        assert.equal(opened.file, sec1Path);

        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        await project.open(ws.projectDir);
        const readRes = await project.read(mainPath);
        assert.ok(readRes.magic, 'ProjectService.read() must return parsed magic object for .tex files');
        assert.equal(readRes.magic.program, 'xelatex');
        assert.equal(readRes.magic.bibProgram, 'bibtex');
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // F2.11 — Non-UTF-8 File Encoding Support (7 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.11-T1-01',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'normalizeEncoding maps all supported aliases to canonical WHATWG encoding labels',
    run: async () => {
      const { normalizeEncoding } = loadOptionalModule('electron/lib/encoding.js');
      const pairs = [
        ['utf8', 'utf-8'],
        ['UTF-8', 'utf-8'],
        ['gbk', 'gb18030'],
        ['GB2312', 'gb18030'],
        ['cp936', 'gb18030'],
        ['gb18030', 'gb18030'],
        ['latin1', 'windows-1252'],
        ['ansinew', 'windows-1252'],
        ['cp1252', 'windows-1252'],
        ['windows-1252', 'windows-1252'],
        ['iso-8859-1', 'iso-8859-1'],
        ['big5', 'big5'],
        ['sjis', 'shift_jis'],
        ['Shift_JIS', 'shift_jis'],
        ['euc-jp', 'euc-jp'],
        ['euc-kr', 'euc-kr'],
        ['utf-16le', 'utf-16le'],
        ['utf-16be', 'utf-16be']
      ];
      for (const [input, expected] of pairs) {
        assert.equal(normalizeEncoding(input), expected, `normalizeEncoding("${input}")`);
      }
    }
  },
  {
    id: 'F2.11-T1-02',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'detectAndDecode recognizes UTF-8 BOM, UTF-16LE BOM, UTF-16BE BOM, and CRLF vs LF EOL',
    run: async () => {
      const { detectAndDecode } = loadOptionalModule('electron/lib/encoding.js');
      const u8 = detectAndDecode(BYTES.UTF8_BOM);
      assert.equal(u8.encoding, 'utf-8');
      assert.equal(u8.bom, true);
      assert.equal(u8.eol, 'LF');
      assert.ok(!u8.text.startsWith('\uFEFF'), 'Leading BOM character must be stripped from decoded text');
      assert.equal(u8.text, '\\documentclass{article}\n中文\n');

      const u16le = detectAndDecode(BYTES.UTF16LE_BOM);
      assert.equal(u16le.encoding, 'utf-16le');
      assert.equal(u16le.bom, true);
      assert.equal(u16le.text, '\\doc 中文');

      const u16be = detectAndDecode(BYTES.UTF16BE_BOM);
      assert.equal(u16be.encoding, 'utf-16be');
      assert.equal(u16be.bom, true);
      assert.equal(u16be.text, '\\doc 中文');

      const crlf = detectAndDecode(Buffer.from('line1\r\nline2\r\n', 'utf8'));
      assert.equal(crlf.eol, 'CRLF');
    }
  },
  {
    id: 'F2.11-T1-03',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'ASCII header hints (% !TeX encoding, inputenc, CJK*) accurately decode GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252',
    run: async () => {
      const { detectAndDecode } = loadOptionalModule('electron/lib/encoding.js');
      const cases = [
        ['% !TeX encoding = GBK\n', BYTES.GBK_SHORT, 'gb18030', '中文测试'],
        ['% !TeX encoding = Big5\n', BYTES.BIG5_TC, 'big5', '中文測試繁體'],
        ['% !TeX encoding = Shift_JIS\n', BYTES.SJIS_JA, 'shift_jis', '日本語の文書作成'],
        ['% !TeX encoding = EUC-JP\n', BYTES.EUCJP_JA, 'euc-jp', '日本語の文書作成'],
        ['% !TeX encoding = EUC-KR\n', BYTES.EUCKR_KO, 'euc-kr', '한글문서작성'],
        ['\\usepackage[latin1]{inputenc}\n', BYTES.CP1252_QUOTES, 'windows-1252', '€ “café” äöüß'],
        ['\\begin{CJK*}{GBK}{song}\n', BYTES.GBK_SHORT, 'gb18030', '中文测试']
      ];
      for (const [header, payload, expectedEnc, expectedText] of cases) {
        const buf = Buffer.concat([Buffer.from(header, 'ascii'), payload]);
        const dec = detectAndDecode(buf);
        assert.equal(dec.encoding, expectedEnc, `Header "${header.trim()}" expected ${expectedEnc}, got ${dec.encoding}`);
        assert.equal(dec.text, header + expectedText);
      }
    }
  },
  {
    id: 'F2.11-T1-04',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Unhinted detectAndDecode accurately identifies UTF-8, unambiguous Windows-1252, and GB18030 documents',
    run: async () => {
      const { detectAndDecode, encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const u8 = detectAndDecode(BYTES.UTF8_PLAIN);
      assert.equal(u8.encoding, 'utf-8');
      assert.equal(u8.bom, false);
      assert.equal(u8.text, '\\documentclass{article}\n中文测试\n');

      const cp1252 = detectAndDecode(BYTES.CP1252_UNAMBIG);
      assert.equal(cp1252.encoding, 'windows-1252');
      assert.equal(cp1252.text, 'café naïve résumé');

      const gbkDocText = '\\documentclass{article}\n\\begin{document}\n这是一篇中文科技论文，包含章节标题、公式说明与参考文献。\n\\end{document}\n';
      const gbkEncoded = encodeText(gbkDocText, 'gb18030');
      const gbkDec = detectAndDecode(gbkEncoded.buffer, { defaultLocale: 'zh-CN' });
      assert.equal(gbkDec.encoding, 'gb18030');
      assert.equal(gbkDec.text, gbkDocText);
    }
  },
  {
    id: 'F2.11-T1-05',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Lossless round-trip via ProjectService.read/write preserves GB18030, UTF-8 BOM, UTF-16LE BOM, and Windows-1252 bytes on disk',
    run: async () => {
      const { detectAndDecode } = loadOptionalModule('electron/lib/encoding.js');
      const gbkBuf = Buffer.concat([Buffer.from('% !TeX encoding = GBK\n\\documentclass{article}\n', 'ascii'), BYTES.GBK_SHORT, Buffer.from('\n', 'ascii')]);
      const ws = await createTestWorkspace({
        files: {
          'gbk.tex': gbkBuf,
          'utf8bom.tex': BYTES.UTF8_BOM,
          'utf16le.tex': BYTES.UTF16LE_BOM,
          'latin.tex': BYTES.CP1252_UNAMBIG
        }
      });
      let project = null;
      try {
        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        await project.open(ws.projectDir);

        // 1. GBK round-trip
        const rGbk = await project.read('gbk.tex');
        assert.equal(rGbk.encoding, 'gb18030');
        assert.ok(rGbk.text.includes('中文测试'));
        const nextGbk = rGbk.text.replace('中文测试', '中文编辑');
        const wGbk = await project.write('gbk.tex', nextGbk);
        assert.equal(wGbk.encoding, 'gb18030');
        const diskGbk = await fsp.readFile(path.join(ws.projectDir, 'gbk.tex'));
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(diskGbk), 'Disk bytes must stay non-UTF-8 GB18030');
        assert.equal(detectAndDecode(diskGbk).text, nextGbk);

        // 2. UTF-8 BOM preserved
        const rBom = await project.read('utf8bom.tex');
        assert.equal(rBom.bom, true);
        await project.write('utf8bom.tex', rBom.text + '% edit\n');
        const diskBom = await fsp.readFile(path.join(ws.projectDir, 'utf8bom.tex'));
        assert.deepEqual(Array.from(diskBom.subarray(0, 3)), [0xef, 0xbb, 0xbf]);

        // 3. UTF-16LE BOM preserved
        const r16 = await project.read('utf16le.tex');
        assert.equal(r16.encoding, 'utf-16le');
        await project.write('utf16le.tex', r16.text + '!');
        const disk16 = await fsp.readFile(path.join(ws.projectDir, 'utf16le.tex'));
        assert.deepEqual(Array.from(disk16.subarray(0, 2)), [0xff, 0xfe]);
        assert.equal(detectAndDecode(disk16).text, '\\doc 中文!');

        // 4. Windows-1252 preserved
        const rLat = await project.read('latin.tex');
        assert.equal(rLat.encoding, 'windows-1252');
        await project.write('latin.tex', 'café résumé');
        const diskLat = await fsp.readFile(path.join(ws.projectDir, 'latin.tex'));
        assert.equal(detectAndDecode(diskLat).encoding, 'windows-1252');
        assert.equal(detectAndDecode(diskLat).text, 'café résumé');
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.11-T1-06',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Explicit encoding override on ProjectService.read and explicit conversion on ProjectService.write',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'big5.tex': BYTES.BIG5_TC,
          'convert.tex': Buffer.concat([Buffer.from('% !TeX encoding = GBK\n', 'ascii'), BYTES.GBK_SHORT])
        }
      });
      let project = null;
      try {
        const store = new Store(ws.userDataDir);
        project = new ProjectService(store, ws.userDataDir);
        await project.open(ws.projectDir);

        const rBig5 = await project.read('big5.tex', { encoding: 'big5' });
        assert.equal(rBig5.encoding, 'big5');
        assert.equal(rBig5.text, '中文測試繁體');

        const rConv = await project.read('convert.tex');
        assert.equal(rConv.encoding, 'gb18030');
        const wUtf8 = await project.write('convert.tex', rConv.text, { encoding: 'utf-8', bom: false });
        assert.equal(wUtf8.encoding, 'utf-8');
        const raw = await fsp.readFile(path.join(ws.projectDir, 'convert.tex'));
        assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(raw), '% !TeX encoding = GBK\n中文测试');
      } finally {
        try { project?.close(); } catch {}
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.11-T1-07',
    feature: 'F2.11',
    features: ['F2.11'],
    name: 'Cross-service encoding fidelity across searchProject, replaceProject, History.restore, and resolveOpenTarget',
    run: async () => {
      const { detectAndDecode, encodeText } = loadOptionalModule('electron/lib/encoding.js');
      const mainText = '\\documentclass{article}\n\\begin{document}\n\\input{chapters/ch1}\n\\end{document}\n';
      const ch1Text = '% !TeX root = ../main.tex\n% !TeX encoding = GBK\n\\section{中文测试}\n正文内容。\n';
      const ch1Buf = encodeText(ch1Text, 'gb18030').buffer;
      const ws = await createTestWorkspace({
        files: {
          'main.tex': mainText,
          'chapters/ch1.tex': ch1Buf
        }
      });
      try {
        const ch1Path = path.join(ws.projectDir, 'chapters', 'ch1.tex');
        const mainPath = path.join(ws.projectDir, 'main.tex');

        // 1. resolveOpenTarget on GBK file with % !TeX root
        const opened = await resolveOpenTarget(ch1Path);
        assert.equal(opened.rootFile, mainPath);

        // 2. searchProject finds Chinese query inside GBK file
        const searchRes = await searchProject(ws.projectDir, { query: '中文测试', defaultLocale: 'zh-CN' });
        assert.equal(searchRes.ok, true);
        assert.ok(searchRes.matches.some((m) => m.rel === 'chapters/ch1.tex'), 'searchProject must match inside GBK file');

        // 3. History snapshot before replace, then replaceProject preserves GB18030
        const hist = new History(ws.projectDir, path.join(ws.userDataDir, 'history'));
        hist.setRoot(ws.projectDir, 14);
        const snapId = hist.snapshot(ch1Path, ch1Text, 'initial');
        assert.ok(snapId, 'History.snapshot must return snapshot id');

        const repRes = await replaceProject(ws.projectDir, {
          query: '中文测试',
          replacement: '编码验证',
          defaultLocale: 'zh-CN'
        });
        assert.equal(repRes.replacements, 1);
        const afterReplaceBytes = await fsp.readFile(ch1Path);
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(afterReplaceBytes), 'replaceProject must keep GB18030 on disk');
        assert.ok(detectAndDecode(afterReplaceBytes).text.includes('编码验证'));

        // 4. History.restore restores original content while preserving GB18030 encoding on disk
        const restored = await hist.restore(snapId);
        assert.equal(restored.ok, true);
        assert.equal(restored.encoding, 'gb18030');
        const afterRestoreBytes = await fsp.readFile(ch1Path);
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(afterRestoreBytes), 'History.restore must keep GB18030 on disk');
        assert.equal(detectAndDecode(afterRestoreBytes).text, ch1Text);
      } finally {
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // F2.12 — Root File Detection & Multi-Standalone Foundation (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.12-T1-01',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'detectRootFile prioritizes preferred root filenames and shallowest-first ranking',
    run: async () => {
      const ws1 = await createTestWorkspace({
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}Main\\end{document}\n',
          'chapters/thesis.tex': '\\documentclass{book}\n\\begin{document}Deep\\end{document}\n'
        }
      });
      const ws2 = await createTestWorkspace({
        files: {
          'a/b/deep.tex': '\\documentclass{article}\n\\begin{document}Deep\\end{document}\n',
          'custom-entry.tex': '\\documentclass{article}\n\\begin{document}Shallow\\end{document}\n'
        }
      });
      try {
        const s1 = new Store(ws1.userDataDir);
        const p1 = new ProjectService(s1, ws1.userDataDir);
        assert.equal(await p1.detectRootFile(ws1.projectDir), path.join(ws1.projectDir, 'main.tex'));

        const s2 = new Store(ws2.userDataDir);
        const p2 = new ProjectService(s2, ws2.userDataDir);
        assert.equal(await p2.detectRootFile(ws2.projectDir), path.join(ws2.projectDir, 'custom-entry.tex'));
      } finally {
        await ws1.dispose();
        await ws2.dispose();
      }
    }
  },
  {
    id: 'F2.12-T1-02',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'detectRootFile follows % !TeX root directives when opening a folder',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          // Decoy beats z-entry.tex on both alphabetical order ('a' < 'z') and \input count
          // so ONLY genuine % !TeX root parsing can select z-entry.tex.
          'a-notes.tex': '\\documentclass{article}\n\\begin{document}\\input{chapters/ch1}\\end{document}\n',
          'z-entry.tex': '\\documentclass{book}\n\\begin{document}Custom Entry\\end{document}\n',
          'chapters/ch1.tex': '% !TeX root = ../z-entry.tex\n\\chapter{One}\n'
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        const project = new ProjectService(store, ws.userDataDir);
        const detected = await project.detectRootFile(ws.projectDir);
        assert.equal(detected, path.join(ws.projectDir, 'z-entry.tex'));
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T1-03',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'detectRootFile ignores commented-out \\documentclass and rejects \\documentclass[...]{subfiles}',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': '% \\documentclass{article}\n% This is just notes\n',
          'paper.tex': '\\documentclass[z-real.tex]{subfiles}\n\\begin{document}Sub\\end{document}\n',
          'z-real.tex': '\\documentclass{book}\n\\begin{document}Real root\\end{document}\n'
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        const project = new ProjectService(store, ws.userDataDir);
        const detected = await project.detectRootFile(ws.projectDir);
        assert.equal(detected, path.join(ws.projectDir, 'z-real.tex'));
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T1-04',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'detectRootFile reads 64KB window to detect \\documentclass beyond 4KB of leading license/preamble comments',
    run: async () => {
      const commentBanner = '% ' + 'A'.repeat(78) + '\n';
      const leading10KB = commentBanner.repeat(140); // ~11.3 KB > 4 KB
      const ws = await createTestWorkspace({
        files: {
          // Non-preferred filename sorting after 'a-fragment.tex' so pre-M2's preferred-name
          // full-file fast path is bypassed and the 64KB scan window is genuinely exercised.
          'a-fragment.tex': '\\section{Just a fragment}\n',
          'z-dissertation.tex': leading10KB + '\\documentclass{report}\n\\begin{document}Body\\end{document}\n'
        }
      });
      try {
        const store = new Store(ws.userDataDir);
        const project = new ProjectService(store, ws.userDataDir);
        const detected = await project.detectRootFile(ws.projectDir);
        assert.equal(detected, path.join(ws.projectDir, 'z-dissertation.tex'));
      } finally {
        await ws.dispose();
      }
    }
  },
  {
    id: 'F2.12-T1-05',
    feature: 'F2.12',
    features: ['F2.12'],
    name: 'build.compileTarget defaults to "auto" and SHA-1 keyed project.rootFiles avoids prefix collisions',
    run: async () => {
      await withTempDir('texora-e2e-f212-sha1-', async (base) => {
        const userData = path.join(base, 'userdata');
        const projA = path.join(base, 'same-prefix-project-A');
        const projB = path.join(base, 'same-prefix-project-B');
        await fsp.mkdir(projA, { recursive: true });
        await fsp.mkdir(projB, { recursive: true });
        const rootA = path.join(projA, 'entryA.tex');
        const rootB = path.join(projB, 'entryB.tex');
        await fsp.writeFile(rootA, '\\documentclass{article}\n\\begin{document}A\\end{document}\n');
        await fsp.writeFile(rootB, '\\documentclass{article}\n\\begin{document}B\\end{document}\n');
        await fsp.writeFile(path.join(projA, 'main.tex'), '\\documentclass{article}\n\\begin{document}MainA\\end{document}\n');
        await fsp.writeFile(path.join(projB, 'main.tex'), '\\documentclass{article}\n\\begin{document}MainB\\end{document}\n');

        const store = new Store(userData);
        assert.equal(store.get('build.compileTarget'), 'auto');

        const keyA = projectRootKey(projA);
        const keyB = projectRootKey(projB);
        assert.equal(keyA.length, 40, 'SHA-1 project root key must be 40 hex chars');
        assert.notEqual(keyA, keyB, 'Projects sharing long directory prefixes must produce distinct SHA-1 keys');

        store.set(`project.rootFiles.${keyA}`, rootA);
        store.set(`project.rootFiles.${keyB}`, rootB);

        const project = new ProjectService(store, userData);
        assert.equal(await project.detectRootFile(projA), rootA);
        assert.equal(await project.detectRootFile(projB), rootB);
      });
    }
  },

  // =========================================================================
  // F2.13 — MiKTeX Auto-Install Policy & Missing-File Package Resolution (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.13-T1-01',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'Default build.miktexAutoInstall="always" sets MIKTEX_AUTOINSTALL="1" (never "2") even when autoInstallMissing="ask"',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'miktex-full' });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        assert.equal(store.get('build.miktexAutoInstall'), 'always');
        assert.equal(store.get('build.autoInstallMissing'), 'ask');
        store.set('tex.binPath', tc.binDir);

        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.equal(tex.distro, 'miktex');
        assert.equal(tex.env.MIKTEX_AUTOINSTALL, '1');
        assert.notEqual(tex.env.MIKTEX_AUTOINSTALL, '2');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T1-02',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'build.miktexAutoInstall policy matrix (always/follow/never) updates live via tex.refreshEnv()',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'miktex-full' });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();

        const matrix = [
          ['always', 'ask', '1'],
          ['always', 'never', '1'],
          ['never', 'auto', '0'],
          ['follow', 'auto', '1'],
          ['follow', 'ask', '0'],
          ['follow', 'never', '0']
        ];
        for (const [miktexPolicy, autoMissing, expected] of matrix) {
          store.set('build.miktexAutoInstall', miktexPolicy);
          store.set('build.autoInstallMissing', autoMissing);
          tex.refreshEnv();
          assert.equal(
            tex.env.MIKTEX_AUTOINSTALL,
            expected,
            `Policy (${miktexPolicy}, ${autoMissing}) expected MIKTEX_AUTOINSTALL="${expected}", got "${tex.env.MIKTEX_AUTOINSTALL}"`
          );
        }
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T1-03',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'resolvePackageForFile resolves .cls filename via real executable fake tlmgr search --global --file',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { packageMap: { 'IEEEtran.cls': 'ieeetran', 'foo.cls': 'foobar' } }
      });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.equal(tex.distro, 'texlive');

        const pkg = await tex.resolvePackageForFile('foo.cls');
        assert.equal(pkg, 'foobar');
        const tlmgrCalls = findInvocations(tc.readTrace(), 'tlmgr');
        assert.ok(
          tlmgrCalls.some((c) => c.argv.includes('search') && c.argv.includes('--file')),
          `Expected tlmgr search --file invocation, got ${JSON.stringify(tlmgrCalls)}`
        );
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T1-04',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'resolvePackageForFile resolves .tfm and .bbx filenames via real executable fake mpm --find-package',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({
        preset: 'miktex-full',
        config: { packageMap: { 'myfont.tfm': 'myfontpkg', 'apa.bbx': 'biblatex-apa' } }
      });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.equal(tex.distro, 'miktex');

        assert.equal(await tex.resolvePackageForFile('myfont.tfm'), 'myfontpkg');
        assert.equal(await tex.resolvePackageForFile('apa.bbx'), 'biblatex-apa');
        const mpmCalls = findInvocations(tc.readTrace(), 'mpm');
        assert.ok(mpmCalls.length >= 2, 'Expected at least 2 mpm --find-package calls');
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.13-T1-05',
    feature: 'F2.13',
    features: ['F2.13'],
    name: 'installPackage accepts broad TeX filename (.cls), resolves package via manager, installs it, and invalidates package cache',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { packageMap: { 'IEEEtran.cls': 'ieeetran' } }
      });
      const ws = await createTestWorkspace();
      try {
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        store.set('build.autoInstallMissing', 'auto');
        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();

        // 1. Populate package cache via public API and confirm ieeetran is initially absent
        const beforePkgs = await tex.packages();
        assert.ok(beforePkgs.includes('amsmath'), `Expected baseline packages to include amsmath, got ${JSON.stringify(beforePkgs)}`);
        assert.ok(!beforePkgs.includes('ieeetran'), `Expected ieeetran to be absent before install, got ${JSON.stringify(beforePkgs)}`);
        const infoCallsAfterWarm = findInvocations(tc.readTrace(), 'tlmgr').filter((c) => c.argv[0] === 'info');
        assert.equal(infoCallsAfterWarm.length, 1, 'Initial tex.packages() must invoke tlmgr info once');

        // 2. Verify cache is genuinely warm (second public call serves cached list without spawning tlmgr)
        const cachedPkgs = await tex.packages();
        assert.deepEqual(cachedPkgs, beforePkgs);
        assert.equal(
          findInvocations(tc.readTrace(), 'tlmgr').filter((c) => c.argv[0] === 'info').length,
          1,
          'Cached tex.packages() must not re-spawn tlmgr info prior to installPackage()'
        );

        // 3. Install via filename (.cls) through public API
        const res = await tex.installPackage('IEEEtran.cls');
        assert.equal(res.ok, true, `installPackage failed: ${JSON.stringify(res)}`);
        assert.equal(res.package, 'ieeetran');
        assert.ok(tc.getConfig().installedPackages.includes('ieeetran'), 'tlmgr install must persist installed package');

        // 4. Public tex.packages() (without force=true) must reflect cache invalidation and re-query tlmgr info
        const afterPkgs = await tex.packages();
        assert.ok(afterPkgs.includes('ieeetran'), `Expected ieeetran in refreshed packages after install, got ${JSON.stringify(afterPkgs)}`);
        const infoCallsAfterInstall = findInvocations(tc.readTrace(), 'tlmgr').filter((c) => c.argv[0] === 'info');
        assert.equal(
          infoCallsAfterInstall.length,
          2,
          'installPackage() must invalidate package cache so subsequent tex.packages() re-queries tlmgr info'
        );
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },

  // =========================================================================
  // F2.14 — TeX Distro Discovery & Environment Variables (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F2.14-T1-01',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'TexEnv.detect() and info() expose engines.latex and extended DVI/Bib/Index/Glossary/Perl tools',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        process.env.PATH = tc.binDir;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        const tex = new TexEnv(store, ws.userDataDir);
        const info = tex.detect();

        assert.equal(info.distro, 'texlive');
        assert.equal(info.engines.xelatex, true);
        assert.equal(info.engines.pdflatex, true);
        assert.equal(info.engines.lualatex, true);
        assert.equal(info.engines.latex, true);

        const expectedTools = [
          'dvips', 'ps2pdf', 'dvipdfmx', 'makeindex', 'makeglossaries',
          'makeglossariesLite', 'xindy', 'perl', 'bibtex8', 'platex', 'uplatex', 'upbibtex', 'pbibtex'
        ];
        for (const k of expectedTools) {
          assert.ok(info.tools[k], `info.tools.${k} must be populated; got ${JSON.stringify(info.tools[k])}`);
        }
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T1-02',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'tex.extraPath is merged into tex.env.PATH and used to discover external helper tools (perl, ps2pdf)',
    run: async () => {
      const restore = saveEnv();
      const mainTc = createFakeToolchain({
        preset: 'texlive-full',
        exclude: ['perl', 'ps2pdf']
      });
      const extraTc = createFakeToolchain({
        tools: ['perl', 'ps2pdf'],
        dirName: 'extra-tools'
      });
      const ws = await createTestWorkspace();
      try {
        process.env.PATH = mainTc.binDir;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', mainTc.binDir);
        store.set('tex.extraPath', extraTc.binDir);

        const tex = new TexEnv(store, ws.userDataDir);
        const info = tex.detect();
        assert.ok(tex.env.PATH.includes(extraTc.binDir), 'tex.env.PATH must contain tex.extraPath');
        assert.equal(info.tools.perl, path.join(extraTc.binDir, 'perl'));
        assert.equal(info.tools.ps2pdf, path.join(extraTc.binDir, 'ps2pdf'));
      } finally {
        mainTc.dispose();
        extraTc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T1-03',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Custom tex.texinputs, tex.bibinputs, and tex.bstinputs preserve mandatory trailing path.delimiter',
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
        store.set('tex.texinputs', '/custom/tex//');
        store.set('tex.bibinputs', '/custom/bib');
        store.set('tex.bstinputs', '/custom/bst');

        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.equal(tex.env.TEXINPUTS, `/custom/tex//${path.delimiter}`);
        assert.equal(tex.env.BIBINPUTS, `/custom/bib${path.delimiter}`);
        assert.equal(tex.env.BSTINPUTS, `/custom/bst${path.delimiter}`);
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T1-04',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'Configured tex.texinputs merges with inherited process.env.TEXINPUTS while keeping trailing path.delimiter',
    run: async () => {
      const restore = saveEnv();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      const ws = await createTestWorkspace();
      try {
        process.env.TEXINPUTS = `/env/tex${path.delimiter}`;
        const store = new Store(ws.userDataDir);
        store.set('tex.binPath', tc.binDir);
        store.set('tex.texinputs', '/user/tex');

        const tex = new TexEnv(store, ws.userDataDir);
        tex.detect();
        assert.ok(tex.env.TEXINPUTS.includes('/user/tex'), 'TEXINPUTS must include user path');
        assert.ok(tex.env.TEXINPUTS.includes('/env/tex'), 'TEXINPUTS must keep inherited env path');
        assert.ok(tex.env.TEXINPUTS.endsWith(path.delimiter), 'TEXINPUTS must end with trailing path.delimiter');
        assert.ok(
          tex.env.TEXINPUTS.indexOf('/user/tex') < tex.env.TEXINPUTS.indexOf('/env/tex'),
          'Configured tex.texinputs should precede inherited TEXINPUTS'
        );
      } finally {
        tc.dispose();
        await ws.dispose();
        restore();
      }
    }
  },
  {
    id: 'F2.14-T1-05',
    feature: 'F2.14',
    features: ['F2.14'],
    name: 'captureLoginShellEnv() executes safely on POSIX with bounded timeout and returns env object',
    run: async () => {
      assert.equal(typeof captureLoginShellEnv, 'function', 'texenv.js must export captureLoginShellEnv');
      const captured = captureLoginShellEnv({ timeout: 2500 });
      assert.ok(captured && typeof captured === 'object' && !Array.isArray(captured), 'captureLoginShellEnv must return an object');
      if (process.platform !== 'win32') {
        assert.ok(
          typeof captured.PATH === 'string' && captured.PATH.length > 0,
          `Expected non-empty PATH from POSIX login shell capture, got ${JSON.stringify(captured)}`
        );
      }
      // Also verify Windows platform guard returns empty object safely
      assert.deepEqual(captureLoginShellEnv({ platform: 'win32' }), {});
    }
  }
];

module.exports = {
  tier: 1,
  suite: 'part2-foundation',
  tests
};
