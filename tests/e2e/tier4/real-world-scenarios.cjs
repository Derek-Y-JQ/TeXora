'use strict';
/**
 * TeXora E2E Tier 4 — Real-World Application Scenarios (T4-01 .. T4-14)
 *
 * Faithfully implements all 14 end-to-end user workflows defined in TEST_INFRA.md §4,
 * strictly via public module APIs, real filesystems, and real executable fake TeX shims.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const { createFakeToolchain } = require('../harness/toolchain');
const {
  REPO_ROOT,
  createTestWorkspace,
  createHeadlessCompilerEnv,
  loadOptionalEsmOrCjs,
  runEngineDetect,
  loadModule
} = require('../harness/workspace');
const {
  assertValidPdf,
  findInvocations,
  assertArgBeforeDoc,
  assertNoTempConsoleLogs,
  waitForCondition
} = require('../harness/assertions');

const SAMPLE_BIB = `@article{k1,
  author = {Leslie Lamport},
  title = {LaTeX: A Document Preparation System},
  journal = {Addison-Wesley},
  year = {1994}
}
`;

function walkFiles(dir, predicate, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, predicate, acc);
    } else if (!predicate || predicate(full, ent.name)) {
      acc.push(full);
    }
  }
  return acc;
}

async function waitForFmtFiles(dir, minCount = 1, timeoutMs = 6000) {
  return waitForCondition(
    () => {
      if (!fs.existsSync(dir)) return null;
      const hits = fs
        .readdirSync(dir)
        .filter((f) => /^texora-fmt-[a-z]+-[0-9a-f]+\.fmt$/i.test(f))
        .map((f) => path.join(dir, f));
      return hits.length >= minCount ? hits : null;
    },
    { timeoutMs, intervalMs: 60, label: `>=${minCount} .fmt file(s) in ${dir}` }
  );
}

function extractPlaceholders(str) {
  const matches = String(str || '').match(/\{\d+\}/g) || [];
  return matches.sort();
}

const tests = [
  // =========================================================================
  // T4-01: Chinese University PhD Thesis (THUThesis/USTCThesis style)
  // =========================================================================
  {
    id: 'T4-01',
    feature: 'F2.1',
    features: ['F2.1', 'F2.2', 'F2.4', 'F2.6', 'F2.7', 'F2.9', 'F2.12'],
    name: 'Chinese University PhD Thesis (THUThesis style in Chinese path with cross-engine .cls, \\include, % !TeX root, bibtex warning, makeindex + nomencl)',
    timeoutMs: 45000,
    run: async () => {
      const ws = await createTestWorkspace({
        projectSubdir: '清华大学学位论文',
        files: {
          'thuthesis.cls': [
            '% 清华大学学位论文跨引擎模板',
            '\\NeedsTeXFormat{LaTeX2e}',
            '\\ProvidesClass{thuthesis}',
            '\\ifLuaTeX\\RequirePackage{luatexbase}\\fi',
            '\\LoadClass{book}'
          ].join('\n') + '\n',
          'thesis.tex': [
            '% !TeX program = xelatex',
            '% !BIB program = bibtex',
            '\\documentclass{thuthesis}',
            '\\usepackage{makeidx}',
            '\\usepackage{nomencl}',
            '\\makeindex',
            '\\makenomenclature',
            '\\begin{document}',
            '\\include{chapters/ch1_intro}',
            '\\include{chapters/ch2_method}',
            '\\bibliographystyle{plain}',
            '\\bibliography{ref/refs}',
            '\\printindex',
            '\\printnomenclature',
            '\\end{document}'
          ].join('\n') + '\n',
          'chapters/ch1_intro.tex': [
            '% !TeX root = ../thesis.tex',
            '\\chapter{绪论}',
            '研究背景与文献综述 \\cite{k1}，索引 \\index{TeXora}。'
          ].join('\n') + '\n',
          'chapters/ch2_method.tex': [
            '% !TeX root = ../thesis.tex',
            '\\chapter{方法}',
            '符号说明 \\nomenclature{$c$}{光速}。'
          ].join('\n') + '\n',
          'ref/refs.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: {
          nonAsciiErrorMode: 'putenv',
          bibtexExitCode: 1,
          rerunOnceAfterBib: true
        }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.bibliography': 'auto',
            'build.pdfInRoot': true
          }
        });

        // Step 1: assets() must keep thuthesis.cls in styles, NOT tex
        const assets = await env.project.assets();
        assert.ok(assets.styles.includes('thuthesis.cls'), 'thuthesis.cls must be in assets.styles');
        assert.ok(!assets.tex.includes('thuthesis.cls'), 'thuthesis.cls must NOT be in assets.tex');

        // Step 2: Engine detection must NOT be tricked into lualatex by \ifLuaTeX in .cls
        const thesisPath = path.join(ws.projectDir, 'thesis.tex');
        const detectedEngine = await runEngineDetect({
          rootFile: thesisPath,
          projectDir: ws.projectDir,
          project: env.project
        });
        assert.equal(detectedEngine, 'xelatex', `Expected xelatex (not lualatex), got ${detectedEngine}`);

        // Step 3: Trigger build from chapters/ch1_intro.tex -> resolves thesis.tex via % !TeX root
        const ch1Path = path.join(ws.projectDir, 'chapters', 'ch1_intro.tex');
        const res = await env.compiler.build({ file: ch1Path });
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected thesis build ok, got: ${JSON.stringify(res)}`);
        assert.equal(path.resolve(res.rootFile), path.resolve(thesisPath), 'Must resolve root to thesis.tex');
        assert.equal(res.cacheFallback, true, 'Expected ASCII fallback cache for Chinese project path');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `Fallback cache must be pure ASCII: ${res.cacheDirectory}`);
        assert.ok(
          fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch1_intro.aux')),
          'Expected chapters/ch1_intro.aux mirrored in ASCII fallback cache'
        );
        assert.ok(findInvocations(trace, 'xelatex').length >= 2, 'Expected xelatex passes');
        assert.equal(findInvocations(trace, 'lualatex').length, 0, 'lualatex must NOT be invoked');

        const bibCalls = findInvocations(trace, 'bibtex');
        assert.ok(bibCalls.length >= 1, 'Expected bibtex invocation');
        assert.equal(path.resolve(bibCalls[0].cwd), path.resolve(ws.projectDir), 'bibtex cwd must be project root');
        assert.equal(bibCalls[0].env.openout_any, 'a', 'bibtex must receive openout_any=a');

        const idxCalls = findInvocations(trace, 'makeindex');
        assert.ok(idxCalls.length >= 2, `Expected makeindex for both .idx and nomencl.ist .nlo, got ${idxCalls.length}`);
        assert.ok(
          idxCalls.some((c) => c.argv.includes('nomencl.ist')),
          `Expected makeindex -s nomencl.ist invocation, got: ${JSON.stringify(idxCalls.map((c) => c.argv))}`
        );

        assertValidPdf(res.pdf, 'T4-01 cache thesis.pdf');
        assertValidPdf(path.join(ws.projectDir, 'thesis.pdf'), 'T4-01 root thesis.pdf');
        assertNoTempConsoleLogs(res.cacheDirectory, 'T4-01 temp log cleanup');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-02: IEEE/ACM Conference Paper (biblatex + .latexmkrc on MiKTeX without Perl + mpm auto-install)
  // =========================================================================
  {
    id: 'T4-02',
    feature: 'F2.8',
    features: ['F2.7', 'F2.8', 'F2.10', 'F2.13', 'F2.14'],
    name: 'IEEE/ACM Conference Paper with biblatex + .latexmkrc on MiKTeX without Perl + missing IEEEtran.cls mpm auto-install',
    timeoutMs: 45000,
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          '.latexmkrc': '$pdf_mode = 1;\n$bibtex_use = 2;\n',
          'main.tex': [
            '\\documentclass[conference]{IEEEtran}',
            '\\usepackage[backend=biber]{biblatex}',
            '\\addbibresource{bib/ieee.bib}',
            '\\begin{document}',
            'Conference paper citing \\cite{k1}.',
            '\\printbibliography',
            '\\end{document}'
          ].join('\n') + '\n',
          'bib/ieee.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({
        preset: 'miktex-no-perl',
        config: {
          latexmkPerlMissing: true,
          missingFiles: ['IEEEtran.cls'],
          packageMap: { 'IEEEtran.cls': 'ieeetran' },
          fileLineErrorStyle: true
        }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          isolatePath: true,
          settingsPatch: {
            'build.engine': 'xelatex',
            'build.recipe': 'auto',
            'build.bibliography': 'auto',
            'build.autoInstallMissing': 'auto',
            'build.miktexAutoInstall': 'always'
          }
        });

        assert.equal(env.tex.distro, 'miktex');

        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected IEEE conference paper build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-02 IEEE paper PDF');

        const pdfCalls = findInvocations(trace, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(pdfCalls.length >= 2, 'Expected pdflatex (per .latexmkrc $pdf_mode = 1) initial failure + retried build');
        assert.notEqual(pdfCalls[0].exitCode, 0, 'Initial pdflatex must fail on missing IEEEtran.cls');
        assert.equal(pdfCalls[pdfCalls.length - 1].exitCode, 0, 'Retried pdflatex must succeed after auto-install');
        assert.equal(pdfCalls[0].env.MIKTEX_AUTOINSTALL, '1', 'MIKTEX_AUTOINSTALL must be 1');
        assert.ok(findInvocations(trace, 'biber').length >= 1, 'Expected biber invocation for biblatex');
        const mpmCalls = findInvocations(trace, 'mpm');
        assert.ok(
          mpmCalls.some((c) => c.argv.some((a) => a.startsWith('--find-package'))),
          `Expected mpm --find-package lookup for IEEEtran.cls, got: ${JSON.stringify(mpmCalls.map((c) => c.argv))}`
        );
        assert.ok(
          mpmCalls.some((c) => (c.argv.includes('--install') && c.argv.includes('ieeetran')) || c.argv.includes('--install=ieeetran')),
          `Expected mpm --install ieeetran invocation, got: ${JSON.stringify(mpmCalls.map((c) => c.argv))}`
        );
        assert.ok(
          Array.isArray(tc.getConfig().installedPackages) && tc.getConfig().installedPackages.includes('ieeetran'),
          `Expected ieeetran in fake toolchain installedPackages, got: ${JSON.stringify(tc.getConfig().installedPackages)}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-03: Legacy PSTricks / EPS Physics Paper (latex -> dvips -> ps2pdf + bibtex)
  // =========================================================================
  {
    id: 'T4-03',
    feature: 'F2.3',
    features: ['F2.2', 'F2.3', 'F2.7'],
    name: 'Legacy PSTricks / EPS Physics Paper (% !TeX program = latex+dvips+ps2pdf + bibtex)',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'paper.tex': [
            '% !TeX program = latex+dvips+ps2pdf',
            '\\documentclass{revtex4-2}',
            '\\usepackage{pstricks}',
            '\\begin{document}',
            'EPS figure and citation \\cite{k1}.',
            '\\bibliographystyle{apsrev4-2}',
            '\\bibliography{physics}',
            '\\end{document}'
          ].join('\n') + '\n',
          'physics.bib': SAMPLE_BIB,
          'fig1.eps': '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 100\n%%EOF\n'
        }
      });
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'xelatex',
            'build.bibliography': 'auto',
            'build.pdfInRoot': true
          }
        });

        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected PSTricks build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-03 cache paper.pdf');
        assertValidPdf(path.join(ws.projectDir, 'paper.pdf'), 'T4-03 root paper.pdf');
        assert.equal(findInvocations(trace, 'xelatex').length, 0, 'xelatex must NEVER run');
        assert.ok(findInvocations(trace, 'latex').length >= 2, 'Expected latex passes');
        assert.ok(findInvocations(trace, 'bibtex').length >= 1, 'Expected bibtex invocation');
        assert.ok(findInvocations(trace, 'dvips').length >= 1, 'Expected dvips invocation');
        assert.ok(findInvocations(trace, /^(ps2pdf|gs)$/).length >= 1, 'Expected ps2pdf or gs invocation');

        // Verify ordering: last latex < dvips < ps2pdf/gs
        const lastLatexSeq = findInvocations(trace, 'latex').slice(-1)[0].seq;
        const dvipsSeq = findInvocations(trace, 'dvips')[0].seq;
        const ps2pdfSeq = findInvocations(trace, /^(ps2pdf|gs)$/)[0].seq;
        assert.ok(lastLatexSeq < dvipsSeq && dvipsSeq < ps2pdfSeq, 'Pipeline order must be latex -> dvips -> ps2pdf');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-04: Japanese Academic Paper (uplatex + upbibtex + dvipdfmx in Shift-JIS)
  // =========================================================================
  {
    id: 'T4-04',
    feature: 'F2.11',
    features: ['F2.2', 'F2.3', 'F2.7', 'F2.11'],
    name: 'Japanese Academic Paper (uplatex + upbibtex + dvipdfmx in Shift-JIS with lossless read/edit/save/compile)',
    run: async () => {
      // Verified raw Shift-JIS bytes: 93fa967b8cea82cc95b68f918dec90ac === '日本語の文書作成'
      const sjisBuf = Buffer.concat([
        Buffer.from(
          '% !TeX encoding = Shift_JIS\n' +
          '% !TeX program = uplatex\n' +
          '% !BIB program = upbibtex\n' +
          '\\documentclass{ujarticle}\n' +
          '\\begin{document}\n' +
          '\\section{',
          'ascii'
        ),
        Buffer.from('93fa967b8cea82cc95b68f918dec90ac', 'hex'),
        Buffer.from('}\nRef \\cite{k1}.\n\\bibliographystyle{jplain}\n\\bibliography{refs}\n\\end{document}\n', 'ascii')
      ]);

      const ws = await createTestWorkspace({
        files: {
          'ronbun.tex': sjisBuf,
          'refs.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({ preset: 'japanese-ptex' });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'auto' }
        });

        const ronbunPath = path.join(ws.projectDir, 'ronbun.tex');
        const readRes = await env.project.read(ronbunPath);
        assert.equal(readRes.encoding, 'shift_jis', `Expected shift_jis encoding, got ${readRes.encoding}`);
        assert.ok(readRes.text.includes('日本語の文書作成'), 'Decoded Shift-JIS Japanese text must match');
        assert.equal(readRes.magic?.program, 'uplatex');
        assert.equal(readRes.magic?.bibProgram, 'upbibtex');

        // Edit and save preserving Shift-JIS bytes on disk
        const edited = readRes.text.replace('日本語の文書作成', '日本語の文書作成改訂');
        await env.project.write(ronbunPath, edited);

        const rawDisk = fs.readFileSync(ronbunPath);
        assert.throws(
          () => new TextDecoder('utf-8', { fatal: true }).decode(rawDisk),
          'Saved Shift-JIS file must NOT silently become UTF-8'
        );
        const redecoded = new TextDecoder('shift_jis', { fatal: true }).decode(rawDisk);
        assert.ok(redecoded.includes('日本語の文書作成改訂'), 'Shift-JIS round-trip text must be preserved losslessly');

        // Compile via uplatex -> upbibtex -> uplatex -> dvipdfmx
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected Japanese uplatex build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-04 ronbun.pdf');
        assert.ok(findInvocations(trace, 'uplatex').length >= 2, 'Expected uplatex invocations');
        assert.ok(findInvocations(trace, 'upbibtex').length >= 1, 'Expected upbibtex invocation');
        assert.ok(findInvocations(trace, 'dvipdfmx').length >= 1, 'Expected dvipdfmx invocation');
        assert.equal(findInvocations(trace, 'pdflatex').length, 0, 'Default pdflatex must NOT run');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-05: CS Paper with minted + svg + extraArgs
  // =========================================================================
  {
    id: 'T4-05',
    feature: 'F2.5',
    features: ['F2.5', 'F2.15', 'F2.16'],
    name: 'CS Paper with minted + svg + extraArgs (untrusted ask -> needsShellEscape -> trust -> -shell-escape before docArg, skips .fmt)',
    run: async () => {
      const { trustShellEscape } = loadModule('electron/lib/code-tools.js');
      const ws = await createTestWorkspace({
        files: {
          'paper.tex': [
            '\\documentclass{article}',
            '\\usepackage{amsmath}',
            '\\usepackage{minted}',
            '\\usepackage{svg}',
            '\\begin{document}',
            '\\begin{minted}{python}',
            'def solve(x): return x * 2',
            '\\end{minted}',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({ preset: 'texlive-full', config: { strictArgOrder: true } });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.shellEscape': 'ask',
            'build.precompilePreamble': true,
            'build.extraArgs': '-recorder --max-print-line=1000'
          }
        });

        // Step 1: Untrusted build must fail safely and flag needsShellEscape
        const res1 = await env.compiler.build();
        const trace1 = tc.readTrace();
        assert.equal(res1.ok, false, 'Untrusted minted paper must fail');
        assert.equal(res1.needsShellEscape, true, 'Expected needsShellEscape === true');
        for (const call of findInvocations(trace1, 'pdflatex')) {
          assert.ok(!call.argv.includes('-shell-escape'), 'Must not inject -shell-escape before trust');
        }

        // Step 2: Grant per-project trust via public API
        trustShellEscape(env.store, ws.projectDir);
        tc.clearTrace();

        // Step 3: Trusted build passes -shell-escape + extraArgs BEFORE paper.tex and skips .fmt
        const res2 = await env.compiler.build();
        await new Promise((r) => setTimeout(r, 150));
        const trace2 = tc.readTrace();

        assert.equal(res2.ok, true, `Trusted minted paper must succeed, got: ${JSON.stringify(res2)}`);
        assertValidPdf(res2.pdf, 'T4-05 paper.pdf');

        const pdfCalls = findInvocations(trace2, 'pdflatex');
        assert.ok(pdfCalls.length >= 1, 'Expected pdflatex calls');
        assert.equal(pdfCalls.filter((c) => c.argv.includes('-ini')).length, 0, 'Must skip -ini .fmt for minted');
        for (const call of pdfCalls) {
          assertArgBeforeDoc(call, '-shell-escape', 'T4-05 -shell-escape');
          assertArgBeforeDoc(call, '-recorder', 'T4-05 -recorder');
          assertArgBeforeDoc(call, '--max-print-line=1000', 'T4-05 --max-print-line=1000');
        }
        assertNoTempConsoleLogs(res2.cacheDirectory, 'T4-05 temp console logs');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-06: Multi-Standalone Course Homework Folder
  // =========================================================================
  {
    id: 'T4-06',
    feature: 'F2.12',
    features: ['F2.1', 'F2.2', 'F2.7', 'F2.12', 'F2.14'],
    name: 'Multi-Standalone Course Homework Folder (hw1/hw2, subfiles, commented \\documentclass, custom TEXINPUTS, compileTarget = active)',
    run: async () => {
      const ws = await createTestWorkspace({
        projectSubdir: 'course_hw',
        files: {
          'common.sty': '% 中文宏包说明\n\\ProvidesPackage{common}\n\\ifLuaTeX\\RequirePackage{luatexbase}\\fi\n',
          'notes.tex': '% \\documentclass{article}\n% Just scratch notes\n',
          'sub/draft.tex': '\\documentclass[../hw1.tex]{subfiles}\n\\begin{document}\nDraft.\n\\end{document}\n',
          'hw1.tex': [
            '\\documentclass{article}',
            '\\usepackage{common}',
            '\\usepackage{coursedefs}',
            '\\begin{document}',
            'Homework 1.',
            '\\end{document}'
          ].join('\n') + '\n',
          'hw2.tex': [
            '% !TeX program = xelatex',
            '\\documentclass{article}',
            '\\usepackage{common}',
            '\\begin{document}',
            'Homework 2 cites \\cite{k1}.',
            '\\bibliographystyle{plain}',
            '\\bibliography{../shared_bib/course}',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });

      const sharedTexDir = path.join(ws.baseDir, 'shared_tex');
      const sharedBibDir = path.join(ws.baseDir, 'shared_bib');
      await fsp.mkdir(sharedTexDir, { recursive: true });
      await fsp.mkdir(sharedBibDir, { recursive: true });
      await fsp.writeFile(path.join(sharedTexDir, 'coursedefs.sty'), '\\ProvidesPackage{coursedefs}\n', 'utf8');
      await fsp.writeFile(path.join(sharedBibDir, 'course.bib'), SAMPLE_BIB, 'utf8');

      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { requireStyleInTexinputs: ['coursedefs.sty'] }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.bibliography': 'auto',
            'build.compileTarget': 'active',
            'build.pdfInRoot': true,
            'tex.texinputs': sharedTexDir
          }
        });

        const hw1Path = path.join(ws.projectDir, 'hw1.tex');
        const hw2Path = path.join(ws.projectDir, 'hw2.tex');
        const notesPath = path.join(ws.projectDir, 'notes.tex');
        const draftPath = path.join(ws.projectDir, 'sub', 'draft.tex');

        // Root detection must ignore commented \documentclass in notes.tex and subfiles in sub/draft.tex
        const detectedRoot = await env.project.detectRootFile(ws.projectDir);
        assert.notEqual(path.resolve(detectedRoot), path.resolve(notesPath), 'Must NOT pick commented notes.tex');
        assert.notEqual(path.resolve(detectedRoot), path.resolve(draftPath), 'Must NOT pick subfiles draft.tex');
        assert.ok(
          [path.resolve(hw1Path), path.resolve(hw2Path)].includes(path.resolve(detectedRoot)),
          `Detected root must be hw1.tex or hw2.tex, got ${detectedRoot}`
        );

        // assets() separates common.sty into styles, and engine-detect keeps hw1 as pdflatex
        const assets = await env.project.assets();
        assert.ok(assets.styles.includes('common.sty'), 'common.sty must be in assets.styles');
        assert.ok(!assets.tex.includes('common.sty'), 'common.sty must NOT be in assets.tex');
        const hw1Engine = await runEngineDetect({ rootFile: hw1Path, projectDir: ws.projectDir, project: env.project });
        assert.equal(hw1Engine, 'pdflatex', `hw1.tex should remain pdflatex, got ${hw1Engine}`);

        // Build hw1.tex (uses external TEXINPUTS coursedefs.sty)
        const res1 = await env.compiler.build({ file: hw1Path });
        assert.equal(res1.ok, true, `hw1.tex build must succeed, got: ${JSON.stringify(res1)}`);
        assert.equal(path.resolve(res1.rootFile), path.resolve(hw1Path));
        assertValidPdf(path.join(ws.projectDir, 'hw1.pdf'), 'T4-06 hw1.pdf');

        // Switch active file to hw2.tex -> compiles via xelatex + bibtex resolving ../shared_bib/course
        tc.clearTrace();
        tc.updateConfig({ requireStyleInTexinputs: [] });
        const res2 = await env.compiler.build({ file: hw2Path });
        const trace2 = tc.readTrace();
        assert.equal(res2.ok, true, `hw2.tex build must succeed, got: ${JSON.stringify(res2)}`);
        assert.equal(path.resolve(res2.rootFile), path.resolve(hw2Path));
        assert.ok(findInvocations(trace2, 'xelatex').length >= 1, 'hw2.tex must use xelatex via magic comment');
        assert.ok(findInvocations(trace2, 'bibtex').length >= 1, 'hw2.tex must run bibtex on ../shared_bib/course');
        assertValidPdf(path.join(ws.projectDir, 'hw2.pdf'), 'T4-06 hw2.pdf');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-07: Complex Textbook (multibib, \include, makeindex, makeglossaries-lite, 5-pass convergence)
  // =========================================================================
  {
    id: 'T4-07',
    feature: 'F2.9',
    features: ['F2.4', 'F2.7', 'F2.9'],
    name: 'Complex Textbook (multibib, \\include, makeindex, makeglossaries no-Perl fallback to makeglossaries-lite, 5-pass convergence)',
    timeoutMs: 45000,
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'book.tex': [
            '\\documentclass{book}',
            '\\usepackage{multibib}',
            '\\usepackage{makeidx}',
            '\\usepackage{glossaries}',
            '\\newcites{sec}{Further Reading}',
            '\\makeindex',
            '\\makeglossaries',
            '\\begin{document}',
            '\\tableofcontents',
            '\\include{ch/ch1}',
            '\\include{ch/ch2}',
            '\\bibliographystyle{plain}',
            '\\bibliography{primary}',
            '\\bibliographystylesec{plain}',
            '\\bibliographysec{secondary}',
            '\\printindex',
            '\\printglossary',
            '\\end{document}'
          ].join('\n') + '\n',
          'ch/ch1.tex': '\\chapter{Foundations}\nCite \\cite{k1} and \\index{TeXora}.\n',
          'ch/ch2.tex': '\\chapter{Advanced}\nMore text.\n',
          'primary.bib': SAMPLE_BIB,
          'secondary.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-no-makeglossaries',
        config: { convergeAfterPass: 5 }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          isolatePath: true,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'auto' }
        });

        assert.equal(env.store.get('build.maxRuns'), 5, 'Default build.maxRuns must be 5');
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected textbook build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-07 book.pdf');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'ch', 'ch1.aux')), 'ch/ch1.aux must be mirrored');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'ch', 'ch2.aux')), 'ch/ch2.aux must be mirrored');

        const bibCalls = findInvocations(trace, 'bibtex');
        const bibTargets = bibCalls.map((c) => String(c.docArg || c.argv.join(' ')));
        assert.ok(bibTargets.some((t) => t.includes('book')), `Expected bibtex on book.aux, got: ${JSON.stringify(bibTargets)}`);
        assert.ok(bibTargets.some((t) => t.includes('sec')), `Expected bibtex on multibib sec.aux, got: ${JSON.stringify(bibTargets)}`);
        assert.ok(findInvocations(trace, 'makeindex').length >= 1, 'Expected makeindex invocation');
        assert.ok(
          findInvocations(trace, 'makeglossaries-lite').length >= 1,
          'Expected fallback to makeglossaries-lite when makeglossaries/Perl absent'
        );
        const texPasses = findInvocations(trace, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.equal(texPasses.length, 5, `Expected 5 pdflatex passes for 5-pass convergence, got ${texPasses.length}`);
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-08: Legacy GBK-Encoded Chinese Project
  // =========================================================================
  {
    id: 'T4-08',
    feature: 'F2.11',
    features: ['F2.11', 'F2.12', 'F2.4'],
    name: 'Legacy GBK-Encoded Chinese Project (open, detect root, decode, edit/save preserving GBK, search/replace, compile, clean)',
    run: async () => {
      const { searchProject, replaceProject } = loadModule('electron/lib/search.js');
      // Verified raw GBK bytes: d6d0cec4b2e2cad4 === '中文测试'
      const gbkWord = Buffer.from('d6d0cec4b2e2cad4', 'hex');
      const mainBuf = Buffer.concat([
        Buffer.from('% !TeX encoding = GBK\n\\documentclass{article}\n\\usepackage{CJK}\n\\begin{document}\n', 'ascii'),
        gbkWord,
        Buffer.from('\n\\include{sections/intro}\n\\end{document}\n', 'ascii')
      ]);
      const introBuf = Buffer.concat([
        Buffer.from('% !TeX encoding = GBK\n\\section{', 'ascii'),
        gbkWord,
        Buffer.from('}\nBody ', 'ascii'),
        gbkWord,
        Buffer.from('\n', 'ascii')
      ]);

      const ws = await createTestWorkspace({
        files: {
          'main.tex': mainBuf,
          'sections/intro.tex': introBuf
        }
      });
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex' }
        });

        const mainPath = path.join(ws.projectDir, 'main.tex');
        const introPath = path.join(ws.projectDir, 'sections', 'intro.tex');

        // 1. Detect root despite GBK bytes
        const detectedRoot = await env.project.detectRootFile(ws.projectDir);
        assert.equal(path.resolve(detectedRoot), path.resolve(mainPath), 'detectRootFile must find GBK main.tex');

        // 2. Read & edit preserving GBK
        const readMain = await env.project.read(mainPath);
        assert.equal(readMain.encoding, 'gb18030');
        assert.ok(readMain.text.includes('中文测试'));
        await env.project.write(mainPath, readMain.text.replace('中文测试', '中文测试编辑'));

        const mainDiskBytes = fs.readFileSync(mainPath);
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(mainDiskBytes), 'main.tex must remain GBK');
        assert.ok(new TextDecoder('gb18030', { fatal: true }).decode(mainDiskBytes).includes('中文测试编辑'));

        // 3. Project search & replace across GBK files preserves GBK encoding
        const found = await searchProject(ws.projectDir, { query: '中文测试' });
        const matches = Array.isArray(found) ? found : (found.matches || found.results || []);
        assert.ok(matches.length >= 2, `Expected >= 2 search matches across GBK files, got ${matches.length}`);

        await replaceProject(ws.projectDir, { query: '中文测试', replacement: '编码验证', include: 'sections/*.tex' });
        const introDiskBytes = fs.readFileSync(introPath);
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(introDiskBytes), 'replaceProject must preserve GBK on intro.tex');
        assert.ok(new TextDecoder('gb18030', { fatal: true }).decode(introDiskBytes).includes('编码验证'));

        // 4. Compile & clean(false)
        const res = await env.compiler.build();
        assert.equal(res.ok, true, `Expected GBK project build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-08 GBK main.pdf');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'sections', 'intro.aux')), 'sections/intro.aux mirrored');

        const cleaned = env.compiler.clean(false);
        assert.equal(cleaned.ok, true);
        assert.ok(fs.existsSync(mainPath) && fs.existsSync(introPath), 'GBK source files must survive clean(false)');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-09: Iterative Draft Workflow (partialOk -> fix -> atomic .fmt -> 1-pass incremental -> local .sty invalidates .fmt)
  // =========================================================================
  {
    id: 'T4-09',
    feature: 'F2.10',
    features: ['F2.10', 'F2.16'],
    name: 'Iterative Draft Workflow (partialOk preview PDF -> fix -> atomic .fmt warming -> 1-pass incremental -> local .sty edit invalidates .fmt)',
    timeoutMs: 45000,
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'article.tex': [
            '\\documentclass{article}',
            '\\usepackage{amsmath}',
            '\\usepackage{localmacros}',
            '\\begin{document}',
            'Draft body $x + y$.',
            '\\end{document}'
          ].join('\n') + '\n',
          'localmacros.sty': '\\ProvidesPackage{localmacros}\n\\newcommand{\\myop}{v1}\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: {
          nonFatalErrorWithPdf: true,
          nonFatalErrorText: './article.tex:5: Missing $ inserted.'
        }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.precompilePreamble': true
          }
        });

        // Step 1: Build 1 with non-fatal error still produces fresh valid PDF + partialOk
        const res1 = await env.compiler.build();
        assert.equal(res1.partialOk, true, `Expected partialOk === true, got: ${JSON.stringify(res1)}`);
        assertValidPdf(res1.pdf, 'T4-09 partialOk PDF');
        assertValidPdf(res1.previewPdf, 'T4-09 partialOk previewPdf');
        assert.ok(res1.errorCount >= 1, 'partialOk build must still report the non-fatal error');

        // Step 2: Fix typo -> Build 2 succeeds and atomically warms .fmt in background
        tc.updateConfig({ nonFatalErrorWithPdf: false, iniDelayMs: 120 });
        tc.clearTrace();
        const res2 = await env.compiler.build();
        assert.equal(res2.ok, true, `Build 2 after fix must succeed, got: ${JSON.stringify(res2)}`);
        const [fmt1] = await waitForFmtFiles(res2.cacheDirectory, 1, 6000);
        await waitForCondition(
          () => findInvocations(tc.readTrace(), 'pdflatex').some((c) => c.argv.includes('-ini') && c.exitCode === 0),
          { timeoutMs: 5000, intervalMs: 30, label: 'T4-09 background -ini completion (exitCode === 0)' }
        );
        await new Promise((r) => setTimeout(r, 50));
        const fmt1Base = path.basename(fmt1, '.fmt');
        const fmt1Content = fs.readFileSync(fmt1, 'utf8');
        assert.ok(
          fmt1Content.startsWith('TEXORA-FAKE-FMT\n') && !fmt1Content.includes('PARTIAL'),
          `Expected finalized non-partial .fmt at ${fmt1}, got: ${JSON.stringify(fmt1Content.slice(0, 80))}`
        );

        // Verify atomic temp jobname was used during -ini
        const iniCalls = findInvocations(tc.readTrace(), 'pdflatex').filter((c) => c.argv.includes('-ini'));
        assert.ok(iniCalls.length >= 1, 'Expected background -ini invocation');
        const iniJobArg = iniCalls[0].argv.find((a) => a.startsWith('-jobname='));
        assert.ok(
          iniJobArg && iniJobArg !== `-jobname=${fmt1Base}`,
          `Expected atomic temp -jobname during -ini (not final ${fmt1Base}), got ${JSON.stringify(iniJobArg)}`
        );

        // Step 3: Build 3 fastIncremental uses -fmt= and converges in 1 pass
        tc.clearTrace();
        const res3 = await env.compiler.build({ fastIncremental: true });
        const trace3 = tc.readTrace();
        assert.equal(res3.ok, true, `Build 3 fastIncremental must succeed, got: ${JSON.stringify(res3)}`);
        const calls3 = findInvocations(trace3, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.equal(calls3.length, 1, `Expected 1-pass incremental rebuild with warm .fmt, got ${calls3.length}`);
        assert.ok(
          calls3[0].argv.some((a) => a === `-fmt=${fmt1Base}`),
          `Expected Build 3 to load -fmt=${fmt1Base}, got ${JSON.stringify(calls3[0].argv)}`
        );

        // Step 4: Edit localmacros.sty -> Build 4 invalidates old .fmt hash and does NOT load stale fmt1
        const styPath = path.join(ws.projectDir, 'localmacros.sty');
        await fsp.writeFile(styPath, '\\ProvidesPackage{localmacros}\n\\newcommand{\\myop}{v2_updated}\n', 'utf8');
        const future = new Date(Date.now() + 2000);
        await fsp.utimes(styPath, future, future);

        tc.clearTrace();
        const res4 = await env.compiler.build({ fastIncremental: true });
        const trace4 = tc.readTrace();
        assert.equal(res4.ok, true, `Build 4 after .sty edit must succeed, got: ${JSON.stringify(res4)}`);
        const calls4 = findInvocations(trace4, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(calls4.length >= 1, 'Expected pdflatex call on Build 4');
        assert.ok(
          !calls4[0].argv.some((a) => a === `-fmt=${fmt1Base}`),
          `Build 4 MUST NOT load stale format ${fmt1Base} after localmacros.sty changed!`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-10: .latexmkrc Custom $out_dir = 'out' & $pdf_mode = 3 with approval gate & live rebuild
  // =========================================================================
  {
    id: 'T4-10',
    feature: 'F2.8',
    features: ['F2.3', 'F2.8', 'F2.10'],
    name: '.latexmkrc custom $out_dir = out & $pdf_mode = 3 with background approval security gate & live rebuild',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          '.latexmkrc': "$pdf_mode = 3;\n$out_dir = 'out';\n$dvipdf = 'dvipdfmx %O -o %D %S';\n",
          'report.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'Custom latexmkrc report.',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { failIfEngineFlagOverridesRc: true }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'xelatex',
            'build.recipe': 'auto',
            'build.pdfInRoot': true
          }
        });

        // 1. Background/live build before approval must hit security gate with 0 tool calls
        const bgRes = await env.compiler.build({ background: true, live: true });
        assert.equal(bgRes.ok, false);
        assert.equal(bgRes.needsProjectBuild, true, 'Unapproved .latexmkrc must require foreground approval');
        assert.equal(tc.readTrace().length, 0, 'Unapproved background build must not spawn any binaries');

        // 2. Foreground build approves .latexmkrc, honors $pdf_mode = 3 and $out_dir = 'out'
        const fgRes = await env.compiler.build();
        const traceFg = tc.readTrace();
        assert.equal(fgRes.ok, true, `Foreground build with .latexmkrc must succeed, got: ${JSON.stringify(fgRes)}`);
        assertValidPdf(fgRes.pdf, 'T4-10 out/report.pdf');
        assertValidPdf(path.join(ws.projectDir, 'out', 'report.pdf'), 'T4-10 $out_dir/report.pdf');
        assertValidPdf(path.join(ws.projectDir, 'report.pdf'), 'T4-10 root report.pdf');

        const mkCalls = findInvocations(traceFg, 'latexmk');
        assert.ok(mkCalls.length >= 1, 'Expected latexmk invocation');
        assert.ok(
          !mkCalls[0].argv.some((a) => ['-xelatex', '-lualatex', '-pdf'].includes(a)),
          `latexmk must NOT override .latexmkrc $pdf_mode: ${JSON.stringify(mkCalls[0].argv)}`
        );

        // 3. Subsequent live build runs automatically without prompting
        tc.clearTrace();
        const liveRes = await env.compiler.build({ live: true, background: true });
        assert.equal(liveRes.ok, true, `Approved live build must succeed, got: ${JSON.stringify(liveRes)}`);
        assert.ok(!liveRes.needsProjectBuild);

        // 4. Editing .latexmkrc invalidates approval and re-arms gate
        await fsp.writeFile(
          path.join(ws.projectDir, '.latexmkrc'),
          "$pdf_mode = 3;\n$out_dir = 'out';\n# modified\n",
          'utf8'
        );
        tc.clearTrace();
        const rearmed = await env.compiler.build({ live: true, background: true });
        assert.equal(rearmed.ok, false);
        assert.equal(rearmed.needsProjectBuild, true, 'Modified .latexmkrc must re-arm approval gate');
        assert.equal(tc.readTrace().length, 0);
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-11: In-Place pythontex Project in Space-Containing Directory + Safe Clean Cycle
  // =========================================================================
  {
    id: 'T4-11',
    feature: 'F2.5',
    features: ['F2.4', 'F2.5', 'F2.6'],
    name: 'In-Place pythontex Project in Space-Containing Directory + Safe clean(false) / clean(true) Cycle',
    run: async () => {
      const tinyPng = Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
        '0000000c4944415408d763f8ffff3f0005fe02fea7d64c230000000049454e44ae426082',
        'hex'
      );
      const ws = await createTestWorkspace({
        projectSubdir: 'Lab Report 2026',
        files: {
          'lab.tex': [
            '\\documentclass{article}',
            '\\usepackage{pythontex}',
            '\\begin{document}',
            '\\include{sections/exp1}',
            '\\end{document}'
          ].join('\n') + '\n',
          'sections/exp1.tex': '\\section{Experiment 1}\nResults.\n',
          'figures/plot.png': tinyPng
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { enforcePythontexInplace: true, strictArgOrder: true }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.outputMode': 'auto',
            'build.shellEscape': 'always'
          }
        });

        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected pythontex inplace auto build ok, got: ${JSON.stringify(res)}`);
        const labPdf = path.join(ws.projectDir, 'lab.pdf');
        assertValidPdf(labPdf, 'T4-11 inplace lab.pdf');

        const pdfCalls = findInvocations(trace, 'pdflatex');
        assert.ok(pdfCalls.length >= 1, 'Expected pdflatex invocations');
        for (const call of pdfCalls) {
          assertArgBeforeDoc(call, '-shell-escape', 'T4-11 -shell-escape');
          assert.ok(
            !call.argv.some((a) => a.startsWith('-output-directory')),
            `Auto inplace mode for pythontex must omit -output-directory: ${JSON.stringify(call.argv)}`
          );
        }

        const labAux = path.join(ws.projectDir, 'lab.aux');
        const expAux = path.join(ws.projectDir, 'sections', 'exp1.aux');
        assert.ok(fs.existsSync(labAux) && fs.existsSync(expAux), 'Expected inplace .aux files');

        // clean(false): removes aux/log while preserving sources, figures, and PDF
        const c1 = env.compiler.clean(false);
        assert.equal(c1.ok, true, `clean(false) must succeed: ${JSON.stringify(c1)}`);
        assert.equal(fs.existsSync(labAux), false, 'clean(false) must remove lab.aux');
        assert.equal(fs.existsSync(expAux), false, 'clean(false) must remove sections/exp1.aux');
        assertValidPdf(labPdf, 'T4-11 lab.pdf preserved by clean(false)');
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'lab.tex')), true);
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'sections', 'exp1.tex')), true);
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'figures', 'plot.png')), true);

        // clean(true): removes PDF too while preserving all sources and figures
        const c2 = env.compiler.clean(true);
        assert.equal(c2.ok, true, `clean(true) must succeed: ${JSON.stringify(c2)}`);
        assert.equal(fs.existsSync(labPdf), false, 'clean(true) must remove lab.pdf');
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'lab.tex')), true);
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'sections', 'exp1.tex')), true);
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'figures', 'plot.png')), true);
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-12: Overleaf Live Local-Mirror Compile + Virtual overleaf:// Error Path Remapping
  // =========================================================================
  {
    id: 'T4-12',
    feature: 'F2.10',
    features: ['F2.7', 'F2.10', 'F2.15'],
    name: 'Overleaf Live Local-Mirror Compile with Fake Local Toolchain + Virtual overleaf:// Error Path Remapping',
    run: async () => {
      const { OverleafLiveManager } = loadModule('electron/lib/overleaf-live.js');
      const ws = await createTestWorkspace();
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      let env = null;
      let mgr = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          openProject: false,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'auto' }
        });

        const projectId = '65a1b2c3d4e5f60718293a4b';
        const docsById = {
          'doc-main': [
            '\\documentclass{article}',
            '\\begin{document}',
            '\\input{sections/s1}',
            'Cite \\cite{k1}.',
            '\\bibliographystyle{plain}',
            '\\bibliography{refs}',
            '\\end{document}'
          ].join('\n'),
          'doc-s1': '\\section{Live Section}\nHello from Overleaf.\n',
          'doc-bib': SAMPLE_BIB
        };

        const bridgeFactory = async ({ onEvent }) => {
          setImmediate(() => {
            onEvent('connected', {
              project: {
                _id: projectId,
                name: 'Overleaf Local Mirror Paper',
                compiler: 'pdflatex',
                rootDoc_id: 'doc-main',
                rootFolder: [
                  {
                    _id: 'folder-root',
                    docs: [
                      { _id: 'doc-main', name: 'main.tex' },
                      { _id: 'doc-bib', name: 'refs.bib' }
                    ],
                    fileRefs: [],
                    folders: [
                      {
                        _id: 'folder-sec',
                        name: 'sections',
                        docs: [{ _id: 'doc-s1', name: 's1.tex' }],
                        fileRefs: [],
                        folders: []
                      }
                    ]
                  }
                ]
              },
              csrf: 'fake-csrf-token',
              permissionsLevel: 'owner'
            });
          });
          return {
            sendCmd: (msg) => {
              const { type, payload } = msg || {};
              if (type === 'joinDoc') {
                const text = docsById[payload.docId] ?? '';
                setImmediate(() => {
                  onEvent('joinDocResponse', {
                    requestId: payload.requestId,
                    docId: payload.docId,
                    docLines: text.split('\n'),
                    version: 1
                  });
                });
              } else if (type === 'leaveDoc') {
                setImmediate(() => {
                  onEvent('leaveDocResponse', { requestId: payload.requestId });
                });
              } else if (type === 'getConnectedUsers') {
                setImmediate(() => {
                  onEvent('connectedUsersResponse', { requestId: payload.requestId, users: [] });
                });
              }
            },
            close: () => {}
          };
        };

        const cacheDir = path.join(ws.baseDir, 'ol-cache');
        const mirrorDir = path.join(ws.baseDir, 'ol-mirror');
        mgr = new OverleafLiveManager({
          session: {},
          bridgeFactory,
          cacheDir,
          mirrorDir,
          localCompilerOpts: {
            store: env.store,
            tex: env.tex,
            fallbackCacheRoot: ws.fallbackCacheRoot
          }
        });

        await mgr.connect(projectId);

        // 1. Local-mirror compile with pdflatex + bibtex
        const res1 = await mgr.compileLocal({ forceSync: true });
        const trace1 = tc.readTrace();
        assert.equal(res1.ok, true, `Expected compileLocal ok, got: ${JSON.stringify(res1)}`);
        assert.equal(res1.source, 'local');
        assert.equal(mgr.lastCompileSource, 'local');
        assertValidPdf(res1.pdf, 'T4-12 Overleaf mirror PDF');
        assert.ok(findInvocations(trace1, 'pdflatex').length >= 1, 'Expected pdflatex in mirror compile');
        assert.ok(findInvocations(trace1, 'bibtex').length >= 1, 'Expected bibtex in mirror compile');

        // 2. Warning/error in sections/s1.tex remapped from local mirror path back to overleaf://<id>/sections/s1.tex
        const mirrorSecPath = path.join(mirrorDir, projectId, 'sections', 's1.tex');
        tc.updateConfig({
          customLogLines: [`${mirrorSecPath}:7: LaTeX Warning: Reference \`eq:1' on page 1 undefined.`]
        });
        const res2 = await mgr.compileLocal();
        assert.equal(res2.ok, true, `Expected compileLocal with warning ok, got: ${JSON.stringify(res2)}`);
        const expectedVpath = `overleaf://${projectId}/sections/s1.tex`;
        assert.ok(
          Array.isArray(res2.problems) && res2.problems.some((p) => p.file === expectedVpath),
          `Expected problem.file remapped to ${expectedVpath}, got: ${JSON.stringify(res2.problems)}`
        );

        // 3. Clean local mirror cache preserves mirrored .tex sources
        const cleaned = await mgr.cleanLocalMirrorCache(false);
        assert.equal(cleaned.ok, true, `cleanLocalMirrorCache(false) must succeed: ${JSON.stringify(cleaned)}`);
        assert.ok(fs.existsSync(path.join(mirrorDir, projectId, 'main.tex')), 'Mirrored main.tex preserved');
        assert.ok(fs.existsSync(mirrorSecPath), 'Mirrored sections/s1.tex preserved');
        assertNoTempConsoleLogs(path.join(mirrorDir, projectId, '.latex_cache'), 'T4-12 mirror temp console logs');
      } finally {
        if (mgr) {
          try { await mgr.disconnect(); } catch {}
        }
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-13: European Latin-1 Paper with chapterbib Subdirectory Chapters
  // =========================================================================
  {
    id: 'T4-13',
    feature: 'F2.11',
    features: ['F2.4', 'F2.7', 'F2.11'],
    name: 'European Latin-1 (\\usepackage[latin1]{inputenc}) Paper with chapterbib Subdirectory Chapters (lossless Windows-1252 + subdir mirror + multi-aux BibTeX)',
    run: async () => {
      // Verified raw CP1252/Latin-1 bytes: 636166e9206e61ef76652072e973756de9 === 'café naïve résumé'
      const latin1Phrase = Buffer.from('636166e9206e61ef76652072e973756de9', 'hex');
      const mainBuf = Buffer.concat([
        Buffer.from(
          '\\documentclass{book}\n' +
          '\\usepackage[latin1]{inputenc}\n' +
          '\\usepackage{chapterbib}\n' +
          '\\begin{document}\n' +
          '% ',
          'ascii'
        ),
        latin1Phrase,
        Buffer.from('\n\\include{chapters/ch1}\n\\include{chapters/ch2}\n\\end{document}\n', 'ascii')
      ]);
      const ch1Buf = Buffer.concat([
        Buffer.from('\\chapter{', 'ascii'),
        latin1Phrase,
        Buffer.from('}\nCite \\cite{k1}.\n\\bibliography{refs}\n', 'ascii')
      ]);
      const ch2Buf = Buffer.concat([
        Buffer.from('\\chapter{Deuxi', 'ascii'),
        Buffer.from([0xe8]), // è in Latin-1 / Windows-1252
        Buffer.from('me}\nCite \\cite{k1}.\n\\bibliography{refs}\n', 'ascii')
      ]);

      const ws = await createTestWorkspace({
        files: {
          'paper.tex': mainBuf,
          'chapters/ch1.tex': ch1Buf,
          'chapters/ch2.tex': ch2Buf,
          'refs.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'auto' }
        });

        // Lossless Windows-1252 read/edit/save on paper.tex & chapters/ch1.tex
        const ch1Path = path.join(ws.projectDir, 'chapters', 'ch1.tex');
        const readCh1 = await env.project.read(ch1Path);
        assert.equal(readCh1.encoding, 'windows-1252', `Expected windows-1252, got ${readCh1.encoding}`);
        assert.ok(readCh1.text.includes('café naïve résumé'), 'Expected exact decoded Latin-1 accents');

        await env.project.write(ch1Path, readCh1.text.replace('résumé', 'résumé final'));
        const ch1Disk = fs.readFileSync(ch1Path);
        assert.throws(
          () => new TextDecoder('utf-8', { fatal: true }).decode(ch1Disk),
          'Edited Latin-1 chapter must remain Windows-1252 on disk (not silently UTF-8)'
        );
        assert.ok(
          new TextDecoder('windows-1252', { fatal: true }).decode(ch1Disk).includes('résumé final'),
          'Updated Latin-1 text must round-trip losslessly'
        );

        // Compile: subdir mirroring + multi-aux BibTeX on chapters/ch1.aux and chapters/ch2.aux
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected Latin-1 chapterbib build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T4-13 paper.pdf');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch1.aux')), 'chapters/ch1.aux mirrored');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch2.aux')), 'chapters/ch2.aux mirrored');

        const bibTargets = findInvocations(trace, 'bibtex').map((c) => String(c.docArg || c.argv.join(' ')));
        assert.ok(bibTargets.some((t) => t.includes('ch1')), `Expected bibtex for ch1, got ${JSON.stringify(bibTargets)}`);
        assert.ok(bibTargets.some((t) => t.includes('ch2')), `Expected bibtex for ch2, got ${JSON.stringify(bibTargets)}`);
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T4-14: Clean TeXora Release Bundle & Packaging Audit
  // =========================================================================
  {
    id: 'T4-14',
    feature: 'F1.1',
    features: ['F1.1', 'F1.2', 'F1.3', 'F1.4', 'F1.5', 'F2.13', 'F2.14'],
    name: 'Clean TeXora Release Bundle & Packaging Audit (F1.1–F1.5 packaging/dist assets, preload bridge, en/ja i18n parity, texHealth & INSTALLABLE_TEX_FILE_RE)',
    run: async () => {
      // 1. Fail loudly if dist/ is missing (NEVER silently skip)
      const distDir = path.join(REPO_ROOT, 'dist');
      const distAssetsDir = path.join(distDir, 'assets');
      assert.ok(
        fs.existsSync(distDir) && fs.existsSync(distAssetsDir),
        `dist/ build artifacts are missing at ${distDir} — run npm run build before release audit`
      );

      // 2. F1.1, F1.2, F1.3: package.json packaging config
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      const build = pkg.build || {};
      const files = Array.isArray(build.files) ? build.files : [];

      assert.ok(!files.includes('docs/**/*'), 'F1.1: docs/**/* must be excluded');
      assert.ok(!files.includes('samples/**/*'), 'F1.1: samples/**/* must be excluded');
      assert.ok(!files.some((f) => /^!samples\//.test(f)), 'F1.1: orphaned !samples/** globs must be removed');
      assert.ok(files.includes('docs/licenses/**/*'), 'F1.1: docs/licenses/**/* must be included');
      assert.ok(files.includes('skills/**/*'), 'F1.1: skills/**/* must be included');
      for (const lic of ['adm-zip-LICENSE.txt', 'KaTeX-LICENSE.txt', 'Lucide-LICENSE.txt']) {
        assert.ok(fs.existsSync(path.join(REPO_ROOT, 'docs', 'licenses', lic)), `F1.1: missing license ${lic}`);
      }

      assert.ok(Array.isArray(build.electronLanguages), 'F1.2: electronLanguages must be configured');
      for (const loc of ['en-US', 'zh-CN', 'zh-TW', 'ja']) {
        assert.ok(build.electronLanguages.includes(loc), `F1.2: missing locale ${loc}`);
      }
      assert.ok(build.electronLanguages.every((l) => /^[a-z]{2,3}(-[A-Z]{2})?$/.test(l)), 'F1.2: valid Chromium locale tags');
      assert.ok(build.electronLanguages.length <= 6, 'F1.2: pruned locale list');

      assert.equal(build.compression, 'maximum', 'F1.3: compression must be maximum');
      assert.strictEqual(build.nsis?.differentialPackage, false, 'F1.3: nsis.differentialPackage must be false');
      assert.equal(build.dmg?.format, 'ULFO', 'F1.3: dmg.format must be ULFO');

      // 3. F1.4: Lean Monaco bundle in src/ and dist/assets/
      const srcJsFiles = walkFiles(path.join(REPO_ROOT, 'src'), (p) => /\.(?:js|mjs)$/.test(p));
      for (const f of srcJsFiles) {
        const content = fs.readFileSync(f, 'utf8');
        assert.ok(!/editor\.main/.test(content), `F1.4: ${path.relative(REPO_ROOT, f)} must not import editor.main`);
      }
      assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src', 'js', 'monaco.js')), 'F1.4: src/js/monaco.js must exist');

      const assetNames = fs.readdirSync(distAssetsDir);
      const monacoChunk = assetNames.find((f) => /^monaco-.*\.js$/.test(f) && !/worker/i.test(f));
      assert.ok(monacoChunk, 'F1.4: dist/assets/monaco-*.js must exist');
      const monacoPath = path.join(distAssetsDir, monacoChunk);
      const monacoSize = fs.statSync(monacoPath).size;
      assert.ok(monacoSize > 300_000, `F1.4: monaco chunk unexpectedly tiny (${monacoSize} bytes)`);
      const monacoCode = fs.readFileSync(monacoPath, 'utf8');
      for (const sym of [
        'createDiffEditor',
        'defineTheme',
        'setModelMarkers',
        'registerCompletionItemProvider',
        'registerHoverProvider',
        'registerFoldingRangeProvider'
      ]) {
        assert.ok(monacoCode.includes(sym), `F1.4: lean Monaco chunk must retain ${sym}`);
      }
      for (const bloat of ['vs/basic-languages/python', 'vs/basic-languages/powershell', 'vs/language/typescript']) {
        assert.ok(!monacoCode.includes(bloat), `F1.4: lean Monaco chunk must not bundle ${bloat}`);
      }
      assert.ok(assetNames.some((f) => /^editor\.worker-.*\.js$/.test(f)), 'F1.4: editor.worker chunk must exist');
      assert.ok(!assetNames.some((f) => /^(?:ts|json|css|html)\.worker/i.test(f)), 'F1.4: no extraneous language workers');

      // 4. F1.5: KaTeX woff2-only, non-KaTeX fonts preserved, PDF.js fallback removed
      const katexWoff2 = assetNames.filter((f) => /^KaTeX_.*\.woff2$/i.test(f));
      const katexWoff = assetNames.filter((f) => /^KaTeX_.*\.woff$/i.test(f));
      const katexTtf = assetNames.filter((f) => /^KaTeX_.*\.ttf$/i.test(f));
      assert.equal(katexWoff.length, 0, `F1.5: expected 0 KaTeX .woff files, got ${katexWoff.length}`);
      assert.equal(katexTtf.length, 0, `F1.5: expected 0 KaTeX .ttf files, got ${katexTtf.length}`);

      let katexBytes = 0;
      for (const f of katexWoff2) {
        const full = path.join(distAssetsDir, f);
        const buf = fs.readFileSync(full);
        katexBytes += buf.length;
        assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `F1.5: ${f} must start with wOF2 magic`);
      }
      const distCss = assetNames
        .filter((f) => f.endsWith('.css'))
        .map((f) => fs.readFileSync(path.join(distAssetsDir, f), 'utf8'))
        .join('\n');
      const inlinedWoff2Count = (distCss.match(/data:font\/woff2;base64,/g) || []).length;
      assert.equal(
        katexWoff2.length + inlinedWoff2Count,
        20,
        `F1.5: expected 20 total KaTeX woff2 fonts (emitted=${katexWoff2.length} + inlined=${inlinedWoff2Count})`
      );
      assert.ok(katexBytes < 500_000, `F1.5: KaTeX font budget < 500 KB, got ${katexBytes} bytes`);
      assert.ok(!/KaTeX_[^)'"]*\.(?:woff(?!2)|ttf)/i.test(distCss), 'F1.5: built CSS must not reference KaTeX .woff/.ttf');

      const sairaPath = path.join(distDir, 'fonts', 'Saira.ttf');
      assert.ok(fs.existsSync(sairaPath) && fs.statSync(sairaPath).size > 400_000, 'F1.5: dist/fonts/Saira.ttf intact');
      const codiconFont = assetNames.find((f) => /^codicon-.*\.ttf$/i.test(f));
      assert.ok(codiconFont && fs.statSync(path.join(distAssetsDir, codiconFont)).size > 50_000, 'F1.5: codicon .ttf intact');

      for (const wasmBase of [
        path.join(REPO_ROOT, 'src', 'public', 'pdfjs', 'wasm'),
        path.join(distDir, 'pdfjs', 'wasm')
      ]) {
        assert.equal(
          fs.existsSync(path.join(wasmBase, 'openjpeg_nowasm_fallback.js')),
          false,
          `F1.5: openjpeg_nowasm_fallback.js must be absent in ${wasmBase}`
        );
        for (const wasmFile of ['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm']) {
          const full = path.join(wasmBase, wasmFile);
          assert.ok(fs.existsSync(full), `F1.5: ${wasmFile} must exist in ${wasmBase}`);
          const magic = fs.readFileSync(full).subarray(0, 4);
          assert.deepEqual([...magic], [0x00, 0x61, 0x73, 0x6d], `F1.5: ${wasmFile} must have valid WASM magic`);
        }
      }

      // 5. Preload bridge contract (M4 integration: fs.read/write opts forwarding + build.trustShellEscape)
      const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'preload.js'), 'utf8');
      assert.ok(
        /trustShellEscape\s*:\s*\([^)]*\)\s*=>\s*invoke\(\s*['"]build:trustShellEscape['"]/.test(preloadSrc) ||
          /trustShellEscape\s*:\s*[a-zA-Z_$][\w$]*\s*=>\s*invoke\(\s*['"]build:trustShellEscape['"]/.test(preloadSrc),
        'Preload bridge must expose build.trustShellEscape invoking build:trustShellEscape'
      );
      const fsReadForwardRe =
        /read\s*:\s*\(\s*(?:([a-zA-Z_$][\w$]*)\s*,\s*(?:\.\.\.)?([a-zA-Z_$][\w$]*)(?:\s*=\s*[^,)]+)?\s*\)\s*=>\s*invoke\(\s*['"]fs:read['"]\s*,\s*\1\s*,\s*(?:\.\.\.)?\2\s*\)|\.\.\.([a-zA-Z_$][\w$]*)\s*\)\s*=>\s*invoke\(\s*['"]fs:read['"]\s*,\s*\.\.\.\3\s*\))/;
      const fsWriteForwardRe =
        /write\s*:\s*\(\s*(?:([a-zA-Z_$][\w$]*)\s*,\s*([a-zA-Z_$][\w$]*)\s*,\s*(?:\.\.\.)?([a-zA-Z_$][\w$]*)(?:\s*=\s*[^,)]+)?\s*\)\s*=>\s*invoke\(\s*['"]fs:write['"]\s*,\s*\1\s*,\s*\2\s*,\s*(?:\.\.\.)?\3\s*\)|\.\.\.([a-zA-Z_$][\w$]*)\s*\)\s*=>\s*invoke\(\s*['"]fs:write['"]\s*,\s*\.\.\.\4\s*\))/;
      assert.ok(
        fsReadForwardRe.test(preloadSrc),
        "Preload bridge fs.read must forward optional opts/options argument to invoke('fs:read', ...)"
      );
      assert.ok(
        fsWriteForwardRe.test(preloadSrc),
        "Preload bridge fs.write must forward optional opts/options argument to invoke('fs:write', ...)"
      );

      // 6. F2.13 & F2.14: INSTALLABLE_TEX_FILE_RE + TexEnv path-traversal rejection + texHealth distro isolation invariant
      const { TexEnv, INSTALLABLE_TEX_FILE_RE } = loadModule('electron/lib/texenv.js');
      const { Store } = loadModule('electron/lib/store.js');
      assert.ok(INSTALLABLE_TEX_FILE_RE instanceof RegExp, 'F2.13: INSTALLABLE_TEX_FILE_RE must be exported');
      for (const okFile of ['IEEEtran.cls', 'amsmath.sty', 't1enc.def', 'biblatex.cfg', 'ot1cmr.fd', 'numeric.bbx', 'plain.bst', 'cmr10.tfm']) {
        assert.ok(INSTALLABLE_TEX_FILE_RE.test(okFile), `F2.13: INSTALLABLE_TEX_FILE_RE must match ${okFile}`);
      }
      for (const nonTexFile of ['fig.png', 'out.pdf', 'run.exe', 'main.tex', 'refs.bib']) {
        assert.ok(!INSTALLABLE_TEX_FILE_RE.test(nonTexFile), `F2.13: INSTALLABLE_TEX_FILE_RE must reject non-TeX file ${nonTexFile}`);
      }
      const wsTex = await createTestWorkspace();
      try {
        const store = new Store(wsTex.userDataDir);
        const tex = new TexEnv(store, wsTex.userDataDir);
        for (const traversal of ['../evil.sty', 'sub/foo.sty', 'dir\\bar.cls', 'pkg;id']) {
          const resolved = await tex.resolvePackageForFile(traversal);
          assert.equal(resolved, '', `F2.13: resolvePackageForFile must reject unsafe path ${JSON.stringify(traversal)}`);
          const installed = await tex.installPackage(traversal);
          assert.equal(installed.ok, false, `F2.13: installPackage must reject unsafe path ${JSON.stringify(traversal)}`);
        }
      } finally {
        await wsTex.dispose();
      }

      const { texHealth } = await loadOptionalEsmOrCjs('src/js/tex-health.js');
      const latexmkOnly = texHealth({ engines: { latexmk: true }, tools: {} });
      assert.equal(latexmkOnly.canCompile, false, 'F2.14 invariant: latexmk alone must NOT report canCompile: true');
      assert.equal(texHealth({ distro: 'miktex', engines: { pdflatex: true }, tools: { mpm: true } }).manager, 'mpm');
      assert.equal(texHealth({ distro: 'texlive', engines: { pdflatex: true }, tools: { tlmgr: true } }).manager, 'tlmgr');

      // 7. i18n dictionary integrity & {0} placeholder parity across en.json & ja.json
      const enDict = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'electron', 'locales', 'en.json'), 'utf8'));
      const jaDict = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'electron', 'locales', 'ja.json'), 'utf8'));
      const enKeys = Object.keys(enDict).sort();
      const jaKeys = Object.keys(jaDict).sort();
      assert.deepEqual(enKeys, jaKeys, 'en.json and ja.json must have identical key sets');
      for (const [localeName, dict] of [['en.json', enDict], ['ja.json', jaDict]]) {
        for (const [k, v] of Object.entries(dict)) {
          assert.ok(typeof v === 'string' && v.length > 0, `${localeName}: empty translation for key ${JSON.stringify(k)}`);
          assert.deepEqual(
            extractPlaceholders(v),
            extractPlaceholders(k),
            `${localeName}: placeholder mismatch for key ${JSON.stringify(k)} -> ${JSON.stringify(v)}`
          );
        }
      }
      const { createTranslator } = await loadOptionalEsmOrCjs('src/js/i18n-core.js');
      const trEn = createTranslator(enDict);
      const sampleKey = enKeys.find((k) => !/\{\d+\}/.test(k) && /[㐀-鿿]/.test(k));
      assert.ok(sampleKey, 'Expected at least one CJK UI key in en.json');
      assert.equal(trEn(sampleKey), enDict[sampleKey], 'createTranslator must translate en.json entries accurately');
    }
  }
];

module.exports = {
  tier: 4,
  suite: 'real-world-scenarios',
  tests
};
